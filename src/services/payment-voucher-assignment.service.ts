import { randomUUID } from 'node:crypto';
import * as repo from '../repositories/payment-vouchers.repository.js';
import { create as audit } from '../repositories/audit-logs.repository.js';
import type { DbExecutor } from '../repositories/unit-of-work.repository.js';
import { roleNames, type BusinessRole, type TrackingEvent } from '../types/pv-workflow.types.js';
import {
  actorFrom,
  approvalCandidates,
  type PVEnvironment,
} from './payment-voucher-access.service.js';
import { HttpError } from '../utils/http-error.js';

const approverRoles: BusinessRole[] = ['checker', 'head', 'director', 'services'];

/** Called only inside the assignment transaction, while the PV workflow lock is held. */
export async function synchronizePendingApprovals(
  env: PVEnvironment,
  actorId: string,
  companyIds: string[],
  sourceUserId: string,
  tx: DbExecutor,
) {
  const actor = actorFrom(env, actorId);
  if (actor.role !== 'super_admin')
    throw new HttpError(403, 'Hanya Super Admin yang dapat memindahkan penugasan.');
  const records = await repo.documents(tx);
  for (const record of records) {
    const document = record.payload;
    if (!companyIds.includes(document.companyId)) continue;
    const voucher = 'requesterId' in document;
    if (
      voucher
        ? !['checker', 'head', 'director'].includes(document.status)
        : document.status !== 'approval'
    )
      continue;
    const changes: {
      role: BusinessRole;
      fromId: string;
      fromName: string;
      toId: string;
      toName: string;
      fromEligible: string[];
      toEligible: string[];
    }[] = [];
    const approvals = document.approvals.map((step) => {
      if (step.status !== 'pending' || !approverRoles.includes(step.role)) return step;
      const candidates = approvalCandidates(
        env,
        document.companyId,
        step.role,
        'department' in document ? document.department : 'Operasional',
      );
      if (!candidates.length) return step;
      const previous = step.eligibleApprovers ?? [{ personId: step.personId, name: step.name }];
      const fromEligible = previous.map((person) => person.personId).sort();
      const toEligible = candidates.map((person) => person.id).sort();
      if (JSON.stringify(fromEligible) === JSON.stringify(toEligible)) return step;
      const person = candidates.find((person) => person.id === step.personId) ?? candidates[0];
      changes.push({
        role: step.role,
        fromId: step.personId,
        fromName: previous.map((person) => person.name).join(' / '),
        toId: person.id,
        toName: candidates.map((person) => person.name).join(' / '),
        fromEligible,
        toEligible,
      });
      return {
        role: step.role,
        jobTitle: step.jobTitle,
        personId: person.id,
        name: person.name,
        status: 'pending' as const,
        eligibleApprovers: candidates.map((person) => ({ personId: person.id, name: person.name })),
      };
    });
    if (!changes.length) continue;
    const at = new Date().toISOString();
    const events: TrackingEvent[] = changes.map((change) => ({
      id: randomUUID(),
      actor: actor.name,
      actorRole: 'super_admin',
      role: change.role,
      action: `PIC ${roleNames[change.role]} diperbarui`,
      at,
      version: document.version,
      note: `${change.fromName} → ${change.toName}. Mengikuti penugasan terbaru di User Management.`,
    }));
    await repo.updateDocument(
      document.id,
      { ...document, approvals, history: [...document.history, ...events] },
      tx,
    );
    await audit(
      {
        id: randomUUID(),
        actorId,
        action: 'payment-voucher.approval.reassigned',
        entityId: document.id,
        details: { sourceUserId, version: document.version, changes },
      },
      tx,
    );
  }
}
