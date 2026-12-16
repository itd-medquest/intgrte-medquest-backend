import type { RequestHandler } from 'express';
import * as service from '../services/profile.service.js';
import { validated } from '../middlewares/validate.js';
import { updateProfileInput } from '../validations/profile.validation.js';

export const get: RequestHandler = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await service.profile(req.actor.id));
};
export const update: RequestHandler = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await service.updateProfile(req.actor.id, validated(res, updateProfileInput)));
};
