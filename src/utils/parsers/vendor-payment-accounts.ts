import type { PaymentAccount } from '../../types/payment-voucher.types.js';
import type { PdfToken } from './pdf.js';

type AccountRow = { text: string; tokens: PdfToken[] };
const knownBanks =
  /\b(?:BANK\s*:?\s*)?(BCA|BNI|BRI|MANDIRI|CIMB(?:\s+NIAGA)?|OCBC(?:\s+NISP)?|BSI|PERMATA|DANAMON|MAYBANK|PANIN|BTN|DBS|UOB|HSBC|MEGA|SINARMAS|SEABANK|JAGO)\b/gi;
function bankIn(text: string) {
  if (/^(?:A\/N|atas nama|account name)\s*:/i.test(text)) return;
  const known = [...text.matchAll(knownBanks)][0];
  if (known)
    return { bank: known[1].toUpperCase(), start: known.index, end: known.index + known[0].length };
  const generic = /\bbank\s*:?\s*(?!account\b|rekening\b)([a-z][a-z .&-]{1,35})/i.exec(text);
  if (generic)
    return {
      bank: generic[1].split(/\b(?:cabang|branch|A\/C|A\/N|rekening|atas nama)\b/i)[0].trim(),
      start: generic.index,
      end: generic.index + generic[0].length,
    };
}
const labelNumber =
  /(?:A\/C|acc(?:ount)?(?:\s*(?:no\.?|number))?|(?:nomor|no\.?)?\s*rek(?:ening)?\.?)\s*:?\s*(\d[\d .-]{4,})/i;
const nameIn = (text: string) =>
  text
    .match(/(?:A\/N|atas nama|account name)\s*:?\s*(.+?)(?=\s+(?:bank|A\/C|rekening)\b|$)/i)?.[1]
    .trim();

/** Keep each bank/account block intact, including side-by-side bank columns. */
export function vendorPaymentAccounts(input: AccountRow[], vendor: string): PaymentAccount[] {
  const starts: number[] = [];
  for (const row of input) {
    for (const match of row.text.matchAll(knownBanks)) {
      let offset = 0;
      const token = row.tokens.find((token) => {
        const end = offset + token.text.length;
        const contains = match.index >= offset && match.index <= end;
        offset = end + 1;
        return contains;
      });
      if (token && !starts.some((x) => Math.abs(x - token.x) < 120)) starts.push(token.x);
    }
  }
  starts.sort((a, b) => a - b);
  if (!starts.length) starts.push(-Infinity);
  const result: PaymentAccount[] = [];
  for (const [column, start] of starts.entries()) {
    const next = starts[column + 1] ?? Infinity;
    let pending: PaymentAccount = { name: vendor, bank: '', accountNumber: '' };
    const flush = () => {
      if (
        pending.accountNumber &&
        !result.some(
          (item) => item.bank === pending.bank && item.accountNumber === pending.accountNumber,
        )
      )
        result.push({ ...pending });
      pending = { name: vendor, bank: '', accountNumber: '' };
    };
    for (const row of input) {
      // Bank instructions often share a row with a distant tax-summary column.
      const summaryStart =
        row.tokens.find((token) =>
          /^(?:DPP|VAT|PPN|PPH|SUB\s*TOTAL|BALANCE\b|GRAND\s*TOTAL)\b/i.test(token.text),
        )?.x ?? Infinity;
      const rowText = row.tokens
        .filter(
          (token) =>
            (column === 0 || token.x >= start - 20) && token.x < Math.min(next - 20, summaryStart),
        )
        .map((token) => token.text)
        .join(' ')
        .trim();
      if (!rowText) continue;
      const bankMarkers = [...rowText.matchAll(knownBanks)];
      const parts =
        bankMarkers.length > 1
          ? bankMarkers.map((marker, index) =>
              rowText.slice(index === 0 ? 0 : marker.index, bankMarkers[index + 1]?.index),
            )
          : [rowText];
      for (const text of parts) {
        const bank = bankIn(text);
        const rawNumber =
          text.match(labelNumber)?.[1] ??
          (bank
            ? text.slice(bank.end).match(/^\s*[:/\-]?\s*(\d[\d .-]{4,})/)?.[1]
            : pending.bank
              ? text.match(/^\s*(\d[\d .-]{4,})\s*$/)?.[1]
              : undefined);
        const accountNumber = rawNumber?.replace(/\D/g, '');
        if (
          (bank && pending.bank && (bank.bank !== pending.bank || !!pending.accountNumber)) ||
          (accountNumber && pending.accountNumber && accountNumber !== pending.accountNumber)
        )
          flush();
        if (bank) pending.bank = bank.bank;
        if (accountNumber && accountNumber.length >= 5 && accountNumber.length <= 30)
          pending.accountNumber = accountNumber;
        const slashName =
          rawNumber && bank
            ? text
                .slice(bank.end)
                .split(rawNumber)[1]
                ?.replace(/^[\s/:|-]+/, '')
                .trim()
            : undefined;
        const name =
          nameIn(text) ??
          (slashName && /^(?:PT\.?|CV\.?)\s+[a-z]/i.test(slashName) ? slashName : undefined);
        if (name) pending.name = name;
      }
    }
    flush();
  }
  return result.slice(0, 20);
}
