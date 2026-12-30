import { createCanvas } from '@napi-rs/canvas';

// A high average can hide a missing number or a badly read column of amounts.
export function needsRetry({ tokens, confidence }) {
  if (confidence < 80 || tokens.length < 5) return true;
  const text = tokens.map((t) => t.text).join(' ');
  const digits = tokens.filter((t) => /\d/.test(t.text));
  if (digits.length && digits.filter((t) => t.confidence < 55).length > digits.length / 3)
    return true;
  if (!digits.length) return true;
  if (/\b(?:invoice|faktur|tagihan|nota)\b/i.test(text)) {
    const hasNumber = /(?:no\.?|nomor|number|#|invoice|faktur|tagihan)\s*[:#]?\s*[\w./-]*\d/i.test(
      text,
    );
    const hasAmount =
      /(?:\b(?:total|amount|jumlah|rp|idr|usd|eur|cny|gbp)\b|[$€£¥])\.?\s*:?\s*\d/i.test(text);
    const hasDate =
      /\b(?:\d{1,2}[./-]\d{1,2}[./-]20\d\d|20\d\d-\d\d-\d\d|\d{1,2}[ -][a-z]{3,10}\.?[ -]?20\d\d)\b/i.test(
        text,
      );
    return !hasNumber || !hasAmount || !hasDate;
  }
  return false;
}

// Test small inclinations on a thumbnail. Aligned lines concentrate ink into
// fewer rows. Require a distinct peak, so logos and blank pages don't cause rotation.
function inclination(canvas, threshold) {
  const ratio = Math.min(1, 850 / Math.max(canvas.width, canvas.height));
  const thumb = createCanvas(Math.ceil(canvas.width * ratio), Math.ceil(canvas.height * ratio));
  const { width, height } = thumb;
  const ctx = thumb.getContext('2d');
  ctx.drawImage(canvas, 0, 0, width, height);
  const { data } = ctx.getImageData(0, 0, width, height);
  const xs = [],
    ys = [];
  for (let y = 4; y < height - 4; y++) {
    for (let x = 4; x < width - 4; x++) {
      if (data[(y * width + x) * 4] < threshold) {
        xs.push(x);
        ys.push(y);
      }
    }
  }
  if (xs.length < 120 || xs.length > width * height * 0.25) return 0;
  const bins = new Uint32Array(height + Math.ceil(width * 0.25) + 2);
  function score(degrees) {
    bins.fill(0);
    const slope = Math.tan((degrees * Math.PI) / 180);
    for (let i = 0; i < xs.length; i++) bins[Math.round(ys[i] + width * 0.125 - xs[i] * slope)]++;
    return bins.reduce((sum, n) => sum + n * n, 0);
  }
  let best = 0,
    peak = score(0);
  const baseline = peak;
  for (let step = -24; step <= 24; step++) {
    const value = score(step / 4);
    if (value > peak) {
      best = step / 4;
      peak = value;
    }
  }
  return peak > baseline * 1.08 ? (best * Math.PI) / 180 : 0;
}

export function enhanceScan(source, heavyNoise = false) {
  // Stronger smoothing also softens strokes, so retain more of their edges.
  const blur = heavyNoise ? 2.35 : 1.7;
  const cutoff = heavyNoise ? 1.55 : 1.75;
  // Cap extra memory even for the largest allowed input.
  const ratio = Math.min(1, Math.sqrt(4500000 / (source.width * source.height)));
  const canvas = createCanvas(
    Math.max(1, Math.floor(source.width * ratio)),
    Math.max(1, Math.floor(source.height * ratio)),
  );
  const { width, height } = canvas;
  const ctx = canvas.getContext('2d');
  ctx.filter = `blur(${blur}px)`;
  ctx.drawImage(source, 0, 0, width, height);
  const pixels = ctx.getImageData(0, 0, width, height);
  const { data } = pixels;
  const histogram = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    data[i] = gray;
    histogram[gray]++;
  }
  const percentile = (fraction) => {
    let left = width * height * fraction;
    for (let i = 0; i < 256; i++) if ((left -= histogram[i]) <= 0) return i;
    return 255;
  };
  const low = percentile(0.003),
    high = percentile(0.997);
  if (high - low < 4) return;
  // Estimate paper and ink from percentiles instead of assuming pure white and black.
  const paper = percentile(0.5);
  const invert = paper < (low + high) / 2;
  const contrast = invert ? high - paper : paper - low;
  for (let i = 0; i < data.length; i += 4) {
    const ink = invert ? data[i] - paper : paper - data[i];
    data[i] = data[i + 1] = data[i + 2] = 255 * (cutoff - (ink / contrast) * 2);
  }
  ctx.putImageData(pixels, 0, 0);
  const angle = inclination(canvas, 120);
  if (!angle) return { canvas, ratio };
  // Fit the rotated page without clipping numbers near the edges.
  const fit =
    1 / (Math.cos(angle) + Math.abs(Math.sin(angle)) * Math.max(width / height, height / width));
  const aligned = createCanvas(width, height);
  const g = aligned.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, width, height);
  g.translate(width / 2, height / 2);
  g.rotate(-angle);
  g.scale(fit, fit);
  g.drawImage(canvas, -width / 2, -height / 2);
  return { canvas: aligned, ratio };
}
