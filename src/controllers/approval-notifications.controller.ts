import type { RequestHandler } from 'express';
import { validated } from '../middlewares/validate.js';
import { pushInput } from '../validations/approval-notifications.validation.js';
import * as alerts from '../services/approval-notifications.service.js';

export const pending: RequestHandler = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await alerts.pending(req.actor.id));
};
export const subscribe: RequestHandler = async (req, res) => {
  await alerts.subscribe(req.actor.id, req.authSessionId, validated(res, pushInput).subscription);
  res.json({ ok: true });
};
export const unsubscribe: RequestHandler = async (req, res) => {
  await alerts.unsubscribe(req.authSessionId);
  res.json({ ok: true });
};
