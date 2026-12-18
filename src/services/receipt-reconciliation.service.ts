import { randomUUID } from 'node:crypto';
import * as repository from '../repositories/receipt-reconciliation.repository.js';
import * as receipts from '../repositories/receipts.repository.js';
import * as branches from '../repositories/branches.repository.js';
import * as invoices from '../repositories/invoices.repository.js';
import * as accurate from '../repositories/accurate.repository.js';
import * as connections from '../repositories/integration-configs.repository.js';
import * as audits from '../repositories/audit-logs.repository.js';
import { withTransaction, type DbExecutor } from '../repositories/unit-of-work.repository.js';
import { accurateConnection, connectedAccurate } from './accurate-connection.service.js';
import { lockActor, draftSource, publicDraft, type Receipt } from './receipt-context.service.js';
import { verifyReceiptInvoice, receiptBalance } from './receipt-delivery.service.js';
import {
  canSyncReceipt,
  currentReceiptCheck,
  missingReceiptIds,
  publicReceiptCheck,
  receiptFingerprint,
} from '../utils/receipt-reconciliation.js';
import { verifyAccurateReceipt, type AccurateReceiptResult } from '../utils/accurate-receipt.js';
import { deliveryFingerprint } from '../utils/invoice-reconciliation.js';
import { HttpError } from '../utils/http-error.js';
import { AccurateRequestRejected } from './integrations/accurate-client.js';
import { paymentKey } from './receipt-settlement.service.js';
import type { ReceiptSyncStatus } from '../db/schema/recovery.schema.js';

type Scope = { id: string; version: number; actorId: string };
type Observation = {
  status: ReceiptSyncStatus;
  message: string;
  target: AccurateReceiptResult | null;
};
const missingReceipt = (cause: unknown) =>
  cause instanceof AccurateRequestRejected &&
  cause.vendorStatus === 200 &&
  cause.status === 422 &&
  /^(Penerimaan Penjualan tidak tepat|Penerimaan Penjualan tidak ditemukan)[.!]?$/i.test(
    cause.message.trim(),
  );

async function lockedScope(scope: Scope, tx: DbExecutor) {
  await lockActor(scope.actorId, 'recap.receipts', tx);
  const initial = await receipts.find(scope.id, tx);
  if (!initial) throw new HttpError(404, 'Penerimaan tidak ditemukan.');
  const [branch] = await branches.lockById(initial.branchId, tx);
  await receipts.lockInvoice(initial.invoiceId, tx);
  const [row] = await receipts.lock(initial.id, tx);
  if (!branch?.active || !row || row.version !== scope.version || !canSyncReceipt(row))
    throw new HttpError(
      409,
      'Sync hanya tersedia untuk penerimaan aktual yang pernah berhasil dan tidak sedang diproses. Muat ulang data.',
    );
  const records = await receipts.forInvoice(row.invoiceId, tx);
  if (records.some((stage) => ['QUEUED', 'SENDING'].includes(stage.status)))
    throw new HttpError(
      409,
      'Masih ada penerimaan untuk faktur ini yang sedang diproses. Tunggu sebelum Sync.',
    );
  const invoice = await invoices.findById(row.invoiceId, tx);
  const delivery = await accurate.delivery(row.invoiceId, tx);
  return {
    row,
    records,
    check: await repository.find(row.id, tx),
    sourceToken: `${invoice?.version}:${delivery ? deliveryFingerprint(delivery) : ''}`,
  };
}

