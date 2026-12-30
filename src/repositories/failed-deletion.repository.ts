import { and, eq, notInArray, sql } from 'drizzle-orm';
import {
  accurateDeliveries,
  accurateInvoiceChecks,
  accurateReceiptChecks,
  accurateReceipts,
  importRows,
  invoices,
  jobs,
  syncAttempts,
} from '../db/schema/index.js';
import type { DbTransaction } from './unit-of-work.repository.js';

export function batchMembers(batchId: string, tx: DbTransaction, rowId?: string) {
  return tx
    .select({
      rowId: importRows.id,
      id: invoices.id,
      number: invoices.number,
      status: invoices.syncStatus,
      version: invoices.version,
      fileId: importRows.fileId,
    })
    .from(importRows)
    .innerJoin(invoices, eq(importRows.invoiceId, invoices.id))
    .where(
      and(
        eq(importRows.batchId, batchId),
        notInArray(importRows.status, ['DELETED', 'DUPLICATE']),
        rowId ? eq(importRows.id, rowId) : undefined,
      ),
    )
    .orderBy(invoices.id)
    .for('update');
}

export async function sourceBatch(id: string, tx: DbTransaction) {
  const [row] = await tx
    .select({ batchId: importRows.batchId })
    .from(importRows)
    .where(
      and(eq(importRows.invoiceId, id), notInArray(importRows.status, ['DELETED', 'DUPLICATE'])),
    )
    .orderBy(importRows.createdAt)
    .limit(1);
  return row?.batchId;
}

export async function protectedInvoice(id: string, tx: DbTransaction) {
  const [result] = await tx
    .select({
      protected: sql<number>`
    exists(select 1 from accurate_deliveries where invoice_id = ${id}
      and (status not in ('FAILED','NEEDS_REVIEW') or target_id is not null))
    or exists(select 1 from jobs where invoice_id = ${id} and status not in ('FAILED','CANCELLED'))
    or exists(select 1 from invoice_syncs where invoice_id = ${id})
    or exists(select 1 from accurate_receipts where invoice_id = ${id})
    or exists(select 1 from accurate_delivery_archives where invoice_id = ${id})
    or exists(select 1 from invoice_recovery_drafts where invoice_id = ${id})
    or exists(select 1 from accurate_invoice_checks where invoice_id = ${id} and status = 'MATCHED')
    or exists(select 1 from sync_attempts where invoice_id = ${id} and status in ('SYNCED','SUCCEEDED'))
  `,
    })
    .from(invoices)
    .where(eq(invoices.id, id));
  return !result || Boolean(Number(result.protected));
}

export async function eraseInvoice(id: string, tx: DbTransaction) {
  const links = await tx
    .select({ batchId: importRows.batchId })
    .from(importRows)
    .where(eq(importRows.invoiceId, id))
    .for('update');
  await tx
    .update(importRows)
    .set({ status: 'DELETED', invoiceId: null, duplicateInvoiceId: null })
    .where(eq(importRows.invoiceId, id));
  await tx
    .update(importRows)
    .set({ duplicateInvoiceId: null })
    .where(eq(importRows.duplicateInvoiceId, id));
  await tx.delete(accurateInvoiceChecks).where(eq(accurateInvoiceChecks.invoiceId, id));
  await tx.delete(accurateDeliveries).where(eq(accurateDeliveries.invoiceId, id));
  await tx.delete(syncAttempts).where(eq(syncAttempts.invoiceId, id));
  await tx.delete(jobs).where(eq(jobs.invoiceId, id));
  await tx.delete(invoices).where(eq(invoices.id, id));
  return links.map((row) => row.batchId);
}

export function receiptStages(id: string, tx: DbTransaction) {
  return tx
    .select()
    .from(accurateReceipts)
    .where(eq(accurateReceipts.invoiceId, id))
    .orderBy(accurateReceipts.id)
    .for('update');
}
export async function eraseReceipt(id: string, tx: DbTransaction) {
  await tx.delete(accurateReceiptChecks).where(eq(accurateReceiptChecks.receiptId, id));
  await tx.delete(accurateReceipts).where(eq(accurateReceipts.id, id));
}
export async function hasReceiptArchive(id: string, tx: DbTransaction) {
  const [row] = await tx
    .select({
      retained: sql<number>`
    exists(select 1 from accurate_receipt_archives where receipt_id = ${id})
    or exists(select 1 from accurate_receipt_checks where receipt_id = ${id} and status = 'MATCHED')
  `,
    })
    .from(accurateReceipts)
    .where(eq(accurateReceipts.id, id));
  return !row || Boolean(Number(row.retained));
}
