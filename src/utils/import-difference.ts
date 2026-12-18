import type { ImportCandidate } from '../types/import.types.js';
import { redemptionAmount } from './redemption.js';

const sourceFindings = new Set([
  'Penanda Redeemed tidak dapat dipasangkan secara pasti ke item. Periksa dokumen sumber.',
  'Ada baris item PDF yang belum terbaca lengkap.',
  'Jumlah harga item PDF tidak sama dengan subtotal sebelum diskon sumber.',
]);

// Derive the same proposal for preview and locked submission. Draft totals stay immutable.
export function reconcilePdf(source: ImportCandidate): ImportCandidate {
  if (source.sourceFormat !== 'PDF' || !source.items.length || source.difference) return source;
  // The package price and the gross value of its benefits can differ even when the
  // invoice balances. Compare the billed subtotal and tax after the breakdown.
  const isPackage = !!source.packageName || !!source.packageParents?.length;
  if (source.packageParents?.some((parent) => source.items.some((item) => item.id === parent.id)))
    return source;
  const gross = source.items.reduce((n, i) => n + i.quantity * i.unitPrice, 0);
  const discount = source.items.reduce((n, i) => n + i.discount, 0);
  const tax = source.items.reduce((n, i) => n + i.tax, 0);
  const subtotal = gross - discount;
  const redeemed = redemptionAmount(source.items);
  const total = subtotal - redeemed + tax;
  const outstanding = Math.max(0, total - source.totalPaid);
  const excess = Math.max(0, source.totalPaid - total);
  const messages = source.errors.filter((e) => sourceFindings.has(e));
  const rp = (n: number) => 'Rp' + n.toLocaleString('id-ID');
  function compare(label: string, before: number, after: number) {
    if (before !== after)
      messages.push(label + ' dari ' + rp(before) + ' menjadi ' + rp(after) + '.');
  }
  if (!isPackage && source.sourceSubtotalBeforeDiscount !== undefined) {
    compare('Harga awal', source.sourceSubtotalBeforeDiscount, gross);
    compare('Diskon', source.sourceSubtotalBeforeDiscount - source.subtotal, discount);
  }
  compare('Subtotal setelah diskon', source.subtotal, subtotal);
  compare('Redeemed', source.subtotal + source.tax - source.total, redeemed);
  compare('Pajak', source.tax, tax);
  compare('Total faktur', source.total, total);
  compare('Sisa tagihan', source.outstanding, outstanding);
  if (excess)
    messages.push(
      'Pembayaran sumber melebihi tagihan sebesar ' +
        rp(excess) +
        '. Periksa penerimaan secara terpisah.',
    );
  if (!messages.length) return source;
  return {
    ...source,
    discount,
    subtotal,
    tax,
    total,
    outstanding,
    errors: source.errors.filter((e) => !sourceFindings.has(e)),
    difference: {
      messages,
      excess,
      source: {
        subtotal: source.subtotal,
        tax: source.tax,
        total: source.total,
        outstanding: source.outstanding,
      },
    },
  };
}
