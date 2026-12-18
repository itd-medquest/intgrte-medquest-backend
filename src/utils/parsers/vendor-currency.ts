import type { Currency } from '../pv-currency.js';

function code(text: string): Currency | undefined {
  if (/\b(?:USD|US\s*DOLLAR)\b|US\s*\$|\$/i.test(text)) return 'USD';
  if (/\b(?:EUR|EURO)\b|€/i.test(text)) return 'EUR';
  if (/\b(?:GBP|POUND(?:STERLING)?)\b|£/i.test(text)) return 'GBP';
  if (/\b(?:CNY|RMB)(?=\b|\d)|\b(?:yuan|renminbi)\b|CN[¥￥]|人民币/i.test(text)) return 'CNY';
  if (/\bIDR\b|\bRp\.?\s*\d|\bRUPIAH\b/i.test(text)) return 'IDR';
}
export function vendorCurrency(rows: { text: string }[], warnings: string[]): Currency {
  const explicit = rows.find((row) => /\b(?:currency|mata\s*uang)\s*[:=]/i.test(row.text));
  if (explicit) {
    const found = code(explicit.text.replace(/^.*?(?:currency|mata\s*uang)\s*[:=]/i, ''));
    if (found) return found;
    warnings.push('Mata uang belum didukung atau belum dikenali. Periksa mata uang sebelum mengajukan.');
  }
  const totals = rows.filter((row) => /\b(?:balance\s*due|grand\s*total|total|amount\s*due|payable)\b/i.test(row.text));
  const found = new Set(totals.map((row) => code(row.text)).filter((value) => value !== undefined));
  if (found.size === 1) return [...found][0];
  if (found.size > 1) warnings.push('Ada beberapa mata uang pada dokumen. Tentukan mata uang tagihan pada konfirmasi invoice.');
  const detected = rows.map((row) => code(row.text)).find((value) => value !== undefined);
  if (!detected && !explicit && rows.some((row) => /[¥￥]/.test(row.text))) {
    warnings.push('Simbol ¥ bisa berarti yuan atau yen. Periksa mata uang sebelum mengajukan.');
    return 'CNY';
  }
  return detected ?? 'IDR';
}
