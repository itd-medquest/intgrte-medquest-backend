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
    destination: review.destination ?? 'purchase',
    automatic: !!review.automatic,
    payableId: review.payableId,
    bankId: review.bankId,
    payee: review.payee,
    dueDate: review.dueDate,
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
    subtotal:
      review.destination === 'expense' || review.destination === 'payment'
        ? total
        : sumAmounts(
            lines.filter((line) => line.kind === 'item').map((line) => line.amount),
            currencyOf(voucher),
          ),
    tax:
      review.destination === 'expense' || review.destination === 'payment'
        ? 0
        : sumAmounts(
            lines.filter((line) => line.kind === 'expense').map((line) => line.amount),
            currencyOf(voucher),
          ),
    description: descriptions.map((row) => row.description).join('; '),
  };
}

export function purchasePayload(voucher: Voucher, review: SavedPurchaseReview) {
  const currency = currencyOf(voucher);
  const expense = review.destination === 'expense' || review.destination === 'payment';
  if (
    (!review.automatic && !review.formNumber) ||
    (!expense && !review.invoiceNumber) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(review.date)
  )
    throw new Error('Lengkapi No. Form, No. Faktur, dan tanggal invoice.');
  if (currency !== 'IDR' && !review.rate)
    throw new Error('Isi kurs transaksi untuk mata uang asing.');
  const lines = resolvedPurchaseLines(voucher, review);
  const date = review.date.split('-').reverse().join('/');
  const common = {
    ...(!review.automatic ? { number: review.formNumber } : {}),
    transDate: date,
    branchId: review.branchId,
    description: review.description,
    ...(review.rate ? { rate: String(review.rate) } : {}),
  };
  if (expense) {
    const data: Record<string, string> = { ...common };
    if (review.destination === 'payment') {
      if (!review.bank?.code || review.bank.accountType !== 'CASH_BANK' || !review.payee?.trim())
        throw new Error('Lengkapi akun kas/bank dan penerima pembayaran.');
      data.bankNo = review.bank.code;
      data.payee = review.payee.trim();
    } else if (!review.payable?.code || !review.dueDate)
      throw new Error('Lengkapi Hutang Beban dan jatuh tempo.');
    else {
      data.expensePayableNo = review.payable.code;
      data.dueDate = review.dueDate.split('-').reverse().join('/');
    }
    lines.forEach((line, index) => {
      const account = review.masters[line.rowId]?.code;
      if (!account || line.kind !== 'expense')
        throw new Error('Pilih akun untuk setiap rincian beban.');
      const key = `detailAccount[${index}]`;
      data[`${key}.accountNo`] = account;
      data[`${key}.amount`] = String(line.amount);
      data[`${key}.expenseName`] = line.description;
    });
    return data;
  }
  const payload: Record<string, string> = {
    ...common,
    numericField1: '1',
    dateField1: date,
    vendorNo: review.vendorNo,
    billNumber: review.invoiceNumber,
    shipDate: date,
    currencyCode: currency,
    paymentTermName: review.paymentTerm,
    taxable: 'false',
    inclusiveTax: 'false',
  };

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
  return payload;
}

export function makePurchaseDelivery(
  voucher: Voucher,
  actorId: string,
  role: 'checker' | 'director',
): PurchaseDelivery {
  const review = voucher.purchaseReview;
  if (!review) throw new Error('Checked by perlu melengkapi data Faktur Pembelian.');
  const id = crypto.randomUUID();
  const payload = purchasePayload(voucher, review);
  if (review.automatic) payload.description = `[PV-${id}] ${review.description}`;
  return {
    id,
    destination: review.destination,
    actorId,
    role,
    sourceVersion: voucher.version,
    databaseId: review.databaseId,
    branchId: review.branchId,
    currencyCode: currencyOf(voucher),
    payload,
    total: sumAmounts(
      resolvedPurchaseLines(voucher, review).map((line) => line.amount),
      currencyOf(voucher),
    ),
  };
}
