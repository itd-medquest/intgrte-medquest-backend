import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { randomUUID, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { eq } from 'drizzle-orm';
import { createTestDatabase, closeTestDatabases } from './helpers/mysql-database.js';
import { emptyCandidate } from '../src/utils/import-validation.js';

Object.assign(process.env, {
  DATABASE_URL: await createTestDatabase(),
  NODE_ENV: 'test',
  IMPORT_PACKAGE_TAX_POLICY: 'proportional',
  RUN_WORKER: 'false',
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  FRONTEND_URL: 'http://localhost:3000',
});
const { db, closeDb } = await import('../src/db/index.js');
const { migrate } = await import('../src/db/migrate.js');
const s = await import('../src/db/schema/index.js');
const sync = await import('../src/services/invoice-reconciliation.service.js');
const receipts = await import('../src/services/receipts.service.js');
const delivery = await import('../src/services/receipt-delivery.service.js');
const worker = await import('../src/services/sync.service.js');
const { app } = await import('../src/app.js');
const { encrypt } = await import('../src/utils/encryption.js');
const { hashPassword } = await import('better-auth/crypto');
const { receiptSourceGroups } = await import('../src/utils/receipt-amounts.js');
const { getImport, correctImportItem, markImportRowReviewed, submitImport, deleteImport } =
  await import('../src/services/import.service.js');
const { getImportOverview } = await import('../src/services/import-overview.service.js');
const { importOverviewQuerySchema } =
  await import('../src/validations/import-overview.validation.js');
const nativeFetch = globalThis.fetch;
const actorId = randomUUID();
const cookies: Record<string, string> = {};
type Remote = {
  id: string;
  number: string;
  totalAmount: number;
  primeOwing: number;
  branchId: number;
  customerId: number;
  currencyId: number;
  customer: { id: number; customerNo: string };
  currency: { id: number; code: string };
  transDate: string;
};
const remote = new Map<string, Remote>();
let writes = 0,
  reads = 0,
  serial = 1000,
  mode = 'normal',
  databaseId = '99';
let readHook: (() => Promise<void>) | undefined;
let server: Server,
  base = '';
const accounts = [
  {
    id: 101,
    no: '110101',
    name: 'Test Bank',
    accountType: 'CASH_BANK',
    suspended: false,
    currency: { id: 50, code: 'IDR' },
  },
  {
    id: 201,
    no: '610001',
    name: 'Test Fee',
    accountType: 'EXPENSE',
    suspended: false,
    currency: { id: 50, code: 'IDR' },
  },
];
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (!url.hostname.endsWith('.accurate.id')) return nativeFetch(input, init);
  reads++;
  if (readHook) {
    const hook = readHook;
    readHook = undefined;
    await hook();
  }
  if (url.pathname === '/api/api-token.do')
    return Response.json({
      s: true,
      d: { database: { id: databaseId, alias: 'Test', host: 'https://public.accurate.id' } },
    });
  if (url.pathname.endsWith('/sales-invoice/list.do')) {
    if (mode === 'network') throw new Error('Offline');
    if (mode === 'denied')
      return Response.json({ s: false, d: ['Tidak memiliki hak akses'] }, { status: 403 });
    if (mode === 'malformed') return Response.json({ s: true, d: null });
    return Response.json({
      s: true,
      d: [...remote.values()]
        .filter((row) => row.number === url.searchParams.get('filter.number.val'))
        .map((row) => ({ id: row.id, number: row.number })),
    });
  }
  if (url.pathname.endsWith('/sales-invoice/detail.do')) {
    const row = remote.get(url.searchParams.get('id') ?? '');
    return Response.json(
      row ? { s: true, d: row } : { s: false, d: ['Faktur Penjualan tidak tepat'] },
    );
  }
  if (url.pathname.endsWith('/glaccount/detail.do'))
    return Response.json({
      s: true,
      d: accounts.find((row) => String(row.id) === url.searchParams.get('id')),
    });
  if (url.pathname.endsWith('/glaccount/list.do')) return Response.json({ s: true, d: accounts });
  if (url.pathname.endsWith('/sales-invoice/save.do')) {
    writes++;
    if (mode === 'reject-invoice-save' || mode === 'reject-invoice-server')
      return Response.json(
        { s: false, d: ['Mapping item belum sesuai'] },
        { status: mode === 'reject-invoice-server' ? 500 : 200 },
      );
    const body = new URLSearchParams(String(init?.body));
    assert.equal(init?.method, 'POST');
    assert.equal(body.has('id'), false);
    let total = 0;
    for (let i = 0; body.has(`detailItem[${i}].itemNo`); i++)
      total +=
        Number(body.get(`detailItem[${i}].quantity`)) *
        Number(body.get(`detailItem[${i}].unitPrice`));
    const row: Remote = {
      id: String(++serial),
      number: body.get('number')!,
      totalAmount: total,
      primeOwing: total,
      branchId: 300,
      customerId: 501,
      currencyId: 50,
      customer: { id: 501, customerNo: body.get('customerNo')! },
      currency: { id: 50, code: 'IDR' },
      transDate: body.get('transDate')!,
    };
    remote.set(row.id, row);
    if (mode === 'timeout-after-save') throw new Error('Lost response after commit');
    return Response.json({ s: true, r: { id: row.id } });
  }
  throw new Error(`Unexpected vendor route: ${url.pathname}`);
};

