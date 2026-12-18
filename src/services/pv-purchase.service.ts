import * as repo from '../repositories/payment-vouchers.repository.js';
import * as accurateRepo from '../repositories/accurate.repository.js';
import {
  environment,
  actorFrom,
  requirePVMenu,
  personFor,
  canSeeVoucher,
} from './payment-voucher-access.service.js';
import { connectedAccurate } from './accurate-connection.service.js';
import { command, state } from './payment-voucher.service.js';
import { event, canApproveVoucher } from '../utils/pv-workflow.js';
import {
  purchasePayload,
  makePurchaseDelivery,
  purchaseVoucher,
  purchaseReviewKey,
  resolvedPurchaseLines,
  purchaseRows,
} from '../utils/pv-purchase.js';
import { currencyOf, currencyPrefix } from '../utils/pv-currency.js';
import type { Voucher } from '../types/pv-workflow.types.js';
import type { PurchaseMaster, SavedPurchaseReview } from '../types/pv-purchase.types.js';
import type {
  PurchaseMasterQuery,
  PurchaseSaveInput,
  PurchaseRetryInput,
} from '../validations/pv-purchase.validation.js';
import { HttpError } from '../utils/http-error.js';

function reviewedVoucher(voucher: Voucher, review: SavedPurchaseReview) {
  const updated = purchaseVoucher(voucher, review);
  const details = (value: Voucher) => {
    const rows = value.descriptionRows
      ? [...value.descriptionRows.recorded, ...value.descriptionRows.paid]
      : purchaseRows(value);
    return JSON.stringify(
      rows
        .filter((row) => row.description.trim() || (row.amount ?? 0) !== 0)
        .map((row) => [row.id, row.description, row.amount]),
    );
  };
  if (
    voucher.status !== 'checker' &&
    (voucher.total !== updated.total || details(voucher) !== details(updated))
  )
    throw new HttpError(
      409,
      'Rincian dan nominal PV hanya dapat diubah pada tahap Checked by sebelum approval lanjutan.',
    );
  return updated;
}

export async function searchPurchaseMasters(actorId: string, input: PurchaseMasterQuery) {
  const env = await environment();
  requirePVMenu(actorFrom(env, actorId), 'pvApprovals');
  personFor(env, actorId, 'checker', input.companyId);
  const { client, profile } = await connectedAccurate(false, input.companyId);
  const items = input.masterId
    ? [await client.purchaseMasterDetail(profile, input.kind, input.masterId)]
    : await client.purchaseMasters(profile, input.kind, input.search, input.page);
  return { items, databaseId: profile.id };
}

