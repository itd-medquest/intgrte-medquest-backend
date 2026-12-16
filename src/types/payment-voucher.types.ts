import type { Currency } from '../utils/pv-currency.js';
export type PaymentAccount = { name: string; bank: string; accountNumber: string };
export type InvoiceItem = {
  description: string;
  amount: number;
  quantity?: number;
  unitPrice?: number;
  unitName?: string;
  discount?: number;
};
export type VendorInvoice = {
  currency?: Currency;
  vendor: string;
  invoiceNumber: string;
  date: string;
  dueDate: string;
  description: string;
  subtotal: number;
  tax: number;
  items?: InvoiceItem[];
  paidTo: { name: string; bank: string; accountNumber: string };
  paymentAccounts?: PaymentAccount[];
  reading: { method: 'text' | 'ocr'; confidence?: number; warnings: string[] };
};
