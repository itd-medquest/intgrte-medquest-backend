/** Indonesian and English grouping are accepted without treating percentages as amounts. */
export function vendorAmount(value: string): number | undefined {
  let text = value.replace(/(?:IDR|USD|EUR|GBP|CNY|RMB|CN[¥￥]|US\s*\$|Rp\.?|[$\u20ac\u00a3¥￥]|\s)/gi, '');
  if (!/^\d+(?:[.,]\d+)*$/.test(text)) return;
  const decimal = text.match(/[.,](\d{1,2})$/);
  if (decimal) {
    const fraction = decimal[1];
    text = text.slice(0, -fraction.length - 1).replace(/[.,]/g, '') + '.' + fraction;
  } else text = text.replace(/[.,]/g, '');
  const amount = Number(text);
  return Number.isFinite(amount) && amount >= 0 && amount <= 2147483647 ? amount : undefined;
}

export function tailAmount(text: string) {
  const match = text.match(/(?:Rp\.?\s*|(?:IDR|USD|EUR|GBP|CNY|RMB|CN[¥￥]|US\$|[$\u20ac\u00a3¥￥])\s*)?(\d[\d.,]*)(?:\s*(?:IDR|USD|EUR|GBP|CNY|RMB|CN[¥￥]|Rp|[$\u20ac\u00a3¥￥]))?\s*$/i);
  return match ? vendorAmount(match[1]) : undefined;
}
