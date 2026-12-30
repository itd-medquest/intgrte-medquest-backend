import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDatabase, closeTestDatabases } from './helpers/mysql-database.js';
Object.assign(process.env, {
  DATABASE_URL: await createTestDatabase(),
  NODE_ENV: 'test',
  RUN_WORKER: 'false',
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
});
const { db, closeDb } = await import('../src/db/index.js');
const { migrate } = await import('../src/db/migrate.js');
const {
  branches,
  user,
  importBatches,
  importFiles,
  importRows,
  invoices,
  accurateDeliveries,
  accurateReceipts,
  jobs,
  auditLogs,
} = await import('../src/db/schema/index.js');
const { emptyCandidate } = await import('../src/utils/import-validation.js');
const { deleteFailedInvoices, deleteFailedReceipts } = await import(
  '../src/services/failed-deletion.service.js'
);
const { receiptOverviewRows } = await import('../src/services/receipts.service.js');
const actor = 'finance';
const branchId = 'test';
before(async () => {
  await migrate();
  await db.insert(branches).values({
    id: branchId,
    name: 'Test',
    centerId: 'test',
    accurateDatabaseId: 'test',
    accurateBranchId: '1',
  });
  for (const role of [actor, 'viewer'])
    await db.insert(user).values({ id: role, name: role, email: role + '@example.test', role });
  await db
    .insert(importBatches)
    .values({ id: 'batch', branchId, status: 'SUBMITTED', uploaderId: actor });
  await db.insert(importFiles).values({
    id: 'file',
    batchId: 'batch',
    name: 'test.pdf',
    storedName: 'file',
    hash: 'test',
    size: 100,
    format: 'PDF',
  });
});
after(async () => {
  await closeDb();
  await closeTestDatabases();
});
function invoice(id: string, syncStatus: string) {
  return {
    id,
    sourceId: id,
    number: id,
    branchId,
    customer: 'Test',
    customerId: 'c',
    date: new Date(),
    businessStatus: 'CLOSED',
    paymentStatus: 'PAID',
    syncStatus,
    total: 100,
    outstanding: 0,
    items: [],
    payments: [],
  };
}
async function seed(id: string, state: string, position: number) {
  await db.insert(invoices).values(invoice(id, state));
  await db.insert(importRows).values({
    id,
    batchId: 'batch',
    fileId: 'file',
    position,
    candidate: { ...emptyCandidate('PDF'), sourceId: id, number: id },
    status: 'QUEUED',
    invoiceId: id,
  });
  await db.insert(accurateDeliveries).values({
    invoiceId: id,
    branchId,
    databaseId: 'test',
    targetBranchId: '1',
    sourceVersion: 1,
    requestedNumber: id,
    payload: {},
    expectedTotal: 100,
    status: state === 'SYNCED' ? 'SUCCEEDED' : state,
    targetId: state === 'SYNCED' ? id : null,
    targetNumber: state === 'SYNCED' ? id : null,
  });
}
test('confirmed deletion frees invoice identity, protects mixed batches and rejects stale plans', async () => {
  await seed('failed', 'FAILED', 1);
  await seed('review', 'NEEDS_REVIEW', 2);
  await seed('running', 'FAILED', 3);
  await seed('success', 'SYNCED', 4);
  await db.insert(jobs).values({ id: 'job', invoiceId: 'running', status: 'RUNNING' });
  const all = { batchId: 'batch', version: 1 };
  await assert.rejects(deleteFailedInvoices('viewer', all));
  const plan = await deleteFailedInvoices(actor, all);
  assert.ok('token' in plan);
  assert.deepEqual(plan.numbers, ['failed', 'review']);
  const one = { ...all, rowId: 'failed' };
  const single = await deleteFailedInvoices(actor, one);
  assert.ok('token' in single);
  await assert.rejects(deleteFailedInvoices(actor, { ...one, confirmation: plan.token }));
  assert.equal((await db.select().from(invoices)).length, 4);
  await deleteFailedInvoices(actor, { ...one, confirmation: single.token });
  await assert.rejects(deleteFailedInvoices(actor, { ...all, confirmation: plan.token }));
  const next = await deleteFailedInvoices(actor, { ...all, version: 2 });
  assert.ok('token' in next);
  await deleteFailedInvoices(actor, { ...all, version: 2, confirmation: next.token });
  assert.deepEqual((await db.select().from(invoices)).map((i) => i.id).sort(), [
    'running',
    'success',
  ]);
  await db.insert(invoices).values({ ...invoice('failed', 'PENDING'), id: 'retry' });
  assert.equal((await db.select().from(importFiles)).length, 1);
  assert.equal(
    (await db.select().from(auditLogs).where(eq(auditLogs.action, 'invoice.failed.delete'))).length,
    2,
  );
});
test('receipt deletion removes failed records without deleting synced invoices or successful receipts', async () => {
  for (const [index, id] of ['r1', 'r2', 'r3'].entries()) {
    await seed(id, 'SYNCED', 10 + index);
    await db.insert(accurateReceipts).values({
      id,
      invoiceId: id,
      branchId,
      databaseId: 'test',
      targetBranchId: '1',
      sourceKey: id,
      sourceFingerprint: id,
      sourcePayments: [],
      sourceMethod: 'cash',
      grossAmount: 100,
      number: id,
      status: id === 'r3' ? 'SUCCEEDED' : id === 'r2' ? 'FAILED' : 'NEEDS_REVIEW',
      targetId: id === 'r3' ? 'saved' : null,
    });
  }
  const input = { invoiceId: 'r1', batch: true, mode: 'live' as const };
  const one = await deleteFailedReceipts(actor, { ...input, batch: false });
  assert.ok('token' in one);
  assert.deepEqual(one.numbers, ['r1']);
  await assert.rejects(deleteFailedReceipts(actor, { ...input, confirmation: one.token }));
  const plan = await deleteFailedReceipts(actor, input);
  assert.ok('token' in plan);
  assert.ok(plan.numbers.includes('r1') && plan.numbers.includes('r2'));
  await deleteFailedReceipts(actor, { ...input, confirmation: plan.token });
  assert.deepEqual(
    (await db.select().from(accurateReceipts)).map((row) => row.id),
    ['r3'],
  );
  assert.ok(await db.query.invoices.findFirst({ where: eq(invoices.id, 'r1') }));
  assert.ok(!(await receiptOverviewRows()).some((row) => row.invoiceId === 'r1'));
});

