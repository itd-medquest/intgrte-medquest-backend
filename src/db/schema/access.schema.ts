import { int, json, mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { currentTime, time } from './columns.js';
import { user } from './auth.schema.js';
import type { WorkspaceGrant } from '../../config/access.js';
export const userAccessPolicies = mysqlTable('user_access_policies', {
  userId: varchar('user_id', { length: 100 })
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  grants: json('grants').$type<WorkspaceGrant[]>().notNull(),
  version: int('version').notNull().default(1),
  updatedAt: time('updated_at').notNull().default(currentTime),
});