export async function savePurchaseReview(actorId: string, id: string, input: PurchaseSaveInput) {
  const [env, current] = await Promise.all([environment(), state()]);
  requirePVMenu(actorFrom(env, actorId), 'pvApprovals');
  const voucher = current.vouchers.find((item) => item.id === id);
  if (!voucher || !canSeeVoucher(env, actorFrom(env, actorId), voucher, current.lists))
    throw new HttpError(403, 'PV tidak dapat diakses.');
  const person = personFor(env, actorId, 'checker', voucher.companyId, voucher.department);
  if (await repo.command(input.commandId))
    return command(
      actorId,
      input.commandId,
      'purchase.review',
      { id, ...input },
      'pvApprovals',
      async () => {
        throw new HttpError(409, 'Identitas pemeriksaan tidak dapat dipakai kembali.');
      },
    );
  if (current.lists.some((list) => list.voucherIds.includes(id) && list.status !== 'returned'))
    throw new HttpError(
      409,
      'PV sudah digunakan dalam PV List aktif. Data Faktur Pembelian terkunci.',
    );
  if (
    !(voucher.status === 'checker' && canApproveVoucher(voucher, person)) &&
    voucher.status !== 'ready'
  )
    throw new HttpError(
      409,
      'Data Faktur Pembelian hanya dapat diperiksa saat Checked by atau sebelum sinkronisasi PV yang sudah disetujui.',
    );
  if (
    voucher.purchaseSync?.status === 'synced' ||
    voucher.purchaseDelivery?.attemptedAt ||
    ['queued', 'processing'].includes(voucher.purchaseSync?.status ?? '')
  )
    throw new HttpError(
      409,
      'Data pengiriman terkunci. Periksa hasil sinkronisasi terlebih dahulu.',
    );
  if (
    voucher.status === 'ready' &&
    (input.review.date !== voucher.date || input.review.invoiceNumber !== voucher.invoiceNumber)
  )
    throw new HttpError(
      409,
      'Tanggal dan No. Faktur hanya dapat dikoreksi pada tahap Checked by sebelum approval lanjutan.',
    );
  const destination = await accurateRepo.destination(voucher.companyId);
  if (!destination)
    throw new HttpError(422, 'Atur tujuan cabang Accurate untuk PT ini di Settings.');
  const { client, profile } = await connectedAccurate(false, voucher.companyId);
  if (profile.id !== destination.databaseId)
    throw new HttpError(422, 'Database Accurate berbeda dari tujuan PT. Periksa Settings.');
  const vendor = await client.purchaseMasterDetail(profile, 'vendor', input.review.vendorId);
  const terms = await client.purchaseMasters(profile, 'payment-term', input.review.paymentTerm);
  const term = terms.find((value) => value.name === input.review.paymentTerm);
  if (!term) throw new HttpError(422, 'Pilih syarat pembayaran yang tersedia di Accurate.');
  const masters: Record<string, PurchaseMaster> = {};
  const cache = new Map<string, PurchaseMaster>();
  for (const line of input.review.lines) {
    const kind = line.kind === 'item' ? 'item' : 'glaccount';
    const key = `${kind}:${line.masterId}`;
    const master =
      cache.get(key) ?? (await client.purchaseMasterDetail(profile, kind, line.masterId));
    cache.set(key, master);
    masters[line.rowId] = master;
    if (
      line.kind === 'item' &&
      !(master.itemType === 'SERVICE' && !master.unitName && !line.unitName) &&
      !(master.units?.length ? master.units : [master.unitName]).includes(line.unitName)
    )
      throw new HttpError(422, `Pilih satuan yang tersedia untuk ${master.name} di Accurate.`);
  }
  const review: SavedPurchaseReview = {
    ...input.review,
    vendorNo: vendor.code,
    vendorName: vendor.name,
    masters,
    paymentTerm: term.name,
    databaseId: profile.id,
    branchId: destination.targetBranchId,
    reviewedBy: actorId,
    reviewedAt: new Date().toISOString(),
  };
  try {
    review.lines = resolvedPurchaseLines(voucher, review);
    const candidate = reviewedVoucher(voucher, review);
    purchasePayload(candidate, review);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(
      422,
      error instanceof Error ? error.message : 'Periksa rincian Faktur Pembelian.',
    );
  }
  return command(
    actorId,
    input.commandId,
    'purchase.review',
    { id, ...input },
    'pvApprovals',
    async (tx) => {
      const [latest, freshEnv] = await Promise.all([state(tx), environment(tx)]);
      const fresh = latest.vouchers.find((item) => item.id === id);
      const freshPerson = fresh
        ? personFor(freshEnv, actorId, 'checker', fresh.companyId, fresh.department)
        : undefined;
      if (
        !fresh ||
        !freshPerson ||
        fresh.version !== input.version ||
        (fresh.purchaseRevision ?? 0) !== input.expectedRevision ||
        fresh.status !== voucher.status ||
        fresh.purchaseDelivery?.attemptedAt ||
        ['queued', 'processing', 'synced'].includes(fresh.purchaseSync?.status ?? '')
      )
        throw new HttpError(
          409,
          'Data PV atau sinkronisasi berubah. Muat ulang sebelum menyimpan.',
        );
      if (fresh.status === 'checker' && !canApproveVoucher(fresh, freshPerson))
        throw new HttpError(403, 'PV bukan tugas Checked by Anda.');
      const target = await accurateRepo.destination(fresh.companyId, tx);
      if (target?.databaseId !== review.databaseId || target.targetBranchId !== review.branchId)
        throw new HttpError(409, 'Tujuan Accurate berubah. Periksa kembali mapping.');
      if (
        latest.vouchers.some(
          (other) =>
            other.id !== id &&
            other.purchaseReview?.databaseId === review.databaseId &&
            other.purchaseReview.formNumber.toLocaleLowerCase('id-ID') ===
              review.formNumber.toLocaleLowerCase('id-ID'),
        )
      )
        throw new HttpError(409, 'No. Form sudah digunakan PV lain untuk database Accurate ini.');
      if (
        latest.vouchers.some(
          (other) =>
            other.id !== id &&
            other.companyId === fresh.companyId &&
            other.status !== 'draft' &&
            other.purchaseReview?.vendorNo === review.vendorNo &&
            other.purchaseReview.invoiceNumber.toLocaleLowerCase('id-ID') ===
              review.invoiceNumber.toLocaleLowerCase('id-ID'),
        )
      )
        throw new HttpError(409, 'Invoice pemasok ini sudah digunakan pada PV lain.');
      const updated = reviewedVoucher(fresh, review);
      purchasePayload(updated, review);
      if (
        fresh.purchaseReview &&
        fresh.purchaseReview.databaseId === review.databaseId &&
        fresh.purchaseReview.branchId === review.branchId &&
        purchaseReviewKey(fresh, fresh.purchaseReview) === purchaseReviewKey(updated, review)
      )
        return { id };
      await repo.updateDocument(
        id,
        {
          ...updated,
          purchaseReview: review,
          purchaseHeader: {
            formNumber: review.formNumber,
            invoiceNumber: review.invoiceNumber,
            date: review.date,
            paymentTerm: review.paymentTerm,
            description: review.description,
          },
          purchaseRevision: (fresh.purchaseRevision ?? 0) + 1,
          date: review.date,
          invoiceNumber: review.invoiceNumber,
          invoices: fresh.invoices?.map((line) => ({
            ...line,
            date: review.date,
            invoiceNumber: review.invoiceNumber,
          })),
          purchaseDelivery: undefined,
          purchaseSync: fresh.status === 'ready' ? { status: 'needs_review' } : undefined,
          history: [
            ...fresh.history,
            event(
              freshPerson,
              'Data Faktur Pembelian Accurate diperiksa dan disimpan',
              fresh.version,
              fresh.total !== updated.total
                ? `Rincian PV diperbarui. Total PV ${currencyPrefix(currencyOf(fresh))} ${fresh.total.toLocaleString('id-ID')} menjadi ${currencyPrefix(currencyOf(updated))} ${updated.total.toLocaleString('id-ID')}.`
                : 'Rincian PV dan Faktur Pembelian telah disesuaikan.',
            ),
          ],
        },
        tx,
      );
      return { id };
    },
  );
}

