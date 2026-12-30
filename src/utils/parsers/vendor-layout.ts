import type { PdfPage, PdfToken } from './pdf.js';

export type VendorRow = { y: number; tokens: PdfToken[]; text: string };
export function vendorRows(page: PdfPage): VendorRow[] {
  const grouped: { y: number; tokens: PdfToken[] }[] = [];
  for (const token of [...page.tokens].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = grouped.find((item) => Math.abs(item.y - token.y) < 3);
    if (row) row.tokens.push(token);
    else grouped.push({ y: token.y, tokens: [token] });
  }
  return grouped.map((row) => {
    const tokens = row.tokens.sort((a, b) => a.x - b.x);
    return {
      ...row,
      tokens,
      text: tokens
        .map((token) => token.text)
        .join(' ')
        .trim(),
    };
  });
}

/** Separate distant columns before looking for a field's label/value. */
export function rowSegments(row: Pick<VendorRow, 'tokens'>) {
  const groups: PdfToken[][] = [];
  for (const token of row.tokens) {
    const previous = groups.at(-1)?.at(-1);
    if (!previous || token.x - previous.x - (previous.width ?? 0) > 30) groups.push([token]);
    else groups.at(-1)!.push(token);
  }
  return groups.map((tokens) => ({
    tokens,
    text: tokens
      .map((token) => token.text)
      .join(' ')
      .trim(),
    x: tokens[0].x,
  }));
}

export function labeledValue(input: VendorRow[], label: RegExp) {
  for (const row of input) {
    const columns = rowSegments(row);
    for (const [index, segment] of columns.entries()) {
      const match = segment.text.match(label);
      if (!match) continue;
      const inline = segment.text
        .slice(match[0].length)
        .replace(/^[\s:#]+/, '')
        .trim();
      if (inline) return inline;
      // Wide two-column forms often place the value on the same baseline.
      const adjacent = columns[index + 1]?.text;
      if (
        adjacent &&
        /[:#]$/.test(segment.text) &&
        /^(?=[\w./-]*\d)[\w./-]+(?:\s+[a-z]+\.?\s+\d{4})?$/i.test(adjacent)
      )
        return adjacent;
      const below = input.filter(
        (candidate) => candidate.y < row.y - 3 && candidate.y > row.y - 32,
      );
      for (const candidate of below) {
        const value = rowSegments(candidate).find(
          (part) => part.x >= segment.x - 10 && part.x < segment.x + 100,
        );
        if (value) {
          if (/^(?:invoice\s*(?:no|date)|order\s*no|due\s*date|date|bill\s*to)\b/i.test(value.text))
            break;
          return value.text;
        }
      }
    }
  }
  return '';
}
