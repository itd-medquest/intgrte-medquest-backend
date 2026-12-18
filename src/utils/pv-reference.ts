import type { PVState, Voucher } from '../types/pv-workflow.types.js';

/** Annual numbering follows the business calendar, independently of the server timezone. */
export function referenceYear(at: Date = new Date()): number {
  return Number(
    new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'Asia/Jakarta' }).format(at),
  );
}
export function voucherReferenceYear(voucher: Voucher): number {
  const recorded = /\/(\d{4})\/\d+$/.exec(voucher.number)?.[1];
  return (
    voucher.referenceYear ??
    (recorded ? Number(recorded) : referenceYear(new Date(voucher.createdAt)))
  );
}
export function nextReference(state: PVState, companyId: string, year = referenceYear()): string {
  const highest = state.vouchers
    .filter((voucher) => voucher.companyId === companyId && voucherReferenceYear(voucher) === year)
    .reduce((value, voucher) => Math.max(value, Number(voucher.referenceNumber ?? 0)), 0);
  if (highest >= 9999)
    throw new Error('Nomor referensi empat digit untuk PT dan tahun ini sudah habis.');
  return String(highest + 1).padStart(4, '0');
}
