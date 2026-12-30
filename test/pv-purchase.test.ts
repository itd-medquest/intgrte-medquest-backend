import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestDatabase, closeTestDatabases } from './helpers/mysql-database.js';
import type { Voucher } from '../src/types/pv-workflow.types.js';
import { purchaseRows } from '../src/utils/pv-purchase.js';

Object.assign(process.env, {
  DATABASE_URL: await createTestDatabase(),
  NODE_ENV: 'test',
  RUN_WORKER: 'false',
  RUN_PV_WORKER: 'false',
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
});
const { app } = await import('../src/app.js');
const { db, closeDb } = await import('../src/db/index.js');
const { user, account, branches, integrationConfigs, accurateDestinations } = await import(
  '../src/db/schema/index.js'
);
const { migrate } = await import('../src/db/migrate.js');
const { encrypt } = await import('../src/utils/encryption.js');
const { hashPassword } = await import('better-auth/crypto');
const { processOnePurchase } = await import('../src/services/pv-purchase-delivery.service.js');
const nativeFetch = globalThis.fetch;
const remote = new Map<
  string,
  {
    id: number;
    number: string;
    billNumber: string;
    vendor: { vendorNo: string };
    branch: { id: number };
    currency: { code: string };
    transDate: string;
    totalAmount: number;
  }
