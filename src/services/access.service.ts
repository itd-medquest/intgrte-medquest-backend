import * as policies from '../repositories/user-access.repository.js';
import * as users from '../repositories/user.repository.js';
import type { DbExecutor } from '../repositories/unit-of-work.repository.js';
import { hasMenu, roleAccess, type MenuPermission, type WorkspaceGrant } from '../config/access.js';
import { HttpError } from '../utils/http-error.js';
export async function accessSnapshot(userId: string, role: string, context?: DbExecutor) {
  const policy = await policies.find(userId, context);
  return {
    access: role === 'super_admin' ? roleAccess(role) : (policy?.grants ?? roleAccess(role)),
    accessVersion: policy?.version ?? 0,
  };
}
export function grantsForRole(role: string, grants: WorkspaceGrant[]) {
  if (role === 'super_admin') return roleAccess(role);
  if (grants.some((grant) => grant.menus.includes('users')))
    throw new HttpError(422, 'Pengelolaan user dan hak akses hanya tersedia untuk Super Admin.');
  return grants;
}
export async function lockActorAccess(
  id: string,
  permission: MenuPermission | readonly MenuPermission[],
  context: DbExecutor,
) {
  const [actor] = await users.lockByIds([id], context);
  if (!actor?.active)
    throw new HttpError(403, 'Akses pengguna berubah. Anda tidak memiliki akses ke menu ini.');
  // A locking read observes revocation even if the transaction already has a read snapshot.
  const [policy] = await policies.lock(id, context);
  const permissions = typeof permission === 'string' ? [permission] : permission;
  if (
    !permissions.some((value) =>
      hasMenu({ ...actor, access: policy?.grants ?? roleAccess(actor.role) }, value),
    )
  )
    throw new HttpError(403, 'Akses pengguna berubah. Anda tidak memiliki akses ke menu ini.');
}
