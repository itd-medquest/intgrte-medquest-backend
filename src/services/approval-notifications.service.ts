import { createHash } from 'node:crypto';
import * as webpush from 'web-push';
import { config } from '../config/env.js';
import * as repo from '../repositories/approval-notifications.repository.js';
import { environment, hasPVMenu, personFor } from './payment-voucher-access.service.js';
import { roleNames } from '../types/pv-workflow.types.js';
import {
  canApproveVoucher,
  isApprovalAssignedTo,
  voucherApprovalRole,
} from '../utils/pv-workflow.js';
import { HttpError } from '../utils/http-error.js';

const vapid =
  config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY && config.VAPID_SUBJECT
    ? {
        publicKey: config.VAPID_PUBLIC_KEY,
        privateKey: config.VAPID_PRIVATE_KEY,
        subject: config.VAPID_SUBJECT,
      }
    : undefined;

async function inbox() {
  const [env, docs] = await Promise.all([environment(), repo.pendingDocuments()]);
  return (actorId: string) => {
    const actor = env.accounts.find((a) => a.id === actorId);
    if (!actor || !hasPVMenu(actor, 'pvApprovals')) return [];
    return docs.flatMap(({ payload: doc }) =>
      doc.approvals.flatMap((step) => {
        if (step.status !== 'pending' || !isApprovalAssignedTo(step, actorId)) return [];
        if (
          'requesterId' in doc
            ? step.role !== voucherApprovalRole(doc)
            : doc.status !== 'approval' || !['director', 'services'].includes(step.role)
        )
          return [];
        try {
          const person = personFor(
            env,
            actorId,
            step.role,
            doc.companyId,
            'department' in doc ? doc.department : undefined,
          );
          if ('requesterId' in doc && !canApproveVoucher(doc, person)) return [];
        } catch (error) {
          if (error instanceof HttpError) return [];
          throw error;
        }
        return [
          {
            id: doc.id + ':' + doc.version + ':' + step.role,
            number: doc.number,
            role: roleNames[step.role],
          },
        ];
      }),
    );
  };
}
export async function pending(actorId: string) {
  return { items: (await inbox())(actorId), publicKey: vapid?.publicKey ?? null };
}
export const unsubscribe = repo.unsubscribe;
export async function subscribe(
  actorId: string,
  sessionId: string,
  subscription: repo.Device['subscription'],
) {
  if (!vapid) throw new HttpError(503, 'Web Push belum dikonfigurasi.');
  const id = createHash('sha256').update(subscription.endpoint).digest('hex');
  const delivered = (await inbox())(actorId)
    .map((item) => item.id)
    .sort();
  try {
    await repo.register({ id, sessionId, subscription, delivered });
  } catch {
    // Do not pass subscription keys or endpoints from SQL errors to the HTTP logger.
    throw new HttpError(503, 'Langganan notifikasi belum dapat disimpan.');
  }
}

export async function dispatchApprovalPush(send = webpush.sendNotification) {
  if (!vapid) return;
  const devices = await repo.devices();
  if (!devices.length) return;
  const tasks = await inbox();
  for (const { device, actorId } of devices) {
    const ids = tasks(actorId)
      .map((item) => item.id)
      .sort();
    if (JSON.stringify(ids) === JSON.stringify(device.delivered)) continue;
    const count = ids.filter((id) => !device.delivered.includes(id)).length;
    if (!count) {
      await repo.update(device, ids, null);
      continue;
    }
    // Lease before sending so parallel API instances cannot both notify the same browser.
    if (!(await repo.update(device, device.delivered, new Date(Date.now() + 60000)))) continue;
    const claimed = { ...device, revision: device.revision + 1 };
    try {
      await send(device.subscription, JSON.stringify({ count }), {
        vapidDetails: vapid,
        TTL: 300,
        timeout: 8000,
      });
    } catch (error) {
      if (error instanceof webpush.WebPushError && [404, 410].includes(error.statusCode))
        await repo.forget(claimed);
      continue;
    }
    await repo.update(claimed, ids, null);
  }
}
export function startApprovalPush() {
  if (!vapid) return;
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (!running)
      running = dispatchApprovalPush()
        .catch(() => console.warn('Approval notifications unavailable'))
        .finally(() => {
          running = undefined;
        });
  }, 10000);
  return async () => {
    clearInterval(timer);
    await running;
  };
}
