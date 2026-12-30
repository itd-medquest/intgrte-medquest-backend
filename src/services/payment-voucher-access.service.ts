import * as repo from '../repositories/payment-vouchers.repository.js';
import * as users from '../repositories/user.repository.js';
import * as companies from '../repositories/branches.repository.js';
import * as policies from '../repositories/user-access.repository.js';
import type { DbExecutor } from '../repositories/unit-of-work.repository.js';
import { hasMenu, roleAccess } from '../config/access.js';
import type { Actor } from '../types/express.js';
import {
  businessRoles,
  pvViews,
  type BusinessRole,
  type Person,
  type Voucher,
  type PVList,
  type ApprovalResolver,
  type PVView,
} from '../types/pv-workflow.types.js';
import { voucherApprovalRole, isApprovalAssignedTo } from '../utils/pv-workflow.js';
import { HttpError } from '../utils/http-error.js';

export async function environment(context?: DbExecutor) {
  const [assignments, accounts, branches, grants] = await Promise.all([
    repo.assignments(context),
    users.listPublic(context),
    companies.listActive(context),
    policies.list(context),
  ]);
  return {
    assignments,
    accounts: accounts
      .filter((account) => account.active)
      .map((account) => ({
        ...account,
        access:
          grants.find((grant) => grant.userId === account.id)?.grants ?? roleAccess(account.role),
      })),
    companies: branches.map((branch) => ({
      id: branch.id,
      name: branch.name,
      short:
        branch.name
          .replace(/[^a-z0-9]+/gi, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 24)
          .toUpperCase() || branch.id.slice(0, 16),
    })),
  };
}
export type PVEnvironment = Awaited<ReturnType<typeof environment>>;
export function actorFrom(env: PVEnvironment, id: string): Actor {
  const actor = env.accounts.find((item) => item.id === id);
  if (!actor) throw new HttpError(403, 'Akun tidak aktif atau tidak tersedia.');
  return actor;
}
export function hasPVMenu(actor: Actor, menu: PVView) {
  return hasMenu(actor, `recap.${menu}`);
}
export function requirePVMenu(actor: Actor, menu: PVView) {
  if (!hasPVMenu(actor, menu))
    throw new HttpError(403, 'Anda tidak memiliki akses ke menu Payment Voucher ini.');
}
export function personFor(
  env: PVEnvironment,
  id: string,
  role: BusinessRole,
  companyId: string,
  department = 'Operasional',
): Person {
  const actor = actorFrom(env, id);
  const assignment = env.assignments.find((item) => item.userId === id);
  const companyIds =
    actor.role === 'super_admin'
      ? env.companies.map((item) => item.id)
      : (assignment?.scopes
          .filter(
            (scope) =>
              scope.roles.includes(role) &&
              (role !== 'head' ||
                scope.department === department ||
                scope.department === 'Semua departemen'),
          )
          .map((scope) => scope.companyId) ?? []);
  if (!env.companies.some((item) => item.id === companyId) || !companyIds.includes(companyId))
    throw new HttpError(403, 'PIC tidak ditugaskan untuk PT, departemen, atau peran ini.');
  return { id: actor.id, name: actor.name, role, companyIds, department };
}
export function approvalCandidates(
  env: PVEnvironment,
  companyId: string,
  role: BusinessRole,
  department = 'Operasional',
): Person[] {
  return env.assignments
    .filter((assignment) =>
      assignment.scopes.some(
        (scope) =>
          scope.companyId === companyId &&
          scope.roles.includes(role) &&
          (role !== 'head' ||
            scope.department === department ||
            scope.department === 'Semua departemen'),
      ),
    )
    .flatMap((assignment) => {
      const actor = env.accounts.find((item) => item.id === assignment.userId);
      return actor && hasPVMenu(actor, 'pvApprovals')
        ? [personFor(env, actor.id, role, companyId, department)]
        : [];
    });
}
export function resolveApprovals(env: PVEnvironment, actorId: string): ApprovalResolver {
  return (companyId, role, _approved = false, department = 'Operasional') => {
    const candidates =
      role === 'requester'
        ? [personFor(env, actorId, role, companyId, department)]
        : approvalCandidates(env, companyId, role, department);
    const fallback = actorFrom(env, actorId);
    const person =
      candidates[0] ??
      (fallback.role === 'super_admin'
        ? personFor(env, actorId, role, companyId, department)
        : undefined);
    if (!person)
      throw new HttpError(409, `PIC ${role} untuk PT ini belum diatur. Hubungi Super Admin.`);
    const eligible = candidates.length ? candidates : [person];
    return {
      role,
      personId: person.id,
      name: person.name,
      status: 'pending',
      eligibleApprovers: eligible.map((person) => ({ personId: person.id, name: person.name })),
    };
  };
}
function assigned(
  env: PVEnvironment,
  actor: Actor,
  role: BusinessRole,
  companyId: string,
  department = 'Operasional',
) {
  try {
    personFor(env, actor.id, role, companyId, department);
    return true;
  } catch {
    return false;
  }
}
export function canSeeList(env: PVEnvironment, actor: Actor, list: PVList) {
  return (
    actor.role === 'super_admin' ||
    (hasPVMenu(actor, 'pvLists') && assigned(env, actor, 'finance', list.companyId)) ||
    (hasPVMenu(actor, 'pvPayments') &&
      assigned(env, actor, 'services', list.companyId) &&
      ['processing', 'done'].includes(list.status)) ||
    (hasPVMenu(actor, 'pvApprovals') &&
      list.approvals.some(
        (step) =>
          isApprovalAssignedTo(step, actor.id) &&
          assigned(env, actor, step.role, list.companyId) &&
          (step.status !== 'pending' || list.status === 'approval'),
      ))
  );
}
export function canSeeVoucher(env: PVEnvironment, actor: Actor, voucher: Voucher, lists: PVList[]) {
  if (actor.role === 'super_admin') return true;
  const canReadRequests = hasPVMenu(actor, 'pvRequests');
  if (voucher.status === 'draft')
    return (
      canReadRequests &&
      voucher.requesterId === actor.id &&
      assigned(env, actor, 'requester', voucher.companyId, voucher.department)
    );

  // Submitted requests are shared across roles within the user's active PT assignments.
  return (
    (canReadRequests &&
      env.companies.some((company) => company.id === voucher.companyId) &&
      env.assignments.some(
        (assignment) =>
          assignment.userId === actor.id &&
          assignment.scopes.some(
            (scope) => scope.companyId === voucher.companyId && scope.roles.length > 0,
          ),
      )) ||
    (hasPVMenu(actor, 'pvApprovals') &&
      voucher.status === 'ready' &&
      voucher.purchaseSync?.status !== 'synced' &&
      assigned(env, actor, 'checker', voucher.companyId, voucher.department)) ||
    (hasPVMenu(actor, 'pvLists') &&
      voucher.status === 'ready' &&
      assigned(env, actor, 'finance', voucher.companyId)) ||
    lists.some((list) => list.voucherIds.includes(voucher.id) && canSeeList(env, actor, list)) ||
    (hasPVMenu(actor, 'pvApprovals') &&
      voucher.approvals.some(
        (step) =>
          isApprovalAssignedTo(step, actor.id) &&
          assigned(env, actor, step.role, voucher.companyId, voucher.department) &&
          (step.status !== 'pending' || voucherApprovalRole(voucher) === step.role),
      ))
  );
}
export function ownDirectory(env: PVEnvironment, actor: Actor) {
  return businessRoles.flatMap((role) => {
    const companyIds = env.companies
      .filter(
        (company) =>
          assigned(env, actor, role, company.id, 'Operasional') ||
          (role === 'head' &&
            env.assignments.some(
              (item) =>
                item.userId === actor.id &&
                item.scopes.some(
                  (scope) => scope.companyId === company.id && scope.roles.includes(role),
                ),
            )),
      )
      .map((item) => item.id);
    return companyIds.length
      ? [{ id: actor.id, name: actor.name, role, companyIds, department: 'Semua departemen' }]
      : [];
  });
}
