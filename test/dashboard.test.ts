import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDatabase, closeTestDatabases } from './helpers/mysql-database.js';
import type { InvoicePayment } from '../src/types/invoice.types.js';

process.env.DATABASE_URL = await createTestDatabase();
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
process.env.RUN_WORKER = 'false';
const { db, closeDb } = await import('../src/db/index.js');
const { migrate } = await import('../src/db/migrate.js');
const { branches, user, importBatches, importFiles, importRows, invoices, accurateDeliveries, accurateInvoiceChecks, accurateReceipts } = await import('../src/db/schema/index.js');
const { emptyCandidate } = await import('../src/utils/import-validation.js');
const { deliveryFingerprint } = await import('../src/utils/invoice-reconciliation.js');
const { receiptSourceGroups } = await import('../src/utils/receipt-amounts.js');
const { simulationReceiptDatabase } = await import('../src/utils/receipt-mode.js');
const { getDashboard } = await import('../src/services/dashboard.service.js');
const { invoiceFiltersSchema } = await import('../src/validations/invoices.validation.js');
const { dashboardPeriod } = await import('../src/utils/dashboard-metrics.js');
const now = new Date('2026-12-03T05:00:00Z');
const payment = (id: string, amount = 100): InvoicePayment => ({ id, amount, method: 'qris', paidAt: now.toISOString() });

before(async () => {
  await migrate();
  await db.insert(user).values({ id: 'dashboard-user', name: 'Test', email: 'dashboard@example.test', role: 'super_admin' });
});
after(async () => { await closeDb(); await closeTestDatabases(); });

async function company() {
  const id = randomUUID();
  await db.insert(branches).values({ id, name: id, centerId: id, accurateDatabaseId: 'test', accurateBranchId: '300' });
  return id;
}
async function fixture(options: {
  branchId?: string; syncStatus?: string; live?: boolean; errors?: string[]; payments?: InvoicePayment[];
  batchStatus?: string; uploadedAt?: Date; number?: string;
} = {}) {
  const branchId = options.branchId ?? await company();
  const batchId = randomUUID(), fileId = randomUUID(), rowId = randomUUID(), id = randomUUID();
  const candidate = {
    ...emptyCandidate('PDF'), sourceId: id, number: options.number ?? `INV-${id}`, customer: 'Customer', customerId: 'customer',
    date: '2026-12-03', businessStatus: 'CLOSED' as const, subtotal: 100, total: 100,
    totalPaid: options.payments?.reduce((sum, row) => sum + row.amount, 0) ?? 0,
    outstanding: 100 - (options.payments?.reduce((sum, row) => sum + row.amount, 0) ?? 0),
    items: [{ id: 'item', name: 'Treatment', quantity: 1, unitPrice: 100, discount: 0, tax: 0, mapped: true, kind: 'service' as const }],
    payments: options.payments ?? [], errors: options.errors ?? [],
  };
  await db.insert(importBatches).values({ id: batchId, branchId, uploaderId: 'dashboard-user', status: options.batchStatus ?? (options.syncStatus ? 'SUBMITTED' : 'PREVIEW'), createdAt: options.uploadedAt ?? now });
  await db.insert(importFiles).values({ id: fileId, batchId, name: 'source.pdf', storedName: fileId, hash: id, size: 100, format: 'PDF' });
  if (options.syncStatus) {
    await db.insert(invoices).values({
      id, sourceId: id, number: candidate.number, branchId, customer: candidate.customer, customerId: candidate.customerId,
      date: now, businessStatus: 'CLOSED', paymentStatus: 'PAID', syncStatus: options.syncStatus,
      total: 100, outstanding: candidate.outstanding, items: candidate.items, payments: candidate.payments,
    });
    if (options.live !== false && !options.syncStatus.startsWith('LOCAL_ONLY'))
      await db.insert(accurateDeliveries).values({
        invoiceId: id, branchId, databaseId: 'test', targetBranchId: '300', sourceVersion: 1,
        requestedNumber: candidate.number, payload: {}, expectedTotal: 100,
        status: options.syncStatus === 'SYNCED' ? 'SUCCEEDED' : options.syncStatus === 'PROCESSING' ? 'SENDING' : options.syncStatus,
        attemptedAt: options.syncStatus === 'PENDING' ? null : now,
        targetId: options.syncStatus === 'SYNCED' ? id : null,
        targetNumber: options.syncStatus === 'SYNCED' ? candidate.number : null,
      });
  }
  await db.insert(importRows).values({ id: rowId, batchId, fileId, position: 1, candidate, status: options.syncStatus ? 'QUEUED' : 'REVIEW', invoiceId: options.syncStatus ? id : null });
  return { id, rowId, fileId, batchId, branchId, candidate };
}
const report = (branch: string) => getDashboard(invoiceFiltersSchema.parse({ branch, days: 30 }), { role: 'finance' }, now);

