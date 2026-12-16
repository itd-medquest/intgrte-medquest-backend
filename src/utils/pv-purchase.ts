import type {
  PurchaseDelivery,
  PurchaseReview,
  SavedPurchaseReview,
} from '../types/pv-purchase.types.js';
import type { Voucher } from '../types/pv-workflow.types.js';
import { roundAmount, currencyOf, sumAmounts, validAmount } from './pv-currency.js';
import { descriptionTotal, seedDescriptionRows } from './pv-description-rows.js';
import { voucherInvoices } from './pv-format.js';

export function purchaseRows(voucher: Voucher) {
  const rows = voucher.descriptionRows ?? seedDescriptionRows(voucherInvoices(voucher));
  return [...rows.recorded, ...rows.paid].filter((row) => row.amount !== null && row.amount !== 0);
}

export function resolvedPurchaseLines(voucher: Voucher, review: PurchaseReview) {
  const rows = purchaseRows(voucher);
  if (
    !review.lines.length ||
    review.lines.length > 200 ||
    new Set(review.lines.map((line) => line.rowId)).size !== review.lines.length
  )
    throw new Error('Gunakan identitas unik untuk setiap baris Faktur Pembelian.');
  return review.lines.map((line) => {
    const source = rows.find((row) => row.id === line.rowId);
    const description = (line.description ?? source?.description ?? '').trim();
    const amount = line.amount ?? source?.amount;
    if (
      !description ||
      amount === null ||
      amount === undefined ||
      !validAmount(amount, currencyOf(voucher))
    )
      throw new Error('Lengkapi deskripsi dan nominal setiap baris Faktur Pembelian.');
    if (
      line.kind === 'item' &&
      (!line.quantity ||
        roundAmount(line.quantity * line.unitPrice - line.discount, currencyOf(voucher)) !== amount)
    )
      throw new Error(
        `Kuantitas, harga, dan diskon harus menghasilkan nominal baris: ${description}`,
      );
    return { ...line, description, amount };
  });
}

export function purchaseReviewKey(voucher: Voucher, review: PurchaseReview) {
  return JSON.stringify({
    formNumber: review.formNumber.trim(),
    invoiceNumber: review.invoiceNumber.trim(),
    date: review.date,
    vendorId: review.vendorId,
    paymentTerm: review.paymentTerm.trim(),
    description: review.description.trim(),
    rate: review.rate ?? null,
    lines: resolvedPurchaseLines(voucher, review).map((line) => ({
      rowId: line.rowId,
      kind: line.kind,
      masterId: line.masterId,
      description: line.description,
      amount: line.amount,
      quantity: line.kind === 'item' ? line.quantity : 0,
      unitPrice: line.kind === 'item' ? line.unitPrice : 0,
      unitName: line.kind === 'item' ? line.unitName : '',
      discount: line.kind === 'item' ? line.discount : 0,
    })),
  });
}

export function purchaseVoucher(voucher: Voucher, review: PurchaseReview): Voucher {
  const lines = resolvedPurchaseLines(voucher, review);
  const original = voucher.descriptionRows ?? seedDescriptionRows(voucherInvoices(voucher));
  const paidIds = new Set(original.paid.map((row) => row.id));
  const descriptions = lines.map((line) => ({
    id: line.rowId,
    description: line.description,
    amount: line.amount,
    sourceInvoiceId: [...original.recorded, ...original.paid].find((row) => row.id === line.rowId)
      ?.sourceInvoiceId,
  }));
  const descriptionRows = {
    recorded: descriptions.filter((row) => !paidIds.has(row.id)),
    paid: descriptions.filter((row) => paidIds.has(row.id)),
  };
  const total = descriptionTotal(descriptionRows, true, currencyOf(voucher));
  return {
    ...voucher,
    descriptionRows,
    total,
    subtotal: sumAmounts(
      lines.filter((line) => line.kind === 'item').map((line) => line.amount),
      currencyOf(voucher),
    ),
    tax: sumAmounts(
      lines.filter((line) => line.kind === 'expense').map((line) => line.amount),
      currencyOf(voucher),
    ),
    description: descriptions.map((row) => row.description).join('; '),
  };
}

export function purchasePayload(voucher: Voucher, review: SavedPurchaseReview) {
  const currency = currencyOf(voucher);
  if (!review.formNumber || !review.invoiceNumber || !/^\d{4}-\d{2}-\d{2}$/.test(review.date))
    throw new Error('Lengkapi No. Form, No. Faktur, dan tanggal invoice.');
  if (currency !== 'IDR' && !review.rate)
    throw new Error('Isi kurs transaksi untuk mata uang asing.');
  const lines = resolvedPurchaseLines(voucher, review);
  const payload: Record<string, string> = {
    vendorNo: review.vendorNo,
    billNumber: review.invoiceNumber,
    number: review.formNumber,
    transDate: review.date.split('-').reverse().join('/'),
    branchId: review.branchId,
    shipDate: review.date.split('-').reverse().join('/'),
    currencyCode: currency,
    description: review.description,
    paymentTermName: review.paymentTerm,
    taxable: 'false',
    inclusiveTax: 'false',
  };
  if (review.rate) payload.rate = String(review.rate);
  let itemIndex = 0,
    expenseIndex = 0;
  for (const line of lines) {
    const master = review.masters[line.rowId];
    if (!master?.code) throw new Error('Pilih master Accurate untuk setiap baris PV.');
    if (line.kind === 'item') {
      if ((!line.unitName && master.itemType !== 'SERVICE') || !line.quantity)
        throw new Error(`Lengkapi kuantitas dan satuan pada baris: ${line.description}`);
      const key = `detailItem[${itemIndex++}]`;
      Object.assign(payload, {
        [`${key}.itemNo`]: master.code,
        [`${key}.detailName`]: line.description,
        [`${key}.quantity`]: String(line.quantity),
        [`${key}.unitPrice`]: String(line.unitPrice),
        [`${key}.itemCashDiscount`]: String(line.discount),
        [`${key}.useTax1`]: 'false',
        [`${key}.useTax2`]: 'false',
        [`${key}.useTax3`]: 'false',
      });
      if (line.unitName) payload[`${key}.itemUnitName`] = line.unitName;
    } else {
      const key = `detailExpense[${expenseIndex++}]`;
      Object.assign(payload, {
        [`${key}.accountNo`]: master.code,
        [`${key}.expenseAmount`]: String(line.amount),
        [`${key}.expenseNotes`]: line.description,
        [`${key}.allocateToItemCost`]: 'false',
      });
    }
  }
  if (!itemIndex) throw new Error('Tambahkan minimal satu barang/jasa Accurate.');
  if (
    sumAmounts(
      lines.map((line) => line.amount),
      currency,
    ) !== voucher.total
  )
    throw new Error('Total Faktur Pembelian harus sama dengan total PV yang disetujui.');
  return payload;
}

export function makePurchaseDelivery(
  voucher: Voucher,
  actorId: string,
  role: 'checker' | 'director',
): PurchaseDelivery {
  const review = voucher.purchaseReview;
  if (!review) throw new Error('Checked by perlu melengkapi data Faktur Pembelian.');
  return {
    id: crypto.randomUUID(),
    actorId,
    role,
    sourceVersion: voucher.version,
    databaseId: review.databaseId,
    branchId: review.branchId,
    currencyCode: currencyOf(voucher),
    payload: purchasePayload(voucher, review),
    total: voucher.total,
  };
}
