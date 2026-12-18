import * as receipts from '../repositories/receipts.repository.js';
import { lockActorAccess } from './access.service.js';
import type { MenuPermission } from '../config/access.js';
import * as audits from '../repositories/audit-logs.repository.js';
import type { DbExecutor } from '../repositories/unit-of-work.repository.js';
import type { accurateReceipts } from '../db/schema/receipts.schema.js';
import { HttpError } from '../utils/http-error.js';
import { receiptSourceGroups } from '../utils/receipt-amounts.js';
import { pendingReceiptNumber, sourceReceiptNumber } from '../utils/receipt-number.js';
import type { ReceiptSourceGroup } from '../types/receipt.types.js';
import { paymentKey } from './receipt-settlement.service.js';
import { receiptStageNumber } from '../utils/receipt-settlement.js';
import { isSimulationReceipt } from '../utils/receipt-mode.js';
export type Receipt = typeof accurateReceipts.$inferSelect;
export type Source = Awaited<ReturnType<typeof receipts.sources>>[number];
export const publicDraft = ({
  payload: _payload,
  verification: _verification,
  ...row
}: Receipt) => ({
  ...row,
  mode: isSimulationReceipt(row) ? ('simulation' as const) : ('live' as const),
  number: row.number === pendingReceiptNumber(row.id) ? '' : row.number,
});
export async function lockActor(
  id: string,
  permission: MenuPermission | readonly MenuPermission[],
  context: DbExecutor,
) {
  await lockActorAccess(id, permission, context);
}
export function sourceGroups(source: Source) {
  if (source.sourceVersion !== source.deliveredVersion)
    throw new HttpError(
      409,
      'Versi invoice berbeda dari faktur terverifikasi. Periksa faktur terlebih dahulu.',
    );
  try {
    return receiptSourceGroups(source.payments);
  } catch (cause) {
    throw new HttpError(
      422,
      cause instanceof Error ? cause.message : 'Pembayaran sumber tidak valid.',
    );
  }
}
export async function draftSource(row: Receipt, context?: DbExecutor) {
  const source = (await receipts.sources(context)).find(
    (value) => value.invoiceId === row.invoiceId,
  );
  const group = source && sourceGroups(source).find((value) => value.key === paymentKey(row));
  if (
    !source ||
    !group ||
    group.fingerprint !== row.sourceFingerprint ||
    source.databaseId !== row.databaseId ||
    source.targetBranchId !== row.targetBranchId
  )
    throw new HttpError(
      409,
      'Pembayaran sumber atau tujuan berubah. Draft ditahan untuk pemeriksaan.',
    );
  return { source, group };
}
export function singleReceiptGroups(source: Source) {
  return sourceGroups(source);
}
export async function receiptNumber(
  source: Source,
  group: ReceiptSourceGroup,
  context?: DbExecutor,
) {
  const candidates = await receipts.sourceCandidates(source.invoiceId, context);
  try {
    return sourceReceiptNumber(
      group.payments,
      candidates.map((row) => row.candidate).filter((row) => row.sourceId === source.sourceId),
    );
  } catch (cause) {
    throw new HttpError(422, cause instanceof Error ? cause.message : 'Nomor receipt tidak valid.');
  }
}

export async function manualReceiptNumber(row: Receipt, context?: DbExecutor) {
  if (row.number === pendingReceiptNumber(row.id)) return null;
  const records = await audits.findByActionAndEntity('receipt.number.manual', row.id, context);
  return records.some(
    ({ details }) =>
      typeof details === 'object' &&
      details !== null &&
      'number' in details &&
      details.number === row.number &&
      'sourceFingerprint' in details &&
      details.sourceFingerprint === row.sourceFingerprint,
  )
    ? row.number
    : null;
}

/** A missing source receipt can be supplied once and shared by all stages of this invoice. */
export async function receiptBaseNumber(
  source: Source,
  group: ReceiptSourceGroup,
  context?: DbExecutor,
) {
  const fromSource = await receiptNumber(source, group, context);
  if (fromSource) return fromSource;
  const records = (await receipts.forInvoice(source.invoiceId, context)).filter(
    (row) => isSimulationReceipt(row) === (source.mode === 'simulation'),
  );
  const bases = new Set(
    records.map((row) => row.baseNumber).filter((value): value is string => !!value),
  );
  if (bases.size > 1)
    throw new HttpError(409, 'Nomor dasar penerimaan tidak konsisten. Periksa riwayat.');
  if (bases.size) return [...bases][0];
  for (const row of records) {
    if (row.receiptSequence === 0) {
      const manual = await manualReceiptNumber(row, context);
      if (manual) return manual;
    }
  }
  return null;
}
export async function expectedReceiptNumber(
  row: Receipt,
  source: Source,
  group: ReceiptSourceGroup,
  context?: DbExecutor,
) {
  const base = await receiptBaseNumber(source, group, context);
  try {
    return base ? receiptStageNumber(base, row.receiptSequence) : null;
  } catch (cause) {
    throw new HttpError(
      422,
      cause instanceof Error ? cause.message : 'Nomor penerimaan tidak valid.',
    );
  }
}
