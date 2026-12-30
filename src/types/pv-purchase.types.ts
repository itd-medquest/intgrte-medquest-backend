import type { AccuratePayload } from './accurate.types.js';
export type PurchaseMasterKind = 'vendor' | 'item' | 'glaccount' | 'payment-term';
export type PurchaseMaster = {
  id: string;
  code: string;
  name: string;
  unitName?: string;
  units?: string[];
  itemType?: string;
  accountType?: string;
  currencyCode?: string;
};
export type PurchaseHeader = {
  formNumber: string;
  invoiceNumber: string;
  date: string;
  paymentTerm: string;
  description: string;
};
export type PurchaseLine = {
  rowId: string;
  description?: string;
  amount?: number;
  kind: 'item' | 'expense';
  masterId: string;
  quantity: number;
  unitPrice: number;
  unitName: string;
  discount: number;
};
export type PurchaseReview = PurchaseHeader & {
  destination?: 'purchase' | 'expense' | 'payment';
  automatic?: boolean;
  payableId?: string;
  bankId?: string;
  payee?: string;
  dueDate?: string;
  vendorId: string;
  rate?: number;
  lines: PurchaseLine[];
};
export type SavedPurchaseReview = PurchaseReview & {
  payable?: PurchaseMaster;
  bank?: PurchaseMaster;
  approvedTotal?: number;
  findings?: string[];
  vendorNo: string;
  vendorName: string;
  masters: Record<string, PurchaseMaster>;
  databaseId: string;
  branchId: string;
  reviewedBy: string;
  reviewedAt: string;
};
export type PurchaseSync = {
  status: 'needs_review' | 'queued' | 'processing' | 'failed' | 'uncertain' | 'synced';
  error?: string;
  accurateId?: string;
  accurateNumber?: string;
  syncedAt?: string;
};
export type PurchaseDelivery = {
  id: string;
  actorId: string;
  role: 'checker' | 'director';
  sourceVersion: number;
  databaseId: string;
  branchId: string;
  currencyCode: string;
  destination?: 'purchase' | 'expense' | 'payment';
  remoteId?: string;
  payload: AccuratePayload;
  total: number;
  attemptedAt?: string;
  claimedAt?: string;
};
