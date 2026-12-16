import { int, mysqlTable, text, varchar } from 'drizzle-orm/mysql-core';
import { user } from './auth.schema.js';
import { currentTime, time } from './columns.js';

export const userProfiles = mysqlTable('user_profiles', {
  userId: varchar('user_id', { length: 100 })
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  employeeCode: varchar('employee_code', { length: 40 }),
  image: text('image'),
  version: int('version').notNull().default(1),
  updatedAt: time('updated_at').notNull().default(currentTime),
});