>();
const payloads: URLSearchParams[] = [];
let expenseDate = '';
let expenseRecord: Record<string, unknown> | undefined;
let rejectSave = false,
  timeoutSave = false;
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (!url.hostname.endsWith('.accurate.id')) return nativeFetch(input, init);
  if (url.pathname === '/api/api-token.do')
    return json({
      s: true,
      d: { database: { id: 999, name: 'Synthetic', host: 'https://public.accurate.id' } },
    });
  if (url.pathname.endsWith('/other-payment/save.do')) {
    payloads.push(new URLSearchParams(String(init?.body)));
    return json({ s: true, r: { id: 902 } });
  }
  if (url.pathname.endsWith('/other-payment/detail.do')) {
    const body = payloads.at(-1)!;
    return json({
      s: true,
      d: {
        id: 902,
        number: 'PAY-902',
        branchId: body.get('branchId'),
        description: body.get('description'),
        transDate: '28/10/2026',
        bank: { no: '110001', currency: { code: 'IDR' } },
        payee: 'Staff',
        amount: 400000,
      },
    });
  }
  if (url.pathname.endsWith('/expense/list.do')) return json({ s: true, d: [] });
  if (url.pathname.endsWith('/expense/save.do')) {
    const body = new URLSearchParams(String(init?.body));
    payloads.push(body);
    expenseRecord = {
      id: 901,
      number: body.get('number') ?? 'AUTO-902',
      description: body.get('description'),
      branchId: body.get('branchId'),
      currencyCode: 'IDR',
      transDate: body.get('transDate'),
      dueDate: body.get('dueDate'),
      expensePayableNo: body.get('expensePayableNo'),
      totalAmount: Number(body.get('detailAccount[0].amount')),
    };
    return json({ s: true, r: { id: 901 } });
  }
  if (url.pathname.endsWith('/expense/detail.do'))
    return json({
      s: true,
      d: { ...expenseRecord, ...(expenseDate ? { transDate: expenseDate } : {}) },
    });
  if (url.pathname.endsWith('/purchase-invoice/list.do')) {
    const row = remote.get(url.searchParams.get('filter.number.val') ?? '');
    return json({ s: true, d: row ? [{ id: row.id, number: row.number }] : [] });
  }
  if (url.pathname.endsWith('/purchase-invoice/detail.do'))
    return json({
      s: true,
      d: [...remote.values()].find((row) => String(row.id) === url.searchParams.get('id')),
    });
  if (url.pathname.endsWith('/purchase-invoice/save.do')) {
    const body = new URLSearchParams(String(init?.body));
    payloads.push(body);
    if (rejectSave) return json({ s: false, d: 'Pengiriman ditolak oleh fixture Accurate.' }, 400);
    const number = body.get('number') ?? 'PI-AUTO-01';
    if (
      body.get('billNumber') === 'INV-ATTR' &&
      payloads.filter((item) => item.get('billNumber') === 'INV-ATTR').length === 1
    )
      return json({
        s: false,
        d: ['Atribut Angka 1 : Angka 1 harus diisi', 'Atribut Tanggal 1 : Tanggal 1 harus diisi'],
      });
    let total = 0;
    for (let i = 0; body.has(`detailItem[${i}].itemNo`); i++)
      total +=
        Number(body.get(`detailItem[${i}].quantity`)) *
          Number(body.get(`detailItem[${i}].unitPrice`)) -
        Number(body.get(`detailItem[${i}].itemCashDiscount`));
    for (let i = 0; body.has(`detailExpense[${i}].accountNo`); i++)
      total += Number(body.get(`detailExpense[${i}].expenseAmount`));
    const row = {
      id: remote.size + 100,
      number,
      billNumber: body.get('billNumber')!,
      vendor: { vendorNo: body.get('vendorNo')! },
      branch: { id: Number(body.get('branchId')) },
      currency: { code: body.get('currencyCode')! },
      transDate: body.get('transDate')!,
      totalAmount: total,
      description: body.get('description'),
      numericField1: body.get('numericField1'),
      dateField1: body.get('dateField1'),
    };
    remote.set(number, row);
    if (timeoutSave) throw new Error('Synthetic connection lost after commit');
    return json({ s: true, r: { id: row.id } });
  }
  const masters = url.pathname.includes('/vendor/')
    ? [{ id: 10, vendorNo: 'V.00037', name: 'PT Vendor' }]
    : url.pathname.includes('/item/')
      ? [
          { id: 20, no: 'ITEM', name: 'Barang', unit1Name: 'PCS' },
          { id: 21, no: 'SERVICE', name: 'Jasa', itemType: 'SERVICE' },
        ]
      : url.pathname.includes('/glaccount/')
        ? [
            { id: 30, no: '125002', name: 'VAT NIS' },
            { id: 32, no: '110001', name: 'Bank', accountType: 'CASH_BANK', currencyCode: 'IDR' },
            { id: 31, no: '210001', name: 'PPh 23' },
          ]
        : [
            { id: 40, name: 'C.O.D' },
            { id: 41, name: 'net 15' },
          ];
  if (/\/(vendor|item|glaccount|payment-term)\/(list|detail).do$/.test(url.pathname))
    return json({
      s: true,
      d: url.pathname.endsWith('/list.do')
        ? masters
        : masters.find((row) => String(row.id) === url.searchParams.get('id')),
    });
  throw new Error('Unmocked Accurate endpoint: ' + url.pathname);
};
let server: Server,
  base = '';
