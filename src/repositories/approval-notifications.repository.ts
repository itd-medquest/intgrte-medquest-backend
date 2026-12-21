import { and, eq, gt, isNull, lt, or, sql, desc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { approvalPush as push, session, pvDocuments } from '../db/schema/index.js';

export const pendingDocuments = () =>
  db
    .select({ payload: pvDocuments.payload })
    .from(pvDocuments)
    .where(
      sql`JSON_UNQUOTE(JSON_EXTRACT(${pvDocuments.payload}, '$.status')) COLLATE utf8mb4_0900_bin IN ('head','director','checker','approval')`,
    )
    .orderBy(desc(pvDocuments.createdAt));

export type Device = typeof push.$inferSelect;
export const register = (value: typeof push.$inferInsert) =>
  db
    .insert(push)
    .values(value)
    .onDuplicateKeyUpdate({ set: { ...value, retryAt: null, revision: sql`${push.revision}+1` } });
export const unsubscribe = (sessionId: string) =>
  db.delete(push).where(eq(push.sessionId, sessionId));
export const devices = () =>
  db
    .select({ device: push, actorId: session.userId })
    .from(push)
    .innerJoin(session, eq(push.sessionId, session.id))
    .where(
      and(
        gt(session.expiresAt, new Date()),
        or(isNull(push.retryAt), lt(push.retryAt, new Date())),
      ),
    );

const current = (device: Device) =>
  and(
    eq(push.id, device.id),
    eq(push.sessionId, device.sessionId),
    eq(push.revision, device.revision),
  );
export const forget = (device: Device) => db.delete(push).where(current(device));
export async function update(device: Device, delivered: string[], retryAt: Date | null) {
  const [result] = await db
    .update(push)
    .set({ delivered, retryAt, revision: device.revision + 1 })
    .where(current(device));
  return result.affectedRows === 1;
}
