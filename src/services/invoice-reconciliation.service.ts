import {
  observeInvoice as observe,
  blockedInvoiceReceipts as blockedReceipts,
  recheckInvoiceConnection as recheckConnection,
} from './invoice-reconciliation-context.service.js';
import { randomUUID } from 'node:crypto';
import { createInvoiceRecovery } from './invoice-recovery.service.js';
import { canCheckInvoiceDelivery, deliveryFingerprint } from '../utils/invoice-reconciliation.js';
import * as repository from '../repositories/invoice-reconciliation.repository.js';
import * as accurate from '../repositories/accurate.repository.js';
import * as invoices from '../repositories/invoices.repository.js';
import * as batches from '../repositories/import-batches.repository.js';
import * as rows from '../repositories/import-rows.repository.js';
import * as branches from '../repositories/branches.repository.js';
import * as targets from '../repositories/invoice-syncs.repository.js';
import * as audits from '../repositories/audit-logs.repository.js';
import { withTransaction, type DbExecutor } from '../repositories/unit-of-work.repository.js';
import { lockActor } from './receipt-context.service.js';
import { enqueueWithTransaction, validateStoredInvoice } from './sync.service.js';
import { HttpError } from '../utils/http-error.js';
import type { InvoiceSyncObservation } from '../types/invoice-reconciliation.types.js';

type Scope = { batchId: string; rowId: string; version: number; actorId: string };

async function lockedScope(scope: Scope, tx: DbExecutor) {
  await lockActor(scope.actorId, 'recap.imports', tx);
  const batch = await batches.findById(scope.batchId, tx);
  if (!batch) throw new HttpError(404, 'Batch tidak ditemukan.');
  const [branch] = await branches.lockById(batch.branchId, tx);
  const [currentBatch] = await batches.lockById(scope.batchId, tx);
  const row = await rows.findInBatch(scope.rowId, scope.batchId, tx);
  if (
    !branch?.active ||
    currentBatch.version !== scope.version ||
    currentBatch.status !== 'SUBMITTED' ||
    !row?.invoiceId ||
    row.status === 'DELETED'
  )
    throw new HttpError(
      409,
      'Batch berubah atau faktur belum dikirim. Muat ulang terlebih dahulu.',
    );
  const [invoice] = await invoices.lockById(row.invoiceId, tx);
  const delivery = await accurate.delivery(row.invoiceId, tx);
  if (
    !invoice ||
    invoice.branchId !== branch.id ||
    !delivery ||
    delivery.branchId !== branch.id ||
    !canCheckInvoiceDelivery(invoice, delivery)
  )
    throw new HttpError(
      409,
      'Sync hanya tersedia untuk faktur aktual yang berhasil, gagal, atau perlu diperiksa dan tidak sedang diproses.',
    );
  if ((await repository.activeJobs(invoice.id, tx)).length)
    throw new HttpError(409, 'Faktur masih diproses. Tunggu sebelum melakukan Sync.');
  return { invoice, delivery, check: await repository.find(invoice.id, tx) };
}

export async function checkInvoice(scope: Scope) {
  const before = await withTransaction((tx) => lockedScope(scope, tx));
  let observation: InvoiceSyncObservation;
  let prepared: Awaited<ReturnType<typeof observe>> | undefined;
  try {
    prepared = await observe(before.delivery);
    observation = prepared.observation;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    observation = {
      status: 'ERROR',
      target: null,
      message: `${error.message} Status keberadaan faktur belum dapat dipastikan.`,
    };
  }
  return withTransaction(async (tx) => {
    const current = await lockedScope(scope, tx);
    if (
      deliveryFingerprint(current.delivery) !== deliveryFingerprint(before.delivery) ||
      (current.check?.version ?? 0) !== (before.check?.version ?? 0)
    )
      throw new HttpError(409, 'Pemeriksaan faktur berubah. Muat ulang dan jalankan Sync kembali.');
    if (prepared) await recheckConnection(current.delivery, prepared, tx);
    if (
      ['MISSING', 'RELINK_REQUIRED'].includes(observation.status) &&
      (await blockedReceipts(current.invoice.id, tx))
    )
      observation = {
        ...observation,
        status: 'HELD',
        message:
          'Faktur berubah di Accurate, tetapi ada penerimaan yang berhasil, sedang diproses, atau hasilnya belum pasti. Periksa riwayat penerimaan sebelum memperbarui referensi.',
      };
    const result = {
      ...observation,
      invoiceId: current.invoice.id,
      version: (current.check?.version ?? 0) + 1,
      generation: current.check?.generation ?? 0,
      fingerprint: deliveryFingerprint(current.delivery),
      checkedAt: new Date(),
    };
    await repository.save(result, tx);
    await audits.create(
      {
        id: randomUUID(),
        actorId: scope.actorId,
        action: 'invoice.accurate.check',
        entityId: current.invoice.id,
        details: {
          status: result.status,
          oldTargetId: current.delivery.targetId,
          targetId: result.target?.id ?? null,
        },
      },
      tx,
    );
    return result;
  });
}

