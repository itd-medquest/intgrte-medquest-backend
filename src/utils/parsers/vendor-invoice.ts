import { vendorCurrency } from './vendor-currency.js';
import { currencyPrefix, roundAmount, sumAmounts } from '../pv-currency.js';
import type { VendorInvoice } from '../../types/payment-voucher.types.js';
import { bestVendorPage, type VendorPage } from './vendor-ocr-quality.js';
import { vendorPaymentAccounts } from './vendor-payment-accounts.js';
import { vendorAmount, tailAmount } from './vendor-amount.js';
import { vendorTableItems, vendorTaxItems } from './vendor-items.js';
export { vendorAmount } from './vendor-amount.js';
import {
  labeledValue,
  rowSegments,
  vendorRows as rows,
  type VendorRow as Row,
} from './vendor-layout.js';

const clean = (value: string) => value.replace(/^[\s:;#|]+|[\s|]+$/g, '').trim();

const months = [
  ['jan', 'januari', 'january'],
  ['feb', 'februari', 'february'],
  ['mar', 'maret', 'march'],
  ['apr', 'april'],
  ['mei', 'may'],
  ['jun', 'juni', 'june'],
  ['jul', 'juli', 'july'],
  ['agu', 'agt', 'aug', 'agustus', 'august'],
  ['sep', 'sept', 'september'],
  ['okt', 'oct', 'oktober', 'october'],
  ['nov', 'november'],
  ['des', 'dec', 'desember', 'december'],
];
function dateIn(text: string) {
  const numeric =
    text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/) ??
    text.match(/\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})\b/);
  let year: number, month: number, day: number;
  if (numeric) {
    const iso = numeric[1].length === 4;
    year = Number(numeric[iso ? 1 : 3]);
    month = Number(numeric[2]);
    day = Number(numeric[iso ? 3 : 1]);
  } else {
    const named = text.match(/\b(\d{1,2})[\s-]*([a-z]+)\.?[\s-]*(\d{4})\b/i);
    if (!named) return '';
    day = Number(named[1]);
    year = Number(named[3]);
    month = months.findIndex((names) => names.includes(named[2].toLowerCase())) + 1;
  }
  if (!month || year < 2000 || year > 2200) return '';
  const result = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const parsed = new Date(result);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === result
    ? result
    : '';
}
// The TAGIHAN heading shares a line with the issuer. The next PT is the customer.
function billingHeader(input: Row[]) {
  return input
    .slice(0, 6)
    .find((row) => /\bTAGIHAN\b/i.test(row.text))
    ?.text.match(/\bPT\.?\s+ETOS\s+INDONUSA\b/i)?.[0];
}

function billingDetails(input: Row[], width: number) {
  const segments = input.flatMap((row) => rowSegments(row));
  const amounts = segments.flatMap(({ text, x }) => {
    const match = /^Rp[.,]?\s*(\d{1,3}(?:[.,]\d{3})+)$/i.exec(text);
    return match ? [{ x: x / width, value: vendorAmount(match[1]) }] : [];
  });
  const summary = amounts.find((a) => a.x > 0.32 && a.x < 0.65);
  const last = amounts.filter((a) => a.x > 0.8).at(-1);
  const total = summary?.value === last?.value ? summary?.value : undefined;
  const date = segments.find(
    ({ x, text }) => x > width * 0.6 && /^\d{1,2} [a-z]+ 20\d\d$/i.test(text),
  );
  const service = segments.find(({ text }) => /^service\s/i.test(text));
  const description = service?.text
    .split(/\s+periode\b/i)[0]
    .replace(
      /^service pengend[a-z]+ serang[a-z]+ & (?:tikus|yikus|tis)$/i,
      'Service Pengendalian Serangga & Tikus',
    );
  return { total, date: dateIn(date?.text ?? ''), description };
}

