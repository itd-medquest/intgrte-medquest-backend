import { createHash, randomUUID } from 'node:crypto';
import * as repository from '../repositories/simulation-deletion.repository.js';
import * as audits from '../repositories/audit-logs.repository.js';
import * as invoices from '../repositories/invoices.repository.js';
import * as branches from '../repositories/branches.repository.js';
import * as batches from '../repositories/import-batches.repository.js';
import * as rows from '../repositories/import-rows.repository.js';
import { withTransaction, type DbExecutor } from '../repositories/unit-of-work.repository.js';
import { lockActor } from './receipt-context.service.js';
import { isSimulationReceipt } from '../utils/receipt-mode.js';
import { HttpError } from '../utils/http-error.js';

export async function deleteImportSimulation(
  batchId: string,
  rowId: string,
  version: number,
  token: string,
  actorId: string,
) {
  const row = await rows.findInBatch(rowId, batchId);
  if (!row?.invoiceId) throw new HttpError(404, 'Faktur simulasi tidak ditemukan.');
  return deleteSimulation({
    invoiceId: row.invoiceId,
    token,
    actorId,
    importRow: { batchId, rowId, version },
  });
}

export async function simulationDeletionState(invoiceId: string, context?: DbExecutor) {
  const state = await repository.snapshot(invoiceId, context);
  const { invoice, deliveries, archives, checks, targets, receipts, activeJobs } = state;
  const provenSimulation = !!invoice && (targets.length > 0 || receipts.some(isSimulationReceipt));
  const allowed =
    provenSimulation &&
    !deliveries.length &&
    !archives.length &&
    !checks.length &&
    targets.every(
      ({ sync, simulated }) =>
        simulated?.reference === invoice?.sourceId && simulated.version === sync.version,
    ) &&
    receipts.every(isSimulationReceipt) &&
    !activeJobs.length &&
    invoice?.syncStatus !== 'PROCESSING' &&
    !receipts.some((row) => ['QUEUED', 'SENDING'].includes(row.status));
  const token = allowed
    ? createHash('sha256')
        .update(
          JSON.stringify({
            invoice: [invoice?.id, invoice?.version, invoice?.syncStatus],
            targets: targets.map(({ sync }) => [sync.id, sync.targetId, sync.version]).sort(),
            receipts: receipts.map((row) => [row.id, row.version, row.status]).sort(),
          }),
        )
        .digest('hex')
    : null;
  return { allowed, token };
}

export async function deleteSimulation(input: {
  invoiceId: string;
  token: string;
  actorId: string;
  importRow?: { batchId: string; rowId: string; version: number };
}) {
  return withTransaction(async (tx) => {
    await lockActor(input.actorId, input.importRow ? 'recap.imports' : 'recap.receipts', tx);
    const batch = input.importRow
      ? (await batches.lockById(input.importRow.batchId, tx))[0]
      : undefined;
    if (
      input.importRow &&
      (!batch || batch.status !== 'SUBMITTED' || batch.version !== input.importRow.version)
    )
      throw new HttpError(409, 'Batch berubah. Muat ulang sebelum menghapus simulasi.');
    const initial = await invoices.findById(input.invoiceId, tx);
    if (!initial) throw new HttpError(404, 'Simulasi tidak ditemukan.');
    await branches.lockById(initial.branchId, tx);
    await invoices.lockById(input.invoiceId, tx);
    const state = await simulationDeletionState(input.invoiceId, tx);
    if (!state.allowed)
      throw new HttpError(
        409,
        'Hanya simulasi tanpa transaksi aktual dan tanpa proses berjalan yang dapat dihapus.',
      );
    if (state.token !== input.token)
      throw new HttpError(409, 'Data simulasi berubah. Muat ulang sebelum menghapus.');
    if (input.importRow && batch) {
      const row = await rows.findInBatch(input.importRow.rowId, batch.id, tx);
      if (!row || row.invoiceId !== input.invoiceId || row.status === 'DELETED')
        throw new HttpError(409, 'Faktur simulasi tidak lagi tersedia pada batch ini.');
      await rows.updateById({ status: 'DELETED' }, row.id, tx);
      const [remaining] = await rows.countActive(batch.id, tx);
      await batches.updateById(
        {
          version: batch.version + 1,
          ...(Number(remaining.count) === 0 ? { status: 'DELETED' } : {}),
        },
        batch.id,
        tx,
      );
      await audits.create(
        {
          id: randomUUID(),
          actorId: input.actorId,
          action: 'invoice.simulation.delete',
          entityId: input.invoiceId,
          details: { batchId: batch.id, rowId: row.id, sourceRetained: true },
        },
        tx,
      );
    }
    // An unreviewed receipt is projected from its invoice. Archive the whole simulation
    // workflow so removing a draft cannot make it reappear on the next refresh.
    if (
      !(await audits.findByActionAndEntity('receipt.simulation.delete', input.invoiceId, tx)).length
    )
      await audits.create(
        {
          id: randomUUID(),
          actorId: input.actorId,
          action: 'receipt.simulation.delete',
          entityId: input.invoiceId,
          details: { sourceRetained: true, token: input.token },
        },
        tx,
      );
    return { ok: true };
  });
}
