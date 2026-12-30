import {
  amountPrecisionMessage,
  currencies,
  currencyOf,
  validAmount,
} from '../utils/pv-currency.js';
import { purchaseHeader } from './pv-purchase.validation.js';
import { z } from 'zod';
import { createInsertSchema } from 'drizzle-zod';
import { pvAssignments, pvDocuments } from '../db/schema/payment-vouchers.schema.js';
import { businessRoles, departments, pvViews } from '../types/pv-workflow.types.js';
const id = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[\w-]+$/);
const amount = z.number().min(0).max(2147483647);
const signedAmount = z.number().min(-2147483647).max(2147483647);
const text = (max: number) => z.string().trim().max(max);
const jobTitle = text(80).regex(/^[^\u0000-\u001f\u007f]*$/, 'Gunakan satu baris jabatan.');
const descriptionLines = z
  .array(
    z
      .object({
        id,
        description: text(1000),
        amount: signedAmount.nullable(),
        sourceInvoiceId: id.optional(),
      })
      .strict(),
  )
  .max(100);
export const pvParams = z.object({ id });
export const proofParams = z.object({ token: z.uuid() });
export const proofQuery = z.object({ pv: id.optional() }).strict();
export const signatureInput = z
  .object({ method: z.enum(['qr', 'upload', 'draw']), image: z.string().max(700000).optional() })
  .strict();
const finance = z
  .object({
    accounts: z
      .array(
        z
          .object({ id, account: text(255), reference: text(255), debit: amount, credit: amount })
          .strict(),
      )
      .max(30),
    recordedNumber: text(255),
    outgoingNumber: text(255),
    entryRecorded: text(255),
    entryPaid: text(255),
    receivedBy: text(255),
  })
  .strict();
