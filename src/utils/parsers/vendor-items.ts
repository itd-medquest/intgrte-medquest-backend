import { roundAmount, type Currency } from '../pv-currency.js';
import type { InvoiceItem } from '../../types/payment-voucher.types.js';
import type { VendorRow } from './vendor-layout.js';
import { tailAmount } from './vendor-amount.js';

const descriptionLabel = /^(?:item|description|deskripsi|uraian|nama barang|rincian|keterangan)$/i;
const monetaryLabel = /^(?:amount|harga|price|total(?:\s*price)?|jumlah|nilai)$/i;
const clean = (value: string) => value.replace(/^[\s:;#|]+|[\s|]+$/g, '').trim();

/** Keep wrapped item text with its printed extended amount, never the unit price or Qty. */
export function vendorTableItems(pages: VendorRow[][], currency: Currency = 'IDR') {
  const descriptions: string[] = [];
  const items: InvoiceItem[] = [];
  let pending: string[] = [];
  let amount: number | undefined;
  let incomplete = false;
  let metadata: Pick<InvoiceItem, 'quantity' | 'unitPrice' | 'unitName' | 'discount'> = {};
  const flush = () => {
    if (pending.length && amount !== undefined)
      items.push({
        description: pending.join('; ').slice(0, 1000),
        amount: roundAmount(amount, currency),
        ...metadata,
      });
    else if (pending.length) incomplete = true;
    pending = [];
    amount = undefined;
    metadata = {};
  };
  for (const input of pages) {
    const header = input.find(
      (row) =>
        /\b(?:item|description|deskripsi|uraian|nama barang|rincian|keterangan)\b/i.test(
          row.text,
        ) && /\b(?:qty|quantity|jumlah|amount|harga|price|total|nilai)\b/i.test(row.text),
    );
    const label = header?.tokens.find((token) => descriptionLabel.test(token.text));
    if (!header || !label) continue;
    const following = header.tokens.find(
      (token) =>
        token.x > label.x + (label.width ?? 0) + 3 &&
        /^(?:No|Qty|Quantity|Jumlah|Unit|Amount|Harga|Price|Total|Nilai)$/i.test(token.text),
    );
    const preceding = header.tokens.filter((token) => token.x < label.x).at(-1);
    const bottom = input.find(
      (row) =>
        row.y < header.y &&
        (/\b(?:sub\s*total|grand\s*total|DPP|balance\s*due)\b/i.test(row.text) ||
          /^(?:total|ppn|vat)\b/i.test(row.text)),
    );
    const body = input.filter((row) => row.y < header.y - 3 && row.y > (bottom?.y ?? -Infinity));
    const textStarts = body.flatMap((row) =>
      row.tokens
        .filter((token) => /[a-z]/i.test(token.text))
        .slice(0, 1)
        .map((token) => token.x),
    );
    const left = preceding
      ? preceding.x + (preceding.width ?? 0)
      : Math.max(0, Math.min(label.x - 15, ...textStarts) - 1);
    const numbers = body.flatMap((row) =>
      row.tokens.filter(
        (token) => token.x > label.x + (label.width ?? 0) + 40 && /^\d[\d.,]*$/.test(token.text),
      ),
    );
    const inferred = numbers.find(
      (token) =>
        body.filter((row) =>
          row.tokens.some(
            (other) => Math.abs(other.x - token.x) < 4 && /^\d[\d.,]*$/.test(other.text),
          ),
        ).length >= 2,
    )?.x;
    const right = Math.min(
      following ? following.x - (/^No$/i.test(following.text) ? 35 : 10) : Infinity,
      inferred === undefined ? Infinity : inferred - 10,
    );
    const amountColumn = header.tokens
      .filter((token) => token.x > label.x && monetaryLabel.test(token.text))
      .at(-1)?.x;
    for (const row of body) {
      const text = clean(
        row.tokens
          .filter((token) => token.x > left && token.x < right)
          .map((token) => token.text)
          .join(' ')
          .replace(/^\d+[.)]\s+/, ''),
      );
      const startsItem = row.tokens.some(
        (token) => token.x <= left && /^\d+[.)]?$/.test(token.text),
      );
      const moneyTokens =
        amountColumn === undefined
          ? []
          : row.tokens.filter(
              (token) => token.x >= right && token.x + (token.width ?? 0) > amountColumn - 25,
            );
      const printedAmount = moneyTokens.length
        ? tailAmount(moneyTokens.map((token) => token.text).join(' '))
        : undefined;
      if (amount !== undefined && (startsItem || printedAmount !== undefined)) flush();
      if (text && /[a-z]/i.test(text)) {
        descriptions.push(text);
        pending.push(text);
      }
      if (printedAmount !== undefined) amount = printedAmount;
      if (printedAmount !== undefined) {
        const cell = (pattern: RegExp) => {
          const column = header.tokens.find((token) => pattern.test(token.text));
          if (!column) return '';
          const x = column.x + (column.width ?? 0) / 2;
          const starts = header.tokens.map((token) => ({
            token,
            center: token.x + (token.width ?? 0) / 2,
          }));
          const before = starts.filter((value) => value.center < x).at(-1)?.center;
          const after = starts.find((value) => value.center > x)?.center;
          const leftEdge = before === undefined ? -Infinity : (before + x) / 2;
          const rightEdge = after === undefined ? Infinity : (after + x) / 2;
          return row.tokens
            .filter((token) => {
              const center = token.x + (token.width ?? 0) / 2;
              return center >= leftEdge && center < rightEdge;
            })
            .map((token) => token.text)
            .join(' ');
        };
        const quantityText = cell(/^(?:qty|quantity|kuantitas)$/i);
        const priceText = cell(/^(?:price|unit\s*price|@harga|harga)$/i);
        const quantity = quantityText ? tailAmount(quantityText) : undefined;
        const unitPrice = priceText ? tailAmount(priceText) : undefined;
        const unitName = cell(/^(?:unit|satuan)$/i).trim();
        const discountText = cell(/^(?:discount|diskon)$/i);
        const discountValue = discountText ? (tailAmount(discountText.replace(/%/g, '')) ?? 0) : 0;
        const discount = /%/.test(discountText)
          ? ((quantity ?? 0) * (unitPrice ?? 0) * discountValue) / 100
          : discountValue;
        if (
          quantity !== undefined &&
          quantity > 0 &&
          unitPrice !== undefined &&
          unitPrice >= 0 &&
          roundAmount(quantity * unitPrice - discount, currency) ===
            roundAmount(printedAmount, currency)
        ) {
          metadata = {
            quantity,
            unitPrice,
            ...(unitName ? { unitName } : {}),
            ...(discount ? { discount } : {}),
          };
        }
      }
    }
  }
  flush();
  return { description: descriptions.join('; ').slice(0, 1000), items, incomplete };
}

/** Summary bases and gross totals are not charge lines; tax rates are not tax amounts. */
export function vendorTaxItems(rows: VendorRow[], currency: Currency = 'IDR'): InvoiceItem[] {
  const items: InvoiceItem[] = [];
  for (const row of rows) {
    if (
      /\b(?:sub\s*total|after\s*tax|before\s*tax|DPP|dasar pengenaan pajak|total\s*pajak)\b/i.test(
        row.text,
      )
    )
      continue;
    const tax = row.text.match(/\b(VAT|PPN)(?:\s*\d+(?:[.,]\d+)?\s*%)?\s*:?\s*(.*)$/i);
    const deduction = row.text.match(
      /\b(PPH(?:\s*(?:21|22|23|26))?|discount|diskon|potongan)(?:\s*\d+(?:[.,]\d+)?\s*%)?\s*:?\s*(.*)$/i,
    );
    const match = tax ?? deduction;
    if (!match) continue;
    const amount = tailAmount(match[2]);
    if (amount === undefined || amount === 0) continue;
    const description = tax ? 'PPN' : match[1].replace(/\s+/g, ' ').toUpperCase();
    items.push({ description, amount: roundAmount(amount, currency) * (tax ? 1 : -1) });
  }
  return items;
}
