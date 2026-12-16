import { createCanvas, loadImage } from '@napi-rs/canvas';
import { HttpError } from './http-error.js';

/** Decode local bytes only, discard original metadata, and keep the stored avatar bounded. */
export async function normalizeProfilePhoto(value: string): Promise<string> {
  try {
    const image = await loadImage(Buffer.from(value.slice(value.indexOf(',') + 1), 'base64'));
    if (!image.width || !image.height || image.width > 4096 || image.height > 4096)
      throw new Error('dimensions');
    const canvas = createCanvas(256, 256);
    const context = canvas.getContext('2d');
    const size = Math.min(image.width, image.height);
    context.fillStyle = '#fff';
    context.fillRect(0, 0, 256, 256);
    context.drawImage(
      image,
      (image.width - size) / 2,
      (image.height - size) / 2,
      size,
      size,
      0,
      0,
      256,
      256,
    );
    const encoded = await canvas.encode('jpeg', { quality: 75 });
    const result = `data:image/jpeg;base64,${encoded.toString('base64')}`;
    if (result.length > 60000) throw new Error('size');
    return result;
  } catch {
    throw new HttpError(
      422,
      'Foto tidak dapat dibaca. Gunakan foto PNG, JPG, atau WebP yang valid.',
    );
  }
}
