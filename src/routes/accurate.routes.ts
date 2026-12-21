import { Router } from 'express';
import * as controller from '../controllers/accurate.controller.js';
import { requireMenu } from '../middlewares/authorize.js';
import { validate } from '../middlewares/validate.js';
import { companyScopeQuery } from '../validations/companies.validation.js';
import {
  destinationInput,
  destinationParams,
  mappingInput,
  mappingParams,
  masterQuery,
  customerPrepareQuery,
  customerCreateInput,
} from '../validations/accurate.validation.js';
export const accurateRouter = Router();
accurateRouter.get(
  '/status',
  requireMenu(
    'recap.dashboard',
    'recap.imports',
    'recap.receipts',
    'recap.settings',
    'command.settings',
  ),
  validate({ query: companyScopeQuery }),
  controller.status,
);
accurateRouter.get(
  '/masters',
  requireMenu('recap.imports', 'recap.receipts', 'recap.settings', 'command.settings'),
  validate({ query: masterQuery }),
  controller.masters,
);
accurateRouter.get('/delivered-invoices', requireMenu('recap.imports'), controller.delivered);
accurateRouter.get(
  '/imports/:batchId/rows/:rowId/customer/prepare',
  requireMenu('recap.imports'),
  validate({ params: mappingParams, query: customerPrepareQuery }),
  controller.prepareCustomer,
);
accurateRouter.post(
  '/imports/:batchId/rows/:rowId/customer',
  requireMenu('recap.imports'),
  validate({ params: mappingParams, body: customerCreateInput }),
  controller.createCustomer,
);
accurateRouter.post(
  '/destinations/:branchId',
  requireMenu('recap.settings', 'command.settings'),
  validate({ params: destinationParams, body: destinationInput }),
  controller.destination,
);
accurateRouter.post(
  '/imports/:batchId/rows/:rowId/mapping',
  requireMenu('recap.imports'),
  validate({ params: mappingParams, body: mappingInput }),
  controller.mapping,
);
