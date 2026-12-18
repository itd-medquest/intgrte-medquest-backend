import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { ImportCandidate, ImportLine } from '../types/import.types.js';
import { HttpError } from './http-error.js';
import { allocateTax } from './import-validation.js';
import { isFreeConsultation } from './redemption.js';

const markerError =
  'Penanda Redeemed tidak dapat dipasangkan secara pasti ke item. Periksa dokumen sumber.';
const incompleteLine = 'Ada baris item PDF yang belum terbaca lengkap.';

// Old package saves redistributed the parent discount across all services.
// Use only an exact match for the latest save. Preview never writes the snapshot.
const historicalLine = z.object({
  id: z.string(),
  unitPrice: z.number(),
  quantity: z.number(),
  discount: z.number().int().nonnegative(),
  tax: z.number().int().nonnegative(),
  redeemed: z.boolean().optional(),
  discountPercent: z.number().optional(),
  discountRoundingAdjustment: z.number().optional(),
  taxPercent: z.number().optional(),
  taxRoundingAdjustment: z.number().optional(),
});
export function previousPackageItems(
  items: ImportLine[],
  rowId: string,
  logs: { details: unknown }[],
) {
  for (const { details } of logs) {
    const entry = z
      .object({ rowId: z.string(), before: z.array(historicalLine), after: z.unknown() })
      .safeParse(details);
    if (!entry.success || entry.data.rowId !== rowId) continue;
    const { before, after } = entry.data;
    if (
      !isDeepStrictEqual(after, items) ||
      before.length !== items.length ||
      before.some(
        (line, i) =>
          line.id !== items[i].id ||
          line.unitPrice !== items[i].unitPrice ||
          line.quantity !== items[i].quantity ||
          line.redeemed,
      )
    )
      return;
    return items.map((item, i) => ({
      ...item,
      ...before[i],
      redeemed: undefined,
      redemptionNote: undefined,
    }));
  }
}

export function applyRedemptions(
  source: ImportCandidate,
  itemIds: string[],
  reason: string,
  previous?: ImportLine[],
) {
  const gross = source.sourceSubtotalBeforeDiscount;
  if (source.sourceFormat !== 'PDF')
    throw new HttpError(422, 'Pemeriksaan Redeemed hanya untuk PDF.');
  const selected = new Set(itemIds);
  const { items } = source;
  if (
    selected.size !== itemIds.length ||
    items.filter((item) => selected.has(item.id)).length !== selected.size ||
    new Set(items.map((item) => item.id)).size !== items.length
  )
    throw new HttpError(422, 'Pilihan item tidak valid. Muat ulang invoice.');
  const changed = items.some((item) => selected.has(item.id) !== !!item.redeemed);
  const amounts = items.map((item) => item.quantity * item.unitPrice);
  if (amounts.some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new HttpError(422, 'Harga atau kuantitas item tidak valid.');
  const weights = items.map((item, index) => {
    if (!selected.has(item.id)) return amounts[index];
    if (isFreeConsultation(item) || !['service', 'product'].includes(item.kind))
      throw new HttpError(422, 'Hanya layanan atau produk yang dapat ditandai Redeemed.');
    return 0;
  });
  const chargeableGross = weights.reduce((sum, n) => sum + n, 0);
  // Edited item discounts can already include the missing benefit. Use the immutable PDF totals.
  const originalDiscount = gross === undefined ? source.discount : gross - source.subtotal;
  const discount = Math.min(chargeableGross, Math.max(0, originalDiscount));
  const discounts = allocateTax(weights, discount);
  const taxes = allocateTax(
    weights.map((value, i) => value - discounts[i]),
    source.tax,
  );
  const isPackage = !!source.packageName || !!source.packageParents?.length;
  const beforeRedeem: ImportLine[] = [];
  const updated = isPackage
    ? items.map((item, i) => {
        const saved = source.packageBeforeRedeem?.find(
          (line) =>
            line.id === item.id &&
            line.unitPrice === item.unitPrice &&
            line.quantity === item.quantity,
        );
        const original = previous?.[i] ?? (item.redeemed && saved ? saved : item);
        if (!selected.has(item.id))
          return { ...original, redeemed: undefined, redemptionNote: undefined };
        beforeRedeem.push(original);
        return {
          ...item,
          redeemed: true,
          redemptionNote: item.redemptionNote || 'Manual: ' + reason,
          discount: 0,
          tax: 0,
          discountPercent: undefined,
          taxPercent: undefined,
          discountRoundingAdjustment: undefined,
          taxRoundingAdjustment: undefined,
        };
      })
    : !changed
      ? items
      : items.map((item, i) => {
          const redeemed = selected.has(item.id);
          if (
            redeemed === !!item.redeemed &&
            item.discount === discounts[i] &&
            item.tax === taxes[i] &&
            (!redeemed || item.redemptionNote)
          )
            return item;
          return {
            ...item,
            redeemed: redeemed || undefined,
            redemptionNote: redeemed
              ? (item.redeemed && item.redemptionNote) || 'Manual: ' + reason
              : undefined,
            discount: discounts[i],
            tax: taxes[i],
            discountPercent: undefined,
            discountRoundingAdjustment: undefined,
            taxPercent: undefined,
            taxRoundingAdjustment: undefined,
          };
        });
  const resolved: string[] =
    selected.size && source.errors.includes(markerError)
      ? source.errors.filter((error) => error === markerError || error === incompleteLine)
      : [];
  const candidate: ImportCandidate = {
    ...source,
    items: updated,
    ...(isPackage ? { packageBeforeRedeem: beforeRedeem } : {}),
    discount: updated.reduce((sum, item) => sum + item.discount, 0),
    errors: source.errors.filter((error) => !resolved.includes(error)),
    accountingReviewedAt: undefined,
    reviewException: undefined,
  };
  return { candidate, resolved };
}