const invoice = z
  .object({
    currency: z.enum(currencies).optional(),
    id,
    manualEntry: z.boolean().optional(),
    sourceId: id.optional(),
    vendor: text(160),
    invoiceNumber: text(160),
    date: text(32),
    dueDate: text(32),
    description: text(1000),
    paymentAccounts: z
      .array(z.object({ name: text(160), bank: text(160), accountNumber: text(100) }).strict())
      .max(20)
      .optional(),
    subtotal: amount,
    tax: amount,
    items: z
      .array(
        z
          .object({
            description: text(1000),
            amount: signedAmount,
            quantity: z.number().nonnegative().max(1000000000).optional(),
            unitPrice: amount.optional(),
            unitName: text(100).optional(),
            discount: amount.optional(),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    fileName: text(255),
    sourceKind: z.literal('manual'),
    reading: z
      .object({
        method: z.enum(['text', 'ocr']),
        confidence: z.number().min(0).max(100).optional(),
        warnings: z.array(text(500)).max(30),
      })
      .strict()
      .optional(),
  })
  .strict();
export const savePVInput = createInsertSchema(pvDocuments)
  .pick({ companyId: true })
  .extend({
    companyId: id,
    purchaseHeader: purchaseHeader.optional(),
    commandId: z.uuid(),
    expectedVersion: z.number().int().positive().optional(),
    department: z.enum(departments),
    attachmentIds: z.array(z.uuid()).max(10).optional(),
    invoices: z.array(invoice).max(100),
    paymentType: z.enum(['bank', 'cash']),
    paidTo: z.object({ name: text(160), bank: text(160), accountNumber: text(100) }).strict(),
    jobTitle: jobTitle.optional(),
    approvalJobTitles: z
      .object({
        requester: jobTitle.optional(),
        head: jobTitle.optional(),
        services: jobTitle.optional(),
        director: jobTitle.optional(),
      })
      .strict()
      .optional(),
    submit: z.boolean(),
    reviewed: z.boolean(),
    signature: signatureInput,
    finance: finance.optional(),
    descriptionRows: z
      .object({ recorded: descriptionLines, paid: descriptionLines })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const checkAmount = (
      amount: number,
      currency: (typeof currencies)[number],
      path: (string | number)[],
    ) => {
      if (!validAmount(amount, currency))
        ctx.addIssue({
          code: 'custom',
          path,
          message: amountPrecisionMessage,
        });
    };
    value.invoices.forEach((line, index) => {
      for (const key of ['subtotal', 'tax'] as const)
        checkAmount(line[key], currencyOf(line), ['invoices', index, key]);
      line.items?.forEach((item, itemIndex) =>
        checkAmount(item.amount, currencyOf(line), [
          'invoices',
          index,
          'items',
          itemIndex,
          'amount',
        ]),
      );
    });
    const currency = currencyOf(value.invoices[0] ?? {});
    for (const group of ['recorded', 'paid'] as const)
      value.descriptionRows?.[group].forEach((line, index) => {
        if (line.amount !== null)
          checkAmount(line.amount, currency, ['descriptionRows', group, index, 'amount']);
      });
    value.finance?.accounts.forEach((line, index) => {
      for (const key of ['debit', 'credit'] as const)
        checkAmount(line[key], currency, ['finance', 'accounts', index, key]);
    });
    if (!value.submit) return;
    if (!value.invoices.length)
      ctx.addIssue({
        code: 'custom',
        path: ['invoices'],
        message: 'Tambahkan minimal satu invoice.',
      });
    value.invoices.forEach((line, index) => {
      if (
        line.manualEntry &&
        (value.invoices.length !== 1 || line.sourceId || line.fileName || line.reading)
      )
        ctx.addIssue({
          code: 'custom',
          path: ['invoices', index],
          message: 'Pisahkan entri manual dari hasil unggahan.',
        });
      if (!line.manualEntry && !line.sourceId)
        ctx.addIssue({
          code: 'custom',
          path: ['invoices', index, 'sourceId'],
          message: 'Upload dokumen sumber sebelum mengajukan.',
        });
      for (const key of ['date', 'dueDate'] as const) {
        if (key === 'dueDate' && !line.dueDate) continue;
        if (!z.iso.date().safeParse(line[key]).success)
          ctx.addIssue({
            code: 'custom',
            path: ['invoices', index, key],
            message: 'Gunakan tanggal dokumen atau jatuh tempo yang valid.',
          });
      }
    });
  });
export const deleteDraftInput = z
  .object({ commandId: z.uuid(), version: z.number().int().positive() })
  .strict();
export const approvalTitleInput = z
  .object({
    commandId: z.uuid(),
    version: z.number().int().positive(),
    role: z.enum(['requester', 'head', 'services', 'director']),
    jobTitle: jobTitle.min(1),
  })
  .strict();
export type ApprovalTitleInput = z.output<typeof approvalTitleInput>;
export const decisionPVInput = z
  .object({
    commandId: z.uuid(),
    version: z.number().int().positive(),
    role: z.enum(businessRoles),
    jobTitle: jobTitle.optional(),
    reviewed: z.boolean().optional(),
    purchaseRevision: z.number().int().nonnegative().optional(),
    returned: z.boolean(),
    reason: text(1000),
    signature: signatureInput,
  })
  .strict();
export const savePVListInput = z
  .object({
    commandId: z.uuid(),
    companyId: id,
    voucherIds: z.array(id).min(1).max(100),
    fundingBanks: z.record(z.string(), z.enum(['BCA', 'BNI'])).optional(),
    previousId: id.optional(),
    expectedVersion: z.number().int().positive().optional(),
    signature: signatureInput,
    notes: text(1000),
    financeFields: z.record(z.string(), finance).optional(),
  })
  .strict();
export const completePVInput = z
  .object({
    commandId: z.uuid(),
    version: z.number().int().positive(),
    confirmed: z.literal(true),
    proofId: id.optional(),
    notes: text(1000),
  })
  .strict();
export const pvAssignmentInput = createInsertSchema(pvAssignments)
  .pick({ menus: true, scopes: true })
  .extend({
    version: z.number().int().nonnegative(),
    menus: z.array(z.enum(pvViews)).max(4),
    scopes: z
      .array(
        z
          .object({
            companyId: id,
            department: z.enum([...departments, 'Semua departemen']),
            roles: z.array(z.enum(businessRoles)).min(1).max(6),
          })
          .strict(),
      )
      .max(100),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      new Set(value.menus).size !== value.menus.length ||
      new Set(value.scopes.map((s) => s.companyId)).size !== value.scopes.length ||
      value.scopes.some((s) => new Set(s.roles).size !== s.roles.length)
    )
      ctx.addIssue({ code: 'custom', message: 'Menu, PT, dan peran tidak boleh berulang.' });
    if (
      value.scopes.some((s) =>
        s.roles.some((r) => ['checker', 'head', 'director', 'services'].includes(r)),
      ) &&
      !value.menus.includes('pvApprovals')
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Aktifkan menu Approval untuk PIC pemberi persetujuan.',
      });
  });
export type SavePVInput = z.output<typeof savePVInput>;
export type DecisionPVInput = z.output<typeof decisionPVInput>;
export type SavePVListInput = z.output<typeof savePVListInput>;
export type CompletePVInput = z.output<typeof completePVInput>;
export type PVAssignmentInput = z.output<typeof pvAssignmentInput>;