test('deleting the last failed invoice removes the batch from history and preserves its source', async () => {
  const batchId = 'only-failure';
  await db
    .insert(importBatches)
    .values({ id: batchId, branchId, status: 'SUBMITTED', uploaderId: actor });
  await db
    .insert(importFiles)
    .values({
      id: 'retained',
      batchId,
      name: 'doc.pdf',
      storedName: 'doc',
      hash: 'test',
      size: 123,
      format: 'PDF',
    });
  await db.insert(invoices).values(invoice('last', 'FAILED'));
  await db
    .insert(importRows)
    .values({
      id: 'last-row',
      batchId,
      fileId: 'retained',
      position: 1,
      candidate: emptyCandidate('PDF'),
      status: 'QUEUED',
      invoiceId: 'last',
    });
  const input = { batchId, version: 1 };
  const plan = await deleteFailedInvoices(actor, input);
  assert.ok('token' in plan);
  assert.deepEqual(await deleteFailedInvoices(actor, { ...input, confirmation: plan.token }), {
    deleted: 1,
    empty: true,
  });
  assert.equal(
    (await db.query.importBatches.findFirst({ where: eq(importBatches.id, batchId) }))?.status,
    'DELETED',
  );
  assert.ok(await db.query.importFiles.findFirst({ where: eq(importFiles.id, 'retained') }));
});
