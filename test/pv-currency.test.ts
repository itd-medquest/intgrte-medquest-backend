import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { createTestDatabase, closeTestDatabases } from './helpers/mysql-database.js';
import { markPurchasesSynced } from './helpers/pv-synced-fixture.js';
import type { Voucher, PVList, FinanceFields } from '../src/types/pv-workflow.types.js';
import { sumAmounts, validAmount } from '../src/utils/pv-currency.js';

Object.assign(process.env, {
  DATABASE_URL: await createTestDatabase(),
  NODE_ENV: 'test',
  RUN_WORKER: 'false',
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
});
const { app } = await import('../src/app.js');
const { db, closeDb } = await import('../src/db/index.js');
const { migrate } = await import('../src/db/migrate.js');
const { user, account, branches } = await import('../src/db/schema/index.js');
const { hashPassword } = await import('better-auth/crypto');
let server: Server;
let base = '';
const cookies: Record<string, string> = {};
const uploaded: string[] = [];
const password = 'PV-synthetic-test-password-123!';
async function request(path: string, actor?: string, method = 'GET', body?: unknown) {
  return fetch(`${base}/api${path}`, {
    method,
    headers: {
      Origin: 'http://localhost:3000',
      ...(actor ? { Cookie: cookies[actor] } : {}),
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
async function snapshot(actor = 'admin'): Promise<{
  vouchers: Voucher[];
  lists: PVList[];
  companies: { id: string }[];
  directory: { id: string }[];
  approvers: { companyId: string }[];
}> {
  return ok(await request('/payment-vouchers/state', actor));
}
async function login(actor: string) {
  const response = await request('/auth/sign-in/email', undefined, 'POST', {
    email: `${actor}@pv.example.test`,
    password,
  });
  assert.equal(response.status, 200, await response.text());
  cookies[actor] = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
}
function textPDF(number: string) {
  const lines = [
    'Vendor: PT VENDOR TEST',
    `Invoice No: ${number}`,
    'Tanggal: 25 Nov 2026',
    'Payment Due: 25 Dec 2026',
    'Description: Peralatan kantor',
    'Subtotal: Rp 1.000.000',
    'Tax: Rp 0',
    'Total: Rp 1.000.000',
    'Bank: BCA',
    'A/C: 0012345678',
  ];
  const content = lines
    .map((line, i) => `BT /F1 12 Tf 1 0 0 1 40 ${780 - i * 30} Tm (${line}) Tj ET`)
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 820] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let text = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(text));
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(text);
  return Buffer.from(
    `${text}xref\n0 6\n0000000000 65535 f \n${offsets
      .slice(1)
      .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
      .join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`,
  );
}
async function upload(actor: string, companyId: string, number: string, purpose = 'read-invoice') {
  const form = new FormData();
  form.append('companyId', companyId);
  form.append('file', new Blob([textPDF(number)]), `${number}.pdf`);
  const response = await fetch(`${base}/api/payment-vouchers/${purpose}`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:3000', Cookie: cookies[actor] },
    body: form,
  });
  const body = await ok(response);
  uploaded.push(body.sourceId);
  return body;
}
async function create(
  number: string,
  companyId = 'pt-a',
  actor = 'requester',
  finance?: FinanceFields,
  submit = true,
) {
  const source = await upload(actor, companyId, number);
  const input = {
    commandId: randomUUID(),
    companyId,
    department: 'Operasional',
    invoices: [
      {
        id: randomUUID(),
        sourceId: source.sourceId,
        vendor: 'PT VENDOR TEST',
        invoiceNumber: number,
        date: '2026-11-25',
        dueDate: '2026-12-25',
        description: 'Peralatan kantor',
        subtotal: 1000000,
        tax: 0,
        fileName: `${number}.pdf`,
        sourceKind: 'manual',
      },
    ],
    paymentType: 'bank',
    paidTo: { name: 'PT VENDOR TEST', bank: 'BCA', accountNumber: '0012345678' },
    submit,
    finance,
    reviewed: true,
    signature: { method: 'qr' },
  };
  const result = await ok(await request('/payment-vouchers/vouchers', actor, 'POST', input), 201);
  return { id: result.id as string, input, source };
}
before(async () => {
  await migrate();
  const hash = await hashPassword(password);
  await db.insert(user).values({
    id: 'admin',
    name: 'PIC admin',
    email: 'admin@pv.example.test',
    role: 'super_admin',
  });
  await db.insert(account).values({
    id: randomUUID(),
    userId: 'admin',
    accountId: 'admin',
    providerId: 'credential',
    password: hash,
  });
  await db.insert(branches).values({
    id: 'pt-a',
    name: 'PT Currency',
    centerId: 'currency',
    accurateDatabaseId: 'unused',
    accurateBranchId: 'currency',
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No listener');
  base = 'http://127.0.0.1:' + address.port;
  await login('admin');
  await ok(
    await request('/profile', 'admin', 'PATCH', { employeeCode: 'ADMIN', expectedVersion: 0 }),
  );
});
after(async () => {
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  for (const id of uploaded) await unlink(join('data/payment-vouchers', id)).catch(() => {});
  await closeDb();
  await closeTestDatabases();
});

test('currency precision, mixed-invoice rejection and manual funding banks persist across list revisions without conversion', async () => {
  assert.equal(sumAmounts([0.1, 0.2], 'USD'), 0.3);
  assert.equal(validAmount(212.12, 'USD'), true);
  assert.equal(validAmount(212.123, 'USD'), false);
  assert.equal(validAmount(212.12, 'IDR'), false);
  const created = await create('INV-CURRENCY-USD', 'pt-a', 'admin', undefined, false);
  const usdLine = { ...created.input.invoices[0], currency: 'USD', subtotal: 212.1, tax: 0 };
  const usdRows = {
    recorded: [{ id: 'usd-charge', description: 'Subscription', amount: 212.1 }],
    paid: [],
  };
  const mixed = await request('/payment-vouchers/vouchers/' + created.id, 'admin', 'PATCH', {
    ...created.input,
    commandId: randomUUID(),
    expectedVersion: 1,
    invoices: [
      usdLine,
      {
        ...usdLine,
        id: randomUUID(),
        invoiceNumber: 'INV-CURRENCY-IDR',
        currency: 'IDR',
        subtotal: 1000000,
      },
    ],
    descriptionRows: usdRows,
  });
  assert.equal(mixed.status, 422);
  assert.match((await mixed.json()).error, /berbeda mata uang/);
  for (const [currency, subtotal] of [
    ['USD', 212.123],
    ['CNY', 212.123],
    ['IDR', 212.1],
  ]) {
    assert.equal(
      (
        await request('/payment-vouchers/vouchers/' + created.id, 'admin', 'PATCH', {
          ...created.input,
          commandId: randomUUID(),
          expectedVersion: 1,
          invoices: [{ ...usdLine, currency, subtotal }],
          descriptionRows: usdRows,
        })
      ).status,
      400,
    );
  }
  await ok(
    await request('/payment-vouchers/vouchers/' + created.id, 'admin', 'PATCH', {
      ...created.input,
      commandId: randomUUID(),
      expectedVersion: 1,
      invoices: [usdLine],
      descriptionRows: usdRows,
      submit: true,
    }),
  );
  const second = await create('INV-CURRENCY-EUR', 'pt-a', 'admin', undefined, false);
  await ok(
    await request('/payment-vouchers/vouchers/' + second.id, 'admin', 'PATCH', {
      ...second.input,
      commandId: randomUUID(),
      expectedVersion: 1,
      invoices: [{ ...second.input.invoices[0], currency: 'EUR', subtotal: 12.34, tax: 0 }],
      descriptionRows: {
        recorded: [{ id: 'eur-charge', description: 'Euro service', amount: 12.34 }],
        paid: [],
      },
      submit: true,
    }),
  );
  for (const id of [created.id, second.id]) {
    for (const role of ['head', 'director', 'checker']) {
      const doc = (await snapshot()).vouchers.find((doc) => doc.id === id)!;
      const step = doc.approvals.find((step) => step.role === role)!;
      const actor = step.eligibleApprovers?.[0]?.personId ?? step.personId;
      await ok(
        await request('/payment-vouchers/vouchers/' + id + '/decision', actor, 'POST', {
          commandId: randomUUID(),
          version: doc.version,
          role,
          reviewed: true,
          returned: false,
          reason: '',
          signature: { method: 'qr' },
        }),
      );
    }
  }
  const listInput = {
    commandId: randomUUID(),
    companyId: 'pt-a',
    voucherIds: [created.id, second.id],
    notes: '',
    signature: { method: 'qr' },
  };
  await markPurchasesSynced(listInput.voucherIds);
  assert.equal((await request('/payment-vouchers/lists', 'admin', 'POST', listInput)).status, 422);
  assert.equal(
    (
      await request('/payment-vouchers/lists', 'admin', 'POST', {
        ...listInput,
        fundingBanks: { [created.id]: 'BCA' },
      })
    ).status,
    422,
  );
  const input = { ...listInput, fundingBanks: { [created.id]: 'BCA', [second.id]: 'BNI' } };
  const result = await ok(await request('/payment-vouchers/lists', 'admin', 'POST', input), 201);
  assert.deepEqual(
    await ok(await request('/payment-vouchers/lists', 'admin', 'POST', input), 201),
    result,
  );
  let list = (await snapshot()).lists.find((list) => list.id === result.id)!;
  assert.deepEqual(list.fundingBanks, input.fundingBanks);
  const source = (await snapshot()).vouchers.filter((doc) => list.voucherIds.includes(doc.id));
  assert.equal(source.find((doc) => doc.id === created.id)?.currency, 'USD');
  assert.equal(source.find((doc) => doc.id === created.id)?.total, 212.1);
  assert.equal(source.find((doc) => doc.id === second.id)?.currency, 'EUR');
  assert.equal(source.find((doc) => doc.id === second.id)?.total, 12.34);
  const services = list.approvals.find((step) => step.role === 'services')!;
  await ok(
    await request(
      '/payment-vouchers/lists/' + list.id + '/decision',
      services.eligibleApprovers?.[0]?.personId ?? services.personId,
      'POST',
      {
        commandId: randomUUID(),
        version: list.version,
        role: 'services',
        returned: true,
        reason: 'Ubah bank sumber pembayaran.',
        signature: { method: 'qr' },
      },
    ),
  );
  const revisedBanks = { [created.id]: 'BNI', [second.id]: 'BCA' };
  await ok(
    await request('/payment-vouchers/lists', 'admin', 'POST', {
      ...input,
      commandId: randomUUID(),
      previousId: list.id,
      expectedVersion: list.version,
      fundingBanks: revisedBanks,
    }),
    201,
  );
  list = (await snapshot()).lists.find((item) => item.id === list.id)!;
  assert.deepEqual(list.fundingBanks, revisedBanks);
  assert.equal(list.version, 2);
});

test('CNY draft preserves yuan and fen without conversion', async () => {
  const draft = await create('INV-CURRENCY-CNY', 'pt-a', 'admin', undefined, false);
  await ok(
    await request('/payment-vouchers/vouchers/' + draft.id, 'admin', 'PATCH', {
      ...draft.input,
      commandId: randomUUID(),
      expectedVersion: 1,
      invoices: [{ ...draft.input.invoices[0], currency: 'CNY', subtotal: 1234.56, tax: 0 }],
      descriptionRows: {
        recorded: [{ id: 'cny-charge', description: 'Service', amount: 1234.56 }],
        paid: [],
      },
    }),
  );
  const saved = (await snapshot()).vouchers.find((doc) => doc.id === draft.id);
  assert.equal(saved?.currency, 'CNY');
  assert.equal(saved?.total, 1234.56);
});