const cookies: Record<string, string> = {};
const files: string[] = [];
async function request(path: string, actor = 'admin', method = 'GET', body?: unknown) {
  return fetch(base + '/api' + path, {
    method,
    headers: {
      Origin: 'http://localhost:3000',
      Cookie: cookies[actor] ?? '',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
async function ok(response: Response, status = 200) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}
async function snapshot(): Promise<{ vouchers: Voucher[]; lists: unknown[] }> {
  return ok(await request('/payment-vouchers/state'));
}
before(async () => {
  await migrate();
  for (const id of ['admin', 'checker', 'outsider']) {
    await db.insert(user).values({
      id,
      name: id,
      email: `${id}@purchase.example.test`,
      role: id === 'admin' ? 'super_admin' : 'viewer',
      active: true,
    });
    await db.insert(account).values({
      id: randomUUID(),
      userId: id,
      accountId: id,
      providerId: 'credential',
      password: await hashPassword('Synthetic-purchase-password-123!'),
    });
  }
  await db.insert(branches).values({
    id: 'pt',
    name: 'PT Narwastu Indah Sejahtera',
    centerId: 'pt',
    accurateDatabaseId: '999',
    accurateBranchId: '100',
  });
  await db.insert(integrationConfigs).values({
    id: 'accurate',
    enabled: true,
    encryptedSecret: encrypt(
      JSON.stringify({
        version: 1,
        apiToken: 'synthetic-api-token',
        signatureSecret: 'synthetic-signature-secret',
        mode: 'live',
        taxPolicy: 'gross-no-tax',
      }),
    ),
  });
  await db.insert(accurateDestinations).values({
    branchId: 'pt',
    databaseId: '999',
    databaseName: 'Synthetic',
    targetBranchId: '100',
    targetBranchName: 'NIS',
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No listener');
  base = `http://127.0.0.1:${address.port}`;
  for (const id of ['admin', 'checker', 'outsider']) {
    const response = await request('/auth/sign-in/email', id, 'POST', {
      email: `${id}@purchase.example.test`,
      password: 'Synthetic-purchase-password-123!',
    });
    assert.equal(response.status, 200);
    cookies[id] = response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    await ok(await request('/profile', id, 'POST', { employeeCode: id, expectedVersion: 0 }));
  }
  await ok(
    await request('/payment-vouchers/assignments/checker', 'admin', 'POST', {
      version: 0,
      menus: ['pvApprovals'],
      scopes: [{ companyId: 'pt', department: 'Umum', roles: ['checker'] }],
    }),
  );
});
after(async () => {
  globalThis.fetch = nativeFetch;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const id of files) await unlink(join('data/payment-vouchers', id)).catch(() => {});
  await closeDb();
  await closeTestDatabases();
});
async function upload() {
  const data = new FormData();
  data.append('companyId', 'pt');
  const content = 'BT /F1 12 Tf 40 750 Td (Invoice INV-SOURCE) Tj ET';
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>endobj\n4 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n5 0 obj<</Length ${content.length}>>stream\n${content}\nendstream\nendobj\ntrailer<</Root 1 0 R>>\n%%EOF`;
  data.append('file', new Blob([pdf], { type: 'application/pdf' }), 'invoice.pdf');
  const response = await fetch(base + '/api/payment-vouchers/read-invoice', {
    method: 'POST',
    headers: { Origin: 'http://localhost:3000', Cookie: cookies.admin },
    body: data,
  });
  const result = await ok(response);
  files.push(result.sourceId);
  return result.sourceId as string;
}
async function create(number: string) {
  const sourceId = await upload();
  const line = {
    id: randomUUID(),
    sourceId,
    vendor: 'PT Vendor',
    invoiceNumber: number,
    date: '2026-12-15',
    dueDate: '2026-12-30',
    description: 'Barang',
    subtotal: 1000000,
    tax: 0,
    fileName: 'invoice.pdf',
    sourceKind: 'manual',
  };
  const input = {
    commandId: randomUUID(),
    companyId: 'pt',
    department: 'Umum',
    invoices: [line, { ...line, id: randomUUID() }],
    descriptionRows: {
      recorded: [
        { id: 'a', description: 'Barang A', amount: 1000000 },
        { id: 'b', description: 'Barang B', amount: 1000000 },
        { id: 'vat', description: 'PPN', amount: 200000 },
        { id: 'pph', description: 'PPH 23', amount: -30000 },
      ],
      paid: [],
    },
    paymentType: 'bank',
    paidTo: { name: 'PT Vendor', bank: 'BCA', accountNumber: '0001' },
    submit: true,
    reviewed: true,
    signature: { method: 'qr' },
    purchaseHeader: {
      formNumber: 'FORM-' + number,
      invoiceNumber: number,
      date: line.date,
      paymentTerm: 'C.O.D',
      description: 'NIS - Pembelian Barang - PT Vendor',
    },
  };
  await ok(
    await request('/payment-vouchers/vouchers', 'admin', 'POST', {
      ...input,
      invoices: [line, { ...line, id: randomUUID(), invoiceNumber: number + '-DIFFERENT' }],
    }),
    422,
  );
  const result = await ok(await request('/payment-vouchers/vouchers', 'admin', 'POST', input), 201);
  const submitted = (await snapshot()).vouchers.find((row) => row.id === result.id)!;
  assert.equal(submitted.status, 'head');
  await ok(await approve(submitted, 'checker'), 409);
  for (const role of ['head', 'director']) await ok(await approve(submitted, role));
  const pending = (await snapshot()).vouchers.find((row) => row.id === result.id)!;
  assert.equal(pending.status, 'checker');
  assert.equal(pending.purchaseSync, undefined);
  return pending;
}
async function approve(voucher: Voucher, role: string) {
  const current = (await snapshot()).vouchers.find((row) => row.id === voucher.id)!;
  return request(
    `/payment-vouchers/vouchers/${voucher.id}/decision`,
    role === 'checker' ? 'checker' : 'admin',
    'POST',
    {
      commandId: randomUUID(),
      version: voucher.version,
      role,
      reviewed: true,
      purchaseRevision: current.purchaseRevision ?? 0,
      returned: false,
      reason: '',
      signature: { method: 'qr' },
    },
  );
}
async function review(voucher: Voucher, service = false, finishApproval = true) {
  const input = {
    commandId: randomUUID(),
    version: voucher.version,
    expectedRevision: 0,
    review: {
      ...voucher.purchaseHeader!,
      vendorId: '10',
      lines: purchaseRows(voucher).map((row) => ({
        rowId: row.id,
        kind: /PPN|PPH/.test(row.description) ? 'expense' : 'item',
        masterId: row.id === 'vat' ? '30' : row.id === 'pph' ? '31' : service ? '21' : '20',
        quantity: /PPN|PPH/.test(row.description) ? 0 : 1,
        unitPrice: Math.max(0, row.amount ?? 0),
        unitName: service ? '' : 'PCS',
        discount: 0,
      })),
    },
  };
  await ok(
    await request(`/payment-vouchers/vouchers/${voucher.id}/purchase`, 'outsider', 'POST', input),
    403,
  );
  const missing = await ok(
    await request(`/payment-vouchers/vouchers/${voucher.id}/purchase`, 'checker', 'POST', {
      ...input,
      commandId: randomUUID(),
      review: {
        ...input.review,
        formNumber: '',
        vendorId: '',
        lines: input.review.lines.map((line, index) =>
          index === 0 ? { ...line, masterId: '', quantity: 0 } : line,
        ),
      },
    }),
    400,
  );
  assert.match(missing.error, /Isi No. Form Faktur Pembelian/);
  assert.match(missing.error, /Pilih pemasok dari Accurate/);
  assert.match(missing.error, /Kuantitas barang\/jasa harus lebih dari 0/);
  assert.doesNotMatch(missing.error, /Too small|review\.lines\.[123]\.quantity/);
  await ok(
    await request(`/payment-vouchers/vouchers/${voucher.id}/purchase`, 'checker', 'POST', {
      ...input,
      commandId: randomUUID(),
      review: {
        ...input.review,
        lines: input.review.lines.map((line, index) =>
          index === 0 ? { ...line, quantity: 2 } : line,
        ),
      },
    }),
    422,
  );
  assert.equal(await processOnePurchase(), false);
  await ok(
    await request(`/payment-vouchers/vouchers/${voucher.id}/purchase`, 'checker', 'POST', input),
  );
  await ok(
    await request(`/payment-vouchers/vouchers/${voucher.id}/purchase`, 'checker', 'POST', input),
  );
  assert.equal(
    (await snapshot()).vouchers.find((row) => row.id === voucher.id)!.purchaseRevision,
    1,
  );
  assert.equal(await processOnePurchase(), false);
  const saved = (await snapshot()).vouchers.find((row) => row.id === voucher.id)!;
  await ok(
    await request(`/payment-vouchers/vouchers/${voucher.id}/purchase`, 'checker', 'POST', {
      ...input,
      commandId: randomUUID(),
      expectedRevision: 1,
    }),
  );
  const unchanged = (await snapshot()).vouchers.find((row) => row.id === voucher.id)!;
  assert.equal(unchanged.purchaseRevision, 1);
  assert.deepEqual(unchanged.history, saved.history);
  for (const [reviewed, purchaseRevision, status] of [
    [false, 1, 422],
    [true, 0, 409],
  ] as const)
    await ok(
      await request(`/payment-vouchers/vouchers/${voucher.id}/decision`, 'checker', 'POST', {
        commandId: randomUUID(),
        version: voucher.version,
        role: 'checker',
        reviewed,
        purchaseRevision,
        returned: false,
        reason: '',
        signature: { method: 'qr' },
      }),
      status,
    );
  if (!finishApproval) return unchanged;
  await ok(await approve(voucher, 'checker'));
  return (await snapshot()).vouchers.find((row) => row.id === voucher.id)!;
}
test('one PV with repeated invoice number becomes one purchase invoice; failed delivery can be retried by Checked by after Director', async () => {
  const voucher = await create('INV-ONE');
  assert.equal(voucher.invoices?.length, 2);
  assert.equal(voucher.invoiceNumber, 'INV-ONE');
  assert.equal(voucher.total, 2170000);
  await ok(await approve(voucher, 'checker'), 422);
  const ready = await review(voucher);
  assert.equal(ready.purchaseSync?.status, 'queued');
  assert.ok(!('purchaseDelivery' in ready));
  const list = {
    commandId: randomUUID(),
    companyId: 'pt',
    voucherIds: [voucher.id],
    fundingBanks: { [voucher.id]: 'BCA' },
    signature: { method: 'qr' },
    notes: '',
  };
  await ok(await request('/payment-vouchers/lists', 'admin', 'POST', list), 422);
  rejectSave = true;
  await processOnePurchase();
  rejectSave = false;
  assert.equal(
    (await snapshot()).vouchers.find((row) => row.id === voucher.id)!.purchaseSync?.status,
    'failed',
  );
  const retry = { commandId: randomUUID(), version: 1 };
  await ok(
    await request(
      `/payment-vouchers/vouchers/${voucher.id}/purchase/retry`,
      'outsider',
      'POST',
      retry,
    ),
    403,
  );
  await ok(
    await request(
      `/payment-vouchers/vouchers/${voucher.id}/purchase/retry`,
      'checker',
      'POST',
      retry,
    ),
  );
  await ok(
    await request(
      `/payment-vouchers/vouchers/${voucher.id}/purchase/retry`,
      'checker',
      'POST',
      retry,
    ),
  );
  await processOnePurchase();
  const saved = (await snapshot()).vouchers.find((row) => row.id === voucher.id)!;
  assert.equal(saved.purchaseSync?.status, 'synced');
  assert.equal(remote.size, 1);
  assert.equal(saved.version, ready.version);
  assert.deepEqual(saved.approvals, ready.approvals);
  const body = payloads.at(-1)!;
  assert.equal(body.get('detailExpense[1].expenseAmount'), '-30000');
  assert.equal(body.get('taxable'), 'false');
  assert.equal(body.get('billNumber'), 'INV-ONE');
  assert.equal(body.get('paymentTermName'), 'C.O.D');
  assert.equal(body.get('shipDate'), '15/12/2026');
  await ok(await request('/payment-vouchers/lists', 'admin', 'POST', list), 201);
});
test('uncertain POST is reconciled without a second POST; concurrent workers claim a single operation', async () => {
  const ready = await review(await create('INV-TIMEOUT'));
  const count = payloads.length;
  timeoutSave = true;
  const results = await Promise.all([processOnePurchase(), processOnePurchase()]);
  timeoutSave = false;
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(payloads.length, count + 1);
  assert.equal(
    (await snapshot()).vouchers.find((row) => row.id === ready.id)!.purchaseSync?.status,
    'uncertain',
  );
  await ok(
    await request(`/payment-vouchers/vouchers/${ready.id}/purchase/retry`, 'checker', 'POST', {
      commandId: randomUUID(),
      version: 1,
    }),
  );
  await processOnePurchase();
  assert.equal(payloads.length, count + 1);
  assert.equal(
    (await snapshot()).vouchers.find((row) => row.id === ready.id)!.purchaseSync?.status,
    'synced',
  );
});

test('Accurate service items without units are accepted and sent without itemUnitName', async () => {
  const ready = await review(await create('INV-SERVICE'), true);
  await processOnePurchase();
  assert.equal(
    (await snapshot()).vouchers.find((row) => row.id === ready.id)!.purchaseSync?.status,
    'synced',
  );
  const body = payloads.at(-1)!;
  assert.equal(body.get('detailItem[0].itemNo'), 'SERVICE');
  assert.equal(body.get('detailItem[0].itemUnitName'), null);
  assert.equal(body.get('detailItem[1].itemUnitName'), null);
});

test('Checked by can add/remove rows and edit signed expenses; PV totals update atomically and lock after approval', async () => {
  const saved = await review(await create('INV-EDITABLE'), false, false);
  const originalInvoices = structuredClone(saved.invoices);
  const { vendorId, formNumber, invoiceNumber, date, paymentTerm, description } =
    saved.purchaseReview!;
  const lines = [
    {
      rowId: 'a',
      kind: 'item',
      description: 'Barang A diperbarui',
      amount: 1200000,
      masterId: '20',
      quantity: 2,
      unitPrice: 600000,
      unitName: 'PCS',
      discount: 0,
    },
    {
      rowId: 'vat',
      kind: 'expense',
      description: 'PPN',
      amount: 300000,
      masterId: '30',
      quantity: 0,
      unitPrice: 0,
      unitName: '',
      discount: 0,
    },
    {
      rowId: 'new-pph',
      kind: 'expense',
      description: 'PPh 23 revisi',
      amount: -20000,
      masterId: '31',
      quantity: 0,
      unitPrice: 0,
      unitName: '',
      discount: 0,
    },
    {
      rowId: 'new-service',
      kind: 'item',
      description: 'Jasa tambahan',
      amount: 500000,
      masterId: '21',
      quantity: 1,
      unitPrice: 500000,
      unitName: '',
      discount: 0,
    },
  ];
  const input = {
    commandId: randomUUID(),
    version: saved.version,
    expectedRevision: 1,
    review: { vendorId, formNumber, invoiceNumber, date, paymentTerm, description, lines },
  };
  const path = `/payment-vouchers/vouchers/${saved.id}/purchase`;
  await ok(await request(path, 'checker', 'POST', input));
  const updated = (await snapshot()).vouchers.find((row) => row.id === saved.id)!;
  assert.equal(updated.purchaseRevision, 2);
  assert.equal(updated.total, 1980000);
  assert.equal(updated.subtotal, 1700000);
  assert.equal(updated.tax, 280000);
  assert.deepEqual(updated.invoices, originalInvoices);
  assert.deepEqual(
    updated.descriptionRows!.recorded.map((row) => row.id),
    ['a', 'vat', 'new-pph', 'new-service'],
  );
  assert.match(updated.history.at(-1)!.note!, /Total PV Rp 2\.170\.000 menjadi Rp 1\.980\.000/);
  await ok(
    await request(path, 'checker', 'POST', {
      ...input,
      commandId: randomUUID(),
      expectedRevision: 2,
    }),
  );
  assert.deepEqual(
    (await snapshot()).vouchers.find((row) => row.id === saved.id)!.history,
    updated.history,
  );
  await ok(await request(path, 'checker', 'POST', { ...input, commandId: randomUUID() }), 409);
  await ok(await approve(updated, 'checker'));
  const changed = {
    ...input.review,
    lines: lines.map((line) => (line.rowId === 'vat' ? { ...line, amount: 310000 } : line)),
  };
  await ok(
    await request(path, 'checker', 'POST', {
      ...input,
      commandId: randomUUID(),
      expectedRevision: 2,
      review: changed,
    }),
    409,
  );
  await processOnePurchase();
  const delivered = (await snapshot()).vouchers.find((row) => row.id === saved.id)!;
  assert.equal(delivered.purchaseSync?.status, 'synced');
  assert.equal(payloads.at(-1)!.get('detailExpense[1].expenseAmount'), '-20000');
  assert.equal(payloads.at(-1)!.get('detailItem[1].detailName'), 'Jasa tambahan');
});

test('cash payment checks the bank and posts an advance to other-payment only', async () => {
  const voucher = await create('INV-CASH');
  const path = `/payment-vouchers/vouchers/${voucher.id}/purchase`;
  const body = {
    commandId: randomUUID(),
    version: voucher.version,
    expectedRevision: 0,
    review: {
      ...voucher.purchaseHeader!,
      destination: 'payment',
      automatic: true,
      bankId: '32',
      payee: 'Staff',
      vendorId: '',
      date: '2026-10-28',

      lines: [
        {
          rowId: 'fee',
          kind: 'expense',
          description: 'Fee',
          masterId: '30',
          amount: 400000,
          quantity: 0,
          unitPrice: 0,
          discount: 0,
          unitName: '',
        },
      ],
    },
  };
  await request(path, 'checker', 'POST', {
    ...body,
    commandId: randomUUID(),
    review: { ...body.review, bankId: '31' },
  }).then((r) => assert.equal(r.status, 422));
  await ok(await request(path, 'checker', 'POST', body));
  const current = async () => (await snapshot()).vouchers.find((row) => row.id === voucher.id)!;
  const saved = await current();
  assert.deepEqual(saved.invoices, voucher.invoices);
  assert.equal(saved.tax, 0);
  assert.equal(saved.subtotal, 400000);
  assert.equal(saved.purchaseReview?.approvedTotal, voucher.total);

  await ok(await approve(saved, 'checker'));

  await processOnePurchase();
  const payload = payloads.at(-1)!;
  assert.equal(payload.get('bankNo'), '110001');
  assert.equal(payload.get('payee'), 'Staff');
  assert.equal(payload.get('detailAccount[0].amount'), '400000');
  assert.equal(payload.get('detailAccount[0].accountNo'), '125002');
  assert.equal(payload.has('expensePayableNo'), false);
  assert.equal(payload.has('vendorNo'), false);
  assert.equal((await current()).purchaseSync?.status, 'synced');
});
test('expense uses the checked date and accounts, records differences, and reconciles by ID without reposting', async () => {
  const voucher = await create('INV-EXP');
  const path = `/payment-vouchers/vouchers/${voucher.id}/purchase`;
  const body = {
    commandId: randomUUID(),
    version: voucher.version,
    expectedRevision: 0,
    review: {
      ...voucher.purchaseHeader!,
      destination: 'expense',
      automatic: true,
      payableId: '31',
      vendorId: '',
      date: '2026-10-28',
      dueDate: '2026-11-28',
      lines: [
        {
          rowId: 'fee',
          kind: 'expense',
          description: 'Fee',
          masterId: '30',
          amount: 400000,
          quantity: 0,
          unitPrice: 0,
          discount: 0,
          unitName: '',
        },
      ],
    },
  };
  await ok(await request(path, 'checker', 'POST', body));
  const current = async () => (await snapshot()).vouchers.find((row) => row.id === voucher.id)!;
  const saved = await current();
  assert.deepEqual(saved.invoices, voucher.invoices);
  assert.equal(saved.tax, 0);
  assert.equal(saved.subtotal, 400000);
  assert.equal(saved.purchaseReview?.approvedTotal, voucher.total);
  assert.equal(saved.purchaseReview?.findings?.length, 4);
  await ok(await approve(saved, 'checker'));
  const count = payloads.length;
  expenseDate = '06/10/2026';
  await processOnePurchase();
  const payload = payloads.at(-1)!;
  assert.equal(payload.get('transDate'), '28/10/2026');
  assert.equal(payload.get('dueDate'), '28/11/2026');
  assert.equal(payload.get('expensePayableNo'), '210001');
  assert.equal(payload.get('detailAccount[0].accountNo'), '125002');
  assert.equal(payload.get('detailAccount[0].expenseName'), 'Fee');
  assert.equal(payload.has('number'), false);
  assert.equal(payload.has('vendorNo'), false);
  assert.equal(payload.has('numericField1'), false);
  assert.equal(payload.has('dateField1'), false);
  assert.equal((await current()).purchaseSync?.status, 'uncertain');
  assert.match((await current()).purchaseSync?.error ?? '', /28.10.2026.*06.10.2026/);
  expenseDate = '';
  await ok(
    await request(path + '/retry', 'checker', 'POST', {
      commandId: randomUUID(),
      version: voucher.version,
    }),
  );
  await processOnePurchase();
  assert.equal((await current()).purchaseSync?.accurateNumber, 'AUTO-902');
  assert.equal(payloads.length, count + 1);
  const purchase = await review(await create('INV-MIXED'));
  await processOnePurchase();
  await ok(
    await request('/payment-vouchers/lists', 'admin', 'POST', {
      commandId: randomUUID(),
      companyId: 'pt',
      voucherIds: [voucher.id, purchase.id],
      fundingBanks: { [voucher.id]: 'BCA', [purchase.id]: 'BCA' },
      signature: { method: 'qr' },
      notes: '',
    }),
    201,
  );
});
test('number preview only advances a consistent series', async () => {
  const { estimatePVNumber } = await import('../src/services/integrations/accurate-client.js');
  assert.equal(
    estimatePVNumber('077/ER/MPI-A/XI/2026', '076/ER/MPI-A/XI/2026'),
    '078/ER/MPI-A/XI/2026',
  );
  assert.equal(estimatePVNumber('077/ER/MPI-A/XI/2026', '076/PV/MPI-A/XI/2026'), undefined);
});

test('purchase automatically supplies required fields on initial delivery and retry without editing the review', async () => {
  const pv = await create('INV-ATTR');
  const path = `/payment-vouchers/vouchers/${pv.id}/purchase`;
  const current = async () => (await snapshot()).vouchers.find((row) => row.id === pv.id)!;
  const reviewInput = {
    ...pv.purchaseHeader!,
    vendorId: '10',
    date: '2026-10-28',
    automatic: true,
    lines: purchaseRows(pv).map((row) => ({
      rowId: row.id,
      kind: /PPN|PPH/.test(row.description) ? 'expense' : 'item',
      masterId: row.id === 'vat' ? '30' : row.id === 'pph' ? '31' : '20',
      quantity: 1,
      unitPrice: Math.max(0, row.amount ?? 0),
      unitName: 'PCS',
      discount: 0,
    })),
  };
  await ok(
    await request(path, 'checker', 'POST', {
      commandId: randomUUID(),
      version: pv.version,
      expectedRevision: 0,
      review: reviewInput,
    }),
  );
  await ok(await approve(await current(), 'checker'));
  await processOnePurchase();
  const failed = await current();
  assert.equal(failed.purchaseSync?.status, 'failed');
  assert.match(failed.purchaseSync?.error ?? '', /Atribut Angka 1/);
  assert.equal(payloads.at(-1)?.get('numericField1'), '1');
  assert.equal(payloads.at(-1)?.get('dateField1'), '28/10/2026');
  await ok(
    await request(path + '/retry', 'checker', 'POST', {
      commandId: randomUUID(),
      version: pv.version,
    }),
  );
  await processOnePurchase();
  const saved = await current();
  assert.deepEqual(saved.approvals, failed.approvals);
  assert.deepEqual(saved.invoices, pv.invoices);
  assert.equal(saved.purchaseSync?.status, 'synced');
  assert.equal(saved.purchaseSync?.accurateNumber, 'PI-AUTO-01');
  const payload = payloads.at(-1)!;
  assert.equal(payload.get('transDate'), '28/10/2026');
  assert.equal(payload.get('shipDate'), '28/10/2026');
  assert.equal(payload.get('numericField1'), '1');
  assert.equal(payload.get('dateField1'), '28/10/2026');
  assert.equal(payload.has('number'), false);
});