async function receipt(source: Awaited<ReturnType<typeof fixture>>, status: string, options: { amount?: number; sequence?: number; simulation?: boolean } = {}) {
  const group = receiptSourceGroups(source.candidate.payments)[0];
  const sequence = options.sequence ?? 0, id = randomUUID();
  await db.insert(accurateReceipts).values({
    id, invoiceId: source.id, branchId: source.branchId,
    databaseId: options.simulation ? simulationReceiptDatabase(source.branchId) : 'test', targetBranchId: '300',
    sourceKey: sequence ? randomBytes(32).toString('hex') : group.key, paymentSourceKey: group.key,
    receiptSequence: sequence, sourceFingerprint: group.fingerprint, sourcePayments: group.payments, sourceMethod: group.method,
    grossAmount: options.amount ?? 100, number: `RC-${id}`, paymentDate: '2026-12-03', status,
    targetId: status === 'SUCCEEDED' ? id : null, targetNumber: status === 'SUCCEEDED' ? `RC-${id}` : null,
    attemptedAt: ['SUCCEEDED', 'SENDING', 'NEEDS_REVIEW'].includes(status) ? now : null,
  });
  return id;
}

test('unrelated seed/demo records do not mask the one invalid uploaded invoice', async () => {
  const branchId = await company();
  for (let index = 0; index < 36; index++) {
    const id = randomUUID();
    await db.insert(invoices).values({ id, sourceId: id, number: `DEMO-${id}`, branchId, customer: 'Demo', customerId: 'demo', date: now, businessStatus: 'CLOSED', paymentStatus: 'PAID', syncStatus: index < 4 ? 'FAILED' : index < 12 ? 'PENDING' : 'SYNCED', total: 100, outstanding: 0, items: [], payments: [] });
  }
  await fixture({ branchId, errors: ['Subtotal tidak sesuai dokumen sumber.'] });
  const result = await report(branchId);
  assert.equal(result.summary.total, 1);
  assert.equal(result.summary.failed, 1);
  assert.equal(result.summary.pending, 0);
  assert.equal(result.rate, 0);
  assert.equal(result.health.completed, 0);
});

test('invoice states classify drafts, actual queue/sending/results, local records and simulations separately', async () => {
  for (const [status, live, expected] of [
    [undefined, true, 'pending'], ['PENDING', true, 'pending'], ['PROCESSING', true, 'processing'],
    ['SYNCED', true, 'synced'], ['FAILED', true, 'failed'], ['NEEDS_REVIEW', true, 'failed'],
    ['SYNCED', false, 'simulation'], ['FAILED', false, 'simulation'], ['LOCAL_ONLY', true, 'local'], ['LOCAL_ONLY_CONSULTATION', true, 'local'],
  ] as const) {
    const source = await fixture({ syncStatus: status, live });
    const result = await report(source.branchId);
    assert.equal(result.summary.total, 1, `${status}/${live}`);
    assert.equal(result.summary[expected], 1, `${status}/${live}`);
    assert.equal(result.summary.pending + result.summary.processing + result.summary.synced + result.summary.failed + result.summary.local + result.summary.simulation, 1);
  }
});

test('reuploads and duplicate references count an invoice once and retain its actual success', async () => {
  const source = await fixture({ syncStatus: 'SYNCED' });
  await fixture({ branchId: source.branchId, number: source.candidate.number });
  const result = await report(source.branchId);
  assert.equal(result.summary.total, 1);
  assert.equal(result.summary.synced, 1);
  assert.equal(result.recent.length, 1);
});

test('deleted, archived, and deleted-row uploads are excluded without deleting their source records', async () => {
  const first = await fixture({ syncStatus: 'SYNCED', batchStatus: 'DELETED' });
  await fixture({ branchId: first.branchId, syncStatus: 'FAILED', batchStatus: 'ARCHIVED' });
  const last = await fixture({ branchId: first.branchId });
  await db.update(importRows).set({ status: 'DELETED' }).where(eq(importRows.id, last.rowId));
  assert.equal((await report(first.branchId)).summary.total, 0);
  assert.ok(await db.query.invoices.findFirst({ where: eq(invoices.id, first.id) }));
});

test('current sync failures override historical success and stale observations are ignored', async () => {
  const source = await fixture({ syncStatus: 'SYNCED' });
  const delivery = await db.query.accurateDeliveries.findFirst({ where: eq(accurateDeliveries.invoiceId, source.id) });
  assert.ok(delivery);
  await db.insert(accurateInvoiceChecks).values({ invoiceId: source.id, status: 'MISSING', message: 'Faktur tidak tersedia.', fingerprint: deliveryFingerprint(delivery) });
  assert.equal((await report(source.branchId)).summary.failed, 1);
  assert.equal((await report(source.branchId)).rate, 0);
  await db.update(accurateInvoiceChecks).set({ fingerprint: 'outdated' }).where(eq(accurateInvoiceChecks.invoiceId, source.id));
  assert.equal((await report(source.branchId)).summary.synced, 1);
});

