import { isDeepStrictEqual } from 'node:util';
import { prepareReviewedInvoice } from './import-difference.service.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import * as recovery from '../repositories/invoice-recovery.repository.js';
import * as batches from '../repositories/import-batches.repository.js';
import * as rows from '../repositories/import-rows.repository.js';
import * as files from '../repositories/import-files.repository.js';
import * as invoices from '../repositories/invoices.repository.js';
import * as accurate from '../repositories/accurate.repository.js';
import * as branches from '../repositories/branches.repository.js';
import * as checks from '../repositories/invoice-reconciliation.repository.js';
import * as audits from '../repositories/audit-logs.repository.js';
import { withTransaction, type DbExecutor } from '../repositories/unit-of-work.repository.js';
import {
  observeInvoice,
  recheckInvoiceConnection,
  blockedInvoiceReceipts,
} from './invoice-reconciliation-context.service.js';
import { deliveryFingerprint } from '../utils/invoice-reconciliation.js';
import { candidateHash } from '../utils/import-validation.js';
import { buildAccuratePayload, liveInvoiceErrors } from '../utils/accurate-payload.js';
import { isLocalOnlyInvoice } from '../utils/redemption.js';
import type { ImportCandidate } from '../types/import.types.js';
import { lockActor } from './receipt-context.service.js';
import { enqueueWithTransaction } from './sync.service.js';
import { HttpError } from '../utils/http-error.js';

export async function createInvoiceRecovery(
  invoiceId: string,
  originBatchId: string,
  rowId: string,
  generation: number,
  sourceVersion: number,
  actorId: string,
  tx: DbExecutor,
) {
  const row = await rows.findInBatch(rowId, originBatchId, tx);
  const file = row && (await files.findInBatch(row.fileId, originBatchId, tx));
  const origin = await batches.findById(originBatchId, tx);
  if (!row || !file || !origin) throw new HttpError(404, 'Dokumen sumber faktur tidak ditemukan.');
  const batchId = randomUUID(),
    fileId = randomUUID(),
    recoveryRowId = randomUUID();
  await batches.create({ id: batchId, branchId: origin.branchId, uploaderId: actorId }, tx);
  // Source files are immutable and only logically removed. Reuse the same stored bytes
  // through a new file reference instead of modifying the original batch or PDF/Excel.
  await files.create({ ...file, id: fileId, batchId, createdAt: new Date() }, tx);
  await rows.create(
    {
      id: recoveryRowId,
      batchId,
      fileId,
      position: row.position,
      candidate: {
        ...row.candidate,
        ...row.candidate.difference?.source,
        difference: undefined,
        accountingReviewedAt: undefined,
        reviewException: undefined,
      },
      status: 'REVIEW',
    },
    tx,
  );
  await recovery.create(
    { id: randomUUID(), invoiceId, batchId, originBatchId, generation, sourceVersion, actorId },
    tx,
  );
  return batchId;
}

