import type { Currency } from '../utils/pv-currency.js';
import type {
  PurchaseHeader,
  SavedPurchaseReview,
  PurchaseSync,
  PurchaseDelivery,
} from './pv-purchase.types.js';
export const pvViews = ['pvRequests', 'pvLists', 'pvPayments', 'pvApprovals'] as const;
export type PVView = (typeof pvViews)[number];
import type { InvoiceItem } from './payment-voucher.types.js';
export const pvMenuLabels: Record<PVView, string> = {
  pvRequests: 'Pengajuan PV',
  pvLists: 'PV List',
  pvPayments: 'Proses Pembayaran',
  pvApprovals: 'Approval',
};
export const businessRoles = [
  'requester',
  'checker',
  'head',
  'director',
  'finance',
  'services',
] as const;
export type BusinessRole = (typeof businessRoles)[number];
export const roleNames: Record<BusinessRole, string> = {
  requester: 'Admin pengaju',
  head: 'Head Departemen',
  director: 'Direktur',
  checker: 'Checked by',
  finance: 'Admin PV List',
  services: 'Services',
};
export const departments = ['Operasional', 'Marketing', 'Umum'];
export type Assignment = {
  userId: string;
  name: string;
  menus: PVView[];
  scopes: { companyId: string; department: string; roles: BusinessRole[] }[];
};
export type Person = {
  id: string;
  name: string;
  role: BusinessRole;
  companyIds: string[];
  department: string;
};
export type Signature = { method: 'qr' | 'upload' | 'draw'; image?: string };
export type ApprovalTitleRole = 'requester' | 'head' | 'services' | 'director';
export type ApprovalTitles = Partial<Record<ApprovalTitleRole, string>>;
export type Approval = {
  jobTitle?: string;
  role: BusinessRole;
  personId: string;
  name: string;
  status: 'pending' | 'approved' | 'returned';
  at?: string;
  signature?: Signature;
  reason?: string;
  verificationUrl?: string;
  employeeCode?: string | null;
  eligibleApprovers?: { personId: string; name: string }[];
};
export type TrackingEvent = {
  documentNumber?: string;
  id: string;
  actor: string;
  actorRole?: 'super_admin';
  role: BusinessRole;
  action: string;
  at: string;
  note?: string;
  version: number;
};
export type InvoiceLine = {
  currency?: Currency;
  id: string;
  vendor: string;
  invoiceNumber: string;
  date: string;
  dueDate: string;
  description: string;
  subtotal: number;
  tax: number;
  items?: InvoiceItem[];
  fileName: string;
  manualEntry?: boolean;
  sourceId?: string;
  sourceKind: 'manual';
  paymentAccounts?: { name: string; bank: string; accountNumber: string }[];
  reading?: { method: 'text' | 'ocr'; confidence?: number; warnings: string[] };
};
export type AccountingLine = {
  id: string;
  account: string;
  reference: string;
  debit: number;
  credit: number;
};
export type DescriptionLine = {
  id: string;
  description: string;
  amount: number | null;
  sourceInvoiceId?: string;
};
export type DescriptionRows = { recorded: DescriptionLine[]; paid: DescriptionLine[] };
export type FinanceFields = {
  accounts: AccountingLine[];
  recordedNumber: string;
  outgoingNumber: string;
  entryRecorded: string;
  entryPaid: string;
  receivedBy: string;
};
export type Voucher = {
  purchaseHeader?: PurchaseHeader;
  purchaseRevision?: number;
  purchaseReview?: SavedPurchaseReview;
  purchaseSync?: PurchaseSync;
  purchaseDelivery?: PurchaseDelivery;
  approvalJobTitles?: ApprovalTitles;
  currency?: Currency;
  id: string;
  number: string;
  companyId: string;
  department: string;
  vendor: string;
  invoiceNumber: string;
  date: string;
  dueDate: string;
  description: string;
  subtotal: number;
  tax: number;
  total: number;
  fileName: string;
  sourceId?: string;
  sourceKind: 'manual';
  requesterId: string;
  requester: string;
  status: 'draft' | 'checker' | 'head' | 'director' | 'ready' | 'returned';
  version: number;
  approvals: Approval[];
  history: TrackingEvent[];
  createdAt: string;
  approvalFlow?: 'checked-first' | 'checked-last';
  /** Template and original invoice fields. */
  attachments?: { sourceId: string; name: string; size: number }[];
  deletedAt?: string;
  invoices?: InvoiceLine[];
  referenceNumber?: string;
  referenceYear?: number;
  paymentType?: 'bank' | 'cash';
  paidTo?: { name: string; bank: string; accountNumber: string };
  finance?: FinanceFields;
  descriptionRows?: DescriptionRows;
  endOfData?: { employeeCode: string; actorId: string; at: string };
  /** Read-only payment information projected for this PV, without exposing its entire list. */
  payment?: { status: PVList['status']; paidAt?: string; servicesApproval?: Approval };
};
export type PVList = {
  fundingBanks?: Record<string, 'BCA' | 'BNI'>;
  id: string;
  number: string;
  companyId: string;
  voucherIds: string[];
  checkedById: string;
  checkedBy: string;
  status: 'draft' | 'approval' | 'returned' | 'processing' | 'done';
  approvals: Approval[];
  history: TrackingEvent[];
  version: number;
  createdAt: string;
  notes: string;
  proof?: string;
  proofId?: string;
  paidAt?: string;
};
export type PVState = { schema: 1; revision: number; vouchers: Voucher[]; lists: PVList[] };

export type PVCompany = { id: string; name: string; short: string };
export type ApprovalResolver = (
  companyId: string,
  role: BusinessRole,
  approved?: boolean,
  department?: string,
) => Approval;
