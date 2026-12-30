import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { eq } from 'drizzle-orm';
import { createTestDatabase, closeTestDatabases } from './helpers/mysql-database.js';
import type { WorkspaceGrant } from '../src/config/access.js';

Object.assign(process.env, {
  DATABASE_URL: await createTestDatabase(),
  NODE_ENV: 'test',
  RUN_WORKER: 'false',
  INTEGRATION_MODE: 'simulation',
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
});
const { app } = await import('../src/app.js');
const { db, closeDb } = await import('../src/db/index.js');
const { migrate } = await import('../src/db/migrate.js');
const {
  user,
  account,
  session,
  userAccessPolicies,
  auditLogs,
  branches,
  invoices,
  integrationConfigs,
  jobs,
  simulatedDrafts,
} = await import('../src/db/schema/index.js');
const { hashPassword } = await import('better-auth/crypto');
const { accessSnapshot, lockActorAccess } = await import('../src/services/access.service.js');
const { withTransaction } = await import('../src/repositories/unit-of-work.repository.js');
const { enqueue, processOne } = await import('../src/services/sync.service.js');
const { sampleInvoices } = await import('../src/db/fixtures/invoices.js');
const { roleAccess, hasMenu } = await import('../src/config/access.js');
let server: Server;
let base = '';
const cookies: Record<string, string> = {};
const password = 'Synthetic-access-password-123!';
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
async function login(actor: string) {
  const response = await request('/auth/sign-in/email', undefined, 'POST', {
    email: `${actor}@access.example.test`,
    password,
  });
  assert.equal(response.status, 200, await response.text());
  cookies[actor] = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
}
async function change(
  actor: string,
  role: 'viewer' | 'finance' | 'super_admin',
  access: WorkspaceGrant[],
) {
  const current = await accessSnapshot(actor, role);
  const response = await request(`/users/${actor}`, 'admin', 'POST', {
    role,
    active: true,
    access,
    accessVersion: current.accessVersion,
  });
  assert.equal(response.status, 200, await response.text());
  await login(actor);
}
before(async () => {
  await migrate();
  const hash = await hashPassword(password);
  for (const [id, role] of [
    ['admin', 'super_admin'],
    ['viewer', 'viewer'],
    ['finance', 'finance'],
    ['custom', 'viewer'],
  ]) {
    await db.insert(user).values({ id, name: id, email: `${id}@access.example.test`, role });
    await db.insert(account).values({
      id: randomUUID(),
      userId: id,
      accountId: id,
      providerId: 'credential',
      password: hash,
    });
  }
  await db.insert(branches).values({
    id: 'branch-jakarta',
    name: 'Test company',
    centerId: 'test',
    accurateDatabaseId: 'demo',
    accurateBranchId: 'JKT',
  });
  await db.insert(integrationConfigs).values({ id: 'accurate', enabled: true });
  await db.insert(invoices).values(
    sampleInvoices()
      .slice(0, 3)
      .map((row) => ({ ...row, syncStatus: 'PENDING' })),
  );
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  base = `http://127.0.0.1:${address.port}`;
  for (const id of ['admin', 'viewer', 'finance', 'custom']) await login(id);
});
after(async () => {
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  await closeDb();
  await closeTestDatabases();
});

