import { Router } from 'express';
import * as profile from '../controllers/profile.controller.js';
import { updateProfileInput } from '../validations/profile.validation.js';
import * as dashboard from '../controllers/dashboard.controller.js';
import * as settings from '../controllers/settings.controller.js';
import * as system from '../controllers/system.controller.js';
import { admin, requireMenu } from '../middlewares/authorize.js';
import { validate } from '../middlewares/validate.js';
import { invoiceFiltersSchema } from '../validations/invoices.validation.js';
import { idParamsSchema } from '../validations/params.validation.js';
import { branchMappingSchema } from '../validations/settings.validation.js';
import { importsRouter } from './imports.routes.js';
import { invoicesRouter } from './invoices.routes.js';
import { settingsRouter } from './settings.routes.js';
import { usersRouter } from './users.routes.js';
import { accurateRouter } from './accurate.routes.js';
import { receiptsRouter } from './receipts.routes.js';
import { paymentVoucherRouter } from './payment-voucher.routes.js';
import { auditPageQuerySchema } from '../validations/audit.validation.js';
import * as companies from '../controllers/companies.controller.js';
import {
  companyCreateSchema,
  companyDeleteSchema,
  companyParamsSchema,
  companyRenameSchema,
} from '../validations/companies.validation.js';

export const apiRouter = Router();
apiRouter.get('/me', system.me);
apiRouter.get('/profile', profile.get);
apiRouter.post('/profile', validate({body:updateProfileInput}), profile.update);
apiRouter.get(
  '/branches',
  requireMenu(
    'recap.dashboard',
    'recap.imports',
    'recap.receipts',
    'recap.settings',
    'command.settings',
  ),
  settings.listBranches,
);
apiRouter.get('/companies', requireMenu('recap.settings', 'command.settings'), companies.list);
apiRouter.post(
  '/companies',
  requireMenu('recap.settings', 'command.settings'),
  validate({ body: companyCreateSchema }),
  companies.create,
);
apiRouter.post(
  '/companies/:id',
  requireMenu('recap.settings', 'command.settings'),
  validate({ params: companyParamsSchema, body: companyRenameSchema }),
  companies.rename,
);
apiRouter.post(
  '/companies/:id/delete',
  requireMenu('recap.settings', 'command.settings'),
  validate({ params: companyParamsSchema, body: companyDeleteSchema }),
  companies.remove,
);
apiRouter.post(
  '/branches/:id',
  requireMenu('recap.settings', 'command.settings'),
  validate({ params: idParamsSchema, body: branchMappingSchema }),
  settings.updateBranch,
);
apiRouter.get(
  '/dashboard/payment-vouchers',
  requireMenu('recap.dashboard'),
  requireMenu('recap.pvRequests', 'recap.pvLists', 'recap.pvPayments'),
  dashboard.paymentVouchers,
);
apiRouter.get(
  '/dashboard',
  requireMenu('recap.dashboard'),
  validate({ query: invoiceFiltersSchema }),
  dashboard.overview,
);
apiRouter.post('/integrations/fetch', requireMenu('recap.imports'), system.fetch);
apiRouter.get('/audit', requireMenu('recap.audit', 'command.audit'), system.audit);
apiRouter.get(
  '/audit/overview',
  requireMenu('recap.audit', 'command.audit'),
  validate({ query: auditPageQuerySchema }),
  system.auditOverview,
);
apiRouter.get('/jobs', requireMenu('recap.imports'), system.jobs);
apiRouter.use('/invoices', invoicesRouter);
apiRouter.use('/imports', requireMenu('recap.imports'), importsRouter);
apiRouter.use('/users', admin, usersRouter);
apiRouter.use('/settings', requireMenu('recap.settings', 'command.settings'), settingsRouter);
apiRouter.use('/accurate', accurateRouter);
apiRouter.use('/receipts', receiptsRouter);
apiRouter.use('/payment-vouchers', paymentVoucherRouter);
