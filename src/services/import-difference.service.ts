import { randomUUID } from 'node:crypto';
import * as auditLogsRepository from '../repositories/audit-logs.repository.js';
import * as importRowsRepository from '../repositories/import-rows.repository.js';
import type { DbTransaction } from '../repositories/unit-of-work.repository.js';
import type { ImportCandidate } from '../types/import.types.js';
import { applyRedemptions, previousPackageItems } from '../utils/import-redemption.js';
import { reconcilePdf } from '../utils/import-difference.js';
import { HttpError } from '../utils/http-error.js';

type DraftRow = { id: string; batchId: string; candidate: ImportCandidate };

// Preview and submit derive the same values. Only explicit acceptance persists them.
export async function proposedInvoice(row: DraftRow, tx?: DbTransaction) {
  const source = row.candidate;
  const proposal = reconcilePdf(source);
  if (
    !proposal.difference ||
    source.packageBeforeRedeem ||
    !(source.packageName || source.packageParents?.length) ||
    !source.items.some((item) => item.redeemed)
  )
    return proposal;
  const history = await auditLogsRepository.findByActionAndEntity(
    'import.redemption.review',
    row.batchId,
    tx,
  );
  const previous = previousPackageItems(source.items, row.id, history);
  if (!previous) return proposal;
  const ids = source.items.filter((item) => item.redeemed).map((item) => item.id);
  const restored = applyRedemptions(source, ids, 'Pemulihan diskon paket', previous);
  const next = reconcilePdf({
    ...source,
    items: restored.candidate.items,
    discount: restored.candidate.discount,
    packageBeforeRedeem: restored.candidate.packageBeforeRedeem,
  });
  if (!next.difference || next.total === proposal.total) return proposal;
  next.difference.messages.unshift(
    'Diskon dan pajak per layanan akan dipulihkan sesuai riwayat sebelum Redeemed. Total draft lama Rp' +
      proposal.total.toLocaleString('id-ID') +
      ' berubah menjadi Rp' +
      next.total.toLocaleString('id-ID') +
      '.',
  );
  return next;
}

export async function prepareReviewedInvoice(
  row: DraftRow,
  version: number,
  actorId: string,
  acceptedDifferences: string[],
  tx: DbTransaction,
) {
  const c = await proposedInvoice(row, tx);
  if (c.difference) {
    if (!acceptedDifferences.includes(row.id))
      throw new HttpError(422, 'Konfirmasikan selisih invoice dengan PDF sebelum submit.');
    c.difference.acceptedAt = new Date().toISOString();
    c.difference.acceptedBy = actorId;
    const reviewedAtSubmit = !c.accountingReviewedAt;
    c.accountingReviewedAt ??= c.difference.acceptedAt;
    await importRowsRepository.updateById({ candidate: c }, row.id, tx);
    await auditLogsRepository.create(
      {
        id: randomUUID(),
        actorId,
        action: 'import.difference.accept',
        entityId: row.batchId,
        details: {
          rowId: row.id,
          reviewedAtSubmit,
          version,
          number: c.number,
          ...c.difference,
          corrected: {
            subtotal: c.subtotal,
            tax: c.tax,
            total: c.total,
            outstanding: c.outstanding,
          },
          totalPaid: c.totalPaid,
        },
      },
      tx,
    );
  }
  return c;
}