export async function resolveInvoice(
  scope: Scope,
  syncVersion: number,
  action: 'relink' | 'resubmit' | 'edit',
) {
  const expectedStatus = action === 'relink' ? 'RELINK_REQUIRED' : 'MISSING';
  const before = await withTransaction(async (tx) => {
    const current = await lockedScope(scope, tx);
    if (
      current.check?.version !== syncVersion ||
      current.check.status !== expectedStatus ||
      current.check.fingerprint !== deliveryFingerprint(current.delivery)
    )
      throw new HttpError(409, 'Hasil Sync berubah. Jalankan Sync kembali sebelum melanjutkan.');
    if (await blockedReceipts(current.invoice.id, tx))
      throw new HttpError(
        409,
        'Ada penerimaan yang sudah dikirim atau sedang diproses. Referensi faktur tidak dapat diganti.',
      );
    return current;
  });
  const prepared = await observe(before.delivery);
  if (
    prepared.observation.status !== expectedStatus ||
    (action === 'relink' && prepared.observation.target?.id !== before.check!.target?.id)
  )
    throw new HttpError(
      409,
      'Kondisi faktur di Accurate berubah. Jalankan Sync kembali; tidak ada faktur yang dikirim.',
    );
  return withTransaction(async (tx) => {
    const current = await lockedScope(scope, tx);
    if (
      current.check?.version !== syncVersion ||
      deliveryFingerprint(current.delivery) !== deliveryFingerprint(before.delivery)
    )
      throw new HttpError(
        409,
        'Faktur sudah diperbarui oleh proses lain. Muat ulang terlebih dahulu.',
      );
    await recheckConnection(current.delivery, prepared, tx);
    if (await blockedReceipts(current.invoice.id, tx))
      throw new HttpError(
        409,
        'Penerimaan berubah sejak pemeriksaan. Referensi faktur tidak diperbarui.',
      );
    if (
      action !== 'edit' ||
      current.invoice.exception === 'REFUND' ||
      current.invoice.businessStatus === 'VOIDED'
    )
      await validateStoredInvoice(current.invoice, false, tx);
    const generation = current.check.generation;
    await repository.archive(
      {
        id: randomUUID(),
        invoiceId: current.invoice.id,
        generation,
        snapshot: { ...current.delivery },
        actorId: scope.actorId,
        reason: action,
      },
      tx,
    );
    if (action === 'relink') {
      const target = prepared.observation.target!;
      await accurate.updateDelivery(
        current.invoice.id,
        { status: 'SUCCEEDED', targetId: target.id, targetNumber: target.number },
        tx,
      );
      await invoices.updateById(
        { syncStatus: 'SYNCED', error: null, updatedAt: new Date() },
        current.invoice.id,
        tx,
      );
      await targets.upsertTarget(
        {
          id: randomUUID(),
          invoiceId: current.invoice.id,
          databaseId: current.delivery.databaseId,
          targetId: target.id,
          targetNumber: target.number,
          targetStatus: target.approvalStatus,
          version: current.invoice.version,
          paymentIds: [],
        },
        {
          targetId: target.id,
          targetNumber: target.number,
          targetStatus: target.approvalStatus,
          syncedAt: new Date(),
        },
        tx,
      );
    } else if (action === 'edit') {
      const recoveryBatchId = await createInvoiceRecovery(
        current.invoice.id,
        scope.batchId,
        scope.rowId,
        generation + 1,
        current.invoice.version,
        scope.actorId,
        tx,
      );
      await accurate.updateDelivery(current.invoice.id, { status: 'RECOVERY_DRAFT' }, tx);
      await invoices.updateById(
        { syncStatus: 'RECOVERY_DRAFT', updatedAt: new Date() },
        current.invoice.id,
        tx,
      );
      const updated = await accurate.delivery(current.invoice.id, tx);
      const result = {
        invoiceId: current.invoice.id,
        status: 'MISSING' as const,
        message: 'Draft pemulihan dibuka. Edit dan selesaikan pemeriksaan sebelum mengirim ulang.',
        target: null,
        fingerprint: deliveryFingerprint(updated!),
        version: syncVersion + 1,
        generation: generation + 1,
        checkedAt: new Date(),
      };
      await repository.save(result, tx);
      await audits.create(
        {
          id: randomUUID(),
          actorId: scope.actorId,
          action: 'invoice.accurate.edit',
          entityId: current.invoice.id,
          details: {
            recoveryBatchId,
            generation: generation + 1,
            oldTargetId: current.delivery.targetId,
          },
        },
        tx,
      );
      return { ...result, recoveryBatchId };
    } else {
      // The previous attempt is archived before authorizing one new queued attempt.
      await accurate.updateDelivery(
        current.invoice.id,
        { status: 'PENDING', attemptedAt: null, targetId: null, targetNumber: null },
        tx,
      );
      await invoices.updateById(
        { syncStatus: 'PENDING', error: null, updatedAt: new Date() },
        current.invoice.id,
        tx,
      );
      await enqueueWithTransaction(tx, current.invoice.id, scope.actorId);
    }
    const updated = await accurate.delivery(current.invoice.id, tx);
    const result = {
      invoiceId: current.invoice.id,
      status: action === 'relink' ? ('MATCHED' as const) : ('MISSING' as const),
      message:
        action === 'relink'
          ? 'Referensi faktur diperbarui. Buka penerimaan dan periksa kembali sisa tagihan.'
          : 'Pengiriman ulang sudah masuk antrean. Tunggu hasil pengiriman sebelum melanjutkan penerimaan.',
      target: prepared.observation.target,
      fingerprint: deliveryFingerprint(updated!),
      version: syncVersion + 1,
      generation: generation + 1,
      checkedAt: new Date(),
    };
    await repository.save(result, tx);
    await audits.create(
      {
        id: randomUUID(),
        actorId: scope.actorId,
        action: `invoice.accurate.${action}`,
        entityId: current.invoice.id,
        details: {
          generation: generation + 1,
          oldTargetId: current.delivery.targetId,
          targetId: result.target?.id ?? null,
          databaseId: current.delivery.databaseId,
        },
      },
      tx,
    );
    return result;
  });
}