export function retryPurchase(actorId: string, id: string, input: PurchaseRetryInput) {
  return command(
    actorId,
    input.commandId,
    'purchase.retry',
    { id, ...input },
    'pvApprovals',
    async (tx) => {
      const [env, current] = await Promise.all([environment(tx), state(tx)]);
      const voucher = current.vouchers.find((item) => item.id === id);
      if (!voucher || voucher.version !== input.version || voucher.status !== 'ready')
        throw new HttpError(409, 'PV belum selesai approval Direktur atau versinya berubah.');
      const person = personFor(env, actorId, 'checker', voucher.companyId, voucher.department);
      if (current.lists.some((list) => list.voucherIds.includes(id) && list.status !== 'returned'))
        throw new HttpError(409, 'PV sudah digunakan dalam PV List aktif.');
      if (['synced', 'queued', 'processing'].includes(voucher.purchaseSync?.status ?? ''))
        throw new HttpError(409, 'Sinkronisasi sudah berhasil atau sedang berjalan.');
      let delivery;
      try {
        delivery = voucher.purchaseDelivery?.attemptedAt
          ? voucher.purchaseDelivery
          : makePurchaseDelivery(voucher, actorId, 'checker');
      } catch (error) {
        throw new HttpError(
          422,
          error instanceof Error ? error.message : 'Lengkapi data Faktur Pembelian.',
        );
      }
      await repo.updateDocument(
        id,
        {
          ...voucher,
          purchaseDelivery: { ...delivery, actorId, role: 'checker', claimedAt: undefined },
          purchaseSync: { status: 'queued' },
          history: [
            ...voucher.history,
            event(
              person,
              delivery.attemptedAt
                ? 'Hasil pengiriman Accurate diperiksa ulang'
                : 'Faktur Pembelian dikirim ulang ke Accurate',
              voucher.version,
            ),
          ],
        },
        tx,
      );
      return { id };
    },
  );
}