before(async () => {
  await migrate();
  const password = randomBytes(24).toString('hex');
  const hash = await hashPassword(password);
  await db.insert(s.integrationConfigs).values({
    id: 'accurate',
    enabled: true,
    encryptedSecret: encrypt(
      JSON.stringify({
        version: 1,
        apiToken: randomBytes(24).toString('hex'),
        signatureSecret: randomBytes(24).toString('hex'),
        mode: 'live',
        taxPolicy: 'gross-no-tax',
      }),
    ),
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test address');
  base = `http://127.0.0.1:${address.port}`;
  for (const role of ['finance', 'super_admin', 'viewer']) {
    const id = role === 'finance' ? actorId : randomUUID();
    const email = `${role}@reconciliation.example.test`;
    await db.insert(s.user).values({ id, name: role, email, role, active: true });
    await db.insert(s.account).values({
      id: randomUUID(),
      userId: id,
      accountId: id,
      providerId: 'credential',
      password: hash,
    });
    const response = await nativeFetch(base + '/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(response.status, 200);
    cookies[role] = response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
  }
});
after(async () => {
  globalThis.fetch = nativeFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDb();
  await closeTestDatabases();
});

async function fixture() {
  mode = 'normal';
  databaseId = '99';
  readHook = undefined;
  const invoiceId = randomUUID(),
    branchId = randomUUID(),
    batchId = randomUUID(),
    fileId = randomUUID(),
    rowId = randomUUID();
  const targetId = String(++serial),
    number = `SYNC-${serial}`,
    receiptNumber = `RECEIPT-${serial}`;
  const items = [
    {
      id: 'item',
      name: 'Service',
      kind: 'service' as const,
      quantity: 1,
      unitPrice: 199000,
      discount: 0,
      tax: 0,
      mapped: true,
    },
  ];
  const payments = [
    {
      id: `${invoiceId}:receipt:${receiptNumber}:1`,
      amount: 199000,
      method: 'qris' as const,
      paidAt: '2026-11-06T00:00:00+07:00',
    },
  ];
  await db.insert(s.branches).values({
    id: branchId,
    name: number,
    centerId: number,
    accurateDatabaseId: '99',
    accurateBranchId: '300',
  });
  await db.insert(s.accurateDestinations).values({
    branchId,
    databaseId: '99',
    databaseName: 'Test',
    targetBranchId: '300',
    targetBranchName: 'Test',
  });
  await db.insert(s.invoices).values({
    id: invoiceId,
    sourceId: invoiceId,
    branchId,
    number,
    customer: 'Customer',
    customerId: 'CUSTOMER',
    date: new Date('2026-11-06T00:00:00+07:00'),
    businessStatus: 'CLOSED',
    paymentStatus: 'PAID',
    syncStatus: 'SYNCED',
    total: 199000,
    outstanding: 0,
    items,
    payments,
  });
  const payload = {
    number,
    customerNo: 'CUSTOMER',
    branchId: '300',
    transDate: '06/11/2026',
    currencyCode: 'IDR',
    'detailItem[0].itemNo': 'SERVICE',
    'detailItem[0].quantity': '1',
    'detailItem[0].unitPrice': '199000',
  };
  await db.insert(s.accurateDeliveries).values({
    invoiceId,
    branchId,
    databaseId: '99',
    targetBranchId: '300',
    sourceVersion: 1,
    requestedNumber: number,
    payload,
    expectedTotal: 199000,
    status: 'SUCCEEDED',
    attemptedAt: new Date('2026-11-20T00:00:00Z'),
    targetId,
    targetNumber: number,
  });
  await db
    .insert(s.importBatches)
    .values({ id: batchId, branchId, uploaderId: actorId, status: 'SUBMITTED' });
  await db.insert(s.importFiles).values({
    id: fileId,
    batchId,
    name: 'source.pdf',
    storedName: 'isolated.pdf',
    hash: 'test',
    size: 1,
    format: 'PDF',
  });
  const candidate = {
    ...emptyCandidate('PDF'),
    accurateSelection: {
      databaseId: '99',
      targetBranchId: '300',
      customer: { id: '501', code: 'CUSTOMER', name: 'Customer' },
      items: { item: { id: '601', code: 'SERVICE', name: 'Service', unitName: 'Unit' } },
    },
    sourceId: invoiceId,
    sourceInvoiceNumber: number,
    number: receiptNumber,
    customer: 'Customer',
    customerId: 'CUSTOMER',
    businessStatus: 'CLOSED',
    date: '2026-11-06',
    subtotal: 199000,
    total: 199000,
    totalPaid: 199000,
    outstanding: 0,
    items,
    payments,
  };
  await db
    .insert(s.importRows)
    .values({ id: rowId, batchId, fileId, position: 1, candidate, status: 'QUEUED', invoiceId });
  const target: Remote = {
    id: targetId,
    number,
    totalAmount: 199000,
    primeOwing: 199000,
    branchId: 300,
    customerId: 501,
    currencyId: 50,
    customer: { id: 501, customerNo: 'CUSTOMER' },
    currency: { id: 50, code: 'IDR' },
    transDate: '06/11/2026',
  };
  remote.set(targetId, target);
  const mappingId = randomUUID();
  await db.insert(s.receiptAccountMappings).values({
    id: mappingId,
    branchId,
    databaseId: '99',
    bank: 'BCA',
    method: 'QRIS',
    accountId: '101',
    accountNo: '110101',
    accountName: 'Test Bank',
    feeAccountId: '201',
    feeAccountNo: '610001',
    feeAccountName: 'Test Fee',
  });
  const draft = await receipts.prepareReceipt(
    invoiceId,
    receiptSourceGroups(payments)[0].key,
    actorId,
  );
  const saved = await receipts.saveReceiptDraft(
    draft.id,
    {
      version: draft.version,
      mappingId,
      mappingVersion: 1,
      paymentDate: '2026-11-07',
      paymentReference: receiptNumber,
      notes: 'Keep this note',
    },
    actorId,
  );
  return {
    invoiceId,
    branchId,
    batchId,
    rowId,
    target,
    payload,
    draft: saved,
    scope: { batchId, rowId, version: 1, actorId },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const stored = async (f: Fixture) =>
  (
    await db
      .select()
      .from(s.accurateDeliveries)
      .where(eq(s.accurateDeliveries.invoiceId, f.invoiceId))
  )[0];
function recreate(f: Fixture) {
  remote.delete(f.target.id);
  const target = { ...f.target, id: String(++serial) };
  remote.set(target.id, target);
  return target;
}

test('an unchanged live invoice is checked without writes or losing historical success', async () => {
  const f = await fixture(),
    priorWrites = writes;
  const result = await sync.checkInvoice(f.scope);
  assert.equal(result.status, 'MATCHED');
  assert.equal(writes, priorWrites);
  assert.equal((await stored(f)).targetId, f.target.id);
  assert.equal((await getImport(f.batchId)).rows[0].accurateSync?.status, 'MATCHED');
});

test('recreated invoice relinks only after confirmation and restores the existing receipt balance without changing its source or rate', async () => {
  const f = await fixture(),
    newer = recreate(f),
    priorWrites = writes;
  const before = await receipts.receiptDetail(f.draft.id);
  assert.equal(before.balance, null);
  assert.match(before.delivery.message, /lakukan Sync/);
  assert.equal(before.invoice.sourceBatch?.batchId, f.batchId);
  const check = await sync.checkInvoice(f.scope);
  assert.equal(check.status, 'RELINK_REQUIRED');
  assert.equal((await stored(f)).targetId, f.target.id);
  assert.equal((await getImport(f.batchId)).rows[0].accurateSync?.canRelink, true);
  await sync.resolveInvoice(f.scope, check.version, 'relink');
  assert.equal((await stored(f)).targetId, newer.id);
  assert.equal(writes, priorWrites);
  const after = await receipts.receiptDetail(f.draft.id);
  assert.equal(after.balance?.outstanding, 199000);
  assert.equal(after.delivery.enabled, true);
  assert.deepEqual(after.draft, before.draft);
  const archives = await db
    .select()
    .from(s.accurateDeliveryArchives)
    .where(eq(s.accurateDeliveryArchives.invoiceId, f.invoiceId));
  assert.equal(archives.length, 1);
  assert.equal(archives[0].snapshot.targetId, f.target.id);
  assert.deepEqual(archives[0].snapshot.payload, f.payload);
  await assert.rejects(sync.resolveInvoice(f.scope, check.version, 'relink'), /Sync berubah/);
});

test('confirmed missing invoice queues one archived new delivery and preserves the receipt draft', async () => {
  const f = await fixture();
  remote.delete(f.target.id);
  const check = await sync.checkInvoice(f.scope),
    priorWrites = writes;
  assert.equal(check.status, 'MISSING');
  assert.equal((await stored(f)).status, 'SUCCEEDED');
  const overview = await getImportOverview(importOverviewQuerySchema.parse({ branch: f.branchId }));
  assert.equal(overview.summary.failed, 1);
  assert.equal(overview.summary.sent, 0);
  const results = await Promise.allSettled([
    sync.resolveInvoice(f.scope, check.version, 'resubmit'),
    sync.resolveInvoice(f.scope, check.version, 'resubmit'),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(writes, priorWrites);
  assert.equal((await db.select().from(s.jobs).where(eq(s.jobs.invoiceId, f.invoiceId))).length, 1);
  assert.equal(await worker.processOne(), true);
  assert.equal(writes, priorWrites + 1);
  assert.notEqual((await stored(f)).targetId, f.target.id);
  assert.equal((await stored(f)).status, 'SUCCEEDED');
  const batch = await getImport(f.batchId);
  assert.equal(batch.rows[0].accurateSync?.status, 'MATCHED');
  assert.equal((await receipts.receiptDetail(f.draft.id)).delivery.enabled, true);
});

test('a remote invoice appearing before confirmation or before the worker prevents a duplicate financial write', async () => {
  const f = await fixture();
  remote.delete(f.target.id);
  const check = await sync.checkInvoice(f.scope),
    priorWrites = writes;
  recreate(f);
  await assert.rejects(
    sync.resolveInvoice(f.scope, check.version, 'resubmit'),
    /Kondisi faktur.*berubah/,
  );
  assert.equal(writes, priorWrites);
  assert.equal((await stored(f)).targetId, f.target.id);
  remote.delete([...remote.values()].find((row) => row.number === f.target.number)!.id);
  const second = await sync.checkInvoice(f.scope);
  await sync.resolveInvoice(f.scope, second.version, 'resubmit');
  recreate(f);
  await worker.processOne();
  assert.equal(writes, priorWrites);
  assert.equal((await stored(f)).status, 'NEEDS_REVIEW');
});

test('a resubmission with a lost response reconciles its committed invoice without a second POST', async () => {
  const f = await fixture();
  remote.delete(f.target.id);
  const check = await sync.checkInvoice(f.scope);
  const priorWrites = writes;
  await sync.resolveInvoice(f.scope, check.version, 'resubmit');
  mode = 'timeout-after-save';
  await worker.processOne();
  assert.equal(writes, priorWrites + 1);
  assert.equal((await stored(f)).status, 'NEEDS_REVIEW');
  assert.ok((await stored(f)).attemptedAt);
  mode = 'normal';
  await worker.enqueue(f.invoiceId, actorId);
  await worker.processOne();
  assert.equal(writes, priorWrites + 1);
  assert.equal((await stored(f)).status, 'SUCCEEDED');
  assert.equal((await getImport(f.batchId)).rows[0].accurateSync?.status, 'MATCHED');
  assert.equal(
    (
      await db
        .select()
        .from(s.accurateDeliveryArchives)
        .where(eq(s.accurateDeliveryArchives.invoiceId, f.invoiceId))
    ).length,
    1,
  );
});

for (const state of ['network', 'denied', 'malformed'])
  test(`${state} failure is not classified as a missing invoice`, async () => {
    const f = await fixture();
    remote.delete(f.target.id);
    mode = state;
    const check = await sync.checkInvoice(f.scope);
    assert.equal(check.status, 'ERROR');
    assert.equal((await getImport(f.batchId)).rows[0].accurateSync?.canResubmit, false);
    await assert.rejects(sync.resolveInvoice(f.scope, check.version, 'resubmit'), /Sync berubah/);
  });

for (const field of ['total', 'customer', 'branch', 'currency', 'date'])
  test(`a recreated invoice with a different ${field} cannot be adopted`, async () => {
    const f = await fixture(),
      target = recreate(f);
    if (field === 'total') target.totalAmount++;
    if (field === 'customer') target.customer = { id: 502, customerNo: 'OTHER' };
    if (field === 'branch') target.branchId++;
    if (field === 'currency') target.currency = { id: 51, code: 'USD' };
    if (field === 'date') target.transDate = '07/11/2026';
    assert.equal((await sync.checkInvoice(f.scope)).status, 'DIFFERENT');
    assert.equal((await stored(f)).targetId, f.target.id);
  });

test('a renamed original and duplicate-number matches are held without authorizing a new invoice', async () => {
  const f = await fixture();
  f.target.number += '-RENAMED';
  assert.equal((await sync.checkInvoice(f.scope)).status, 'DIFFERENT');
  f.target.number = f.payload.number;
  remote.set(String(++serial), { ...f.target, id: String(serial) });
  assert.equal((await sync.checkInvoice(f.scope)).status, 'ERROR');
});

for (const status of ['SUCCEEDED', 'QUEUED', 'SENDING', 'NEEDS_REVIEW'])
  test(`${status} receipt prevents reference changes`, async () => {
    const f = await fixture();
    recreate(f);
    await db
      .update(s.accurateReceipts)
      .set({
        status,
        ...(status === 'SUCCEEDED' || status === 'NEEDS_REVIEW' ? { attemptedAt: new Date() } : {}),
      })
      .where(eq(s.accurateReceipts.id, f.draft.id));
    assert.equal((await sync.checkInvoice(f.scope)).status, 'HELD');
    assert.equal((await stored(f)).targetId, f.target.id);
  });

test('a receipt queued after Sync blocks confirmation, and stale versions never replace the reference', async () => {
  const f = await fixture();
  recreate(f);
  const check = await sync.checkInvoice(f.scope);
  await db
    .update(s.accurateReceipts)
    .set({ status: 'QUEUED' })
    .where(eq(s.accurateReceipts.id, f.draft.id));
  await assert.rejects(
    sync.resolveInvoice(f.scope, check.version, 'relink'),
    /penerimaan.*diproses/i,
  );
  await db
    .update(s.accurateReceipts)
    .set({ status: 'DRAFT' })
    .where(eq(s.accurateReceipts.id, f.draft.id));
  await sync.checkInvoice(f.scope);
  await assert.rejects(sync.resolveInvoice(f.scope, check.version, 'relink'), /Sync berubah/);
});

test('changed database, inactive company, modified source and revoked authority do not change invoice references', async () => {
  const f = await fixture();
  recreate(f);
  databaseId = 'OTHER';
  assert.equal((await sync.checkInvoice(f.scope)).status, 'ERROR');
  databaseId = '99';
  await db.update(s.branches).set({ active: false }).where(eq(s.branches.id, f.branchId));
  await assert.rejects(sync.checkInvoice(f.scope), /Batch berubah/);
  await db.update(s.branches).set({ active: true }).where(eq(s.branches.id, f.branchId));
  await db.update(s.invoices).set({ version: 2 }).where(eq(s.invoices.id, f.invoiceId));
  await assert.rejects(sync.checkInvoice(f.scope), /Sync hanya/);
  await db.update(s.invoices).set({ version: 1 }).where(eq(s.invoices.id, f.invoiceId));
  readHook = async () => {
    await db.update(s.user).set({ active: false }).where(eq(s.user.id, actorId));
  };
  await assert.rejects(sync.checkInvoice(f.scope), /Akses pengguna/);
  await db.update(s.user).set({ active: true }).where(eq(s.user.id, actorId));
  assert.equal((await stored(f)).targetId, f.target.id);
});

test('a changed invoice reference between receipt preflight and enqueue invalidates the prepared receipt', async () => {
  const f = await fixture();
  const newer = { ...f.target, id: String(++serial) };
  remote.set(newer.id, newer);
  readHook = async () => {
    await db
      .update(s.accurateDeliveries)
      .set({ targetId: newer.id })
      .where(eq(s.accurateDeliveries.invoiceId, f.invoiceId));
  };
  await assert.rejects(
    delivery.submitReceipt(f.draft.id, f.draft.version, actorId),
    /Referensi faktur diperbarui/,
  );
  const [draft] = await db
    .select()
    .from(s.accurateReceipts)
    .where(eq(s.accurateReceipts.id, f.draft.id));
  assert.equal(draft.status, 'DRAFT');
  assert.equal(draft.attemptedAt, null);
});

test('HTTP Sync and resolution enforce roles, strict inputs, confirmation and batch-row scope', async () => {
  const f = await fixture(),
    beforeReads = reads;
  const path = `/api/imports/${f.batchId}/rows/${f.rowId}/accurate-sync`;
  const request = (role: string, suffix = '', body: unknown = { version: 1 }) =>
    nativeFetch(base + path + suffix, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        ...(cookies[role] ? { Cookie: cookies[role] } : {}),
      },
      body: JSON.stringify(body),
    });
  assert.equal((await request('anonymous')).status, 401);
  assert.equal((await request('viewer')).status, 403);
  assert.equal((await request('finance', '', { version: 1, targetId: '9999' })).status, 400);
  assert.equal(
    (
      await request('finance', '/resolve', {
        version: 1,
        syncVersion: 1,
        action: 'resubmit',
        confirmed: false,
      })
    ).status,
    400,
  );
  assert.equal(reads, beforeReads);
  assert.equal((await request('finance')).status, 200);
  assert.equal((await request('super_admin')).status, 200);
  await db
    .update(s.importBatches)
    .set({ status: 'PREVIEW' })
    .where(eq(s.importBatches.id, f.batchId));
  assert.equal((await request('finance')).status, 409);
});

test('a failed invoice that was never posted can be checked and reopened without losing its failed state on cancellation', async () => {
  const f = await fixture(),
    beforeWrites = writes;
  remote.delete(f.target.id);
  await db
    .update(s.invoices)
    .set({ syncStatus: 'NEEDS_REVIEW', error: 'Mapping needs correction' })
    .where(eq(s.invoices.id, f.invoiceId));
  await db
    .update(s.accurateDeliveries)
    .set({ status: 'NEEDS_REVIEW', targetId: null, targetNumber: null, attemptedAt: null })
    .where(eq(s.accurateDeliveries.invoiceId, f.invoiceId));
  assert.equal((await getImport(f.batchId)).rows[0].canSyncAccurate, true);
  const check = await sync.checkInvoice(f.scope);
  assert.equal(check.status, 'MISSING');
  assert.equal((await getImport(f.batchId)).rows[0].accurateSync?.canResubmit, true);
  const result = await sync.resolveInvoice(f.scope, check.version, 'edit');
  assert.ok('recoveryBatchId' in result && typeof result.recoveryBatchId === 'string');
  const draft = await getImport(result.recoveryBatchId);
  assert.equal(draft.status, 'PREVIEW');
  assert.equal(writes, beforeWrites);
  await deleteImport(draft.id, draft.version, actorId);
  assert.equal((await stored(f)).status, 'NEEDS_REVIEW');
  assert.equal((await stored(f)).targetId, null);
  const [invoice] = await db.select().from(s.invoices).where(eq(s.invoices.id, f.invoiceId));
  assert.equal(invoice.syncStatus, 'NEEDS_REVIEW');
  assert.equal(invoice.error, 'Mapping needs correction');
  const recheck = await sync.checkInvoice(f.scope);
  assert.equal(recheck.status, 'MISSING');
  const reopened = await sync.resolveInvoice(f.scope, recheck.version, 'edit');
  assert.ok('recoveryBatchId' in reopened && typeof reopened.recoveryBatchId === 'string');
  let next = await getImport(reopened.recoveryBatchId);
  next = await markImportRowReviewed(next.id, next.rows[0].id, next.version, actorId);
  await submitImport(next.id, next.version, [next.rows[0].id], actorId);
  assert.equal(writes, beforeWrites);
  assert.equal(await worker.processOne(), true);
  assert.equal((await stored(f)).status, 'SUCCEEDED');
  assert.equal(writes, beforeWrites + 1);
});

test('a failed attempt with a matching remote invoice confirms its reference without another write', async () => {
  const f = await fixture(),
    beforeWrites = writes;
  await db.update(s.invoices).set({ syncStatus: 'FAILED' }).where(eq(s.invoices.id, f.invoiceId));
  await db
    .update(s.accurateDeliveries)
    .set({ status: 'FAILED', targetId: null, targetNumber: null })
    .where(eq(s.accurateDeliveries.invoiceId, f.invoiceId));
  const check = await sync.checkInvoice(f.scope);
  assert.equal(check.status, 'RELINK_REQUIRED');
  await sync.resolveInvoice(f.scope, check.version, 'relink');
  assert.equal((await stored(f)).status, 'SUCCEEDED');
  assert.equal((await stored(f)).targetId, f.target.id);
  assert.equal((await getImport(f.batchId)).rows[0].syncStatus, 'SYNCED');
  assert.equal(writes, beforeWrites);
});

test('an uncertain attempted write without a confirmed target cannot authorize a recovery even when the lookup is empty', async () => {
  const f = await fixture(),
    beforeWrites = writes;
  remote.delete(f.target.id);
  await db
    .update(s.invoices)
    .set({ syncStatus: 'NEEDS_REVIEW' })
    .where(eq(s.invoices.id, f.invoiceId));
  await db
    .update(s.accurateDeliveries)
    .set({ status: 'NEEDS_REVIEW', targetId: null, targetNumber: null })
    .where(eq(s.accurateDeliveries.invoiceId, f.invoiceId));
  const check = await sync.checkInvoice(f.scope);
  assert.equal(check.status, 'HELD');
  assert.equal((await getImport(f.batchId)).rows[0].accurateSync?.canResubmit, false);
  await assert.rejects(sync.resolveInvoice(f.scope, check.version, 'edit'), { status: 409 });
  assert.equal(writes, beforeWrites);
});

test('a missing invoice with invalid old item totals can open a correction draft but cannot submit without repair', async () => {
  const f = await fixture(),
    beforeWrites = writes;
  remote.delete(f.target.id);
  const original = await getImport(f.batchId);
  const candidate = {
    ...original.rows[0].candidate,
    items: original.rows[0].candidate.items.map((item) => ({ ...item, unitPrice: 1 })),
  };
  await db.update(s.invoices).set({ items: candidate.items }).where(eq(s.invoices.id, f.invoiceId));
  await db.update(s.importRows).set({ candidate }).where(eq(s.importRows.id, f.rowId));
  const check = await sync.checkInvoice(f.scope);
  const result = await sync.resolveInvoice(f.scope, check.version, 'edit');
  assert.ok('recoveryBatchId' in result && typeof result.recoveryBatchId === 'string');
  let draft = await getImport(result.recoveryBatchId);
  await assert.rejects(submitImport(draft.id, draft.version, [draft.rows[0].id], actorId), {
    status: 422,
  });
  draft = await correctImportItem(
    draft.id,
    draft.rows[0].id,
    'item',
    draft.version,
    {
      name: 'Corrected service',
      quantity: 1,
      unitPrice: 199000,
      discountPercent: 0,
      taxPercent: 0,
      reason: 'Correct old invalid item value',
    },
    actorId,
  );
  draft = await markImportRowReviewed(draft.id, draft.rows[0].id, draft.version, actorId);
  await submitImport(draft.id, draft.version, [draft.rows[0].id], actorId);
  assert.equal(writes, beforeWrites);
  assert.equal(await worker.processOne(), true);
  assert.equal((await stored(f)).status, 'SUCCEEDED');
  assert.equal(writes, beforeWrites + 1);
});

async function rejectedInvoice(modeValue: string) {
  const f = await fixture();
  remote.delete(f.target.id);
  await db.update(s.invoices).set({ syncStatus: 'PENDING' }).where(eq(s.invoices.id, f.invoiceId));
  await db
    .update(s.accurateDeliveries)
    .set({ status: 'PENDING', targetId: null, targetNumber: null, attemptedAt: null })
    .where(eq(s.accurateDeliveries.invoiceId, f.invoiceId));
  mode = modeValue;
  await worker.enqueue(f.invoiceId, actorId);
  assert.equal(await worker.processOne(), true);
  assert.equal((await stored(f)).status, 'NEEDS_REVIEW');
  return f;
}

test('an explicit Accurate write rejection authorizes editing only after a fresh empty lookup and preserves one corrected submission', async () => {
  const f = await rejectedInvoice('reject-invoice-save'),
    beforeWrites = writes;
  assert.ok((await stored(f)).attemptedAt);
  const check = await sync.checkInvoice(f.scope);
  assert.equal(check.status, 'MISSING');
  const result = await sync.resolveInvoice(f.scope, check.version, 'edit');
  assert.ok('recoveryBatchId' in result && typeof result.recoveryBatchId === 'string');
  let draft = await getImport(result.recoveryBatchId);
  draft = await correctImportItem(
    draft.id,
    draft.rows[0].id,
    'item',
    draft.version,
    {
      name: 'Service corrected after rejection',
      quantity: 1,
      unitPrice: 199000,
      reason: 'Correct mapping after explicit rejection',
    },
    actorId,
  );
  draft = await markImportRowReviewed(draft.id, draft.rows[0].id, draft.version, actorId);
  mode = 'normal';
  await submitImport(draft.id, draft.version, [draft.rows[0].id], actorId);
  assert.equal(writes, beforeWrites);
  assert.equal(await worker.processOne(), true);
  assert.equal((await stored(f)).status, 'SUCCEEDED');
  assert.equal(writes, beforeWrites + 1);
});

test('a server error containing rejection text does not prove that an attempted invoice write was rejected', async () => {
  const f = await rejectedInvoice('reject-invoice-server');
  assert.equal((await sync.checkInvoice(f.scope)).status, 'HELD');
  assert.equal((await getImport(f.batchId)).rows[0].accurateSync?.canResubmit, false);
});

test('rejection evidence for another payload cannot authorize a replacement write', async () => {
  const f = await rejectedInvoice('reject-invoice-save');
  const prior = await stored(f);
  await db
    .update(s.accurateDeliveries)
    .set({ payload: { ...prior.payload, description: 'changed after rejection' } })
    .where(eq(s.accurateDeliveries.invoiceId, f.invoiceId));
  assert.equal((await sync.checkInvoice(f.scope)).status, 'HELD');
});

test('refund and void invoices retain their existing manual correction hold', async () => {
  for (const kind of ['refund', 'void'] as const) {
    const f = await fixture(),
      beforeWrites = writes;
    remote.delete(f.target.id);
    await db
      .update(s.invoices)
      .set(kind === 'refund' ? { exception: 'REFUND' } : { businessStatus: 'VOIDED' })
      .where(eq(s.invoices.id, f.invoiceId));
    const check = await sync.checkInvoice(f.scope);
    await assert.rejects(sync.resolveInvoice(f.scope, check.version, 'edit'), /Refund\/void/);
    assert.equal((await stored(f)).status, 'SUCCEEDED');
    assert.equal(writes, beforeWrites);
  }
});

test('a missing invoice opens a separate editable recovery draft and only sends the reviewed correction', async () => {
  const f = await fixture(),
    beforeWrites = writes;
  const original = await getImport(f.batchId);
  remote.delete(f.target.id);
  const check = await sync.checkInvoice(f.scope);
  const result = await sync.resolveInvoice(f.scope, check.version, 'edit');
  assert.ok('recoveryBatchId' in result && typeof result.recoveryBatchId === 'string');
  const batchId = result.recoveryBatchId;
  let draft = await getImport(batchId);
  assert.equal(draft.status, 'PREVIEW');
  assert.equal(draft.recovery?.invoiceId, f.invoiceId);
  assert.equal(draft.rows.length, 1);
  assert.notEqual(draft.rows[0].status, 'DUPLICATE');
  assert.equal((await stored(f)).status, 'RECOVERY_DRAFT');
  assert.equal(writes, beforeWrites);
  assert.equal((await getImport(f.batchId)).rows[0].recoveryBatchId, batchId);
  await assert.rejects(worker.enqueue(f.invoiceId, actorId), { status: 409 });
  await assert.rejects(submitImport(batchId, draft.version, [draft.rows[0].id], actorId), {
    status: 422,
  });
  draft = await correctImportItem(
    batchId,
    draft.rows[0].id,
    'item',
    draft.version,
    {
      name: 'Service corrected by Finance',
      quantity: 1,
      unitPrice: 199000,
      reason: 'Correct treatment detail before resend',
    },
    actorId,
  );
  draft = await markImportRowReviewed(batchId, draft.rows[0].id, draft.version, actorId);
  assert.equal(writes, beforeWrites);
  const queued = await submitImport(batchId, draft.version, [draft.rows[0].id], actorId);
  assert.equal(queued.status, 'SUBMITTED');
  assert.equal(writes, beforeWrites);
  assert.match((await stored(f)).payload.description ?? '', /Service corrected by Finance/);
  const [invoice] = await db.select().from(s.invoices).where(eq(s.invoices.id, f.invoiceId));
  assert.equal(invoice.version, 2);
  assert.equal(invoice.items[0].name, 'Service corrected by Finance');
  const historical = await getImport(f.batchId);
  assert.deepEqual(historical.rows[0].candidate, original.rows[0].candidate);
  const [oldFile] = await db
    .select()
    .from(s.importFiles)
    .where(eq(s.importFiles.id, original.files[0].id));
  const [newFile] = await db
    .select()
    .from(s.importFiles)
    .where(eq(s.importFiles.id, draft.files[0].id));
  assert.equal(newFile.storedName, oldFile.storedName);
  assert.equal(newFile.hash, oldFile.hash);
  await worker.processOne();
  assert.equal((await stored(f)).status, 'SUCCEEDED');
  assert.equal(writes, beforeWrites + 1);
  assert.notEqual((await stored(f)).targetId, f.target.id);
});

test('a reviewed package recovery sends corrected subtotal and tax only after explicit acceptance', async () => {
  const f = await fixture();
  remote.delete(f.target.id);
  const check = await sync.checkInvoice(f.scope);
  const result = await sync.resolveInvoice(f.scope, check.version, 'edit');
  assert.ok('recoveryBatchId' in result && typeof result.recoveryBatchId === 'string');
  const batchId = result.recoveryBatchId;
  const [row] = (await getImport(batchId)).rows;
  const c = row.candidate;
  const parent = c.items[0];
  c.packageName = parent.name;
  c.packageParents = [parent];
  c.items = [40000, 40000, 40000, 50000].map((unitPrice, i) => ({
    ...parent,
    id: parent.id + ':detail:' + i,
    unitPrice,
    tax: 5000,
  }));
  const mapping = c.accurateSelection!;
  for (const item of c.items) mapping.items[item.id] = mapping.items[parent.id];
  await db.update(s.importRows).set({ candidate: c }).where(eq(s.importRows.id, row.id));
  const draft = await markImportRowReviewed(batchId, row.id, 1, actorId);
  assert.deepEqual(draft.rows[0].errors, []);
  assert.equal(draft.rows[0].candidate.total, 190000);
  assert.equal(draft.rows[0].candidate.difference?.source.total, 199000);
  await assert.rejects(
    submitImport(batchId, draft.version, [row.id], actorId),
    /Konfirmasikan selisih/,
  );
  const sent = await submitImport(batchId, draft.version, [row.id], actorId, [row.id]);
  assert.equal(sent.rows[0].candidate.difference?.acceptedBy, actorId);
  assert.equal(sent.rows[0].candidate.difference?.excess, 9000);
  assert.equal((await stored(f)).expectedTotal, 190000);
  assert.equal((await getImport(f.batchId)).rows[0].candidate.total, 199000);
  await worker.processOne();
  assert.equal((await stored(f)).status, 'SUCCEEDED');
});

test('the submit checklist and acceptance complete an unreviewed package recovery with legacy discounts', async () => {
  const f = await fixture();
  remote.delete(f.target.id);
  const check = await sync.checkInvoice(f.scope);
  const result = await sync.resolveInvoice(f.scope, check.version, 'edit');
  assert.ok('recoveryBatchId' in result && typeof result.recoveryBatchId === 'string');
  const batchId = result.recoveryBatchId;
  const [row] = (await getImport(batchId)).rows;
  const c = row.candidate;
  const parent = c.items[0];
  c.packageName = parent.name;
  c.packageParents = [parent];
  const before = [100000, 100000, 10000, 9000].map((unitPrice, i) => ({
    ...parent,
    id: parent.id + ':detail:' + i,
    unitPrice,
    discount: i < 2 ? 10000 : 0,
  }));
  c.items = before.map((item, i) =>
    i < 2 ? { ...item, discount: 0 } : { ...item, redeemed: true, redemptionNote: 'Manual' },
  );
  await db
    .insert(s.auditLogs)
    .values({
      id: randomUUID(),
      actorId,
      entityId: batchId,
      action: 'import.redemption.review',
      details: { rowId: row.id, before, after: c.items },
    });
  const save = () =>
    db.update(s.importRows).set({ candidate: c }).where(eq(s.importRows.id, row.id));
  await save();
  assert.ok((await getImport(batchId)).rows[0].errors.some((e) => e.includes('Pemetaan')));
  const selection = c.accurateSelection!;
  for (const item of c.items) selection.items[item.id] = selection.items[parent.id];
  await save();
  const draft = await getImport(batchId);
  assert.deepEqual(draft.rows[0].errors, []);
  assert.equal(draft.rows[0].candidate.accountingReviewedAt, undefined);
  assert.equal(draft.rows[0].candidate.total, 180000);
  assert.match(draft.rows[0].candidate.difference!.messages[0], /dipulihkan/);
  const send = (accepted: string[]) =>
    submitImport(batchId, draft.version, [row.id], actorId, accepted);
  await assert.rejects(send([]), /Konfirmasikan selisih/);
  const [unchanged] = await db.select().from(s.importRows).where(eq(s.importRows.id, row.id));
  assert.equal(unchanged.candidate.items[0].discount, 0);
  assert.equal(unchanged.candidate.accountingReviewedAt, undefined);
  const sent = (await send([row.id])).rows[0].candidate;
  assert.ok(sent.accountingReviewedAt);
  assert.equal(sent.accountingReviewedAt, sent.difference?.acceptedAt);
  assert.equal(sent.difference?.acceptedBy, actorId);
  assert.equal(sent.difference?.excess, 19000);
  assert.deepEqual(sent.payments, c.payments);
  const logs = await db.select().from(s.auditLogs).where(eq(s.auditLogs.entityId, batchId));
  assert.equal(logs.filter((l) => l.action === 'import.difference.accept').length, 1);
  await worker.processOne();
  assert.equal((await stored(f)).status, 'SUCCEEDED');
  assert.equal((await stored(f)).expectedTotal, 180000);
});

test('deleting a recovery preview cancels it and allows a new confirmed recovery without changing old sources', async () => {
  const f = await fixture(),
    beforeWrites = writes;
  remote.delete(f.target.id);
  const check = await sync.checkInvoice(f.scope);
  const result = await sync.resolveInvoice(f.scope, check.version, 'edit');
  assert.ok('recoveryBatchId' in result && typeof result.recoveryBatchId === 'string');
  await deleteImport(result.recoveryBatchId, 1, actorId);
  assert.equal((await stored(f)).status, 'SUCCEEDED');
  assert.equal((await getImport(f.batchId)).rows[0].recoveryBatchId, null);
  const nextCheck = await sync.checkInvoice(f.scope);
  const next = await sync.resolveInvoice(f.scope, nextCheck.version, 'edit');
  assert.ok('recoveryBatchId' in next);
  assert.notEqual(next.recoveryBatchId, result.recoveryBatchId);
  assert.equal(writes, beforeWrites);
});

test('a recreated invoice appearing while a recovery draft is edited prevents its submission', async () => {
  const f = await fixture(),
    beforeWrites = writes;
  remote.delete(f.target.id);
  const check = await sync.checkInvoice(f.scope);
  const result = await sync.resolveInvoice(f.scope, check.version, 'edit');
  assert.ok('recoveryBatchId' in result && typeof result.recoveryBatchId === 'string');
  let draft = await getImport(result.recoveryBatchId);
  draft = await markImportRowReviewed(draft.id, draft.rows[0].id, draft.version, actorId);
  const replacement = { ...f.target, id: String(++serial) };
  remote.set(replacement.id, replacement);
  await assert.rejects(submitImport(draft.id, draft.version, [draft.rows[0].id], actorId), {
    status: 409,
  });
  assert.equal((await getImport(draft.id)).status, 'PREVIEW');
  assert.equal(writes, beforeWrites);
});

test('receipt Accurate Sync requires Finance access, exact versions, explicit resolution and safe filters', async () => {
  const request = (path: string, role?: string, method = 'GET', body?: unknown) =>
    nativeFetch(base + '/api' + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        ...(role && cookies[role] ? { Cookie: cookies[role] } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const id = randomUUID(),
    endpoint = `/receipts/${id}/accurate-sync`;
  for (const path of [endpoint, endpoint + '/resolve']) {
    assert.equal((await request(path, undefined, 'POST', {})).status, 401);
    assert.equal((await request(path, 'viewer', 'POST', {})).status, 403);
    assert.equal((await request(path, 'finance', 'POST', {})).status, 400);
    assert.equal(
      (await request(path, 'finance', 'POST', { version: 1, targetId: 'untrusted' })).status,
      400,
    );
  }
  assert.equal((await request(endpoint, 'finance', 'POST', { version: 1 })).status, 404);
  assert.equal(
    (
      await request(endpoint + '/resolve', 'finance', 'POST', {
        version: 1,
        syncVersion: 1,
        action: 'edit',
        confirmed: false,
      })
    ).status,
    400,
  );
  assert.equal((await request('/receipts/accurate-sync/targets', 'viewer')).status, 403);
  assert.equal(
    (await request('/receipts/accurate-sync/targets?from=invalid', 'finance')).status,
    400,
  );
  const response = await request('/receipts/accurate-sync/targets?branch=missing', 'finance');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), []);
});