async function observe(row: Receipt) {
  const prepared = await connectedAccurate(true, row.branchId);
  if (prepared.profile.id !== row.databaseId)
    throw new HttpError(409, 'Database koneksi berbeda dari penerimaan.');
  const destination = await accurate.destination(row.branchId);
  if (
    destination?.databaseId !== row.databaseId ||
    destination.targetBranchId !== row.targetBranchId
  )
    throw new HttpError(409, 'Tujuan perusahaan berubah. Periksa Settings sebelum Sync.');
  const { client, profile } = prepared;
  const candidate = await client.findReceipt(profile, row.number, true);
  let original: AccurateReceiptResult | undefined;
  try {
    original = await client.receiptDetail(profile, row.targetId!);
  } catch (cause) {
    if (!missingReceipt(cause)) throw cause;
  }
  let observation: Observation;
  if (!original && !candidate) {
    observation = {
      status: 'MISSING',
      target: null,
      message:
        'Penerimaan tidak ditemukan di Accurate. Buka draft untuk mengedit dan mengirim ulang.',
    };
  } else {
    const target = original ?? candidate!;
    try {
      if (original && (!candidate || candidate.id !== original.id))
        throw new HttpError(
          422,
          'Nomor dan ID penerimaan di Accurate tidak konsisten. Periksa perubahan nomor bukti.',
        );
      if (!row.payload || !row.verification)
        throw new HttpError(409, 'Snapshot pengiriman tidak lengkap.');
      // Description is free text, and may differ on a manually recreated receipt.
      // All invoice allocations, amounts, accounts, dates, and identities must match.
      verifyAccurateReceipt(
        target,
        { ...row.payload, description: target.description },
        row.verification,
      );
      const { source } = await draftSource(row);
      if (!source.targetId) throw new HttpError(409, 'Referensi faktur belum tersedia.');
      const invoice = await client.receiptInvoice(profile, source.targetId);
      verifyReceiptInvoice(source, invoice);
      if (
        invoice.customerId !== row.verification.customerId ||
        invoice.currencyId !== row.verification.currencyId ||
        invoice.outstanding > invoice.total - row.grossAmount
      )
        throw new HttpError(
          422,
          'Alokasi penerimaan dan saldo piutang belum konsisten. Periksa Accurate.',
        );
      observation = {
        status: original ? 'MATCHED' : 'RELINK_REQUIRED',
        target,
        message: original
          ? 'Penerimaan tersedia dan sesuai di Accurate.'
          : 'Penerimaan ditemukan dengan ID baru. Konfirmasikan Hubungkan ulang setelah memeriksa rinciannya.',
      };
    } catch (cause) {
      if (!(cause instanceof HttpError)) throw cause;
      observation = { status: 'DIFFERENT', target, message: cause.message };
    }
  }
  return { ...prepared, observation };
}

async function recheckConnection(
  row: Receipt,
  prepared: { connectionId: string; fingerprint: string },
  tx: DbExecutor,
) {
  await connections.lockById(prepared.connectionId, tx);
  const current = await accurateConnection(tx, row.branchId);
  const destination = await accurate.destination(row.branchId, tx);
  if (
    !current.enabled ||
    current.mode !== 'live' ||
    current.id !== prepared.connectionId ||
    current.fingerprint !== prepared.fingerprint ||
    destination?.databaseId !== row.databaseId ||
    destination.targetBranchId !== row.targetBranchId
  )
    throw new HttpError(409, 'Koneksi atau tujuan Accurate berubah. Jalankan Sync kembali.');
}
async function archive(
  row: Receipt,
  generation: number,
  actorId: string,
  reason: string,
  tx: DbExecutor,
) {
  await repository.archive(
    { id: randomUUID(), receiptId: row.id, generation, snapshot: { ...row }, actorId, reason },
    tx,
  );
}
async function audit(
  row: Receipt,
  actorId: string,
  action: string,
  details: Record<string, unknown>,
  tx: DbExecutor,
) {
  await audits.create({ id: randomUUID(), actorId, action, entityId: row.id, details }, tx);
}

export async function checkReceiptSync(scope: Scope) {
  const before = await withTransaction((tx) => lockedScope(scope, tx));
  let prepared: Awaited<ReturnType<typeof observe>> | undefined;
  let observation: Observation;
  try {
    prepared = await observe(before.row);
    observation = prepared.observation;
  } catch (cause) {
    if (!(cause instanceof HttpError)) throw cause;
    observation = {
      status: 'ERROR',
      target: null,
      message: `${cause.message} Keberadaan penerimaan belum dapat dipastikan.`,
    };
  }
  return withTransaction(async (tx) => {
    const current = await lockedScope(scope, tx);
    if (
      receiptFingerprint(current.row) !== receiptFingerprint(before.row) ||
      current.sourceToken !== before.sourceToken ||
      (current.check?.version ?? 0) !== (before.check?.version ?? 0)
    )
      throw new HttpError(
        409,
        'Penerimaan atau hasil Sync berubah. Muat ulang dan periksa kembali.',
      );
    if (prepared) await recheckConnection(current.row, prepared, tx);
    let row = current.row,
      generation = current.check?.generation ?? 0;
    if (observation.status !== 'ERROR') {
      const status = observation.status === 'MATCHED' ? 'SUCCEEDED' : 'NEEDS_REVIEW';
      const error = status === 'SUCCEEDED' ? null : observation.message;
      if (row.status !== status || row.error !== error) {
        if (row.status !== status)
          await archive(row, generation++, scope.actorId, observation.status.toLowerCase(), tx);
        [row] = await receipts.update(
          row.id,
          { status, error, version: row.version + 1, actorId: scope.actorId },
          tx,
        );
      }
    }
    const result = {
      ...observation,
      receiptId: row.id,
      fingerprint: receiptFingerprint(row),
      version: (current.check?.version ?? 0) + 1,
      generation,
      checkedAt: new Date(),
    };
    await repository.save(result, tx);
    await audit(
      row,
      scope.actorId,
      'receipt.accurate.check',
      { status: result.status, oldTargetId: row.targetId, targetId: result.target?.id ?? null },
      tx,
    );
    return publicReceiptCheck(row, result);
  });
}

