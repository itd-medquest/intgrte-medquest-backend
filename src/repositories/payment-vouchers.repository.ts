import { and, asc, eq, inArray, sql, or } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  pvAssignments,
  pvCommands,
  pvCounters,
  pvDocuments,
  pvFiles,
  pvProofs,
  applicationLocks,
} from '../db/schema/index.js';
import type { DbExecutor } from './unit-of-work.repository.js';

export async function lock(context: DbExecutor) {
  const name = 'payment-vouchers';
  await context
    .insert(applicationLocks)
    .values({ name })
    .onDuplicateKeyUpdate({ set: { name: sql`${applicationLocks.name}` } });
  await context
    .select()
    .from(applicationLocks)
    .where(eq(applicationLocks.name, name))
    .for('update');
}
export const assignments = (context: DbExecutor = db) => context.select().from(pvAssignments);
const activeDocument = sql`JSON_EXTRACT(${pvDocuments.payload}, '$.deletedAt') IS NULL`;
export const voucherCounters = (year: number) =>
  db
    .select()
    .from(pvCounters)
    .where(eq(pvCounters.kind, 'voucher:' + year));
export const documents = (context: DbExecutor = db) =>
  context
    .select()
    .from(pvDocuments)
    .where(activeDocument)
    .orderBy(asc(pvDocuments.createdAt), asc(pvDocuments.id));
export const purchaseCandidates = (context: DbExecutor) =>
  context
    .select()
    .from(pvDocuments)
    .where(
      sql`JSON_UNQUOTE(JSON_EXTRACT(${pvDocuments.payload}, '$.purchaseSync.status')) COLLATE utf8mb4_0900_bin IN ('queued', 'processing')`,
    )
    .orderBy(asc(pvDocuments.createdAt), asc(pvDocuments.id))
    .limit(20);
export const document = (id: string, context: DbExecutor = db) =>
  context.query.pvDocuments.findFirst({ where: and(activeDocument, eq(pvDocuments.id, id)) });
export const documentsByIds = (ids: string[], context: DbExecutor = db) =>
  ids.length
    ? context
        .select()
        .from(pvDocuments)
        .where(and(activeDocument, inArray(pvDocuments.id, ids)))
    : Promise.resolve([]);
export const file = (id: string, context: DbExecutor = db) =>
  context.query.pvFiles.findFirst({ where: eq(pvFiles.id, id) });
export const files = (ids: string[], context: DbExecutor) =>
  ids.length
    ? context.select().from(pvFiles).where(inArray(pvFiles.id, ids)).for('update')
    : Promise.resolve([]);
export const insertFile = (value: typeof pvFiles.$inferInsert, context: DbExecutor) =>
  context.insert(pvFiles).values(value);
export const attachFiles = (ids: string[], documentId: string, context: DbExecutor) =>
  ids.length
    ? context.update(pvFiles).set({ documentId }).where(inArray(pvFiles.id, ids))
    : Promise.resolve();
export const command = (id: string, context: DbExecutor = db) =>
  context.query.pvCommands.findFirst({ where: eq(pvCommands.id, id) });
export const insertCommand = (value: typeof pvCommands.$inferInsert, context: DbExecutor) =>
  context.insert(pvCommands).values(value);
export const insertProof = (value: typeof pvProofs.$inferInsert, context: DbExecutor) =>
  context.insert(pvProofs).values(value);
export const proof = (token: string, context: DbExecutor = db) =>
  context.query.pvProofs.findFirst({ where: eq(pvProofs.token, token) });
export const saveAssignment = (value: typeof pvAssignments.$inferInsert, context: DbExecutor) =>
  context.insert(pvAssignments).values(value).onDuplicateKeyUpdate({ set: value });
export const insertDocument = (value: typeof pvDocuments.$inferInsert, context: DbExecutor) =>
  context.insert(pvDocuments).values(value);
export const updateDocument = (
  id: string,
  payload: (typeof pvDocuments.$inferInsert)['payload'],
  context: DbExecutor,
) =>
  context
    .update(pvDocuments)
    .set({ payload, version: payload.version })
    .where(eq(pvDocuments.id, id));
export async function nextSequence(
  companyId: string,
  kind: string,
  context: DbExecutor,
  annual?: { year: number; initial: number },
) {
  // Keep existing counters intact; period keys fit the existing varchar(12) column.
  const counterKind = annual ? `${kind}:${annual.year}` : kind;
  await context
    .insert(pvCounters)
    .values({ companyId, kind: counterKind, next: annual?.initial ?? 1 })
    .onDuplicateKeyUpdate({ set: { companyId: sql`${pvCounters.companyId}` } });
  const condition = and(eq(pvCounters.companyId, companyId), eq(pvCounters.kind, counterKind));
  const [counter] = await context.select().from(pvCounters).where(condition).for('update');
  if (!counter || counter.next > 9999)
    throw new Error('Nomor urut PV perusahaan telah mencapai 9999.');
  await context
    .update(pvCounters)
    .set({ next: counter.next + 1 })
    .where(condition);
  return counter.next;
}
export async function hasUserHistory(id: string, context: DbExecutor = db) {
  const [created, signed, uploaded, acted] = await Promise.all([
    context
      .select({ id: pvDocuments.id })
      .from(pvDocuments)
      .where(eq(pvDocuments.createdBy, id))
      .limit(1),
    context.select({ id: pvProofs.token }).from(pvProofs).where(eq(pvProofs.personId, id)).limit(1),
    context.select({ id: pvFiles.id }).from(pvFiles).where(eq(pvFiles.ownerId, id)).limit(1),
    context
      .select({ id: pvCommands.id })
      .from(pvCommands)
      .where(eq(pvCommands.actorId, id))
      .limit(1),
  ]);
  return !!(created.length || signed.length || uploaded.length || acted.length);
}
