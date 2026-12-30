import { createHash, randomUUID } from 'node:crypto';
import * as repo from '../repositories/failed-deletion.repository.js';
import * as audits from '../repositories/audit-logs.repository.js';
import * as batches from '../repositories/import-batches.repository.js';
import * as rows from '../repositories/import-rows.repository.js';
import * as invoices from '../repositories/invoices.repository.js';
import { withTransaction } from '../repositories/unit-of-work.repository.js';
import type {
  InvoiceDeletion,
  ReceiptDeletion,
} from '../validations/failed-deletion.validation.js';
import { HttpError } from '../utils/http-error.js';
import { isSimulationReceipt } from '../utils/receipt-mode.js';
import { lockActorAccess } from './access.service.js';
import { receiptOverviewRows } from './receipts.service.js';

function preview(
  actorId: string,
  scope: unknown,
  targets: { number: string }[],
  confirmation?: string,
) {
  if (!targets.length)
    throw new HttpError(
      409,
      'Tidak ada data gagal yang dapat dihapus. Data yang pernah berhasil, dalam proses, atau memiliki riwayat pemulihan tetap disimpan.',
    );
  const token = createHash('sha256')
    .update(JSON.stringify([actorId, scope, targets]))
    .digest('hex');
  if (confirmation && token !== confirmation)
    throw new HttpError(409, 'Data berubah. Tutup dan periksa ulang sebelum menghapus.');
  return { token, numbers: targets.map((item) => item.number) };
}

export function deleteFailedInvoices(actorId: string, input: InvoiceDeletion) {
  return withTransaction(async (tx) => {
    await lockActorAccess(actorId, 'recap.imports', tx);
    const { batchId, rowId, version, confirmation } = input;
    const [batch] = await batches.lockById(batchId, tx);
    if (!batch || batch.status !== 'SUBMITTED' || batch.version !== version)
      throw new HttpError(409, 'Batch berubah atau belum disubmit. Muat ulang riwayat.');
    const members = await repo.batchMembers(batchId, tx, rowId);
    const targets = [];
    for (const row of members) {
      if (
        ['FAILED', 'NEEDS_REVIEW'].includes(row.status) &&
        !(await repo.protectedInvoice(row.id, tx))
      )
        targets.push(row);
    }
    const plan = preview(actorId, ['invoice', batchId, version, rowId], targets, confirmation);
    if (!confirmation) return plan;
    const affected = new Set<string>();
    for (const target of targets) {
      const links = await repo.eraseInvoice(target.id, tx);
      links.forEach((id) => affected.add(id));
      await audits.create(
        {
          id: randomUUID(),
          actorId,
          action: 'invoice.failed.delete',
          entityId: target.id,
          details: { ...target, batchId, links, sourceRetained: true },
        },
        tx,
      );
    }
    let empty = false;
    for (const id of affected) {
      const [current] = await batches.lockById(id, tx);
      const [remaining] = await rows.countActive(id, tx);
      const deleted = Number(remaining.count) === 0;
      if (id === batchId) empty = deleted;
      await batches.updateById(
        { version: current.version + 1, ...(deleted ? { status: 'DELETED' } : {}) },
        id,
        tx,
      );
    }
    return { deleted: targets.length, empty };
  });
}

export function deleteFailedReceipts(actorId: string, input: ReceiptDeletion) {
  return withTransaction(async (tx) => {
    await lockActorAccess(actorId, 'recap.receipts', tx);
    const { invoiceId, mode, batch, confirmation } = input;
    const batchId = await repo.sourceBatch(invoiceId, tx);
    if (batch && !batchId) throw new HttpError(409, 'Batch asal tidak ditemukan.');
    const ids =
      batch && batchId ? (await repo.batchMembers(batchId, tx)).map((row) => row.id) : [invoiceId];
    const records = new Map<string, Awaited<ReturnType<typeof repo.receiptStages>>>();
    for (const id of ids) {
      await invoices.lockById(id, tx);
      records.set(
        id,
        (await repo.receiptStages(id, tx)).filter(
          (stage) => isSimulationReceipt(stage) === (mode === 'simulation'),
        ),
      );
    }
    const overview = await receiptOverviewRows(tx);
    const targets = [];
    for (const [id, stages] of records) {
      const row = overview.find((r) => r.invoiceId === id && r.mode === mode);
      if (
        !row ||
        !['NEEDS_REVIEW', 'FAILED'].includes(row.status) ||
        stages.some((s) => ['QUEUED', 'SENDING'].includes(s.status))
      )
        continue;
      const failed = [];
      for (const stage of stages) {
        if (
          (['NEEDS_REVIEW', 'FAILED'].includes(stage.status) ||
            (stage.status === 'DRAFT' && (stage.error || stage.id === row.draft?.id))) &&
          !stage.targetId &&
          !(await repo.hasReceiptArchive(stage.id, tx))
        )
          failed.push({
            id: stage.id,
            version: stage.version,
            status: stage.status,
            number: stage.number,
            error: stage.error,
          });
      }
      if (failed.length || !stages.length)
        targets.push({ id, number: row.invoiceNumber, failed, error: row.error });
    }
    const plan = preview(
      actorId,
      ['receipt', mode, invoiceId, batchId, batch],
      targets,
      confirmation,
    );
    if (!confirmation) return { ...plan, batchId };
    for (const target of targets) {
      for (const stage of target.failed) await repo.eraseReceipt(stage.id, tx);
      await audits.create(
        {
          id: randomUUID(),
          actorId,
          action: 'receipt.failed.delete.' + mode,
          entityId: target.id,
          details: { ...target, batchId, sourceRetained: true },
        },
        tx,
      );
    }
    return { deleted: targets.length };
  });
}
