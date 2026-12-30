import { z } from 'zod';

const id = z.string().min(1).max(100);
const confirmation = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional();
export const invoiceDeletion = z
  .object({
    batchId: id,
    version: z.number().int().positive(),
    rowId: id.optional(),
    confirmation,
  })
  .strict();
export const receiptDeletion = z
  .object({
    invoiceId: id,
    mode: z.enum(['live', 'simulation']),
    batch: z.boolean(),
    confirmation,
  })
  .strict();
export type InvoiceDeletion = z.infer<typeof invoiceDeletion>;
export type ReceiptDeletion = z.infer<typeof receiptDeletion>;
