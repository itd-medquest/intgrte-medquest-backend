import { currencyOf, sumAmounts } from './pv-currency.js';
import type { InvoiceLine, PVState, Voucher } from '../types/pv-workflow.types.js';

export function voucherInvoices(voucher: Voucher): InvoiceLine[] {
  return (
    voucher.invoices ?? [
      {
        id: `${voucher.id}-invoice`,
        currency: currencyOf(voucher),
        vendor: voucher.vendor,
        invoiceNumber: voucher.invoiceNumber,
        date: voucher.date,
        dueDate: voucher.dueDate,
        description: voucher.description,
        subtotal: voucher.subtotal,
        tax: voucher.tax,
        fileName: voucher.fileName,
        sourceKind: voucher.sourceKind,
      },
    ]
  );
}
export const invoiceAmount = (line: InvoiceLine) =>
  sumAmounts([line.subtotal, line.tax], currencyOf(line));
export function invoiceTotals(lines: InvoiceLine[]) {
  const subtotal = sumAmounts(
    lines.map((line) => line.subtotal),
    lines[0] ? currencyOf(lines[0]) : 'IDR',
  );
  const tax = sumAmounts(
    lines.map((line) => line.tax),
    lines[0] ? currencyOf(lines[0]) : 'IDR',
  );
  return {
    subtotal,
    tax,
    total: sumAmounts([subtotal, tax], lines[0] ? currencyOf(lines[0]) : 'IDR'),
  };
}