export async function resolveReceiptSync(
  scope: Scope,
  syncVersion: number,
  action: 'relink' | 'edit',
) {
  const expected = action === 'edit' ? 'MISSING' : 'RELINK_REQUIRED';
  const before = await withTransaction(async (tx) => {
    const current = await lockedScope(scope, tx);
    const check = currentReceiptCheck(current.row, current.check);
    if (!check || check.version !== syncVersion || check.status !== expected)
      throw new HttpError(409, 'Hasil Sync berubah. Jalankan Sync kembali sebelum melanjutkan.');
    return current;
  });
  const prepared = await observe(before.row);
  if (
    prepared.observation.status !== expected ||
    (action === 'relink' && prepared.observation.target?.id !== before.check?.target?.id)
  )
    throw new HttpError(
      409,
      'Kondisi penerimaan di Accurate berubah. Jalankan Sync kembali; tidak ada pengiriman dilakukan.',
    );
  // Absence does not itself authorize a payment: an actual, current invoice balance is required.
  if (action === 'edit' && (await receiptBalance(before.row)).outstanding <= 0)
    throw new HttpError(
      409,
      'Tidak ada sisa tagihan Accurate. Periksa penerimaan manual sebelum membuka draft.',
    );
  return withTransaction(async (tx) => {
    const current = await lockedScope(scope, tx);
    if (
      current.check?.version !== syncVersion ||
      currentReceiptCheck(current.row, current.check)?.status !== expected ||
      current.sourceToken !== before.sourceToken
    )
      throw new HttpError(409, 'Penerimaan berubah sejak konfirmasi. Jalankan Sync kembali.');
    await recheckConnection(current.row, prepared, tx);
    const generation = current.check.generation;
    if (
      action === 'edit' &&
      current.records.some(
        (stage) =>
          stage.id !== current.row.id &&
          paymentKey(stage) === paymentKey(current.row) &&
          stage.status === 'DRAFT',
      )
    )
      throw new HttpError(
        409,
        'Selesaikan draft pemulihan lain untuk pembayaran ini terlebih dahulu.',
      );
    await archive(current.row, generation, scope.actorId, action, tx);
    const [saved] = await receipts.update(
      current.row.id,
      action === 'edit'
        ? {
            status: 'DRAFT',
            targetId: null,
            targetNumber: null,
            payload: null,
            verification: null,
            attemptedAt: null,
            queuedAt: null,
            reviewedAt: null,
            completedAt: null,
            mappingId: null,
            mappingVersion: null,
            amountMode: 'GROSS',
            inputAmount: current.row.grossAmount,
            error: null,
            version: current.row.version + 1,
            actorId: scope.actorId,
          }
        : {
            status: 'SUCCEEDED',
            targetId: prepared.observation.target!.id,
            targetNumber: prepared.observation.target!.number,
            error: null,
            version: current.row.version + 1,
            actorId: scope.actorId,
          },
      tx,
    );
    await repository.save(
      {
        ...current.check,
        status: action === 'edit' ? 'MISSING' : 'MATCHED',
        message:
          action === 'edit'
            ? 'Draft pemulihan dibuka. Lengkapi dan periksa kembali sebelum mengirim.'
            : 'Referensi penerimaan diperbarui tanpa membuat transaksi baru.',
        fingerprint: receiptFingerprint(saved),
        version: syncVersion + 1,
        generation: generation + 1,
        checkedAt: new Date(),
      },
      tx,
    );
    await audit(
      saved,
      scope.actorId,
      `receipt.accurate.${action}`,
      { oldTargetId: current.row.targetId, targetId: saved.targetId, generation: generation + 1 },
      tx,
    );
    return publicDraft(saved);
  });
}

export async function confirmedMissingReceipts(invoiceId: string, context?: DbExecutor) {
  return missingReceiptIds(
    await receipts.forInvoice(invoiceId, context),
    await repository.forInvoice(invoiceId, context),
  );
}
