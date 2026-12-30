import { z } from 'zod';
const text = (max: number) => z.string().trim().max(max);
export const purchaseHeader = z
  .object({
    formNumber: text(160),
    invoiceNumber: text(160),
    date: text(32),
    paymentTerm: text(160),
    description: text(1000),
  })
  .strict();
export const purchaseReview = purchaseHeader
  .extend({
    destination: z.enum(['purchase', 'expense', 'payment']).optional(),
    automatic: z.boolean().optional(),
    payableId: text(100).optional(),
    bankId: text(100).optional(),
    payee: text(255).optional(),
    dueDate: z.iso.date().optional(),
    vendorId: text(100),
    date: z.iso.date({ error: 'Isi tanggal transaksi yang valid.' }),
    rate: z.number().positive('Kurs transaksi harus lebih dari 0.').max(1000000000).optional(),
    lines: z
      .array(
        z
          .object({
            rowId: text(160).min(1),
            description: text(1000).min(1, 'Isi deskripsi barang/jasa atau biaya.').optional(),
            amount: z.number().min(-2147483647).max(2147483647).optional(),
            kind: z.enum(['item', 'expense']),
            masterId: text(100).min(1, 'Pilih barang/jasa atau akun biaya dari Accurate.'),
            quantity: z.number().min(0, 'Kuantitas tidak boleh negatif.').max(1000000000),
            unitPrice: z.number().min(0).max(2147483647),
            unitName: text(100),
            discount: z.number().min(0).max(2147483647),
          })
          .strict()
          .refine((line) => line.kind !== 'item' || line.quantity > 0, {
            path: ['quantity'],
            message: 'Kuantitas barang/jasa harus lebih dari 0.',
          }),
      )
      .min(1)
      .max(200),
  })
  .strict()
  .superRefine((data, ctx) => {
    const issue = (key: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [key], message });
    if (!data.automatic && !data.formNumber)
      issue(
        'formNumber',
        data.destination === 'payment'
          ? 'Isi No. Pembayaran.'
          : 'Isi No. Form Faktur Pembelian atau No. Beban.',
      );
    if (data.destination === 'payment') {
      if (!data.bankId) issue('bankId', 'Pilih akun kas/bank.');
      if (!data.payee) issue('payee', 'Isi penerima pembayaran.');
      if (data.lines.some((line) => line.kind !== 'expense'))
        issue('lines', 'Gunakan akun untuk setiap rincian pembayaran.');
    } else if (data.destination === 'expense') {
      if (!data.payableId) issue('payableId', 'Pilih akun Hutang Beban.');
      if (!data.dueDate) issue('dueDate', 'Isi jatuh tempo beban.');
      if (data.lines.some((line) => line.kind !== 'expense'))
        issue('lines', 'Gunakan akun beban untuk setiap rincian.');
    } else {
      if (!data.vendorId) issue('vendorId', 'Pilih pemasok dari Accurate.');
      if (!data.invoiceNumber) issue('invoiceNumber', 'Isi No. Faktur pemasok.');
      if (!data.paymentTerm) issue('paymentTerm', 'Pilih syarat pembayaran dari Accurate.');
    }
  });
export const purchaseSaveInput = z
  .object({
    commandId: z.uuid(),
    version: z.number().int().positive(),
    expectedRevision: z.number().int().nonnegative(),
    review: purchaseReview,
  })
  .strict();
export const purchaseRetryInput = z
  .object({ commandId: z.uuid(), version: z.number().int().positive() })
  .strict();
export const purchaseMasterQuery = z
  .object({
    companyId: text(100).min(1),
    kind: z.enum([
      'vendor',
      'item',
      'glaccount',
      'payment-term',
      'purchase-number',
      'expense-number',
      'payment-number',
    ]),
    payable: z.enum(['true', 'bank']).optional(),
    search: text(100).default(''),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    masterId: text(100).min(1).optional(),
  })
  .strict();
export type PurchaseSaveInput = z.output<typeof purchaseSaveInput>;
export type PurchaseRetryInput = z.output<typeof purchaseRetryInput>;
export type PurchaseMasterQuery = z.output<typeof purchaseMasterQuery>;
