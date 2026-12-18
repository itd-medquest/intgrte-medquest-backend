import { Worker } from 'node:worker_threads';
import { HttpError } from '../utils/http-error.js';
import { extractedVendorPages } from '../validations/payment-voucher.validation.js';
import { parseVendorInvoices } from '../utils/parsers/vendor-invoice.js';

function fileKind(data: Buffer): 'pdf' | 'image' {
  if (data.subarray(0, 5).toString() === '%PDF-') return 'pdf';
  if (
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) ||
    (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP')
  )
    return 'image';
  throw new HttpError(400, 'Isi file tidak dikenali. Gunakan PDF, PNG, JPG, atau WebP yang valid.');
}
export async function readVendorInvoice(data?: Buffer) {
  if (!data?.length) throw new HttpError(400, 'Pilih invoice yang akan dibaca.');
  if (data.length > 10 * 1024 * 1024) throw new HttpError(400, 'Maksimal 10 MB per file.');
  const kind = fileKind(data);
  const message = await new Promise<unknown>((resolve, reject) => {
    const worker = new Worker(new URL('../../scripts/pv-extract.mjs', import.meta.url), {
      workerData: { data, kind },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 384 },
    });
    let settled = false;
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().then(() => (error ? reject(error) : resolve(value)));
    };
    const timer = setTimeout(
      () =>
        finish(
          new HttpError(
            422,
            'Pembacaan melebihi 120 detik. Gunakan file lebih kecil atau lengkapi data secara manual.',
          ),
        ),
      120000,
    );
    worker.once('message', (value: unknown) => finish(undefined, value));
    worker.once('error', () =>
      finish(new HttpError(422, 'Dokumen gagal dibaca. Periksa file sumber atau isi data manual.')),
    );
    worker.once('exit', () => {
      if (!settled) finish(new HttpError(422, 'Pembaca invoice berhenti. Silakan coba kembali.'));
    });
  });
  if (
    message &&
    typeof message === 'object' &&
    'error' in message &&
    typeof message.error === 'string'
  )
    throw new HttpError(422, message.error.slice(0, 300));
  const result = extractedVendorPages.safeParse(message);
  if (!result.success)
    throw new HttpError(422, 'Dokumen tidak menghasilkan teks yang dapat dibaca.');
  return { invoices: parseVendorInvoices(result.data.pages), pageCount: result.data.pages.length };
}