export async function submitInvoiceRecovery(
  batchId: string,
  version: number,
  ids: string[],
  actorId: string,
  validate: (candidate: ImportCandidate) => string[],
  acceptedDifferences: string[],
) {
  const before = await recovery.forBatch(batchId);
  const previous = before && (await accurate.delivery(before.invoiceId));
  if (!before || !previous || before.status !== 'DRAFT' || previous.status !== 'RECOVERY_DRAFT')
    throw new HttpError(409, 'Draft pemulihan tidak lagi tersedia. Muat ulang.');
  const prepared = await observeInvoice(previous);
  if (prepared.observation.status !== 'MISSING')
    throw new HttpError(
      409,
      'Faktur ditemukan atau berubah di Accurate. Draft tidak dikirim. Batalkan draft pemulihan, lalu jalankan Sync pada batch sebelumnya.',
    );
  await withTransaction(async (tx) => {
    await lockActor(actorId, 'recap.imports', tx);
    const [batch] = await batches.lockById(batchId, tx);
    if (!batch || batch.status !== 'PREVIEW' || batch.version !== version)
      throw new HttpError(409, 'Draft berubah. Muat ulang sebelum mengirim.');
    const [branch] = await branches.lockById(batch.branchId, tx);
    const record = await recovery.forBatch(batchId, tx);
    const [invoice] = await invoices.lockById(before.invoiceId, tx);
    const delivery = await accurate.delivery(before.invoiceId, tx);
    if (
      !branch?.active ||
      record?.status !== 'DRAFT' ||
      !invoice ||
      invoice.version !== before.sourceVersion ||
      !delivery ||
      delivery.status !== 'RECOVERY_DRAFT' ||
      deliveryFingerprint(delivery) !== deliveryFingerprint(previous)
    )
      throw new HttpError(
        409,
        'Faktur atau tujuan pemulihan berubah. Muat ulang sebelum mengirim.',
      );
    await recheckInvoiceConnection(delivery, prepared, tx);
    if (await blockedInvoiceReceipts(invoice.id, tx))
      throw new HttpError(
        409,
        'Masih ada penerimaan aktual yang belum dipastikan hilang. Periksa Sync penerimaan terlebih dahulu.',
      );
    if ((await checks.activeJobs(invoice.id, tx)).length)
      throw new HttpError(409, 'Faktur masih diproses.');
    const candidates = await rows.listActive(batchId, tx);
    if (candidates.length !== 1 || ids.length !== 1 || candidates[0].id !== ids[0])
      throw new HttpError(409, 'Pilih faktur pemulihan yang sesuai.');
    const row = candidates[0],
      candidate = await prepareReviewedInvoice(row, version, actorId, acceptedDifferences, tx);
    const destination = await accurate.destination(batch.branchId, tx);
    const errors = [...validate(candidate), ...liveInvoiceErrors(candidate, destination)];
    if (!candidate.accountingReviewedAt)
      errors.push('Selesaikan pemeriksaan draft pemulihan sebelum mengirim.');
    if (isLocalOnlyInvoice(candidate))
      errors.push('Pemulihan faktur aktual tidak dapat diubah menjadi dokumen lokal.');
    if (
      candidate.sourceId !== invoice.sourceId ||
      (candidate.sourceInvoiceNumber || candidate.number) !== delivery.requestedNumber ||
      !isDeepStrictEqual(candidate.payments, invoice.payments) ||
      (candidate.sourceFormat !== 'PDF' && candidate.total !== invoice.total)
    )
      errors.push('Identitas dan pembayaran sumber faktur pemulihan harus tetap sesuai.');
    if (errors.length || !destination)
      throw new HttpError(422, errors.join(' ') || 'Tujuan Accurate belum tersedia.');
    const nextVersion = invoice.version + 1;
    await invoices.updateById(
      {
        items: candidate.items,
        total: candidate.total,
        outstanding: candidate.outstanding,
        paymentStatus:
          candidate.outstanding === 0 ? 'PAID' : candidate.totalPaid > 0 ? 'PARTIAL' : 'UNPAID',
        discount: candidate.discount,
        tax: candidate.tax,
        businessStatus: candidate.businessStatus,
        sourceHash: candidateHash(candidate),
        version: nextVersion,
        syncStatus: 'PENDING',
        error: null,
        updatedAt: new Date(),
      },
      invoice.id,
      tx,
    );
    await accurate.updateDelivery(
      invoice.id,
      {
        sourceVersion: nextVersion,
        expectedTotal: candidate.total,
        payload: buildAccuratePayload(candidate, destination),
        status: 'PENDING',
        attemptedAt: null,
        targetId: null,
        targetNumber: null,
      },
      tx,
    );
    await rows.updateById({ invoiceId: invoice.id, status: 'QUEUED' }, row.id, tx);
    await batches.updateById(
      {
        status: 'SUBMITTED',
        version: batch.version + 1,
        submittedAt: new Date(),
        submittedBy: actorId,
      },
      batch.id,
      tx,
    );
    await recovery.markSubmitted(record.id, tx);
    await enqueueWithTransaction(tx, invoice.id, actorId);
    await audits.create(
      {
        id: randomUUID(),
        actorId,
        action: 'invoice.recovery.submit',
        entityId: invoice.id,
        details: {
          batchId,
          originBatchId: record.originBatchId,
          generation: record.generation,
          sourceVersion: nextVersion,
        },
      },
      tx,
    );
  });
}

export async function cancelInvoiceRecovery(batchId: string, actorId: string, tx: DbExecutor) {
  const record = await recovery.forBatch(batchId, tx);
  if (!record || record.status !== 'DRAFT') return;
  const [invoice] = await invoices.lockById(record.invoiceId, tx);
  const delivery = await accurate.delivery(record.invoiceId, tx);
  if (!invoice || delivery?.status !== 'RECOVERY_DRAFT')
    throw new HttpError(409, 'Pemulihan berubah. Muat ulang.');
  const archive = await checks.archiveForGeneration(invoice.id, record.generation - 1, tx);
  const original = z
    .object({ status: z.enum(['SUCCEEDED', 'FAILED', 'NEEDS_REVIEW']) })
    .safeParse(archive?.snapshot);
  if (!original.success)
    throw new HttpError(409, 'Riwayat pemulihan tidak lengkap. Draft belum dibatalkan.');
  await accurate.updateDelivery(invoice.id, { status: original.data.status }, tx);
  await invoices.updateById(
    {
      syncStatus: original.data.status === 'SUCCEEDED' ? 'SYNCED' : original.data.status,
      updatedAt: new Date(),
    },
    invoice.id,
    tx,
  );
  const check = await checks.find(invoice.id, tx);
  const restored = await accurate.delivery(invoice.id, tx);
  if (check && restored)
    await checks.save(
      {
        ...check,
        status: 'MISSING',
        message: 'Draft pemulihan dibatalkan. Jalankan Sync untuk membuka draft baru.',
        fingerprint: deliveryFingerprint(restored),
        version: check.version + 1,
        checkedAt: new Date(),
      },
      tx,
    );
  await recovery.markCancelled(record.id, tx);
  await audits.create(
    {
      id: randomUUID(),
      actorId,
      action: 'invoice.recovery.cancel',
      entityId: invoice.id,
      details: { batchId },
    },
    tx,
  );
}