test('eligible payment sources not yet reviewed count as waiting receipts without creating drafts', async () => {
  const source = await fixture({ syncStatus: 'SYNCED', payments: [payment(randomUUID())] });
  const result = await report(source.branchId);
  assert.equal(result.summary.total, 2);
  assert.equal(result.summary.invoices, 1);
  assert.equal(result.summary.receipts, 1);
  const scoped = (menus: ('imports' | 'receipts')[]) =>
    getDashboard(invoiceFiltersSchema.parse({ branch: source.branchId, days: 30 }),
      { role: 'employee', access: [{ workspace: 'recap', menus: ['dashboard', ...menus] }] }, now);
  const receipts = await scoped(['receipts']);
  assert.equal(receipts.summary.total, 1);
  assert.equal(receipts.summary.invoices, 0);
  assert.deepEqual(receipts.recent, []);
  assert.equal(receipts.health.completed, 0);
  const invoices = await scoped(['imports']);
  assert.equal(invoices.summary.total, 1);
  assert.equal(invoices.summary.receipts, 0);
  const empty = await scoped([]);
  assert.equal(empty.summary.total, 0);
  assert.deepEqual(empty.recent, []);
  assert.equal(result.summary.pending, 1);
  assert.equal(result.rate, 100);
  assert.equal((await db.select().from(accurateReceipts)).length, 0);
});

test('receipt drafts and queues wait while only SENDING counts as processing', async () => {
  for (const status of ['DRAFT', 'QUEUED', 'SENDING']) {
    const source = await fixture({ syncStatus: 'SYNCED', payments: [payment(randomUUID())] });
    await receipt(source, status);
    const result = await report(source.branchId);
    assert.equal(result.breakdown.receipt[status === 'SENDING' ? 'processing' : 'pending'], 1, status);
    assert.equal(result.hasActiveWork, status !== 'DRAFT');
  }
});

test('partial and multi-stage receipts remain a single waiting workflow until fully settled', async () => {
  const source = await fixture({ syncStatus: 'SYNCED', payments: [payment(randomUUID())] });
  await receipt(source, 'SUCCEEDED', { amount: 40 });
  let result = await report(source.branchId);
  assert.equal(result.summary.total, 2);
  assert.equal(result.summary.partial, 1);
  assert.equal(result.breakdown.receipt.pending, 1);
  await receipt(source, 'SUCCEEDED', { amount: 60, sequence: 1 });
  result = await report(source.branchId);
  assert.equal(result.summary.total, 2);
  assert.equal(result.summary.synced, 2);
  assert.equal(result.summary.partial, 0);
});

test('health uses actual completed outcomes, excludes drafts/local/simulation and distinguishes receipt failures', async () => {
  const source = await fixture({ syncStatus: 'SYNCED', payments: [payment(randomUUID())] });
  await receipt(source, 'NEEDS_REVIEW');
  await fixture({ branchId: source.branchId });
  await fixture({ branchId: source.branchId, syncStatus: 'LOCAL_ONLY' });
  await fixture({ branchId: source.branchId, syncStatus: 'SYNCED', live: false });
  const result = await report(source.branchId);
  assert.equal(result.summary.total, 5);
  assert.equal(result.summary.synced, 1);
  assert.equal(result.summary.failed, 1);
  assert.equal(result.breakdown.invoice.failed, 0);
  assert.equal(result.breakdown.receipt.failed, 1);
  assert.equal(result.rate, 50);
  assert.deepEqual(result.health, { completed: 2, synced: 1, failed: 1, excluded: 3 });
});

test('simulated receipts are not counted as actual successful deliveries', async () => {
  const source = await fixture({ syncStatus: 'SYNCED', payments: [payment(randomUUID())] });
  await receipt(source, 'SUCCEEDED', { simulation: true });
  const result = await report(source.branchId);
  assert.equal(result.breakdown.receipt.synced, 0);
  assert.equal(result.breakdown.receipt.simulation, 1);
});

test('calendar periods use inclusive WIB upload days and exclude future uploads', async () => {
  assert.deepEqual(dashboardPeriod(30, now), { from: '2026-11-04', to: '2026-12-03' });
  const source = await fixture({ uploadedAt: new Date('2026-11-03T16:59:59Z') });
  await fixture({ branchId: source.branchId, uploadedAt: new Date('2026-11-03T17:00:00Z') });
  await fixture({ branchId: source.branchId, uploadedAt: new Date('2026-12-03T16:59:59Z') });
  await fixture({ branchId: source.branchId, uploadedAt: new Date('2026-12-03T17:00:00Z') });
  assert.equal((await report(source.branchId)).summary.total, 2);
});

test('same invoice numbers in different companies remain separate and missing branches stay empty', async () => {
  const a = await fixture({ number: 'SHARED-NUMBER' });
  const b = await fixture({ number: 'SHARED-NUMBER' });
  assert.equal((await report(a.branchId)).summary.total, 1);
  assert.equal((await report(b.branchId)).summary.total, 1);
  const empty = await report('missing');
  assert.equal(empty.summary.total, 0);
  assert.equal(empty.health.completed, 0);
  assert.equal(empty.rate, 0);
});