test('legacy users keep role packages, while explicit empty grants mean no workspace', async () => {
  assert.deepEqual((await accessSnapshot('viewer', 'viewer')).access, roleAccess('viewer'));
  assert.equal((await request('/dashboard', 'viewer')).status, 200);
  assert.equal((await request('/invoices', 'viewer')).status, 403);
  await change('custom', 'viewer', []);
  assert.deepEqual((await (await request('/me', 'custom')).json()).access, []);
  for (const path of [
    '/dashboard',
    'branches',
    'imports',
    'receipts',
    'settings',
    'users',
    'audit/overview',
  ].map((path) => (path.startsWith('/') ? path : `/${path}`)))
    assert.equal((await request(path, 'custom')).status, 403, path);
});
test('workspace and menu grants authorize every menu action independently of old roles', async () => {
  await change('custom', 'viewer', [{ workspace: 'recap', menus: ['imports'] }]);
  assert.equal((await request('/imports/overview', 'custom')).status, 200);
  assert.equal((await request('/invoices', 'custom')).status, 200);
  // Missing resource reaches the handler, proving a Viewer with the menu may perform its actions.
  assert.equal((await request('/invoices/not-found/sync', 'custom', 'POST')).status, 404);
  for (const path of ['/receipts', 'settings', 'users', 'dashboard'].map((value) =>
    value.startsWith('/') ? value : `/${value}`,
  ))
    assert.equal((await request(path, 'custom')).status, 403, path);
  await change('custom', 'viewer', [{ workspace: 'recap', menus: ['receipts'] }]);
  assert.equal((await request('/receipts', 'custom')).status, 200);
  assert.equal((await request(`/receipts/${randomUUID()}`, 'custom')).status, 404);
  assert.equal((await request('/imports/not-found/files/source/download', 'custom')).status, 403);
  assert.equal(
    (await request('/accurate/imports/batch/rows/row/customer', 'custom', 'POST', {})).status,
    403,
  );
  assert.equal((await request('/receipts/mappings', 'custom', 'POST', {})).status, 403);
});
test('Settings can be delegated, but user-management authority remains Super Admin only', async () => {
  await change('custom', 'viewer', [{ workspace: 'recap', menus: ['settings'] }]);
  assert.equal((await request('/settings', 'custom')).status, 200);
  assert.equal(
    (await request('/companies', 'custom', 'POST', { name: 'Delegated company' })).status,
    201,
  );
  for (const method of ['GET', 'POST'])
    assert.equal(
      (
        await request(
          '/users',
          'custom',
          method,
          method === 'GET' ? undefined : { role: 'super_admin' },
        )
      ).status,
      403,
    );
  const invalid = await request('/users/custom', 'admin', 'POST', {
    role: 'viewer',
    active: true,
    access: [{ workspace: 'recap', menus: ['users'] }],
    accessVersion: (await accessSnapshot('custom', 'viewer')).accessVersion,
  });
  assert.equal(invalid.status, 422);
  assert.equal(
    hasMenu({ role: 'viewer', access: [{ workspace: 'recap', menus: ['users'] }] }, 'recap.users'),
    false,
  );
  await change('custom', 'viewer', [{ workspace: 'command', menus: ['dashboard', 'audit'] }]);
  assert.equal((await request('/audit/overview', 'custom')).status, 200);
  assert.equal((await request('/dashboard', 'custom')).status, 403);
  assert.equal((await request('/settings', 'custom')).status, 403);
});
test('invalid grants, stale updates and self changes cannot overwrite current permissions', async () => {
  for (const access of [
    [{ workspace: 'command', menus: ['imports'] }],
    [{ workspace: 'recap', menus: ['dashboard', 'dashboard'] }],
    [{ workspace: 'recap', menus: [] }],
  ]) {
    assert.equal(
      (
        await request('/users/custom', 'admin', 'POST', {
          role: 'viewer',
          active: true,
          access,
          accessVersion: 0,
        })
      ).status,
      400,
    );
  }
  assert.equal(
    (
      await request('/users/custom', 'admin', 'POST', {
        role: 'viewer',
        active: true,
        access: [],
        accessVersion: 0,
      })
    ).status,
    409,
  );
  assert.equal(
    (await request('/users/admin', 'admin', 'POST', { role: 'viewer', active: true })).status,
    409,
  );
  assert.equal((await request('/users/admin/delete', 'admin', 'POST')).status, 409);
  assert.equal((await request('/users')).status, 401);
  assert.equal((await request('/users', 'finance')).status, 403);
});

test('shared Settings works through Command permission without granting invoice or user menus', async () => {
  await change('custom', 'viewer', [{ workspace: 'command', menus: ['settings'] }]);
  assert.equal((await request('/settings', 'custom')).status, 200);
  assert.equal((await request('/branches', 'custom')).status, 200);
  assert.equal(
    (await request('/companies', 'custom', 'POST', { name: 'Command settings company' })).status,
    201,
  );
  assert.equal((await request('/imports/overview', 'custom')).status, 403);
  assert.equal((await request('/users', 'custom')).status, 403);
});

for (const role of ['director', 'employee']) {
  test(`${role} starts without workspace access and can receive manual grants`, async () => {
    const response = await request('/users', 'admin', 'POST', {
      name: `${role} Test`,
      email: `${role}@access.example.test`,
      password,
      role,
    });
    assert.equal(response.status, 201);
    const { id } = await response.json();
    const { access, accessVersion } = await accessSnapshot(id, role);
    assert.deepEqual(access, []);
    await login(role);
    assert.equal((await request('/dashboard', role)).status, 403);
    assert.equal((await request('/users', role)).status, 403);
    assert.equal(hasMenu({ role }, 'recap.pvApprovals'), false);
    const custom = [{ workspace: 'recap', menus: ['dashboard'] }];
    const updated = await request(`/users/${id}`, 'admin', 'POST', {
      role,
      active: true,
      access: custom,
      accessVersion,
    });
    assert.equal(updated.status, 200);
    assert.deepEqual((await accessSnapshot(id, role)).access, custom);
    await login(role);
    assert.equal((await request('/dashboard', role)).status, 200);
    assert.equal((await request('/invoices', role)).status, 403);
  });
}

