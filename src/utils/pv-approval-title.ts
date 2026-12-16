import type {
  Approval,
  ApprovalTitleRole,
  BusinessRole,
  Voucher,
} from '../types/pv-workflow.types.js';
export const defaultApprovalTitles: Partial<Record<BusinessRole, string>> = {
  requester: 'Admin / Staff',
  head: 'General Manager',
  services: 'Finance Manager',
  director: 'Director',
};
export function approvalJobTitle(approval: Approval) {
  return approval.jobTitle ?? defaultApprovalTitles[approval.role] ?? '';
}

export const approvalTitleRoles = ['requester', 'head', 'services', 'director'] as const;
export function voucherJobTitles(
  voucher: Pick<Voucher, 'approvals' | 'approvalJobTitles' | 'payment'>,
  servicesApproval?: Approval,
): Record<ApprovalTitleRole, string> {
  const title = (role: ApprovalTitleRole) =>
    voucher.approvalJobTitles?.[role] ||
    voucher.approvals.find((item) => item.role === role)?.jobTitle ||
    (role === 'services'
      ? (servicesApproval ?? voucher.payment?.servicesApproval)?.jobTitle
      : undefined) ||
    defaultApprovalTitles[role] ||
    '';
  return {
    requester: title('requester'),
    head: title('head'),
    services: title('services'),
    director: title('director'),
  };
}
