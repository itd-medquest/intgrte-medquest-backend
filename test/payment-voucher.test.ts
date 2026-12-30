import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestDatabase, closeTestDatabases } from './helpers/mysql-database.js';
import { markPurchasesSynced } from './helpers/pv-synced-fixture.js';
import type {
  Voucher,
  PVList,
  BusinessRole,
  FinanceFields,
} from '../src/types/pv-workflow.types.js';
import { nextReference, referenceYear } from '../src/utils/pv-reference.js';
import { descriptionTotal } from '../src/utils/pv-description-rows.js';
import { createCanvas, loadImage } from '@napi-rs/canvas';

Object.assign(process.env, {
  VAPID_PUBLIC_KEY: 'test-public',
  VAPID_PRIVATE_KEY: 'test-private',
  VAPID_SUBJECT: 'mailto:test@example.com',
  DATABASE_URL: await createTestDatabase(),
  NODE_ENV: 'test',
  RUN_WORKER: 'false',
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
});
const { app } = await import('../src/app.js');
const { db, closeDb } = await import('../src/db/index.js');
const { migrate } = await import('../src/db/migrate.js');
const { user, account, branches, pvDocuments, pvFiles, auditLogs, userAccessPolicies } =
  await import('../src/db/schema/index.js');
const { hashPassword } = await import('better-auth/crypto');
let server: Server;
let base = '';
const cookies: Record<string, string> = {};
const uploaded: string[] = [];
const password = 'PV-synthetic-test-password-123!';
const roles: BusinessRole[] = ['requester', 'checker', 'head', 'director', 'finance', 'services'];
async function request(path: string, actor?: string, method = 'GET', body?: unknown) {
  const send = () =>
    fetch(`${base}/api${path}`, {
      method,
      headers: {
        Origin: 'http://localhost:3000',
        ...(actor ? { Cookie: cookies[actor] } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  return sendWithinApiWindow(send);
}
async function sendWithinApiWindow(send: () => Promise<Response>) {
  const response = await send();
  // The growing integration suite may fill the shared API window; scoped JSON rate-limit tests still return immediately.
  if (response.status === 429 && response.headers.get('content-type')?.includes('text/html')) {
    const seconds = Number(response.headers.get('retry-after'));
    if (Number.isFinite(seconds) && seconds > 0 && seconds <= 60) {
      await response.arrayBuffer();
      await delay(seconds * 1000 + 50);
      return send();
    }
  }
  return response;
}
async function ok(response: Response, status = 200) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}
async function snapshot(actor = 'admin'): Promise<{
  nextReferences: Record<string, string | null>;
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
  if (purpose === 'manual') {
    form.append('manual', 'true');
    purpose = 'read-invoice';
  }
  form.append('file', new Blob([textPDF(number)]), `${number}.pdf`);
  const response = await sendWithinApiWindow(() =>
    fetch(`${base}/api/payment-vouchers/${purpose}`, {
      method: 'POST',
      headers: { Origin: 'http://localhost:3000', Cookie: cookies[actor] },
      body: form,
    }),
  );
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
async function decide(
  id: string,
  actor: BusinessRole,
  kind = 'vouchers',
  returned = false,
  signer: string = actor,
) {
  const state = await snapshot();
  const doc = (kind === 'vouchers' ? state.vouchers : state.lists).find((doc) => doc.id === id)!;
  return request(`/payment-vouchers/${kind}/${id}/decision`, signer, 'POST', {
    commandId: randomUUID(),
    version: doc.version,
    role: actor,
    reviewed: !returned,
    returned,
    reason: returned ? 'Mohon perbaiki rincian pembayaran.' : '',
    signature: { method: 'qr' },
  });
}
before(async () => {
  await migrate();
  const hash = await hashPassword(password);
  for (const id of ['admin', ...roles, 'outsider']) {
    await db.insert(user).values({
      id,
      name: `PIC ${id}`,
      email: `${id}@pv.example.test`,
      role: id === 'admin' ? 'super_admin' : 'viewer',
    });
    await db.insert(account).values({
      id: randomUUID(),
      userId: id,
      accountId: id,
      providerId: 'credential',
      password: hash,
    });
    if (id !== 'admin')
      await db.insert(userAccessPolicies).values({ userId: id, grants: [], version: 1 });
  }
  for (const id of ['pt-a', 'pt-b'])
    await db.insert(branches).values({
      id,
      name: `PT ${id}`,
      centerId: id,
      accurateDatabaseId: 'unused',
      accurateBranchId: id,
    });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No listener');
  base = `http://127.0.0.1:${address.port}`;
  for (const id of ['admin', ...roles, 'outsider']) await login(id);
  for (const id of ['admin', ...roles])
    await ok(await request('/profile', id, 'POST', { employeeCode: id, expectedVersion: 0 }));
  for (const role of roles) {
    const menus =
      role === 'requester'
        ? ['pvRequests']
        : role === 'finance'
          ? ['pvLists']
          : role === 'services'
            ? ['pvApprovals', 'pvPayments']
            : ['pvApprovals'];
    await ok(
      await request(`/payment-vouchers/assignments/${role}`, 'admin', 'POST', {
        version: 0,
        menus,
        scopes: [{ companyId: 'pt-a', department: 'Operasional', roles: [role] }],
      }),
    );
  }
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

test('uploads require real company scope and valid bytes; malformed requests release upload capacity', async () => {
  for (let i = 0; i < 3; i++) {
    const form = new FormData();
    form.append('companyId', 'pt-a');
    form.append('file', new Blob(['fake.pdf']), 'fake.pdf');
    const response = await fetch(`${base}/api/payment-vouchers/read-invoice`, {
      method: 'POST',
      headers: { Origin: 'http://localhost:3000', Cookie: cookies.requester },
      body: form,
    });
    assert.equal(response.status, 422);
  }
  const form = new FormData();
  form.append('companyId', 'pt-b');
  form.append('file', new Blob([textPDF('DENIED')]), 'invoice.pdf');
  assert.equal(
    (
      await fetch(`${base}/api/payment-vouchers/read-invoice`, {
        method: 'POST',
        headers: { Origin: 'http://localhost:3000', Cookie: cookies.requester },
        body: form,
      })
    ).status,
    403,
  );
});

test('empty operational state, real identity, per-PT access and Super Admin assignment authority', async () => {
  const initial = await snapshot();
  assert.deepEqual(await ok(await request('/dashboard/payment-vouchers', 'admin')), {
    requests: 0, lists: 0, payments: 0,
    requestStatus: { draft: 0, waiting: 0, ready: 0, returned: 0 },
    listStatus: { draft: 0, processing: 0, done: 0, returned: 0 },
    paymentStatus: { done: 0 },
  });
  assert.equal((await request('/dashboard/payment-vouchers', 'requester')).status, 403);
  assert.equal((await request('/dashboard/payment-vouchers', 'outsider')).status, 403);
  assert.equal(initial.vouchers.length, 0);
  assert.equal(initial.lists.length, 0);
  const own = await snapshot('requester');
  assert.deepEqual(
    own.companies.map((c) => c.id),
    ['pt-a'],
  );
  assert.ok(own.directory.every((p) => p.id === 'requester'));
  assert.ok(own.approvers.every((p) => p.companyId === 'pt-a'));
  assert.equal((await request('/branches', 'requester')).status, 403);
  assert.equal((await request('/payment-vouchers/state', 'outsider')).status, 403);
  assert.equal((await request('/payment-vouchers/assignments/requester', 'requester')).status, 403);
  assert.equal(
    (
      await request('/payment-vouchers/assignments/requester', 'admin', 'POST', {
        version: 0,
        menus: [],
        scopes: [],
      })
    ).status,
    409,
  );
});

test('uploaded source persists, follows document authorization, and create retries do not duplicate or consume numbers', async () => {
  const created = await create('INV-PERSIST');
  const repeated = await ok(
    await request('/payment-vouchers/vouchers', 'requester', 'POST', created.input),
    201,
  );
  assert.equal(repeated.id, created.id);
  const state = await snapshot();
  const doc = state.vouchers.find((d) => d.id === created.id)!;
  assert.equal(doc.referenceNumber, '0001');
  assert.equal(doc.status, 'head');
  assert.equal(doc.approvalFlow, 'checked-last');
  assert.deepEqual(
    doc.approvals.map((step) => step.role),
    ['requester', 'head', 'director', 'checker'],
  );
  assert.equal(doc.approvals[1].personId, 'head');
  const file = await request(`/payment-vouchers/files/${created.source.sourceId}`, 'head');
  assert.equal(file.status, 200);
  assert.ok((await file.text()).startsWith('%PDF-'));
  assert.equal(
    (await request(`/payment-vouchers/files/${created.source.sourceId}`, 'checker')).status,
    403,
  );
  assert.equal(
    (
      await request(`/payment-vouchers/vouchers/${created.id}/decision`, 'director', 'POST', {
        commandId: randomUUID(),
        version: 1,
        role: 'director',
        returned: false,
        reason: '',
        signature: { method: 'qr' },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request('/payment-vouchers/vouchers', 'requester', 'POST', {
        ...created.input,
        commandId: randomUUID(),
      })
    ).status,
    403,
  );
  const duplicate = await upload('requester', 'pt-a', 'INV-PERSIST');
  assert.equal(
    (
      await request('/payment-vouchers/vouchers', 'requester', 'POST', {
        ...created.input,
        commandId: randomUUID(),
        invoices: created.input.invoices.map((invoice) => ({
          ...invoice,
          sourceId: duplicate.sourceId,
        })),
      })
    ).status,
    422,
  );
  const differentPT = await create('INV-OTHER-PT', 'pt-b', 'admin');
  assert.equal(
    (await snapshot()).vouchers.find((d) => d.id === differentPT.id)?.referenceNumber,
    '0001',
  );
  assert.ok(!(await snapshot('requester')).vouchers.some((d) => d.id === differentPT.id));
  assert.equal(
    (await request(`/payment-vouchers/files/${differentPT.source.sourceId}`, 'requester')).status,
    403,
  );
});

test('actual PIC approvals are sequential; return goes to requester, invalidates QR, and revision preserves number/history', async () => {
  const created = await create('INV-RETURN');
  let doc = (await snapshot()).vouchers.find((d) => d.id === created.id)!;
  const oldToken = doc.approvals[0].verificationUrl!.split('/').pop()!;
  assert.equal((await ok(await request(`/payment-voucher-verifications/${oldToken}`))).valid, true);
  await ok(await decide(created.id, 'checker'), 409);
  const alerts = '/payment-vouchers/notifications';
  const hasTask = async (actor: string) =>
    (await ok(await request(alerts, actor))).items.some(
      (item: { number: string }) => item.number === doc.number,
    );
  assert.equal(await hasTask('head'), true);
  assert.equal(await hasTask('director'), false);
  const subscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/test',
    keys: {
      auth: randomBytes(16).toString('base64url'),
      p256dh: Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString('base64url'),
    },
  };
  await ok(
    await request(alerts + '/push', 'director', 'POST', {
      subscription: { ...subscription, endpoint: 'https://localhost/test' },
    }),
    400,
  );
  await ok(await request(alerts + '/push', 'director', 'POST', { subscription }));
  await ok(await decide(created.id, 'head'));
  assert.equal(await hasTask('head'), false);
  assert.equal(await hasTask('director'), true);
  const { dispatchApprovalPush } = await import(
    '../src/services/approval-notifications.service.js'
  );
  const messages: unknown[] = [];
  const dispatch = () =>
    dispatchApprovalPush(async (_subscription, payload) => {
      messages.push(payload);
      return { statusCode: 201, headers: {}, body: '' };
    });
  await Promise.all([dispatch(), dispatch()]);
  await dispatch();
  assert.deepEqual(messages, [JSON.stringify({ count: 1 })]);
  await ok(await request(alerts + '/push/delete', 'director', 'POST'));
  await ok(await decide(created.id, 'director'));
  await ok(
    await request(
      '/payment-vouchers/vouchers/' + created.id + '/approval-title',
      'checker',
      'POST',
      {
        commandId: randomUUID(),
        version: doc.version,
        role: 'director',
        jobTitle: 'Changed after approval',
      },
    ),
    409,
  );
  await ok(await decide(created.id, 'checker', 'vouchers', true));
  assert.equal(
    (await snapshot('requester')).vouchers.find((d) => d.id === created.id)?.status,
    'returned',
  );
  assert.equal(
    (await ok(await request(`/payment-voucher-verifications/${oldToken}`))).valid,
    false,
  );
  await ok(
    await request(`/payment-vouchers/vouchers/${created.id}`, 'requester', 'POST', {
      ...created.input,
      commandId: randomUUID(),
      expectedVersion: 1,
    }),
  );
  doc = (await snapshot()).vouchers.find((d) => d.id === created.id)!;
  assert.equal(doc.version, 2);
  assert.equal(doc.referenceNumber, '0002');
  assert.equal(doc.approvals[1].status, 'pending');
  assert.equal(doc.history.length, 5);
  assert.equal(doc.status, 'head');
  assert.equal(
    (await ok(await request(`/payment-voucher-verifications/${oldToken}`))).valid,
    false,
  );
  for (const role of ['head', 'director', 'checker'] as const)
    await ok(await decide(created.id, role));
  doc = (await snapshot()).vouchers.find((d) => d.id === created.id)!;
  assert.equal(doc.status, 'ready');
  assert.ok(doc.approvals.every((a) => a.status === 'approved' && a.verificationUrl));
  for (const approval of doc.approvals) {
    const proof = await ok(
      await request(`/payment-voucher-verifications/${approval.verificationUrl!.split('/').pop()}`),
    );
    assert.equal(proof.valid, true);
    assert.equal(proof.name, approval.name);
    assert.equal(proof.employeeCode, approval.personId.toUpperCase());
    assert.equal(proof.documentKind, 'voucher');
    assert.deepEqual(proof.vouchers, [
      {
        referenceNumber: doc.referenceNumber,
        documentNumber: doc.number,
        submittedAt: doc.approvals.find((item) => item.role === 'requester')!.at,
      },
    ]);
    assert.ok(!('companyId' in proof));
  }
});

test('single-PT PV List, parallel approvals, return/revision, optional proof and manual completion persist in database', async () => {
  const ready = (await snapshot()).vouchers.find((d) => d.invoiceNumber === 'INV-RETURN')!;
  const other = await create('INV-LIST-SECOND');
  for (const role of ['head', 'director', 'checker'] as const)
    await ok(await decide(other.id, role));
  const invalid = await request('/payment-vouchers/lists', 'finance', 'POST', {
    commandId: randomUUID(),
    companyId: 'pt-b',
    voucherIds: [ready.id],
    signature: { method: 'qr' },
    notes: '',
  });
  assert.equal(invalid.status, 403);
  const input = {
    commandId: randomUUID(),
    companyId: 'pt-a',
    voucherIds: [ready.id, other.id],
    fundingBanks: { [ready.id]: 'BCA', [other.id]: 'BNI' },
    signature: { method: 'qr' },
    notes: 'Daftar pembayaran',
  };
  await markPurchasesSynced(input.voucherIds);
  const list = await ok(await request('/payment-vouchers/lists', 'finance', 'POST', input), 201);
  await ok(await request('/payment-vouchers/lists', 'finance', 'POST', input), 201);
  for (const actor of ['director', 'services']) {
    const alerts = await ok(await request('/payment-vouchers/notifications', actor));
    assert.ok(alerts.items.some((item: { id: string }) => item.id === list.id + ':1:' + actor));
  }
  const listedOwnerView = await snapshot('requester');
  assert.equal(listedOwnerView.lists.length, 0);
  const listedPV = listedOwnerView.vouchers.find((doc) => doc.id === ready.id)!;
  assert.equal(listedPV.status, 'ready');
  assert.equal(listedPV.payment?.status, 'approval');
  assert.equal(listedPV.history.filter((item) => item.action.startsWith('Masuk List:')).length, 1);
  assert.equal(listedPV.version, ready.version);
  assert.deepEqual(listedPV.approvals, ready.approvals);
  const initialList = (await snapshot()).lists.find((item) => item.id === list.id)!;
  const initialToken = initialList.approvals[0].verificationUrl!.split('/').pop()!;
  const publicList = await ok(await request(`/payment-voucher-verifications/${initialToken}`));
  assert.equal(publicList.valid, true);
  assert.equal(publicList.documentKind, 'list');
  assert.equal(publicList.vouchers.length, 2);
  const scoped = await ok(
    await request(`/payment-voucher-verifications/${initialToken}?pv=${ready.id}`),
  );
  assert.equal(scoped.vouchers.length, 1);
  assert.equal(scoped.vouchers[0].referenceNumber, ready.referenceNumber);
  assert.deepEqual(
    await ok(await request(`/payment-voucher-verifications/${initialToken}?pv=unrelated`)),
    { valid: false, reason: 'wrong_document' },
  );
  assert.equal(
    (
      await request('/payment-vouchers/lists', 'finance', 'POST', {
        ...input,
        commandId: randomUUID(),
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await request(`/payment-vouchers/lists/${list.id}/complete`, 'services', 'POST', {
        commandId: randomUUID(),
        version: 1,
        confirmed: true,
        notes: '',
      })
    ).status,
    422,
  );
  await ok(await decide(list.id, 'services', 'lists', true));
  const returnedPV = (await snapshot('requester')).vouchers.find((doc) => doc.id === ready.id)!;
  assert.equal(returnedPV.payment?.status, 'returned');
  assert.ok(
    returnedPV.history.some(
      (item) =>
        item.action === 'PV List dikembalikan ke Admin PV List' &&
        item.note === 'Mohon perbaiki rincian pembayaran.' &&
        item.role === 'services',
    ),
  );
  assert.deepEqual(await ok(await request(`/payment-voucher-verifications/${initialToken}`)), {
    valid: false,
    reason: 'no_longer_valid',
  });
  await ok(
    await request('/payment-vouchers/lists', 'finance', 'POST', {
      ...input,
      commandId: randomUUID(),
      previousId: list.id,
      expectedVersion: 1,
      voucherIds: [ready.id],
      fundingBanks: { [ready.id]: 'BCA' },
    }),
    201,
  );
  await ok(await decide(list.id, 'services', 'lists'));
  assert.equal((await snapshot()).lists.find((d) => d.id === list.id)?.status, 'approval');
  const partialPV = (await snapshot('requester')).vouchers.find((doc) => doc.id === ready.id)!;
  assert.equal(partialPV.payment?.status, 'approval');
  assert.ok(
    partialPV.history.some(
      (item) => item.action === 'PV List disetujui dan ditandatangani' && item.role === 'services',
    ),
  );
  await ok(await decide(list.id, 'director', 'lists'));
  assert.equal(
    (await snapshot('services')).lists.find((d) => d.id === list.id)?.status,
    'processing',
  );
  const processingPV = (await snapshot('requester')).vouchers.find((doc) => doc.id === ready.id)!;
  assert.equal(processingPV.payment?.status, 'processing');
  assert.ok(processingPV.history.some((item) => item.action === 'Pembayaran Diproses'));
  const proof = await upload('services', 'pt-a', 'PAYMENT-PROOF', 'payment-proof');
  const complete = {
    commandId: randomUUID(),
    version: 2,
    confirmed: true,
    proofId: proof.sourceId,
    notes: 'Transfer selesai di bank',
  };
  await ok(
    await request(`/payment-vouchers/lists/${list.id}/complete`, 'services', 'POST', complete),
  );
  await ok(
    await request(`/payment-vouchers/lists/${list.id}/complete`, 'services', 'POST', complete),
  );
  const done = (await snapshot()).lists.find((d) => d.id === list.id)!;
  assert.equal(done.status, 'done');
  assert.ok(done.paidAt);
  assert.equal(done.proofId, proof.sourceId);
  const ownerView = await snapshot('requester');
  assert.equal(ownerView.lists.length, 0);
  const paidPV = ownerView.vouchers.find((doc) => doc.id === ready.id)!;
  const removedPV = ownerView.vouchers.find((doc) => doc.id === other.id)!;
  assert.equal(removedPV.payment, undefined);
  assert.equal(removedPV.status, 'ready');
  assert.equal(removedPV.history.at(-1)?.action, 'PV dikeluarkan dari PV List');
  assert.ok(!removedPV.history.some((item) => item.action === 'Pembayaran Selesai'));
  assert.equal(paidPV.payment?.paidAt, done.paidAt);
  assert.equal(paidPV.payment?.servicesApproval?.personId, 'services');
  assert.equal(paidPV.payment?.status, 'done');
  assert.equal(paidPV.status, 'ready');
  assert.deepEqual(paidPV.approvals, ready.approvals);
  const progress = paidPV.history.filter((item) => item.documentNumber === done.number);
  assert.equal(progress.length, 7);
  assert.equal(progress.at(-1)?.action, 'Pembayaran Selesai');
  assert.equal(progress.at(-1)?.version, 2);
  assert.equal(new Set(paidPV.history.map((item) => item.id)).size, paidPV.history.length);
  const storedPV = (await db.select().from(pvDocuments)).find(
    (item) => item.id === ready.id,
  )!.payload;
  assert.deepEqual(storedPV.history, paidPV.history);
  assert.ok(done.history.some((h) => h.actor === 'PIC services' && h.action.includes('Selesai')));
  assert.equal((await request(`/payment-vouchers/files/${proof.sourceId}`, 'finance')).status, 200);
  assert.equal((await db.select().from(pvDocuments)).length, 5);
  assert.ok((await db.select().from(pvFiles)).length >= 5);
  assert.ok(
    (await db.select().from(auditLogs)).some(
      (row) => row.action === 'payment-voucher.payment.complete',
    ),
  );
  assert.equal((await request('/users/checker/delete', 'admin', 'POST')).status, 409);
});

test('one actual Super Admin can complete unconfigured roles without impersonation, including Services-first list approval and no proof', async () => {
  const voucher = (await snapshot()).vouchers.find((doc) => doc.companyId === 'pt-b')!;
  for (const role of ['head', 'director', 'checker'] as const)
    await ok(
      await request(`/payment-vouchers/vouchers/${voucher.id}/decision`, 'admin', 'POST', {
        commandId: randomUUID(),
        version: 1,
        role,
        reviewed: true,
        returned: false,
        reason: '',
        signature: { method: 'qr' },
      }),
    );
  await markPurchasesSynced([voucher.id]);
  const mixed = await request('/payment-vouchers/lists', 'admin', 'POST', {
    commandId: randomUUID(),
    companyId: 'pt-b',
    voucherIds: [
      voucher.id,
      (await snapshot()).vouchers.find((doc) => doc.companyId === 'pt-a')!.id,
    ],
    signature: { method: 'qr' },
    notes: '',
  });
  assert.equal(mixed.status, 422);
  const list = await ok(
    await request('/payment-vouchers/lists', 'admin', 'POST', {
      commandId: randomUUID(),
      companyId: 'pt-b',
      voucherIds: [voucher.id],
      fundingBanks: { [voucher.id]: 'BCA' },
      signature: { method: 'qr' },
      notes: '',
    }),
    201,
  );
  for (const role of ['services', 'director'] as const)
    await ok(
      await request(`/payment-vouchers/lists/${list.id}/decision`, 'admin', 'POST', {
        commandId: randomUUID(),
        version: 1,
        role,
        returned: false,
        reason: '',
        signature: { method: 'qr' },
      }),
    );
  await ok(
    await request(`/payment-vouchers/lists/${list.id}/complete`, 'admin', 'POST', {
      commandId: randomUUID(),
      version: 1,
      confirmed: true,
      notes: '',
    }),
  );
  const done = (await snapshot()).lists.find((doc) => doc.id === list.id)!;
  assert.equal(done.status, 'done');
  assert.equal(done.proofId, undefined);
  assert.ok(done.approvals.every((approval) => approval.personId === 'admin'));
});

test('requesters can save and revise optional account/bookkeeping fields without changing source amounts or reference', async () => {
  const finance: FinanceFields = {
    accounts: [
      {
        id: 'account-row',
        account: 'Beban operasional / 6101',
        reference: 'REF-001',
        debit: 125000,
        credit: 0,
      },
    ],
    recordedNumber: 'REC-001',
    outgoingNumber: 'OUT-001',
    entryRecorded: 'Admin pengaju',
    entryPaid: 'Finance',
    receivedBy: 'Vendor',
  };
  const created = await create('INV-BOOKKEEPING', 'pt-a', 'requester', finance, false);
  const saved = (await snapshot()).vouchers.find((doc) => doc.id === created.id)!;
  assert.deepEqual(saved.finance, finance);
  assert.equal(saved.total, 1000000);
  const revised = {
    ...finance,
    recordedNumber: 'REC-002',
    accounts: [{ ...finance.accounts[0], account: 'Beban perlengkapan' }],
  };
  await ok(
    await request(`/payment-vouchers/vouchers/${created.id}`, 'requester', 'POST', {
      ...created.input,
      commandId: randomUUID(),
      expectedVersion: 1,
      finance: revised,
    }),
  );
  const after = (await snapshot('requester')).vouchers.find((doc) => doc.id === created.id)!;
  assert.deepEqual(after.finance, revised);
  assert.equal(after.referenceNumber, saved.referenceNumber);
  assert.equal(after.referenceYear, saved.referenceYear);
  assert.equal(after.total, 1000000);
});

test('annual references follow WIB, seed from existing documents and have independent locked counters per PT/year', async () => {
  assert.equal(referenceYear(new Date('2026-12-31T16:59:59Z')), 2026);
  assert.equal(referenceYear(new Date('2026-12-31T17:00:00Z')), 2027);
  const document = (await snapshot()).vouchers[0];
  const legacy = {
    ...document,
    number: 'PV/LEGACY/2026/0042',
    referenceNumber: '0042',
    referenceYear: undefined,
  };
  const state = { schema: 1 as const, revision: 0, vouchers: [legacy], lists: [] };
  assert.equal(nextReference(state, legacy.companyId, 2026), '0043');
  assert.equal(nextReference(state, legacy.companyId, 2027), '0001');
  const repo = await import('../src/repositories/payment-vouchers.repository.js');
  const { withTransaction } = await import('../src/repositories/unit-of-work.repository.js');
  await withTransaction(async (tx) => {
    await repo.lock(tx);
    assert.equal(await repo.nextSequence('pt-a', 'voucher', tx, { year: 2080, initial: 43 }), 43);
    assert.equal(await repo.nextSequence('pt-a', 'voucher', tx, { year: 2080, initial: 1 }), 44);
    assert.equal(await repo.nextSequence('pt-a', 'voucher', tx, { year: 2081, initial: 1 }), 1);
    assert.equal(await repo.nextSequence('pt-b', 'voucher', tx, { year: 2080, initial: 1 }), 1);
  });
});

test('free PV rows persist independently of invoice sources; totals are computed on the server and revisions retain rows', async () => {
  const created = await create('INV-FREE-ROWS', 'pt-a', 'requester', undefined, false);
  const items = [
    { description: 'Jasa', amount: 1033106 },
    { description: 'PPH 23', amount: -33106 },
  ];
  const input = {
    ...created.input,
    invoices: created.input.invoices.map((invoice) => ({ ...invoice, items })),
  };
  const rows = {
    recorded: [
      { id: 'recorded-one', description: 'Pembayaran tahap pertama', amount: 733106 },
      { id: 'recorded-pph', description: 'PPH 23', amount: -33106 },
    ],
    paid: [
      { id: 'paid-one', description: 'Pelunasan pembayaran', amount: 200000 },
      { id: 'paid-empty', description: '', amount: null },
    ],
  };
  await ok(
    await request(`/payment-vouchers/vouchers/${created.id}`, 'requester', 'POST', {
      ...created.input,
      commandId: randomUUID(),
      expectedVersion: 1,
      descriptionRows: rows,
      invoices: input.invoices,
    }),
  );
  const saved = (await snapshot()).vouchers.find((doc) => doc.id === created.id)!;
  assert.deepEqual(saved.descriptionRows, rows);
  assert.equal(saved.total, 900000);
  assert.equal(saved.invoices?.[0].subtotal, 1000000);
  assert.deepEqual(saved.invoices?.[0].items, items);
  assert.match(saved.history.at(-1)!.note!, /total invoice sumber 1000000/);
  await ok(
    await request(`/payment-vouchers/vouchers/${created.id}`, 'requester', 'POST', {
      ...created.input,
      commandId: randomUUID(),
      expectedVersion: 2,
      submit: true,
      invoices: input.invoices,
    }),
  );
  const submitted = (await snapshot()).vouchers.find((doc) => doc.id === created.id)!;
  assert.deepEqual(submitted.descriptionRows, rows);
  assert.equal(submitted.total, 900000);
  assert.equal(submitted.status, 'head');
  assert.deepEqual(submitted.invoices?.[0].items, items);
  assert.throws(
    () => descriptionTotal({ recorded: [{ id: 'x', description: '', amount: 1 }], paid: [] }, true),
    /deskripsi/,
  );
  assert.throws(
    () =>
      descriptionTotal(
        {
          recorded: [{ id: 'x', description: 'a', amount: 2147483647 }],
          paid: [{ id: 'y', description: 'b', amount: 1 }],
        },
        true,
      ),
    /total/,
  );
  const invalid = await request(`/payment-vouchers/vouchers/${created.id}`, 'requester', 'POST', {
    ...created.input,
    commandId: randomUUID(),
    expectedVersion: 3,
    descriptionRows: {
      recorded: [{ id: 'fractional', description: 'Nominal salah', amount: -1.5 }],
      paid: [],
    },
  });
  assert.equal(invalid.status, 400);
});

test('self profile normalizes employee codes, rejects identity changes, and prevents stale/concurrent writes', async () => {
  assert.equal((await request('/profile')).status, 401);
  const initial = await ok(await request('/profile', 'outsider'));
  assert.equal(initial.version, 0);
  assert.equal(initial.name, 'PIC outsider');
  assert.equal(initial.employeeCode, null);
  assert.equal(
    (
      await request('/profile', 'outsider', 'POST', {
        expectedVersion: 0,
        name: 'Other person',
        employeeCode: 'RA',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request('/profile', 'outsider', 'POST', {
        expectedVersion: 0,
        userId: 'admin',
        employeeCode: 'RA',
      })
    ).status,
    400,
  );
  const saved = await ok(
    await request('/profile', 'outsider', 'POST', {
      expectedVersion: 0,
      employeeCode: '  rap-01  ',
    }),
  );
  assert.equal(saved.employeeCode, 'RAP-01');
  assert.equal((await ok(await request('/me', 'outsider'))).employeeCode, 'RAP-01');
  assert.equal(
    (await request('/profile', 'outsider', 'POST', { expectedVersion: 0, employeeCode: 'OLD' }))
      .status,
    409,
  );
  const concurrent = await Promise.all(
    ['TWO', 'THREE'].map((employeeCode) =>
      request('/profile', 'outsider', 'POST', { expectedVersion: 1, employeeCode }),
    ),
  );
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 409]);
  assert.equal((await ok(await request('/profile', 'admin'))).employeeCode, 'ADMIN');
  assert.equal(
    (await request('/profile', 'outsider', 'POST', { expectedVersion: 2, employeeCode: '' }))
      .status,
    400,
  );
});

test('profile photo accepts real raster bytes, stores a bounded normalized image and restores the letter fallback on removal', async () => {
  const before = await ok(await request('/profile', 'services'));
  assert.equal(
    (
      await request('/profile', 'services', 'POST', {
        expectedVersion: 0,
        image: 'https://example.com/image.jpg',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request('/profile', 'services', 'POST', {
        expectedVersion: 0,
        image: 'data:image/png;base64,ZmFrZQ==',
      })
    ).status,
    422,
  );
  const canvas = createCanvas(3, 2);
  const data = await canvas.encode('png');
  const result = await ok(
    await request('/profile', 'services', 'POST', {
      expectedVersion: before.version,
      image: `data:image/png;base64,${data.toString('base64')}`,
    }),
  );
  assert.match(result.image, /^data:image\/jpeg;base64,/);
  assert.ok(result.image.length < 60000);
  const image = await loadImage(Buffer.from(result.image.split(',')[1], 'base64'));
  assert.equal(image.width, 256);
  assert.equal(image.height, 256);
  assert.equal((await ok(await request('/me', 'services'))).image, result.image);
  const removed = await ok(
    await request('/profile', 'services', 'POST', {
      expectedVersion: result.version,
      image: null,
    }),
  );
  assert.equal(removed.image, null);
  assert.equal((await ok(await request('/me', 'services'))).image, null);
});

test('saved PV records employee identity/date; profile changes do not rewrite old stamps and unset codes allow drafts but block submission', async () => {
  const created = await create('INV-END-OF-DATA', 'pt-a', 'requester', undefined, false);
  const saved = (await snapshot()).vouchers.find((voucher) => voucher.id === created.id)!;
  assert.equal(saved.endOfData?.employeeCode, 'REQUESTER');
  assert.equal(saved.endOfData?.actorId, 'requester');
  assert.ok(Number.isFinite(Date.parse(saved.endOfData!.at)));
  const profile = await ok(await request('/profile', 'requester'));
  await ok(
    await request('/profile', 'requester', 'POST', {
      expectedVersion: profile.version,
      employeeCode: ' new-code ',
    }),
  );
  assert.deepEqual(
    (await snapshot()).vouchers.find((voucher) => voucher.id === created.id)!.endOfData,
    saved.endOfData,
  );
  await ok(await request('/payment-vouchers/vouchers', 'requester', 'POST', created.input), 201);
  assert.deepEqual(
    (await snapshot()).vouchers.find((voucher) => voucher.id === created.id)!.endOfData,
    saved.endOfData,
  );
  await ok(
    await request(`/payment-vouchers/vouchers/${created.id}`, 'requester', 'POST', {
      ...created.input,
      commandId: randomUUID(),
      expectedVersion: 1,
    }),
  );
  const revised = (await snapshot()).vouchers.find((voucher) => voucher.id === created.id)!;
  assert.equal(revised.endOfData?.employeeCode, 'NEW-CODE');
  assert.equal(revised.total, saved.total);
  assert.deepEqual(revised.invoices, saved.invoices);
  const profiles = await import('../src/repositories/user-profiles.repository.js');
  await profiles.save({ userId: 'requester', employeeCode: null, version: 3 }, db);
  const blocked = await request(`/payment-vouchers/vouchers/${created.id}`, 'requester', 'POST', {
    ...created.input,
    commandId: randomUUID(),
    expectedVersion: 2,
    submit: true,
  });
  assert.equal(blocked.status, 422);
  assert.match((await blocked.json()).error, /kode karyawan/);
  assert.equal(
    (await snapshot()).vouchers.find((voucher) => voucher.id === created.id)!.version,
    2,
  );
});

test('public proof is anonymous, rejects unknown/wrong-context links and preserves signer identity after profile edits', async () => {
  const unknown = await request(`/payment-voucher-verifications/${randomUUID()}`);
  assert.equal(unknown.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await ok(unknown), { valid: false, reason: 'not_found' });
  assert.equal((await request('/payment-voucher-verifications/not-a-token')).status, 400);
  const signed = (await snapshot()).vouchers.find((item) => item.invoiceNumber === 'INV-RETURN')!;
  const approval = signed.approvals.find((item) => item.role === 'requester')!;
  const token = approval.verificationUrl!.split('/').pop()!;
  const profile = await ok(await request('/profile', 'requester'));
  await ok(
    await request('/profile', 'requester', 'POST', {
      expectedVersion: profile.version,
      employeeCode: 'CHANGED',
    }),
  );
  const proof = await ok(await request(`/payment-voucher-verifications/${token}`));
  assert.equal(proof.employeeCode, 'REQUESTER');
  assert.deepEqual(
    await ok(await request(`/payment-voucher-verifications/${token}?pv=another-pv`)),
    { valid: false, reason: 'wrong_document' },
  );
  assert.equal(
    (await request(`/payment-voucher-verifications/${token}?pv=one&pv=two`)).status,
    400,
  );
  for (const field of ['companyId', 'signature', 'invoices', 'paidTo', 'personId'])
    assert.ok(!(field in proof));
});

test('missing signer employee code blocks approval without changing the document; completing profile allows retry', async () => {
  const created = await create('INV-SIGNER-CODE', 'pt-a', 'admin');
  await ok(await decide(created.id, 'head'));
  await ok(await decide(created.id, 'director'));
  const profiles = await import('../src/repositories/user-profiles.repository.js');
  const previous = await ok(await request('/profile', 'checker'));
  await profiles.save({ userId: 'checker', employeeCode: null, version: previous.version + 1 }, db);
  const before = (await snapshot()).vouchers.find((item) => item.id === created.id)!;
  const blocked = await decide(created.id, 'checker');
  assert.equal(blocked.status, 422);
  assert.match((await blocked.json()).error, /kode karyawan/);
  assert.deepEqual(
    (await snapshot()).vouchers.find((item) => item.id === created.id),
    before,
  );
  await ok(
    await request('/profile', 'checker', 'POST', {
      expectedVersion: previous.version + 1,
      employeeCode: 'FIN-01',
    }),
  );
  await ok(await decide(created.id, 'checker'));
  const signed = (await snapshot()).vouchers
    .find((item) => item.id === created.id)!
    .approvals.find((item) => item.role === 'checker')!;
  assert.equal(signed.employeeCode, 'FIN-01');
});

test('assignment updates hand pending work to the new PIC without changing signed approvals, source data or content version', async () => {
  const created = await create('INV-PENDING-HANDOVER', 'pt-b', 'admin');
  await ok(await decide(created.id, 'head', 'vouchers', false, 'admin'));
  await ok(await decide(created.id, 'director', 'vouchers', false, 'admin'));
  const draft = await create('INV-DRAFT-HANDOVER', 'pt-b', 'admin', undefined, false);
  const before = (await snapshot()).vouchers.find((item) => item.id === created.id)!;
  const draftBefore = (await snapshot()).vouchers.find((item) => item.id === draft.id)!;
  assert.equal(before.approvals.find((step) => step.role === 'checker')?.personId, 'admin');
  assert.ok(!(await snapshot('finance')).vouchers.some((item) => item.id === created.id));
  const context = await ok(await request('/payment-vouchers/assignments/finance', 'admin'));
  const settings = {
    version: context.assignment.version,
    menus: ['pvLists', 'pvApprovals'],
    scopes: [
      ...context.assignment.scopes,
      { companyId: 'pt-b', department: 'Semua departemen', roles: ['checker', 'finance'] },
    ],
  };
  await ok(await request('/payment-vouchers/assignments/finance', 'admin', 'POST', settings));
  const visible = (await snapshot('finance')).vouchers.find((item) => item.id === created.id)!;
  assert.ok(visible);
  assert.equal(visible.approvals.find((step) => step.role === 'checker')?.personId, 'finance');
  assert.deepEqual(
    visible.approvals.find((step) => step.role === 'requester'),
    before.approvals.find((step) => step.role === 'requester'),
  );
  for (const key of [
    'invoices',
    'descriptionRows',
    'total',
    'referenceNumber',
    'version',
    'status',
    'endOfData',
  ] as const)
    assert.deepEqual(visible[key], before[key]);
  const event = visible.history.at(-1)!;
  assert.equal(event.actor, 'PIC admin');
  assert.equal(event.actorRole, 'super_admin');
  assert.match(event.note!, /PIC admin → PIC finance/);
  const token = before.approvals[0].verificationUrl!.split('/').pop()!;
  assert.equal((await ok(await request(`/payment-voucher-verifications/${token}`))).valid, true);
  assert.deepEqual(
    (await snapshot()).vouchers.find((item) => item.id === draft.id),
    draftBefore,
  );
  const oldPIC = await request(
    `/payment-vouchers/vouchers/${created.id}/decision`,
    'admin',
    'POST',
    {
      commandId: randomUUID(),
      version: visible.version,
      role: 'checker',
      reviewed: true,
      signature: { method: 'qr' },
      returned: false,
      reason: '',
    },
  );
  assert.equal(oldPIC.status, 422);
  await ok(
    await request('/payment-vouchers/assignments/finance', 'admin', 'POST', {
      ...settings,
      version: settings.version + 1,
    }),
  );
  assert.equal(
    (await snapshot()).vouchers.find((item) => item.id === created.id)!.history.length,
    visible.history.length,
  );
  await ok(
    await request(`/payment-vouchers/vouchers/${created.id}/decision`, 'finance', 'POST', {
      commandId: randomUUID(),
      version: visible.version,
      role: 'checker',
      reviewed: true,
      signature: { method: 'qr' },
      returned: false,
      reason: '',
    }),
  );
  const approved = (await snapshot()).vouchers.find((item) => item.id === created.id)!;
  const signedChecker = approved.approvals.find((step) => step.role === 'checker')!;
  const latest = await ok(await request('/payment-vouchers/assignments/finance', 'admin'));
  await ok(
    await request('/payment-vouchers/assignments/finance', 'admin', 'POST', {
      version: latest.assignment.version,
      menus: ['pvLists', 'pvApprovals'],
      scopes: latest.assignment.scopes.map(
        (scope: { companyId: string; roles: string[]; department: string }) =>
          scope.companyId === 'pt-b' ? { ...scope, roles: ['finance'] } : scope,
      ),
    }),
  );
  const checker = await ok(await request('/payment-vouchers/assignments/checker', 'admin'));
  await ok(
    await request('/payment-vouchers/assignments/checker', 'admin', 'POST', {
      menus: checker.assignment.menus,
      version: checker.assignment.version,
      scopes: [
        ...checker.assignment.scopes,
        { companyId: 'pt-b', department: 'Semua departemen', roles: ['checker'] },
      ],
    }),
  );
  const after = (await snapshot()).vouchers.find((item) => item.id === created.id)!;
  assert.deepEqual(
    after.approvals.find((step) => step.role === 'checker'),
    signedChecker,
  );
  assert.equal(after.version, before.version);
  assert.equal(
    (
      await ok(
        await request(
          `/payment-voucher-verifications/${signedChecker.verificationUrl!.split('/').pop()}`,
        ),
      )
    ).valid,
    true,
  );
});

test('multiple PICs share one pending stage; one concurrent approval wins and records the actual signer', async () => {
  const context = await ok(await request('/payment-vouchers/assignments/head', 'admin'));
  await ok(
    await request('/payment-vouchers/assignments/head', 'admin', 'POST', {
      version: context.assignment.version,
      menus: ['pvApprovals'],
      scopes: [
        ...context.assignment.scopes,
        { companyId: 'pt-b', department: 'Operasional', roles: ['checker'] },
      ],
    }),
  );
  const created = await create('INV-MULTI-PIC', 'pt-b', 'admin');
  await ok(await decide(created.id, 'head', 'vouchers', false, 'admin'));
  await ok(await decide(created.id, 'director', 'vouchers', false, 'admin'));
  for (const actor of ['checker', 'head']) {
    const voucher = (await snapshot(actor)).vouchers.find((item) => item.id === created.id)!;
    assert.equal(voucher.status, 'checker');
    assert.deepEqual(
      voucher.approvals
        .find((item) => item.role === 'checker')!
        .eligibleApprovers!.map((item) => item.personId)
        .sort(),
      ['checker', 'head'],
    );
  }
  const input = {
    version: 1,
    role: 'checker',
    reviewed: true,
    returned: false,
    reason: '',
    signature: { method: 'qr' },
  };
  const signerCodes = new Map<string, string>();
  for (const actor of ['head', 'checker']) {
    const profile = await ok(await request('/profile', actor));
    assert.ok(profile.employeeCode);
    signerCodes.set(actor, profile.employeeCode);
  }
  const responses = await Promise.all(
    ['head', 'checker'].map((actor) =>
      request('/payment-vouchers/vouchers/' + created.id + '/decision', actor, 'POST', {
        ...input,
        commandId: randomUUID(),
      }),
    ),
  );
  assert.equal(responses.filter((response) => response.status === 200).length, 1);
  assert.ok(responses.some((response) => [409, 422].includes(response.status)));
  const winner = responses[0].status === 200 ? 'head' : 'checker';
  const saved = (await snapshot()).vouchers.find((item) => item.id === created.id)!;
  assert.equal(saved.status, 'ready');
  const signed = saved.approvals.find((item) => item.role === 'checker')!;
  assert.equal(signed.personId, winner);
  assert.equal(signed.name, 'PIC ' + winner);
  assert.equal(signed.employeeCode, signerCodes.get(winner));
  const proof = await ok(
    await request('/payment-voucher-verifications/' + signed.verificationUrl!.split('/').pop()),
  );
  assert.equal(proof.name, signed.name);
  assert.equal(
    saved.history.filter(
      (event) => event.role === 'checker' && event.action.includes('ditandatangani'),
    ).length,
    1,
  );
});

test('incomplete drafts skip business completeness and profile requirements but preserve ownership and submit validation', async () => {
  const profiles = await import('../src/repositories/user-profiles.repository.js');
  await profiles.save({ userId: 'requester', employeeCode: null, version: 99 }, db);
  const input = {
    commandId: randomUUID(),
    companyId: 'pt-a',
    department: 'Operasional',
    invoices: [],
    paymentType: 'bank',
    paidTo: { name: '', bank: '', accountNumber: '' },
    submit: false,
    reviewed: false,
    signature: { method: 'draw' },
  };
  const created = await ok(
    await request('/payment-vouchers/vouchers', 'requester', 'POST', input),
    201,
  );
  let saved = (await snapshot()).vouchers.find((item) => item.id === created.id)!;
  assert.equal(saved.status, 'draft');
  assert.equal(saved.endOfData, undefined);
  const line = {
    id: randomUUID(),
    vendor: '',
    invoiceNumber: '',
    description: '',
    date: '',
    dueDate: '',
    subtotal: 0,
    tax: 0,
    fileName: '',
    sourceKind: 'manual',
  };
  await ok(
    await request('/payment-vouchers/vouchers/' + created.id, 'requester', 'POST', {
      ...input,
      commandId: randomUUID(),
      expectedVersion: 1,
      invoices: [line],
    }),
  );
  const blocked = await request('/payment-vouchers/vouchers/' + created.id, 'requester', 'POST', {
    ...input,
    commandId: randomUUID(),
    expectedVersion: 2,
    invoices: [line],
    submit: true,
  });
  assert.equal(blocked.status, 400);
  const otherSource = await upload('admin', 'pt-b', 'INV-DRAFT-FOREIGN');
  const foreign = await request('/payment-vouchers/vouchers/' + created.id, 'requester', 'POST', {
    ...input,
    commandId: randomUUID(),
    expectedVersion: 2,
    invoices: [{ ...line, sourceId: otherSource.sourceId }],
  });
  assert.equal(foreign.status, 403);
  saved = (await snapshot()).vouchers.find((item) => item.id === created.id)!;
  assert.equal(saved.version, 2);
});

test('multiple OCR bank options persist and submission requires one complete recipient', async () => {
  const created = await create('INV-MULTI-ACCOUNT', 'pt-b', 'admin', undefined, false);
  const paymentAccounts = [
    { name: 'PT VENDOR TEST', bank: 'BCA', accountNumber: '0012345678' },
    { name: 'PT VENDOR TEST', bank: 'MANDIRI', accountNumber: '0098765432' },
  ];
  const input = {
    ...created.input,
    commandId: randomUUID(),
    expectedVersion: 1,
    invoices: created.input.invoices.map((line) => ({ ...line, paymentAccounts })),
    paidTo: { name: 'PT VENDOR TEST', bank: '', accountNumber: '' },
  };
  await ok(await request('/payment-vouchers/vouchers/' + created.id, 'admin', 'POST', input));
  const draft = (await snapshot()).vouchers.find((item) => item.id === created.id)!;
  assert.deepEqual(draft.invoices![0].paymentAccounts, paymentAccounts);
  const blocked = await request('/payment-vouchers/vouchers/' + created.id, 'admin', 'POST', {
    ...input,
    commandId: randomUUID(),
    expectedVersion: 2,
    submit: true,
  });
  assert.equal(blocked.status, 422);
  assert.match((await blocked.json()).error, /rekening/);
  await ok(
    await request('/payment-vouchers/vouchers/' + created.id, 'admin', 'POST', {
      ...input,
      commandId: randomUUID(),
      expectedVersion: 2,
      submit: true,
      paidTo: paymentAccounts[1],
    }),
  );
  const saved = (await snapshot()).vouchers.find((item) => item.id === created.id)!;
  assert.equal(saved.status, 'head');
  assert.deepEqual(saved.paidTo, paymentAccounts[1]);
});

test('PV List accepts multiple PICs per role and still requires both Director and Services stages', async () => {
  for (const actor of ['checker', 'head']) {
    const context = await ok(await request('/payment-vouchers/assignments/' + actor, 'admin'));
    await ok(
      await request('/payment-vouchers/assignments/' + actor, 'admin', 'POST', {
        version: context.assignment.version,
        menus: ['pvApprovals'],
        scopes: [
          ...context.assignment.scopes.filter(
            (scope: { companyId: string }) => scope.companyId !== 'pt-b',
          ),
          {
            companyId: 'pt-b',
            department: 'Operasional',
            roles: ['checker', 'director', 'services'],
          },
        ],
      }),
    );
  }
  const created = await create('INV-MULTI-LIST-PIC', 'pt-b', 'admin');
  const decision = (id: string, actor: string, role: string, kind = 'vouchers') =>
    request('/payment-vouchers/' + kind + '/' + id + '/decision', actor, 'POST', {
      commandId: randomUUID(),
      version: 1,
      role,
      reviewed: true,
      returned: false,
      reason: '',
      signature: { method: 'qr' },
    });
  await ok(await decision(created.id, 'admin', 'head'));
  await ok(await decision(created.id, 'checker', 'director'));
  await ok(await decision(created.id, 'head', 'checker'));
  await markPurchasesSynced([created.id]);
  const result = await ok(
    await request('/payment-vouchers/lists', 'admin', 'POST', {
      commandId: randomUUID(),
      companyId: 'pt-b',
      voucherIds: [created.id],
      fundingBanks: { [created.id]: 'BNI' },
      signature: { method: 'qr' },
      notes: '',
    }),
    201,
  );
  const director = await Promise.all(
    ['head', 'checker'].map((actor) => decision(result.id, actor, 'director', 'lists')),
  );
  assert.equal(director.filter((response) => response.status === 200).length, 1);
  assert.equal((await snapshot()).lists.find((item) => item.id === result.id)!.status, 'approval');
  const services = await Promise.all(
    ['checker', 'head'].map((actor) => decision(result.id, actor, 'services', 'lists')),
  );
  assert.equal(services.filter((response) => response.status === 200).length, 1);
  const list = (await snapshot()).lists.find((item) => item.id === result.id)!;
  assert.equal(list.status, 'processing');
  for (const role of ['director', 'services'])
    assert.equal(
      list.approvals.filter((step) => step.role === role && step.status === 'approved').length,
      1,
    );
});

test('Legacy checked-first PV titles are editable only by the active requester or checker and freeze before later approvals', async () => {
  await db.insert(branches).values({
    id: 'pt-title',
    name: 'PT Title Test',
    centerId: 'pt-title',
    accurateDatabaseId: 'unused',
    accurateBranchId: 'pt-title',
  });
  for (const role of ['head', 'checker']) {
    const context = await ok(await request('/payment-vouchers/assignments/' + role, 'admin'));
    await ok(
      await request('/payment-vouchers/assignments/' + role, 'admin', 'POST', {
        version: context.assignment.version,
        menus: ['pvApprovals'],
        scopes: [
          ...context.assignment.scopes,
          { companyId: 'pt-title', department: 'Operasional', roles: [role] },
        ],
      }),
    );
  }
  const created = await create('INV-TITLES', 'pt-title', 'admin', undefined, false);
  let version = 1;
  const input = (role: string, jobTitle: string, expected = version) => ({
    commandId: randomUUID(),
    version: expected,
    role,
    jobTitle,
  });
  const path = '/payment-vouchers/vouchers/' + created.id + '/approval-title';
  const read = async () => (await snapshot()).vouchers.find((item) => item.id === created.id)!;
  await ok(await request(path, 'head', 'POST', input('head', 'Not the active editor')), 403);
  for (const [role, title] of [
    ['requester', 'Administration Staff'],
    ['head', 'Operations Manager'],
    ['services', 'Finance Lead'],
    ['director', 'Managing Director'],
  ])
    await ok(await request(path, 'admin', 'POST', input(role, title)));
  const draft = await read();
  assert.equal(draft.approvalJobTitles?.head, 'Operations Manager');
  await ok(
    await request('/payment-vouchers/vouchers/' + created.id, 'admin', 'POST', {
      ...created.input,
      commandId: randomUUID(),
      submit: true,
      expectedVersion: 1,
    }),
  );
  version = 2;
  // Simulate an in-flight voucher submitted before the rollout.
  const legacy = await read();
  const { updateDocument } = await import('../src/repositories/payment-vouchers.repository.js');
  const [makerStep, headStep, directorStep, checkerStep] = legacy.approvals;
  await updateDocument(
    created.id,
    {
      ...legacy,
      status: 'checker',
      approvalFlow: 'checked-first',
      approvals: [makerStep, checkerStep, headStep, directorStep],
    },
    db,
  );
  const submitted = await read();
  assert.equal(submitted.status, 'checker');
  assert.deepEqual(submitted.approvalJobTitles, draft.approvalJobTitles);
  const maker = submitted.approvals.find((item) => item.role === 'requester')!;
  const proof = '/payment-voucher-verifications/' + maker.verificationUrl!.split('/').pop();
  await ok(
    await request(
      path,
      'admin',
      'POST',
      input('requester', 'Creator is no longer the active editor'),
    ),
    403,
  );
  await ok(await request(path, 'head', 'POST', input('head', 'Future approver')), 403);
  await ok(await request(path, 'checker', 'POST', input('head', '')), 400);
  await ok(await request(path, 'checker', 'POST', input('head', 'x'.repeat(81))), 400);
  await ok(await request(path, 'checker', 'POST', input('head', 'Stale', 99)), 409);
  const update = input('head', 'General Manager - Operations');
  await ok(await request(path, 'checker', 'POST', update));
  await ok(await request(path, 'checker', 'POST', update));
  await ok(await request(path, 'checker', 'POST', input('requester', 'Administration Officer')));
  const checked = await read();
  assert.equal(checked.approvalJobTitles?.head, 'General Manager - Operations');
  assert.equal(
    checked.history.filter(
      (item) => item.role === 'checker' && item.note?.includes('General Manager - Operations'),
    ).length,
    1,
  );
  assert.deepEqual(checked.invoices, submitted.invoices);
  assert.deepEqual(
    checked.approvals.find((item) => item.role === 'requester')?.signature,
    maker.signature,
  );
  assert.equal((await ok(await request(proof))).valid, true);
  await ok(await decide(created.id, 'checker'));
  const locked = await read();
  assert.equal(locked.status, 'head');
  const decision = (role: string, jobTitle?: string) => ({
    commandId: randomUUID(),
    version,
    role,
    jobTitle,
    returned: false,
    reason: '',
    signature: { method: 'qr' },
  });
  for (const actor of ['admin', 'head', 'checker'])
    await ok(await request(path, actor, 'POST', input('head', 'Locked')), 409);
  await ok(
    await request(
      '/payment-vouchers/vouchers/' + created.id + '/decision',
      'head',
      'POST',
      decision('head', 'Injected through approval'),
    ),
    409,
  );
  await ok(await decide(created.id, 'head'));
  await ok(await request(path, 'head', 'POST', input('head', 'After signing')), 409);
  await ok(
    await request(
      '/payment-vouchers/vouchers/' + created.id + '/decision',
      'admin',
      'POST',
      decision('director', 'Injected director'),
    ),
    409,
  );
  await ok(
    await request(
      '/payment-vouchers/vouchers/' + created.id + '/decision',
      'admin',
      'POST',
      decision('director'),
    ),
  );
  const approved = await read();
  assert.equal(
    approved.approvals.find((item) => item.role === 'head')?.jobTitle,
    'General Manager - Operations',
  );
  assert.equal(
    approved.approvals.find((item) => item.role === 'director')?.jobTitle,
    'Managing Director',
  );
  assert.deepEqual(approved.approvalJobTitles, locked.approvalJobTitles);
  await ok(
    await request('/payment-vouchers/vouchers/' + created.id, 'admin', 'POST', {
      ...created.input,
      commandId: randomUUID(),
      expectedVersion: version,
      approvalJobTitles: { head: 'Late save' },
    }),
    422,
  );
  await markPurchasesSynced([created.id]);
  const list = await ok(
    await request('/payment-vouchers/lists', 'admin', 'POST', {
      commandId: randomUUID(),
      companyId: 'pt-title',
      voucherIds: [created.id],
      fundingBanks: { [created.id]: 'BCA' },
      signature: { method: 'qr' },
      notes: '',
    }),
    201,
  );
  await ok(
    await request(
      '/payment-vouchers/lists/' + list.id + '/approval-title',
      'admin',
      'POST',
      input('services', 'Too late', 1),
    ),
    409,
  );
  await ok(
    await request('/payment-vouchers/lists/' + list.id + '/decision', 'admin', 'POST', {
      ...decision('services', 'Injected services'),
      version: 1,
    }),
    409,
  );
  await ok(
    await request('/payment-vouchers/lists/' + list.id + '/decision', 'admin', 'POST', {
      ...decision('services'),
      version: 1,
    }),
  );
  assert.equal((await read()).approvalJobTitles?.services, 'Finance Lead');
  assert.equal((await ok(await request(proof))).valid, true);
});

test('Pengajuan PV shares submitted vouchers and source files only within assigned companies', async () => {
  const companyId = 'pt-shared';
  await db.insert(branches).values({
    id: companyId,
    name: 'PT Shared',
    centerId: companyId,
    accurateDatabaseId: 'unused',
    accurateBranchId: companyId,
  });
  const shared = await create('INV-SHARED', companyId, 'admin');
  const draft = await create('INV-PRIVATE', companyId, 'admin', undefined, false);
  const file = (id: string) => request(`/payment-vouchers/files/${id}`, 'outsider');
  const read = async () => (await snapshot('outsider')).vouchers;
  const assign = async (roles: BusinessRole[], menus = ['pvRequests']) => {
    const path = '/payment-vouchers/assignments/outsider';
    const { assignment } = await ok(await request(path, 'admin'));
    await ok(
      await request(path, 'admin', 'POST', {
        version: assignment.version,
        menus,
        scopes: roles.length ? [{ companyId, department: 'Marketing', roles }] : [],
      }),
    );
  };
  await assign([]);
  assert.deepEqual(await read(), []);
  assert.equal((await file(shared.source.sourceId)).status, 403);
  await assign(['finance'], ['pvLists']);
  assert.deepEqual(await read(), []);
  assert.equal((await file(shared.source.sourceId)).status, 403);
  await assign(['finance']);
  assert.deepEqual(
    (await read()).map((item) => item.id),
    [shared.id],
  );
  assert.equal((await file(shared.source.sourceId)).status, 200);
  assert.equal((await file(draft.source.sourceId)).status, 403);
  await ok(await decide(shared.id, 'head', 'vouchers', true, 'admin'));
  await assign(['requester']);
  const visible = await read();
  assert.deepEqual(
    visible.map((item) => item.id),
    [shared.id],
  );
  assert.equal(visible[0].status, 'returned');
  assert.equal((await file(draft.source.sourceId)).status, 403);
  const edit = await request(`/payment-vouchers/vouchers/${shared.id}`, 'outsider', 'POST', {
    ...shared.input,
    commandId: randomUUID(),
    expectedVersion: visible[0].version,
    submit: false,
  });
  assert.equal(edit.status, 422);
  assert.equal((await read())[0].requesterId, 'admin');
  await assign([]);
  assert.deepEqual(await read(), []);
  assert.equal((await file(shared.source.sourceId)).status, 403);
});

test('manual PV accepts zero OCR totals and keeps supporting files separate', async () => {
  const draft = await create('MANUAL-PV', 'pt-a', 'admin', undefined, false);
  const attachment = await upload('admin', 'pt-a', 'support', 'attachments');
  assert.equal(attachment.invoices, undefined);
  const manual = await upload('admin', 'pt-a', 'email-request', 'manual');
  assert.equal(manual.invoices, undefined);
  const body = {
    ...draft.input,
    expectedVersion: 1,
    submit: true,
    invoices: draft.input.invoices.map((line) => ({
      ...line,
      sourceId: manual.sourceId,
      subtotal: 0,
      description: '',
    })),
    descriptionRows: {
      recorded: [{ id: 'manual', description: 'Kwitansi', amount: 120000 }],
      paid: [],
    },
  };
  const save = (sourceId: string) =>
    request('/payment-vouchers/vouchers/' + draft.id, 'admin', 'POST', {
      ...body,
      commandId: randomUUID(),
      attachmentIds: [sourceId],
    });
  assert.equal((await save(draft.source.sourceId)).status, 403);
  await ok(await save(attachment.sourceId));
  const doc = (await snapshot()).vouchers.find((item) => item.id === draft.id)!;
  assert.equal(doc.total, 120000);
  assert.equal(doc.invoices?.length, 1);
  assert.deepEqual(doc.attachments, [
    { sourceId: attachment.sourceId, name: 'support.pdf', size: textPDF('support').length },
  ]);
});

test('manual PV can use the form number and Paid To without a due date', async () => {
  const { id, input } = await create('MANUAL-FALLBACK', 'pt-a', 'admin', undefined, false);
  const { sourceId, ...line } = input.invoices[0];
  const save = (dueDate: string) =>
    request('/payment-vouchers/vouchers/' + id, 'admin', 'POST', {
      ...input,
      commandId: randomUUID(),
      expectedVersion: 1,
      submit: true,
      paidTo: { name: 'PT ABC', bank: '', accountNumber: '' },
      purchaseHeader: {
        formNumber: 'KW-001',
        invoiceNumber: '',
        date: line.date,
        description: '',
        paymentTerm: 'C.O.D',
      },
      invoices: [
        { ...line, invoiceNumber: '', vendor: '', dueDate, manualEntry: true, fileName: '' },
      ],
    });
  assert.equal((await save('2026-02-30')).status, 400);
  await ok(await save(''));
  const saved = (await snapshot()).vouchers.find((item) => item.id === id)!;
  assert.equal(saved.vendor, 'PT ABC');
  assert.equal(saved.invoiceNumber, 'KW-001');
  assert.equal(saved.dueDate, '');
  assert.equal(saved.purchaseHeader?.invoiceNumber, 'KW-001');
});

test('explicit manual entry can be submitted without a source file', async () => {
  const { id, input } = await create('MANUAL-ONLY', 'pt-a', 'admin', undefined, false);
  const { sourceId, ...line } = input.invoices[0];
  const save = (manualEntry: boolean) =>
    request('/payment-vouchers/vouchers/' + id, 'admin', 'POST', {
      ...input,
      commandId: randomUUID(),
      expectedVersion: 1,
      submit: true,
      invoices: [{ ...line, manualEntry, fileName: '' }],
    });
  assert.equal((await save(false)).status, 400);
  await ok(await save(true));
  const saved = (await snapshot()).vouchers.find((item) => item.id === id)!;
  assert.equal(saved.invoices?.[0].manualEntry, true);
  assert.equal(saved.invoices?.[0].sourceId, undefined);
});

test('draft deletion is owner only, versioned, idempotent and never deletes submitted PV', async () => {
  const draft = await create('DELETE-DRAFT', 'pt-a', 'requester', undefined, false);
  const remove = (id: string, actor: string, version: number, commandId = randomUUID()) =>
    request('/payment-vouchers/vouchers/' + id + '/delete', actor, 'POST', { commandId, version });
  const ref = (await snapshot('requester')).nextReferences;
  assert.equal((await remove(draft.id, 'admin', 1)).status, 403);
  assert.equal((await remove(draft.id, 'requester', 2)).status, 409);
  const cmd = randomUUID();
  await ok(await remove(draft.id, 'requester', 1, cmd));
  await ok(await remove(draft.id, 'requester', 1, cmd));
  const after = await snapshot('requester');
  assert.equal(
    after.vouchers.some((v) => v.id === draft.id),
    false,
  );
  assert.deepEqual(after.nextReferences, ref);
  const submitted = await create('DELETE-SUBMITTED', 'pt-a', 'admin');
  assert.equal((await remove(submitted.id, 'admin', 1)).status, 409);
});
