import { int, json, mysqlTable, varchar, uniqueIndex, index } from 'drizzle-orm/mysql-core';
import { currentTime, time } from './columns.js';
import { branches } from './branches.schema.js';
import type { Assignment, Voucher, PVList } from '../../types/pv-workflow.types.js';

export const pvDocuments = mysqlTable(
  'pv_documents',
  {
    id: varchar('id', { length: 100 }).primaryKey(),
    kind: varchar('kind', { length: 12 }).$type<'voucher' | 'list'>().notNull(),
    companyId: varchar('company_id', { length: 100 })
      .notNull()
      .references(() => branches.id),
    version: int('version').notNull(),
    payload: json('payload').$type<Voucher | PVList>().notNull(),
    createdBy: varchar('created_by', { length: 100 }).notNull(),
    createdAt: time('created_at').notNull().default(currentTime),
  },
  (table) => [index('pv_documents_company').on(table.companyId)],
);

export const pvAssignments = mysqlTable('pv_assignments', {
  userId: varchar('user_id', { length: 100 }).primaryKey(),
  menus: json('menus').$type<Assignment['menus']>().notNull(),
  scopes: json('scopes').$type<Assignment['scopes']>().notNull(),
  version: int('version').notNull().default(1),
});
export const pvCounters = mysqlTable(
  'pv_counters',
  {
    companyId: varchar('company_id', { length: 100 })
      .notNull()
      .references(() => branches.id),
    kind: varchar('kind', { length: 12 }).notNull(),
    next: int('next').notNull().default(1),
  },
  (table) => [uniqueIndex('pv_counter_company_kind').on(table.companyId, table.kind)],
);

export const pvFiles = mysqlTable('pv_files', {
  id: varchar('id', { length: 100 }).primaryKey(),
  companyId: varchar('company_id', { length: 100 })
    .notNull()
    .references(() => branches.id),
  ownerId: varchar('owner_id', { length: 100 }).notNull(),
  documentId: varchar('document_id', { length: 100 }).references(() => pvDocuments.id),
  purpose: varchar('purpose', { length: 12 })
    .$type<'invoice' | 'attachment' | 'payment'>()
    .notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  mime: varchar('mime', { length: 100 }).notNull(),
  size: int('size').notNull(),
  digest: varchar('digest', { length: 64 }).notNull(),
  createdAt: time('created_at').notNull().default(currentTime),
});
export const pvCommands = mysqlTable('pv_commands', {
  id: varchar('id', { length: 100 }).primaryKey(),
  actorId: varchar('actor_id', { length: 100 }).notNull(),
  fingerprint: varchar('fingerprint', { length: 64 }).notNull(),
  result: json('result').$type<{ id: string }>().notNull(),
});
export const pvProofs = mysqlTable('pv_proofs', {
  token: varchar('token', { length: 100 }).primaryKey(),
  documentId: varchar('document_id', { length: 100 })
    .notNull()
    .references(() => pvDocuments.id),
  version: int('version').notNull(),
  role: varchar('role', { length: 20 }).notNull(),
  personId: varchar('person_id', { length: 100 }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  documentNumber: varchar('document_number', { length: 255 }).notNull(),
  approvedAt: varchar('approved_at', { length: 40 }).notNull(),
  digest: varchar('digest', { length: 64 }).notNull(),
});
