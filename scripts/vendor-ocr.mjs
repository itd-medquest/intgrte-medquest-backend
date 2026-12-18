import { createWorker, PSM } from 'tesseract.js';
import language from '@tesseract.js-data/eng';
import { createCanvas } from '@napi-rs/canvas';

function rows(tokens) {
  const output = [];
  for (const token of [...tokens].sort((a, b) => b.y - a.y || a.x - b.x)) {
    let row = output.find((row) => Math.abs(row.y - token.y) < 3);
    if (!row) {
      row = { y: token.y, tokens: [] };
      output.push(row);
    }
    row.tokens.push(token);
  }
  return output;
}
const fieldLabel =
  /^(?:invoice\s*(?:no\.?|number)|(?:due\s*date|payment\s*due|jatuh\s*tempo)|(?:invoice\s*date|date|dated|tanggal|tgl\.?)|order\s*no\.?)\s*:?[\s]*$/i;

/** Vendor scans use their own layout recognition, separate from Zenoti receipt heuristics. */
export async function createVendorOcr() {
  const worker = await createWorker('eng', 1, {
    langPath: language.langPath,
    gzip: true,
    cacheMethod: 'none',
  });
  async function recognize(canvas, scale, rect, mode = PSM.AUTO) {
    let image = canvas,
      ox = 0,
      oy = 0;
    if (rect) {
      ox = Math.max(0, Math.floor(rect.left * scale));
      oy = Math.max(0, Math.floor(canvas.height - rect.top * scale));
      const width = Math.min(canvas.width - ox, Math.ceil((rect.right - rect.left) * scale));
      const height = Math.min(canvas.height - oy, Math.ceil((rect.top - rect.bottom) * scale));
      if (width <= 0 || height <= 0) return { tokens: [], text: '', confidence: 0 };
      image = createCanvas(width, height);
      image.getContext('2d').drawImage(canvas, ox, oy, width, height, 0, 0, width, height);
    }
    await worker.setParameters({ tessedit_pageseg_mode: mode, user_defined_dpi: '288' });
    const { data } = await worker.recognize(image.toBuffer('image/png'), {}, { blocks: true });
    const tokens = (data.blocks ?? []).flatMap((block) =>
      block.paragraphs.flatMap((paragraph) =>
        paragraph.lines.flatMap((line) =>
          line.words
            .filter((word) => word.text.trim())
            .map((word) => ({
              text: word.text,
              x: (word.bbox.x0 + ox) / scale,
              y: (canvas.height - (line.baseline?.y0 ?? word.bbox.y1) - oy) / scale,
              width: (word.bbox.x1 - word.bbox.x0) / scale,
              confidence: word.confidence,
            })),
        ),
      ),
    );
    return { tokens, text: data.text.trim(), confidence: data.confidence };
  }
  async function read(canvas, scale) {
    const result = await recognize(canvas, scale);
    const input = rows(result.tokens);
    const anchors = [];
    for (const row of input) {
      for (let index = 0; index < row.tokens.length; index++) {
        for (const length of [3, 2, 1]) {
          const words = row.tokens.slice(index, index + length);
          if (
            words.length !== length ||
            words.some((word, i) => i && word.x - words[i - 1].x - words[i - 1].width > 15)
          )
            continue;
          const text = words.map((word) => word.text).join(' ');
          if (!fieldLabel.test(text)) continue;
          anchors.push({ text, x: words[0].x, end: words.at(-1).x + words.at(-1).width, y: row.y });
          index += length - 1;
          break;
        }
      }
    }
    const right = Math.min(
      canvas.width / scale - 4,
      Math.max(0, ...result.tokens.map((token) => token.x + token.width)) + 4,
    );
    for (const anchor of anchors.slice(0, 12)) {
      if (/^order/i.test(anchor.text)) continue;
      const fieldRight = Math.min(
        right,
        ...anchors
          .filter((other) => Math.abs(other.y - anchor.y) < 3 && other.x > anchor.end + 15)
          .map((other) => other.x - 5),
      );
      if (
        result.tokens.some(
          (token) =>
            Math.abs(token.y - anchor.y) < 3 &&
            token.x >= anchor.end &&
            token.x < fieldRight &&
            /\d/.test(token.text),
        )
      )
        continue;
      const row = input.find(
        (row) =>
          row.y < anchor.y - 3 &&
          row.y > anchor.y - 30 &&
          row.tokens.some(
            (token) =>
              token.x >= anchor.x - 10 && token.x < anchor.x + 100 && /\d/.test(token.text),
          ),
      );
      if (!row) continue;
      const values = row.tokens.filter((token) => token.x >= anchor.x - 10 && token.x < fieldRight);
      if (!values.length) continue;
      const next = anchors.find(
        (other) => other.y < anchor.y && other.y > row.y && Math.abs(other.x - anchor.x) < 25,
      );
      if (next) continue;
      const rect = {
        left: /^[\[|]/.test(values[0].text) ? anchor.x + 4 : anchor.x - 2,
        right: fieldRight,
        top: anchor.y - 3.5,
        bottom: row.y - 5,
      };
      const refined = await recognize(canvas, scale, rect, PSM.SINGLE_LINE);
      const number = /invoice\s*(?:no|number)/i.test(anchor.text);
      const plausible = number
        ? /^[A-Z0-9][A-Z0-9/._-]*$/i.test(refined.text) && /\d/.test(refined.text)
        : /\d{4}/.test(refined.text) && /\d{1,2}/.test(refined.text);
      if (refined.confidence < 75 || !plausible || !refined.tokens.length) continue;
      result.tokens = result.tokens.filter(
        (token) =>
          !(Math.abs(token.y - row.y) < 3 && token.x >= anchor.x - 10 && token.x < fieldRight),
      );
      result.tokens.push(...refined.tokens);
    }
    return { tokens: result.tokens, confidence: result.confidence };
  }
  return {
    async page(page) {
      const scale = 4,
        viewport = page.getViewport({ scale });
      if (viewport.width * viewport.height > 14000000)
        throw new Error('Ukuran halaman melebihi batas OCR.');
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      return read(canvas, scale);
    },
    async image(image) {
      if (image.width * image.height > 14000000)
        throw new Error('Gambar terlalu besar. Gunakan maksimal 14 megapiksel.');
      const scale = Math.min(2, 3200 / Math.max(image.width, image.height));
      const canvas = createCanvas(Math.ceil(image.width * scale), Math.ceil(image.height * scale));
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      // Normalize image coordinates to PDF points for the same row/field geometry.
      const coordinateScale = canvas.width / 600;
      return { ...(await read(canvas, coordinateScale)), width: 600 };
    },
    close: () => worker.terminate(),
  };
}
