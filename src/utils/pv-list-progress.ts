import type { PVList, PVState, TrackingEvent, Voucher } from '../types/pv-workflow.types.js';

const prefix = (list: PVList) => `pv-list:${list.id}:`;

function listEvent(list: PVList, item: TrackingEvent): TrackingEvent {
  const actions: Record<string, string> = {
    'PV List diperiksa dan diajukan':
      'Masuk List: PV diajukan untuk approval Services dan Direktur',
    'PV List direvisi dan diajukan kembali': 'Masuk List: PV List direvisi dan diajukan kembali',
    'Approval lengkap. Pembayaran masuk status Proses': 'Pembayaran Diproses',
    'Pembayaran ditandai Selesai': 'Pembayaran Selesai',
  };
  return {
    ...item,
    id: prefix(list) + item.id,
    action: actions[item.action] ?? item.action,
    documentNumber: list.number,
  };
}

function mergeHistory(...groups: TrackingEvent[][]): TrackingEvent[] {
  const entries = new Map<string, TrackingEvent>();
  for (const item of groups.flat()) if (!entries.has(item.id)) entries.set(item.id, item);
  return [...entries.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Read legacy list activity without rewriting signed PVs or granting access to the full list. */
export function voucherProgressHistory(voucher: Voucher, list?: PVList): TrackingEvent[] {
  if (
    !list ||
    list.status === 'draft' ||
    !list.voucherIds.includes(voucher.id) ||
    voucher.history.some((item) => item.id.startsWith(prefix(list)))
  )
    return voucher.history;
  return mergeHistory(
    voucher.history,
    list.history.map((item) => listEvent(list, item)),
  );
}

/** Persist membership changes and new list events with each affected PV in the same command. */
export function listProgressVouchers(before: PVState, after: PVState, list: PVList): Voucher[] {
  const previous = before.lists.find((item) => item.id === list.id);
  const previousEvents = new Set(previous?.history.map((item) => item.id));
  const changes = list.history.filter((item) => !previousEvents.has(item.id));
  const involved = new Set([...(previous?.voucherIds ?? []), ...list.voucherIds]);
  return after.vouchers
    .filter((voucher) => involved.has(voucher.id))
    .map((voucher) => {
      const included = list.voucherIds.includes(voucher.id);
      const history = previous?.voucherIds.includes(voucher.id)
        ? voucherProgressHistory(voucher, previous)
        : voucher.history;
      const latest = changes.at(-1);
      const events = included
        ? changes.map((item) => listEvent(list, item))
        : latest
          ? [
              {
                ...listEvent(list, latest),
                id: prefix(list) + latest.id + ':removed',
                action: 'PV dikeluarkan dari PV List',
                note: 'PV kembali tersedia untuk disusun ke PV List berikutnya.',
              },
            ]
          : [];
      return { ...voucher, history: mergeHistory(history, events) };
    });
}
