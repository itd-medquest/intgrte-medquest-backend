import { json, mysqlTable, varchar, int } from 'drizzle-orm/mysql-core';
import { session } from './auth.schema.js';
import { time } from './columns.js';

export const approvalPush = mysqlTable('approval_push', {
  id: varchar('id', { length: 64 }).primaryKey(),
  sessionId: varchar('session_id', { length: 100 })
    .notNull()
    .references(() => session.id, { onDelete: 'cascade' }),
  subscription: json('subscription')
    .$type<{ endpoint: string; keys: { auth: string; p256dh: string } }>()
    .notNull(),
  delivered: json('delivered').$type<string[]>().notNull(),
  revision: int('revision').notNull().default(0),
  retryAt: time('retry_at'),
});
