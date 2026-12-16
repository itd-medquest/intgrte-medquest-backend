import { hashPassword } from 'better-auth/crypto';
import { randomUUID } from 'node:crypto';
import { create as createAccount } from '../repositories/account.repository.js';
import { create as createAudit } from '../repositories/audit-logs.repository.js';
import { hasUploadsByUser } from '../repositories/import-batches.repository.js';
import { deleteForUser } from '../repositories/session.repository.js';
import { withTransaction, type DbTransaction } from '../repositories/unit-of-work.repository.js';
import * as users from '../repositories/user.repository.js';
import * as policies from '../repositories/user-access.repository.js';
import * as pv from '../repositories/payment-vouchers.repository.js';
import { roleAccess } from '../config/access.js';
import { accessSnapshot, grantsForRole } from './access.service.js';
import { HttpError } from '../utils/http-error.js';
import type {
  CreateUserInput,
  PublicUser,
  UpdateUserInput,
} from '../validations/users.validation.js';

export async function listUsers(): Promise<PublicUser[]> {
  const [rows, saved] = await Promise.all([users.listPublic(), policies.list()]);
  const policiesByUser = new Map(saved.map((policy) => [policy.userId, policy]));
  return rows.map((user) => {
    const policy = policiesByUser.get(user.id);
    return {
      ...user,
      access:
        user.role === 'super_admin'
          ? roleAccess(user.role)
          : (policy?.grants ?? roleAccess(user.role)),
      accessVersion: policy?.version ?? 0,
    };
  });
}
export async function createUser(input: CreateUserInput, actorId: string) {
  const password = await hashPassword(input.password);
  const id = randomUUID();
  await withTransaction(async (tx) => {
    await users.lockForBootstrap(tx);
    const [actor] = await users.lockByIds([actorId], tx);
    if (!actor?.active || actor.role !== 'super_admin')
      throw new HttpError(403, 'Pengelolaan pengguna hanya tersedia untuk Super Admin.');
    if (await users.findByEmail(input.email.toLowerCase(), tx))
      throw new HttpError(409, 'Email sudah terdaftar.');
    await users.create(
      { id, name: input.name, email: input.email.toLowerCase(), role: input.role },
      tx,
    );
    const access = grantsForRole(input.role, input.access ?? roleAccess(input.role));
    await policies.save({ userId: id, grants: access, version: 1 }, tx);
    await createAccount(
      { id: randomUUID(), userId: id, accountId: id, providerId: 'credential', password },
      tx,
    );
    await createAudit(
      {
        id: randomUUID(),
        actorId,
        action: 'user.create',
        entityId: id,
        details: { role: input.role, access },
      },
      tx,
    );
  });
  return { id };
}
export async function updateUser(id: string, input: UpdateUserInput, actorId: string) {
  if (id === actorId)
    throw new HttpError(409, 'Role dan status akun sendiri tidak dapat diubah di sini.');
  await withTransaction(async (tx) => {
    const target = await lockManagedUser(id, actorId, tx);
    const previous = await accessSnapshot(id, target.role, tx);
    if (input.accessVersion !== undefined && input.accessVersion !== previous.accessVersion)
      throw new HttpError(
        409,
        'Pengaturan akses sudah berubah. Muat ulang pengguna sebelum menyimpan.',
      );
    const access = grantsForRole(
      input.role,
      input.access ?? (target.role === input.role ? previous.access : roleAccess(input.role)),
    );
    const [updated] = await users.updateById(
      { role: input.role, active: input.active, updatedAt: new Date() },
      id,
      tx,
    );
    if (!updated) throw new HttpError(404, 'Pengguna tidak ditemukan.');
    await policies.save({ userId: id, grants: access, version: previous.accessVersion + 1 }, tx);
    await deleteForUser(id, tx);
    await createAudit(
      {
        id: randomUUID(),
        actorId,
        action: 'user.update',
        entityId: id,
        details: {
          role: input.role,
          active: input.active,
          access,
          previous: { role: target.role, active: target.active, access: previous.access },
          accessVersion: previous.accessVersion + 1,
        },
      },
      tx,
    );
  });
  return { ok: true };
}

async function lockManagedUser(id: string, actorId: string, tx: DbTransaction) {
  const locked = await users.lockByIds([actorId, id], tx);
  const actor = locked.find((value) => value.id === actorId);
  if (!actor?.active || actor.role !== 'super_admin')
    throw new HttpError(403, 'Akses pengelolaan pengguna sudah berubah. Muat ulang halaman.');
  const target = locked.find((value) => value.id === id);
  if (!target) throw new HttpError(404, 'Pengguna tidak ditemukan.');
  // The acting active admin remains locked and cannot be removed/demoted concurrently.
  return target;
}

export async function deleteUser(id: string, actorId: string) {
  if (id === actorId) throw new HttpError(409, 'Akun sendiri tidak dapat dihapus.');
  await withTransaction(async (tx) => {
    await pv.lock(tx);
    const target = await lockManagedUser(id, actorId, tx);
    if (await pv.hasUserHistory(id, tx))
      throw new HttpError(409, 'Pengguna memiliki riwayat Payment Voucher. Nonaktifkan akun agar riwayat tetap tersimpan.');
    if (await hasUploadsByUser(id, tx))
      throw new HttpError(
        409,
        'Pengguna memiliki riwayat upload dan tidak dapat dihapus. Nonaktifkan akun melalui Edit pengguna agar riwayat tetap tersimpan.',
      );
    await users.deleteById(id, tx);
    await createAudit(
      {
        id: randomUUID(),
        actorId,
        action: 'user.delete',
        entityId: id,
        details: { role: target.role, active: target.active },
      },
      tx,
    );
  });
  return { ok: true };
}
