import { validAmount, sumAmounts, type Currency } from './pv-currency.js';
import type { DescriptionRows, InvoiceLine } from '../types/pv-workflow.types.js';

export function seedDescriptionRows(invoices: InvoiceLine[]): DescriptionRows {
  return {
    recorded: invoices.flatMap((invoice) =>
      (invoice.items?.length
        ? invoice.items
        : [{ description: invoice.description, amount: invoice.subtotal + invoice.tax }]
      ).map((item, index) => ({
        id: `ocr-${invoice.id}-${index}`,
        sourceInvoiceId: invoice.id,
        description: item.description,
        amount: item.amount,
      })),
    ),
    paid: [],
  };
}
export function descriptionTotal(
  rows: DescriptionRows,
  submit: boolean,
  currency: Currency = 'IDR',
): number {
  const lines = [...rows.recorded, ...rows.paid];
  if (new Set(lines.map((line) => line.id)).size !== lines.length)
    throw new Error('Identitas baris deskripsi ganda. Muat ulang formulir.');
  for (const line of lines) {
    if (line.amount !== null && !validAmount(line.amount, currency))
      throw new Error(
        'Periksa nominal baris PV. IDR menggunakan rupiah bulat; USD, EUR, dan GBP maksimal dua desimal.',
      );
    if (submit && (line.amount ?? 0) !== 0 && !line.description.trim())
      throw new Error('Lengkapi deskripsi pada baris PV yang memiliki nominal.');
  }
  const total = sumAmounts(
    lines.map((line) => line.amount ?? 0),
    currency,
  );
  if (!validAmount(total, currency) || (submit && total <= 0))
    throw new Error('Periksa total nominal pengajuan PV.');
  return total;
}