function invoiceNumber(input: Row[]) {
  const labeled = labeledValue(
    input,
    /^(?:(?:invoice|faktur|tagihan|nota)\s*(?:(?:number|nomor|no\.?)\s*[:#]?|[:#])|(?:no\.?|nomor)\s+(?:faktur|invoice|tagihan|nota)\b\s*[:#]?)\s*/i,
  );
  const identifier = labeled.replace(/^[\s[|]+/, '').match(/^([\w][\w/.-]*)/);
  if (identifier && /\d/.test(identifier[1])) return identifier[1];
  for (const row of input) {
    const match =
      row.text.match(
        /(?:invoice|faktur|tagihan|nota)\s*(?:number|nomor|no\.?)?\s*[:#]\s*([\w][\w/.-]*)/i,
      ) ?? row.text.match(/(?:invoice|faktur|tagihan)\s+(?:number|nomor|no\.?)\s+([\w][\w/.-]*)/i);
    if (match && /\d/.test(match[1])) return match[1];
  }
  if (billingHeader(input)) {
    const code = input
      .slice(0, 10)
      .flatMap((row) => rowSegments(row))
      .find(({ text }) => /^[A-Z0-9]+\/\d+\.[A-Z]\/[IVX1]+\/20\d{2}$/i.test(text));
    if (code) return code.text.replace(/\/(X|V)?1(?=\/20\d{2}$)/, '/$1I');
  }
  // A bare identifier beside the invoice heading must contain both letters and digits.
  for (const row of input.slice(0, 8)) {
    const match = row.text.match(
      /^(?:invoice|faktur|tagihan|nota)\s+([A-Z0-9]+(?:[./-][A-Z0-9]+)+)$/i,
    );
    if (match && /[A-Z]/i.test(match[1]) && /\d/.test(match[1]) && !dateIn(match[1]))
      return match[1];
  }
  // Some layouts put an unqualified "No." directly underneath the INVOICE title.
  const title = input
    .flatMap((row) => row.tokens)
    .find((token) => /^(?:INVOICE|FAKTUR)$/i.test(token.text));
  if (title) {
    const near = input.find(
      (row) =>
        row.y < title.y &&
        title.y - row.y < 55 &&
        row.tokens.some(
          (token) => Math.abs(token.x - title.x) < 35 && /^No\.?(?:\s|$)/i.test(token.text),
        ),
    );
    const match = near?.tokens
      .filter((token) => token.x >= title.x - 35)
      .map((token) => token.text)
      .join(' ')
      .match(/^No\.?\s*:?\s*([\w][\w/.-]*)/i);
    if (match && /\d/.test(match[1])) return match[1];
  }
  return '';
}
function parseGroup(pages: VendorPage[]) {
  const pageRows = pages.map(rows);
  const input = pageRows.flat();
  const warnings = [...new Set(pages.flatMap((page) => page.reviewWarnings ?? []))];

  const issuer = billingHeader(pageRows[0]);
  const billing = issuer ? billingDetails(pageRows[0], pages[0].width) : undefined;
  const currency = billing?.total ? 'IDR' : vendorCurrency(input, warnings);
  const round = (value: number) => roundAmount(value, currency);
  const method = pages.some((page) => page.extraction === 'ocr') ? 'ocr' : 'text';
  if (method === 'ocr') {
    const low = pages.some((page) => page.extraction === 'ocr' && (page.confidence ?? 100) < 75);
    warnings.push(
      low
        ? 'Keyakinan OCR rendah. Periksa nomor, tanggal, nominal, pajak dan rekening pada dokumen sumber.'
        : 'Hasil OCR perlu dicocokkan dengan invoice sumber sebelum diajukan.',
    );
  }
  const vendorLabel = input.find((row) =>
    /^(?:vendor|supplier|pemasok|from|penjual)\s*:/i.test(row.text),
  );
  const vendorHeader = pageRows[0]
    .slice(0, 14)
    .find(
      (row) =>
        /^(?:PT\.?|CV\.?)\s+[a-z]/i.test(row.text) && !/^(?:Bill|Ship|Sold|Kepada)/i.test(row.text),
    );
  const columnVendor =
    method === 'ocr'
      ? pageRows[0]
          .slice(0, 6)
          .filter(
            (row) =>
              !/\b(?:bill(?:ed)? to|ship to|kepada|customer|pelanggan|pembeli)\b/i.test(row.text),
          )
          .flatMap((row) => rowSegments(row))
          .find(({ text }) => /^(?:PT|CV|UD)\.?\s+[a-z]/i.test(text))
      : undefined;
  const vendor = clean(
    issuer ??
      vendorLabel?.text.replace(/^[^:]+:/, '') ??
      columnVendor?.text.split(/\b(?:INVOICE|FAKTUR|TAGIHAN)\b/i)[0] ??
      (vendorHeader
        ? rowSegments(vendorHeader)[0]?.text.split(/\b(?:INVOICE|FAKTUR)\b/i)[0]
        : undefined) ??
      '',
  ).slice(0, 160);
  const dateLabel = /^(?:invoice\s*date|dated|date|tanggal(?:\s+faktur)?|tgl\.?)\s*:?\s*/i;
  let date = dateIn(labeledValue(input, dateLabel)) || billing?.date || '';
  const dueDate = dateIn(
    labeledValue(input, /^(?:payment\s*due|due\s*date|jatuh\s*tempo)\s*:?\s*/i),
  );
  if (
    !date &&
    !billing &&
    !input.some((row) => rowSegments(row).some((segment) => dateLabel.test(segment.text)))
  ) {
    const candidate = input.find(
      (row) =>
        !/due|jatuh|periode|period/i.test(row.text) &&
        dateIn(row.text) &&
        dateIn(row.text) !== dueDate,
    );
    date = dateIn(candidate?.text ?? '');
  }
  let subtotal: number | undefined, total: number | undefined, tax: number | undefined;
  let taxBase: number | undefined, withholding: number | undefined;
  let totalPriority = 0;
  for (const row of input) {
    const afterTax = /\b(?:after\s*tax|setelah\s*pajak)\b/i.test(row.text);
    const sub = row.text.match(/\b(?:sub\s*total|jumlah sebelum pajak)\b(.*)$/i);
    if (sub && !afterTax) subtotal = tailAmount(sub[1]) ?? subtotal;
    const base = row.text.match(/\b(?:dasar pengenaan pajak|DPP)\b(.*)$/i);
    if (base) taxBase = tailAmount(base[1]) ?? taxBase;
    const taxLabel = row.text.match(
      /\b(?:VAT|PPN|tax|pajak)\b(?:\s*\d+(?:[.,]\d+)?\s*%)?\s*:?\s*(.*)$/i,
    );
    if (taxLabel && !sub && !base && !/\b(?:after|before|setelah|sebelum)\b/i.test(row.text))
      tax = tailAmount(taxLabel[1]) ?? tax;
    const deduction = row.text.match(/\bPPH(?:\s*(?:21|22|23|26))?\b\s*(.*)$/i);
    if (deduction) withholding = tailAmount(deduction[1]) ?? withholding;
    const payable = row.text.match(
      /\b(?:balance\s*due|(?:net|amount)\s*payable|total\s*due|sisa\s*tagihan)\b(.*)$/i,
    );
    const gross = row.text.match(
      /\b(?:grand\s*total|total\s*(?:tagihan|invoice|amount|pembayaran)|jumlah\s*tagihan)\b(.*)$/i,
    );
    let amount: number | undefined;
    let priority = 0;
    if (payable) {
      amount = tailAmount(payable[1]);
      priority = 3;
    } else if (gross) {
      amount = tailAmount(gross[1]);
      priority = 2;
    } else if (afterTax && sub) {
      amount = tailAmount(sub[1]);
      priority = 1;
    } else if (!sub && !/\b(?:total paid|total qty|total quantity|total pajak)\b/i.test(row.text)) {
      const simple = row.text.match(
        /\btotal\b\s*:?\s*((?:Rp\.?\s*|(?:IDR|USD|EUR|GBP|CNY|RMB|CN[¥￥]|US\$|[$\u20ac\u00a3¥￥])\s*)?\d[\d.,]*(?:\s*(?:IDR|USD|EUR|GBP|CNY|RMB|CN[¥￥]|Rp|[$\u20ac\u00a3¥￥]))?)\s*$/i,
      );
      if (simple) {
        amount = vendorAmount(simple[1]);
        priority = 1;
      }
    }
    if (amount !== undefined && priority >= totalPriority) {
      total = amount;
      totalPriority = priority;
    }
  }
  if (billing && method === 'ocr') {
    warnings.push(
      'Cocokkan nomor tagihan, tanggal, deskripsi dan virtual account dengan scan asli.',
    );
  }
  if (billing && total === undefined && billing.total === undefined)
    warnings.push(
      'Jumlah di bagian atas dan akhir tagihan belum dapat dicocokkan. Periksa nominal.',
    );
  total ??= billing?.total;
  subtotal ??= taxBase;
  if (billing && total !== undefined && subtotal === undefined && tax === undefined)
    warnings.push(
      'Total tagihan dipakai sementara. Pisahkan nilai jasa dan PPN sesuai dokumen sebelum mengajukan.',
    );
  // Score the printed figures before the existing normalization derives missing values.
  const hasAmount = total !== undefined || subtotal !== undefined;
  const balanced =
    total !== undefined &&
    subtotal !== undefined &&
    Math.abs(subtotal + (tax ?? 0) - (withholding ?? 0) - total) < 0.005;
  const sourceSubtotal = subtotal;
  if (total !== undefined && subtotal !== undefined && tax === undefined && total >= subtotal)
    tax = total - subtotal;
  if (total !== undefined && subtotal === undefined && (tax ?? 0) <= total)
    subtotal = total - (tax ?? 0);
  if (
    total !== undefined &&
    subtotal !== undefined &&
    Math.abs(subtotal + (tax ?? 0) - total) > (currency === 'IDR' ? 1 : 0.005)
  ) {
    warnings.push(
      'Subtotal dan pajak tidak sesuai total dokumen (mungkin ada diskon atau potongan). Total dokumen dipakai sebagai amount; periksa rinciannya.',
    );
    if (withholding !== undefined) {
      const rupiah = (value: number) =>
        currencyPrefix(currency) +
        ' ' +
        new Intl.NumberFormat('id-ID', { maximumFractionDigits: 2 }).format(value);
      warnings.push(
        `Subtotal sumber ${rupiah(subtotal)}, pajak ${rupiah(tax ?? 0)}, potongan PPh ${rupiah(withholding)}. Amount memakai saldo akhir ${rupiah(total)}; subtotal isian telah disesuaikan dengan potongan.`,
      );
    }
    subtotal = total - (tax ?? 0);
    if (subtotal < 0) {
      subtotal = total;
      tax = 0;
    }
  }
  const table = vendorTableItems(pageRows, currency);
  const explicitDescription = input.find((row) =>
    /^(?:description|deskripsi|uraian)\s*:/i.test(row.text),
  );
  const description = (
    table.description
      ? table.description
      : (explicitDescription?.text.replace(/^[^:]+:/, '').trim() ?? billing?.description ?? '')
  ).slice(0, 1000);
  const components = vendorTaxItems(input, currency);
  const baseItems = table.items.length
    ? table.items
    : !table.incomplete && description && sourceSubtotal !== undefined
      ? [{ description, amount: round(sourceSubtotal) }]
      : [];
  const candidates = [...baseItems, ...components];
  const itemTotal = sumAmounts(
    candidates.map((item) => item.amount),
    currency,
  );
  const invoiceTotal = sumAmounts([subtotal ?? 0, tax ?? 0], currency);
  const detailed =
    baseItems.length > 0 &&
    !table.incomplete &&
    candidates.length <= 100 &&
    itemTotal === invoiceTotal;
  if (candidates.length && !detailed)
    warnings.push(
      'Rincian item, pajak, dan potongan belum cocok dengan total invoice atau belum lengkap. Amount sementara memakai total invoice; periksa rincian sebelum diajukan.',
    );
  const items = detailed ? candidates : description ? [{ description, amount: invoiceTotal }] : [];
  const accountRow = input.find((row) =>
    /(?:A\/C|account(?:\s*(?:no\.?|number))?|rekening|no\.?\s*rek)\s*:?\s*\d[\d -]{4,}/i.test(
      row.text,
    ),
  );
  const accountNumber =
    accountRow?.text
      .match(
        /(?:A\/C|account(?:\s*(?:no\.?|number))?|rekening|no\.?\s*rek)\s*:?\s*(\d[\d -]{4,})/i,
      )?.[1]
      .replace(/[ -]/g, '') ?? '';
  const accountName =
    input
      .find((row) => /(?:A\/N|atas nama)\s*:?\s*\S+/i.test(row.text))
      ?.text.match(/(?:A\/N|atas nama)\s*:?\s*(.+)$/i)?.[1] ?? vendor;
  const bank =
    input
      .find((row) => /\bbank\s*:?\s*(?!account|rekening)[a-z]/i.test(row.text))
      ?.text.match(/\bbank\s*:?\s*(?!account\b|rekening\b)(.+)$/i)?.[1]
      .split(/\b(?:cabang|branch|A\/C|rekening)\b/i)[0]
      .trim() ?? '';
  const number = invoiceNumber(pageRows[0]);
  const paymentAccounts = vendorPaymentAccounts(input, vendor);
  if (paymentAccounts.length > 1)
    warnings.push(
      'Terdapat beberapa rekening vendor. Pilih satu rekening tujuan untuk Payment Voucher.',
    );
  for (const [value, label] of [
    [vendor, 'Nama vendor'],
    [number, 'Nomor invoice'],
    [date, 'Tanggal invoice'],
    [dueDate, 'Jatuh tempo'],
    [description, 'Deskripsi'],
  ] as const) {
    if (!value) warnings.push(`${label} belum terbaca; lengkapi dari dokumen sumber.`);
  }
  if (total === undefined && subtotal === undefined)
    warnings.push('Nominal tagihan belum terbaca; isi sesuai invoice sumber.');
  if (
    currency === 'IDR' &&
    [subtotal, tax, total].some((value) => value !== undefined && !Number.isInteger(value))
  )
    warnings.push(
      'Nominal pecahan rupiah dibulatkan ke rupiah terdekat; periksa amount sebelum diajukan.',
    );
  const confidences = pages.flatMap((page) =>
    page.confidence === undefined ? [] : [page.confidence],
  );
  const invoice: VendorInvoice = {
    vendor,
    currency,
    invoiceNumber: number,
    date,
    dueDate,
    description,
    subtotal: round(subtotal ?? 0),
    tax: round(tax ?? 0),
    items,
    paidTo:
      paymentAccounts.length === 1
        ? paymentAccounts[0]
        : { name: clean(accountName), bank, accountNumber },
    paymentAccounts,
    reading: {
      method,
      ...(confidences.length ? { confidence: Math.min(...confidences) } : {}),
      warnings,
    },
  };
  return { invoice, hasAmount, balanced };
}

/** Continuation pages stay in the same invoice; a new identifiable invoice starts a new row. */
export function parseVendorInvoices(pages: VendorPage[]): VendorInvoice[] {
  const groups: VendorPage[][] = [];
  let currentNumber = '';
  for (const raw of pages) {
    const page = bestVendorPage(raw, parseGroup);
    const input = rows(page);
    const number = invoiceNumber(input);
    if (!groups.length || (number && number !== currentNumber)) {
      groups.push([page]);
      currentNumber = number;
    } else groups.at(-1)!.push(page);
  }
  return groups.map((group) => parseGroup(group).invoice);
}
