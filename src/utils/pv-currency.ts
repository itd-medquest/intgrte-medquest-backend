export const currencies = ['IDR', 'USD', 'EUR', 'GBP'] as const;
export type Currency = (typeof currencies)[number];
export const currencyOf = (value: { currency?: Currency }): Currency => value.currency ?? 'IDR';
export const fractionDigits = (currency: Currency) => (currency === 'IDR' ? 0 : 2);
export const roundAmount = (value: number, currency: Currency = 'IDR') => {
  const factor = currency === 'IDR' ? 1 : 100;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};
export const validAmount = (value: number, currency: Currency = 'IDR') =>
  Number.isFinite(value) &&
  Math.abs(value) <= 2147483647 &&
  Math.abs(value - roundAmount(value, currency)) < 0.0000001;
export const sumAmounts = (values: number[], currency: Currency = 'IDR') => {
  const factor = currency === 'IDR' ? 1 : 100;
  return values.reduce((sum, value) => sum + Math.round(value * factor), 0) / factor;
};
