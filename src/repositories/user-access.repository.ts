import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { userAccessPolicies } from '../db/schema/index.js';
import type { DbExecutor } from './unit-of-work.repository.js';
export const find = (userId: string, context: DbExecutor = db) =>
  context.query.userAccessPolicies.findFirst({ where: eq(userAccessPolicies.userId, userId) });
export const list = (context: DbExecutor = db) => context.select().from(userAccessPolicies);
export const lock = (userId: string, context: DbExecutor) =>
  context
    .select()
    .from(userAccessPolicies)
    .where(eq(userAccessPolicies.userId, userId))
    .for('update');
export function save(data: typeof userAccessPolicies.$inferInsert, context: DbExecutor) {
  return context
    .insert(userAccessPolicies)
    .values(data)
    .onDuplicateKeyUpdate({ set: { ...data, updatedAt: new Date() } });
}
