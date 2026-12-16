import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PVList, PVState, TrackingEvent, Voucher } from '../src/types/pv-workflow.types.js';
import { listProgressVouchers, voucherProgressHistory } from '../src/utils/pv-list-progress.js';

const activity = (id: string, action: string, version = 1): TrackingEvent => ({
  id,
  action,
  version,
  actor: 'Finance',
  role: 'finance',
  at: `2026-12-15T03:00:0${id}Z`,
});
const voucher = (id: string): Voucher => ({
  id,
  number: `PV/PT/2026/${id}`,
  companyId: 'pt',
  department: 'Umum',
  vendor: 'Vendor',
  invoiceNumber: id,
  date: '2026-12-01',
  dueDate: '2026-12-20',
  description: 'Invoice',
  subtotal: 100,
  tax: 0,
  total: 100,
  fileName: 'invoice.pdf',
  sourceKind: 'manual',
  requesterId: 'owner',
  requester: 'Admin',
  status: 'ready',
  version: 4,
  approvals: [],
  history: [],
  createdAt: '2026-12-01T00:00:00Z',
});
const list = (ids: string[], history: TrackingEvent[]): PVList => ({
  id: 'list',
  number: 'PVL/PT/2026/0001',
  companyId: 'pt',
  voucherIds: ids,
  checkedById: 'finance',
  checkedBy: 'Finance',
  status: 'approval',
  approvals: [],
  history,
  version: 1,
  createdAt: '2026-12-15T03:00:00Z',
  notes: '',
});
const state = (vouchers: Voucher[], lists: PVList[]): PVState => ({
  schema: 1,
  revision: 0,
  vouchers,
  lists,
});

test('legacy activity uses its original identity/time and list version without rewriting the PV', () => {
  const pv = voucher('0001');
  const source = list([pv.id], [activity('1', 'PV List diperiksa dan diajukan')]);
  const history = voucherProgressHistory(pv, source);
  assert.equal(pv.history.length, 0);
  assert.equal(history[0].action, 'Masuk List: PV diajukan untuk approval Services dan Direktur');
  assert.equal(history[0].at, source.history[0].at);
  assert.equal(history[0].version, 1);
  assert.equal(history[0].documentNumber, source.number);
  const saved = { ...pv, history };
  assert.deepEqual(voucherProgressHistory(saved, source), history);
  assert.deepEqual(voucherProgressHistory(pv, { ...source, status: 'draft' }), []);
  assert.deepEqual(voucherProgressHistory(voucher('other'), source), []);
});

test('list revision preserves removed PV history and new members do not inherit earlier approvals', () => {
  const oldPV = voucher('0001'),
    newPV = voucher('0002'),
    untouched = voucher('0003');
  const earlier = list(
    [oldPV.id],
    [
      activity('1', 'PV List diperiksa dan diajukan'),
      activity('2', 'PV List dikembalikan ke Admin PV List'),
    ],
  );
  const revised = {
    ...list(
      [newPV.id],
      [...earlier.history, activity('3', 'PV List direvisi dan diajukan kembali', 2)],
    ),
    version: 2,
  };
  const updates = listProgressVouchers(
    state([oldPV, newPV, untouched], [earlier]),
    state([oldPV, newPV, untouched], [revised]),
    revised,
  );
  assert.equal(updates.length, 2);
  const removed = updates.find((item) => item.id === oldPV.id)!;
  assert.equal(removed.history.length, 3);
  assert.equal(removed.history.at(-1)?.action, 'PV dikeluarkan dari PV List');
  assert.deepEqual(voucherProgressHistory(removed), removed.history);
  const added = updates.find((item) => item.id === newPV.id)!;
  assert.equal(added.history.length, 1);
  assert.equal(added.history[0].version, 2);
  assert.deepEqual(voucherProgressHistory(added, revised), added.history);
  const approved = {
    ...revised,
    status: 'processing' as const,
    history: [
      ...revised.history,
      activity('4', 'Approval lengkap. Pembayaran masuk status Proses', 2),
    ],
  };
  const later = listProgressVouchers(
    state(updates, [revised]),
    state(updates, [approved]),
    approved,
  );
  assert.equal(later.length, 1);
  assert.equal(later[0].id, newPV.id);
  assert.equal(later[0].history.at(-1)?.action, 'Pembayaran Diproses');
  assert.equal(later[0].version, 4);
});
