import type { VendorInvoice } from '../../types/payment-voucher.types.js';
import type { PdfPage } from './pdf.js';

export type VendorPage = PdfPage & {
  alternatives?: Pick<PdfPage, 'tokens' | 'confidence'>[];
  reviewWarnings?: string[];
};

// Compare complete readings, never assemble an invoice from unrelated passes.
// Confidence can be high for a very short fragment, so limit its influence.
type Reading = { invoice: VendorInvoice; hasAmount: boolean; balanced: boolean };
function score({ invoice, hasAmount, balanced }: Reading) {
  const amount = invoice.subtotal + invoice.tax;
  const hasTotal = hasAmount && amount > 0;
  const reconciled =
    hasTotal &&
    (invoice.items?.length ?? 0) > 1 &&
    Math.abs((invoice.items ?? []).reduce((sum, item) => sum + item.amount, 0) - amount) < 0.005;
  return (
    (invoice.reading.confidence ?? 0) / 10 +
    (invoice.invoiceNumber ? 12 : 0) +
    (hasTotal ? 14 : 0) +
    (invoice.vendor ? 6 : 0) +
    (invoice.date ? 7 : 0) +
    (invoice.dueDate ? 3 : 0) +
    (invoice.description ? 4 : 0) +
    (balanced ? 8 : 0) +
    (reconciled ? 5 : 0)
  );
}

export function bestVendorPage(page: VendorPage, parse: (pages: PdfPage[]) => Reading): VendorPage {
  if (page.extraction !== 'ocr' || !page.alternatives?.length) return page;
  const { alternatives, ...original } = page;
  const readings = [
    original,
    ...alternatives.map((candidate) => ({
      ...candidate,
      width: page.width,
      extraction: 'ocr' as const,
    })),
  ].map((candidate) => {
    const reading = parse([candidate]);
    return { candidate, ...reading, score: score(reading) };
  });
  const first = readings[0];
  let best = first;
  for (const reading of readings.slice(1)) {
    // Prefer the first pass when only a small confidence difference separates readings.
    if (reading.score <= first.score + 1 || reading.score <= best.score) continue;
    if (first.invoice.invoiceNumber && !reading.invoice.invoiceNumber) continue;
    if (best.hasAmount && !reading.hasAmount) continue;
    best = reading;
  }
  const conflicts: string[] = [];
  const compare = (label: string, get: (invoice: VendorInvoice) => string) => {
    const values = new Set(readings.map((r) => get(r.invoice)).filter(Boolean));
    if (values.size > 1) conflicts.push(label);
  };
  compare('vendor', (i) => i.vendor.toUpperCase());
  compare('nomor invoice', (i) => i.invoiceNumber.toUpperCase());
  compare('tanggal invoice', (i) => i.date);
  compare('jatuh tempo', (i) => i.dueDate);
  compare('nominal', (i) =>
    i.subtotal + i.tax > 0 ? [i.currency, i.subtotal, i.tax].join('/') : '',
  );
  compare('rekening', (i) =>
    i.paymentAccounts?.length
      ? i.paymentAccounts
          .map((account) => account.accountNumber)
          .sort()
          .join('/')
      : i.paidTo.accountNumber,
  );
  const reviewWarnings = conflicts.length
    ? [
        `Hasil pembacaan berbeda untuk ${conflicts.join(', ')}. Periksa kembali pada dokumen sumber.`,
      ]
    : [];
  return { ...best.candidate, reviewWarnings };
}
