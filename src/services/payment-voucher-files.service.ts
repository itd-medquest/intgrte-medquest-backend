import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import * as repo from '../repositories/payment-vouchers.repository.js';
import { withTransaction } from '../repositories/unit-of-work.repository.js';
import {
  environment,
  actorFrom,
  personFor,
  requirePVMenu,
  canSeeList,
  canSeeVoucher,
} from './payment-voucher-access.service.js';
import { state } from './payment-voucher.service.js';
import { readVendorInvoice } from './payment-voucher-reading.service.js';
import { HttpError } from '../utils/http-error.js';
import { lockActorAccess } from './access.service.js';
const root = resolve('data/payment-vouchers');
function mime(data: Buffer) {
  if (data.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return 'image/png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP')
    return 'image/webp';
  throw new HttpError(422, 'Isi file tidak valid. Gunakan PDF, PNG, JPG, atau WebP.');
}
export async function storePVFile(
  actorId: string,
  companyId: string,
  file: Express.Multer.File | undefined,
  purpose: 'invoice' | 'attachment' | 'payment',
  manual = false,
) {
  if (!file?.buffer.length || file.buffer.length > 10 * 1024 * 1024)
    throw new HttpError(422, 'Pilih dokumen maksimal 10 MB.');
  const env = await environment();
  const actor = actorFrom(env, actorId);
  requirePVMenu(actor, purpose !== 'payment' ? 'pvRequests' : 'pvPayments');
  personFor(env, actorId, purpose !== 'payment' ? 'requester' : 'services', companyId);
  const contentType = mime(file.buffer);
  let reading: Awaited<ReturnType<typeof readVendorInvoice>> | undefined;
  if (purpose === 'invoice' && !manual) {
    try {
      reading = await readVendorInvoice(file.buffer);
    } catch (error) {
      if (!(error instanceof HttpError) || ![400, 422].includes(error.status)) throw error;
      reading = {
        pageCount: 1,
        invoices: [
          {
            vendor: '',
            invoiceNumber: '',
            date: '',
            dueDate: '',
            description: '',
            subtotal: 0,
            tax: 0,
            paidTo: { name: '', bank: '', accountNumber: '' },
            reading: {
              method: contentType === 'application/pdf' ? 'text' : 'ocr',
              warnings: [error.message, 'Lengkapi data manual sesuai dokumen sumber.'],
            },
          },
        ],
      };
    }
  }
  const id = randomUUID();
  const filePath = join(root, id);
  await mkdir(root, { recursive: true });
  await writeFile(filePath, file.buffer, { flag: 'wx' });
  try {
    await withTransaction(async (tx) => {
      await repo.lock(tx);
      await lockActorAccess(
        actorId,
        purpose !== 'payment' ? 'recap.pvRequests' : 'recap.pvPayments',
        tx,
      );
      const latest = await environment(tx);
      const account = actorFrom(latest, actorId);
      requirePVMenu(account, purpose !== 'payment' ? 'pvRequests' : 'pvPayments');
      personFor(latest, actorId, purpose !== 'payment' ? 'requester' : 'services', companyId);
      await repo.insertFile(
        {
          id,
          companyId,
          ownerId: actorId,
          purpose,
          name: file.originalname.slice(0, 255),
          mime: contentType,
          size: file.buffer.length,
          digest: createHash('sha256').update(file.buffer).digest('hex'),
        },
        tx,
      );
    });
  } catch (error) {
    await unlink(filePath).catch(() => {});
    throw error;
  }
  return {
    sourceId: id,
    name: file.originalname.slice(0, 255),
    ...(purpose === 'attachment' ? { size: file.buffer.length } : {}),
    ...(reading ?? {}),
  };
}
export async function downloadPVFile(actorId: string, id: string) {
  const file = await repo.file(id);
  if (!file) throw new HttpError(404, 'Dokumen tidak ditemukan.');
  const env = await environment();
  const actor = actorFrom(env, actorId);
  let allowed = file.ownerId === actorId;
  if (file.documentId) {
    const records = await state();
    const voucher = records.vouchers.find((item) => item.id === file.documentId);
    const list = records.lists.find((item) => item.id === file.documentId);
    allowed = voucher
      ? canSeeVoucher(env, actor, voucher, records.lists) &&
        (file.purpose !== 'attachment' ||
          !!voucher.attachments?.some((item) => item.sourceId === id))
      : list
        ? canSeeList(env, actor, list)
        : false;
  } else if (allowed) {
    requirePVMenu(actor, file.purpose !== 'payment' ? 'pvRequests' : 'pvPayments');
    personFor(env, actorId, file.purpose !== 'payment' ? 'requester' : 'services', file.companyId);
  }
  if (!allowed) throw new HttpError(403, 'Anda tidak memiliki akses ke dokumen ini.');
  if (!/^[a-f0-9-]{36}$/i.test(file.id)) throw new HttpError(404, 'Dokumen tidak valid.');
  let data: Buffer;
  try {
    data = await readFile(join(root, file.id));
  } catch {
    throw new HttpError(404, 'File sumber tidak tersedia. Hubungi administrator.');
  }
  if (createHash('sha256').update(data).digest('hex') !== file.digest)
    throw new HttpError(409, 'Integritas file sumber tidak sesuai. Hubungi administrator.');
  return { data, mime: file.mime, name: file.name };
}
