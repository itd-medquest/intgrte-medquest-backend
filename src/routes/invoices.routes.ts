import { Router } from 'express';
import * as invoices from '../controllers/invoices.controller.js';
import { requireMenu } from '../middlewares/authorize.js';
import { validate } from '../middlewares/validate.js';
import { invoiceListSchema } from '../validations/invoices.validation.js';
import { idParamsSchema } from '../validations/params.validation.js';

export const invoicesRouter = Router();
invoicesRouter.use(requireMenu('recap.imports'));
invoicesRouter.get('/', validate({ query: invoiceListSchema }), invoices.list);
invoicesRouter.get('/:id', validate({ params: idParamsSchema }), invoices.detail);
invoicesRouter.post('/:id/sync', validate({ params: idParamsSchema }), invoices.sync);
invoicesRouter.post(
  '/:id/resolve-mapping',
  validate({ params: idParamsSchema }),
  invoices.resolve,
);
