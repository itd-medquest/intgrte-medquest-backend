import { randomUUID } from 'node:crypto';
import * as repo from '../repositories/payment-vouchers.repository.js';
import * as accurateRepo from '../repositories/accurate.repository.js';
import * as audit from '../repositories/audit-logs.repository.js';
import { withTransaction } from '../repositories/unit-of-work.repository.js';
import {
  environment,
  personFor,
  actorFrom,
  requirePVMenu,
} from './payment-voucher-access.service.js';
import { connectedAccurate } from './accurate-connection.service.js';
import { AccurateWriteUncertain, AccurateRequestRejected } from './integrations/accurate-client.js';
import type { AccurateClient } from './integrations/accurate-client.js';
import type { PurchaseDelivery, PurchaseSync } from '../types/pv-purchase.types.js';
import { event } from '../utils/pv-workflow.js';
import { HttpError } from '../utils/http-error.js';

function verify(
  result: Awaited<ReturnType<AccurateClient['purchaseInvoiceDetail']>>,
  delivery: PurchaseDelivery,
) {
  const format = (date: string) =>
    /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10).split('-').reverse().join('/') : date;
  const data = delivery.payload;
  const different: string[] = [];
  if (
    !result.number ||
    (data.number
      ? result.number !== data.number
      : !result.description.startsWith(`[PV-${delivery.id}]`))
  )
    different.push('nomor/referensi');
  if (delivery.destination === 'payment') {
    if (result.bankNo !== data.bankNo) different.push('akun kas/bank');
    if (result.payee !== data.payee) different.push('penerima');
  } else if (delivery.destination === 'expense') {
    if (format(result.dueDate) !== data.dueDate) different.push('jatuh tempo');
    if (result.payableNo !== data.expensePayableNo) different.push('akun Hutang Beban');
  } else if (result.billNumber !== data.billNumber || result.vendorNo !== data.vendorNo)
    different.push('nomor faktur atau pemasok');
  if (
    data.numericField1 !== undefined &&
    (!result.numericField1 || Number(data.numericField1) !== Number(result.numericField1))
  )
    different.push('Angka 1');
  if (data.dateField1 && format(result.dateField1) !== data.dateField1) different.push('Tanggal 1');
  if (result.branchId !== delivery.branchId) different.push('cabang');
  if (result.currencyCode !== delivery.currencyCode) different.push('mata uang');
  if (format(result.date) !== data.transDate)
    different.push(
      `tanggal dikirim ${data.transDate}, Accurate ${format(result.date) || 'tidak terbaca'}`,
    );
  if (Math.abs(result.total - delivery.total) > 0.000001) different.push('total');
  if (different.length)
    throw new HttpError(
      422,
      `Periksa dokumen ${result.number} di Accurate. Perbedaan pada ${different.join(', ')}. Data tidak ditimpa.`,
    );
  return result;
}

