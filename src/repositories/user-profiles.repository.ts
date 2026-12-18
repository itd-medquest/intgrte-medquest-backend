import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { userProfiles } from '../db/schema/index.js';
import type { DbExecutor } from './unit-of-work.repository.js';

export const findByUser = (userId: string, context: DbExecutor = db) =>
  context.query.userProfiles.findFirst({ where: eq(userProfiles.userId, userId) });
export const save = (value: typeof userProfiles.$inferInsert, context: DbExecutor) =>
  context.insert(userProfiles).values(value).onDuplicateKeyUpdate({ set: value });
