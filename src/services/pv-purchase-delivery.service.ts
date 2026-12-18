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
  const date = /^\d{4}-\d{2}-\d{2}/.test(result.date)
    ? result.date.slice(0, 10).split('-').reverse().join('/')
    : result.date;
  if (
    result.number !== delivery.payload.number ||
    result.billNumber !== delivery.payload.billNumber ||
    result.vendorNo !== delivery.payload.vendorNo ||
    result.branchId !== delivery.branchId ||
    result.currencyCode !== delivery.currencyCode ||
    date !== delivery.payload.transDate ||
    Math.abs(result.total - delivery.total) > 0.000001
  )
    throw new HttpError(
      422,
      'Faktur Accurate ditemukan tetapi pemasok, nomor, tanggal, cabang, mata uang, atau total berbeda. Periksa Accurate; data tidak ditimpa.',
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
            event(person, 'Sinkronisasi Faktur Pembelian Accurate diproses', voucher.version),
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
    let result = await client.findPurchaseInvoice(profile, delivery.payload.number);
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
      result = await client.savePurchaseInvoice(profile, delivery.payload);
    }
    const verified = verify(result, delivery);
    outcome = {
      status: 'synced',
      accurateId: verified.id,
      accurateNumber: verified.number,
      syncedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof AccurateRequestRejected && error.vendorStatus < 500)
      attemptedAt = undefined;
    outcome = {
      status: error instanceof AccurateWriteUncertain || attemptedAt ? 'uncertain' : 'failed',
      error:
        error instanceof HttpError
          ? error.message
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
              ? 'Faktur Pembelian berhasil disinkronkan ke Accurate'
              : outcome.status === 'uncertain'
                ? 'Hasil sinkronisasi Accurate perlu diperiksa'
                : 'Sinkronisasi Faktur Pembelian Accurate gagal',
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