export async function processOnePurchase(): Promise<boolean> {
  const claimed = await withTransaction(async (tx) => {
    await repo.lock(tx);
    const records = await repo.purchaseCandidates(tx);
    for (const record of records) {
      const voucher = record.payload;
      if (!('requesterId' in voucher) || !voucher.purchaseDelivery || voucher.status !== 'ready')
        continue;
      if (
        voucher.purchaseSync?.status === 'processing' &&
        voucher.purchaseDelivery.claimedAt &&
        Date.now() - Date.parse(voucher.purchaseDelivery.claimedAt) > 300000
      ) {
        await repo.updateDocument(
          voucher.id,
          {
            ...voucher,
            purchaseSync: {
              status: voucher.purchaseDelivery.attemptedAt ? 'uncertain' : 'failed',
              error:
                'Pengiriman sebelumnya terhenti. Checked by dapat memeriksa hasil dan mengirim ulang.',
            },
          },
          tx,
        );
      }
      if (voucher.purchaseSync?.status !== 'queued') continue;
      const env = await environment(tx);
      let person;
      try {
        requirePVMenu(actorFrom(env, voucher.purchaseDelivery.actorId), 'pvApprovals');
        person = personFor(
          env,
          voucher.purchaseDelivery.actorId,
          voucher.purchaseDelivery.role,
          voucher.companyId,
          voucher.department,
        );
      } catch {
        await repo.updateDocument(
          voucher.id,
          {
            ...voucher,
            purchaseSync: {
              status: 'failed',
              error:
                'Hak akses atau penugasan PIC berubah. Minta Checked by yang berwenang mengirim ulang.',
            },
          },
          tx,
        );
        continue;
      }
      const delivery = { ...voucher.purchaseDelivery, claimedAt: new Date().toISOString() };
      await repo.updateDocument(
        voucher.id,
        {
          ...voucher,
          purchaseDelivery: delivery,
          purchaseSync: { status: 'processing' },
          history: [
            ...voucher.history,
            event(person, 'Sinkronisasi PV ke Accurate diproses', voucher.version),
          ],
        },
        tx,
      );
      return { voucher, delivery, person };
    }
    return undefined;
  });
  if (!claimed) return false;
  const { voucher, delivery, person } = claimed;
  let outcome: PurchaseSync;
  let attemptedAt = delivery.attemptedAt;
  try {
    const { client, profile } = await connectedAccurate(true, voucher.companyId);
    const destination = await accurateRepo.destination(voucher.companyId);
    if (
      profile.id !== delivery.databaseId ||
      destination?.databaseId !== delivery.databaseId ||
      destination.targetBranchId !== delivery.branchId
    )
      throw new HttpError(
        422,
        'Tujuan database/cabang Accurate berubah. Pengiriman dihentikan untuk diperiksa.',
      );
    const module = delivery.destination ?? 'purchase';
    const number = delivery.payload.number;
    let result = delivery.remoteId
      ? await client.purchaseInvoiceDetail(profile, delivery.remoteId, module)
      : number || delivery.attemptedAt
        ? await client.findPurchaseInvoice(
            profile,
            number || `[PV-${delivery.id}]`,
            module,
            !number,
          )
        : undefined;
    if (result && !delivery.attemptedAt)
      throw new HttpError(
        409,
        'No. Form sudah digunakan di Accurate sebelum pengiriman ini. Periksa duplikat; faktur tidak ditimpa.',
      );
    if (!result) {
      if (delivery.attemptedAt)
        throw new AccurateWriteUncertain(
          'Pengiriman sebelumnya belum dapat dipastikan. Faktur belum ditemukan; periksa Accurate sebelum mengirim ulang.',
        );
      attemptedAt = new Date().toISOString();
      await withTransaction(async (tx) => {
        await repo.lock(tx);
        const record = await repo.document(voucher.id, tx);
        if (
          !record ||
          !('requesterId' in record.payload) ||
          record.payload.purchaseDelivery?.id !== delivery.id ||
          record.payload.version !== delivery.sourceVersion ||
          record.payload.purchaseSync?.status !== 'processing'
        )
          throw new HttpError(409, 'Identitas/versi antrean sinkronisasi berubah.');
        await repo.updateDocument(
          voucher.id,
          { ...record.payload, purchaseDelivery: { ...delivery, attemptedAt } },
          tx,
        );
        await audit.create(
          {
            id: randomUUID(),
            actorId: delivery.actorId,
            action: 'payment-voucher.purchase.attempt',
            entityId: voucher.id,
            details: { deliveryId: delivery.id, sourceVersion: delivery.sourceVersion },
          },
          tx,
        );
      });
      delivery.remoteId = await client.savePurchaseInvoice(profile, delivery.payload, module);
      result = await client.purchaseInvoiceDetail(profile, delivery.remoteId, module);
    }
    const verified = verify(result, delivery);
    outcome = {
      status: 'synced',
      accurateId: verified.id,
      accurateNumber: verified.number,
      syncedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (
      !delivery.remoteId &&
      !delivery.attemptedAt &&
      error instanceof AccurateRequestRejected &&
      error.vendorStatus < 500
    )
      attemptedAt = undefined;
    outcome = {
      status: error instanceof AccurateWriteUncertain || attemptedAt ? 'uncertain' : 'failed',
      error:
        error instanceof HttpError
          ? /atribut (angka|tanggal) 1/i.test(error.message)
            ? error.message +
              '. Periksa pengaturan atribut wajib di Accurate sebelum mencoba ulang.'
            : error.message
          : 'Sinkronisasi Accurate belum berhasil. Periksa koneksi dan coba kembali.',
    };
  }
  await withTransaction(async (tx) => {
    await repo.lock(tx);
    const record = await repo.document(voucher.id, tx);
    if (
      !record ||
      !('requesterId' in record.payload) ||
      record.payload.purchaseDelivery?.id !== delivery.id ||
      record.payload.version !== delivery.sourceVersion
    )
      return;
    await repo.updateDocument(
      voucher.id,
      {
        ...record.payload,
        purchaseDelivery: { ...delivery, attemptedAt },
        purchaseSync: outcome,
        history: [
          ...record.payload.history,
          event(
            person,
            outcome.status === 'synced'
              ? 'Dokumen PV berhasil disinkronkan ke Accurate'
              : outcome.status === 'uncertain'
                ? 'Hasil sinkronisasi Accurate perlu diperiksa'
                : 'Sinkronisasi PV ke Accurate gagal',
            voucher.version,
            outcome.error ?? outcome.accurateNumber,
          ),
        ],
      },
      tx,
    );
    await audit.create(
      {
        id: randomUUID(),
        actorId: delivery.actorId,
        action: `payment-voucher.purchase.${outcome.status}`,
        entityId: voucher.id,
        details: { deliveryId: delivery.id, accurateId: outcome.accurateId },
      },
      tx,
    );
  });
  return true;
}

export function startPurchaseWorker() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await processOnePurchase();
    } catch {
      /* A queued operation is retained for the next tick; secrets never enter logs. */
    } finally {
      running = false;
    }
  }, 2500);
  return async () => {
    clearInterval(timer);
    while (running) await new Promise((resolve) => setTimeout(resolve, 50));
  };
}
