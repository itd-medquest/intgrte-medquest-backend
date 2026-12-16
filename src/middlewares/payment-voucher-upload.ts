import type { RequestHandler, Response } from 'express';
import multer from 'multer';
import { HttpError } from '../utils/http-error.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fileSize: 10 * 1024 * 1024, fields: 1, fieldSize: 100, parts: 2 },
}).single('file');
let active = 0;
export const uploadVendorInvoice: RequestHandler = (req, res, next) => {
  if (active >= 2)
    return next(new HttpError(503, 'Pembaca invoice sedang sibuk. Coba kembali sebentar lagi.'));
  active++;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      active--;
    }
  };
  res.locals.vendorReadRelease = release;
  // A disconnected request still holds its slot until OCR completes (at most 120 seconds).
  res.once('finish', release);
  res.once('close', () => {
    if (!req.complete) release();
  });
  upload(req, res, (error: unknown) => {
    if (error) {
      release();
      return next(new HttpError(400, 'Gunakan satu file PDF, PNG, JPG, atau WebP maksimal 10 MB.'));
    }
    next();
  });
};
export function completeVendorRead(res: Response) {
  const release: unknown = res.locals.vendorReadRelease;
  if (typeof release === 'function') release();
}
