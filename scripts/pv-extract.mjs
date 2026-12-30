import { parentPort, workerData } from 'node:worker_threads';
import { loadImage } from '@napi-rs/canvas';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';

let task, ocr, message;

// Apply the existing document limit to the largest possible selection across pages.
// Drop oversized retries instead of rejecting a usable first reading.
const lengthOf = ({ tokens }) => tokens.reduce((sum, token) => sum + token.text.length, 0);
function boundedReadings(pages) {
  let remaining = 250000 - pages.reduce((sum, page) => sum + lengthOf(page), 0);
  if (remaining < 0) throw new Error('Teks dokumen melebihi batas pembacaan.');
  for (const page of pages) {
    if (!page.alternatives?.length) continue;
    const original = lengthOf(page);
    page.alternatives = page.alternatives.filter(
      (option) => option.tokens.length <= 50000 && lengthOf(option) <= original + remaining,
    );
    remaining -= Math.max(0, ...page.alternatives.map((option) => lengthOf(option) - original));
  }
  return pages;
}
try {
  const data = new Uint8Array(workerData.data);
  const pages = [];
  if (workerData.kind === 'pdf') {
    task = getDocument({
      data,
      isEvalSupported: false,
      enableXfa: false,
      verbosity: 0,
      maxImageSize: 14000000,
    });
    const pdf = await task.promise;
    if (pdf.numPages > 20) throw new Error('Maksimal 20 halaman per PDF.');
    let ocrPages = 0,
      characters = 0;
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      let tokens = content.items
        .filter((item) => 'str' in item && item.str.trim())
        .map((item) => ({
          text: item.str,
          x: item.transform[4],
          y: item.transform[5],
          width: item.width,
        }));
      const text = tokens.map((token) => token.text).join(' ');
      const hasImage = (await page.getOperatorList()).fnArray.some((op) =>
        [OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject].includes(
          op,
        ),
      );
      let extraction = 'text',
        confidence,
        alternatives;
      if ((text.length < 40 && hasImage) || /[\x00-\x08\x0e-\x1f]{3}/.test(text)) {
        if (++ocrPages > 5)
          throw new Error('Maksimal 5 halaman scan per file. Pisahkan PDF menjadi beberapa file.');
        if (!ocr) {
          const { createVendorOcr } = await import('./vendor-ocr.mjs');
          ocr = await createVendorOcr();
        }
        const result = await ocr.page(page);
        tokens = result.tokens;
        confidence = result.confidence;
        alternatives = result.alternatives;
        extraction = 'ocr';
      }
      characters += tokens.reduce((sum, token) => sum + token.text.length, 0);
      if (characters > 250000) throw new Error('Teks dokumen melebihi batas pembacaan.');
      pages.push({
        width: page.getViewport({ scale: 1 }).width,
        tokens,
        extraction,
        confidence,
        alternatives,
      });
      page.cleanup();
    }
  } else {
    // Keep OCR local: no document or extracted text is sent to an external provider.
    const image = await loadImage(Buffer.from(data));
    const { createVendorOcr } = await import('./vendor-ocr.mjs');
    ocr = await createVendorOcr();
    const result = await ocr.image(image);
    pages.push({
      width: result.width,
      tokens: result.tokens,
      extraction: 'ocr',
      confidence: result.confidence,
      alternatives: result.alternatives,
    });
  }
  message = { pages: boundedReadings(pages) };
} catch (error) {
  message = { error: error instanceof Error ? error.message : 'Dokumen tidak dapat dibaca.' };
} finally {
  await ocr?.close();
  await task?.destroy();
  parentPort.postMessage(message);
}
