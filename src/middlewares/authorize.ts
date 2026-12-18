import type { RequestHandler } from 'express';
import { HttpError } from '../utils/http-error.js';
import { hasMenu, type MenuPermission } from '../config/access.js';

export const permit =
  (...allowed: string[]): RequestHandler =>
  (req, _res, next) =>
    allowed.includes(req.actor.role)
      ? next()
      : next(new HttpError(403, 'Role Anda tidak memiliki izin untuk tindakan ini.'));
export const admin = permit('super_admin');
export const requireMenu =
  (...permissions: MenuPermission[]): RequestHandler =>
  (req, _res, next) =>
    permissions.some((permission) => hasMenu(req.actor, permission))
      ? next()
      : next(new HttpError(403, 'Anda tidak memiliki akses ke menu ini. Hubungi Super Admin.'));
export const operate = requireMenu('recap.imports', 'recap.receipts');
