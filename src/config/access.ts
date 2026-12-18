export const workspaceIds = ['recap', 'command'] as const;
export const accessMenus = [
  'dashboard',
  'imports',
  'receipts',
  'settings',
  'audit',
  'users',
  'pvRequests', 'pvLists', 'pvPayments', 'pvApprovals',
] as const;
export type WorkspaceId = (typeof workspaceIds)[number];
export type AccessMenu = (typeof accessMenus)[number];
export type MenuPermission = `${WorkspaceId}.${AccessMenu}`;
export type WorkspaceGrant = { workspace: WorkspaceId; menus: AccessMenu[] };
export const workspaceMenus: Record<WorkspaceId, readonly AccessMenu[]> = {
  recap: accessMenus,
  command: ['dashboard', 'settings', 'audit'],
};
export function roleAccess(role: string): WorkspaceGrant[] {
  if (role === 'super_admin')
    return workspaceIds.map((workspace) => ({ workspace, menus: [...workspaceMenus[workspace]] }));
  if (role === 'finance')
    return [
      { workspace: 'recap', menus: ['dashboard', 'imports', 'receipts'] },
      { workspace: 'command', menus: ['dashboard'] },
    ];
  if (role === 'viewer')
    return workspaceIds.map((workspace) => ({ workspace, menus: ['dashboard'] }));
  return [];
}
export function hasMenu(
  actor: { role: string; access?: WorkspaceGrant[] },
  permission: MenuPermission,
) {
  const [workspace, menu] = permission.split('.');
  if (menu === 'users') return actor.role === 'super_admin' && workspace === 'recap';
  return (
    actor.role === 'super_admin' ||
    (actor.access ?? roleAccess(actor.role)).some(
      (grant) => grant.workspace === workspace && grant.menus.some((value) => value === menu),
    )
  );
}