test('creating and promoting users stores grants; SA remains full access and changes are audited', async () => {
  const response = await request('/users', 'admin', 'POST', {
    name: 'New Access User',
    email: 'created@access.example.test',
    password,
    role: 'finance',
    access: [],
  });
  assert.equal(response.status, 201);
  const { id } = await response.json();
  assert.deepEqual((await accessSnapshot(id, 'finance')).access, []);
  const promoted = await request(`/users/${id}`, 'admin', 'POST', {
    role: 'super_admin',
    active: true,
    access: [],
    accessVersion: 1,
  });
  assert.equal(promoted.status, 200);
  assert.deepEqual((await accessSnapshot(id, 'super_admin')).access, roleAccess('super_admin'));
  const rows = await db.select().from(auditLogs).where(eq(auditLogs.entityId, id));
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => !JSON.stringify(row.details).includes(password)));
  const restored = await request(`/users/${id}`, 'admin', 'POST', {
    role: 'finance',
    active: true,
  });
  assert.equal(restored.status, 200);
  assert.deepEqual((await accessSnapshot(id, 'finance')).access, roleAccess('finance'));
});
test('access updates revoke sessions and current policy overrides a still-valid session', async () => {
  const oldCookie = cookies.finance;
  await change('finance', 'finance', [{ workspace: 'recap', menus: ['receipts'] }]);
  assert.equal((await db.select().from(session).where(eq(session.userId, 'finance'))).length, 1);
  const currentCookie = cookies.finance;
  cookies.finance = oldCookie;
  assert.equal((await request('/me', 'finance')).status, 401);
  cookies.finance = currentCookie;
  assert.equal((await request('/imports/overview', 'finance')).status, 403);
  // Even a direct policy change without clearing the session cannot bypass server authorization.
  await db
    .update(userAccessPolicies)
    .set({ grants: [] })
    .where(eq(userAccessPolicies.userId, 'finance'));
  assert.equal((await request('/receipts', 'finance')).status, 403);
  await assert.rejects(
    withTransaction((tx) => lockActorAccess('finance', 'recap.receipts', tx)),
    { status: 403 },
  );
});
test('queued transactions are held when invoice-menu access is revoked before worker delivery', async () => {
  await change('finance', 'finance', [{ workspace: 'recap', menus: ['imports'] }]);
  await enqueue('invoice-1', 'finance');
  await change('finance', 'finance', []);
  await processOne();
  const [invoice] = await db.select().from(invoices).where(eq(invoices.id, 'invoice-1'));
  const [job] = await db.select().from(jobs).where(eq(jobs.invoiceId, 'invoice-1'));
  assert.equal(invoice.syncStatus, 'FAILED');
  assert.equal(job.status, 'FAILED');
  assert.match(job.error ?? '', /akses/i);
  assert.equal((await db.select().from(simulatedDrafts)).length, 0);
  await assert.rejects(enqueue('invoice-2', 'finance'), { status: 403 });
});

test('transaction authorization reads a current policy even after a prior snapshot read', async () => {
  await change('finance', 'finance', [{ workspace: 'recap', menus: ['receipts'] }]);
  await assert.rejects(
    withTransaction(async (tx) => {
      await tx.select().from(userAccessPolicies).where(eq(userAccessPolicies.userId, 'finance'));
      await db
        .update(userAccessPolicies)
        .set({ grants: [] })
        .where(eq(userAccessPolicies.userId, 'finance'));
      await lockActorAccess('finance', 'recap.receipts', tx);
    }),
    { status: 403 },
  );
});

test('concurrent edits with the same access version retain only one accepted policy', async () => {
  const { accessVersion } = await accessSnapshot('custom', 'viewer');
  const responses = await Promise.all([
    request('/users/custom', 'admin', 'POST', {
      role: 'viewer',
      active: true,
      access: [],
      accessVersion,
    }),
    request('/users/custom', 'admin', 'POST', {
      role: 'viewer',
      active: true,
      access: [{ workspace: 'recap', menus: ['dashboard'] }],
      accessVersion,
    }),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
});
