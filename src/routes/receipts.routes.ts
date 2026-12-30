import { removeFailedReceipts } from '../controllers/failed-deletion.controller.js';
import { receiptDeletion } from '../validations/failed-deletion.validation.js';
import { Router } from 'express';
import * as receipts from '../controllers/receipts.controller.js';
import * as receiptSync from '../controllers/receipt-reconciliation.controller.js';
import {
  receiptSyncCheckInput,
  receiptSyncResolveInput,
} from '../validations/receipt-reconciliation.validation.js';
import { removeReceipt } from '../controllers/simulation-deletion.controller.js';
import {
  simulationDeleteInput,
  simulationInvoiceParams,
} from '../validations/simulation-deletion.validation.js';
import { requireMenu } from '../middlewares/authorize.js';
import { validate } from '../middlewares/validate.js';
import { companyScopeQuery } from '../validations/companies.validation.js';
import {
  receiptReferenceQuery,
  receiptFilters,
  receiptAccountQuery,
  receiptMappingInput,
  receiptPrepareInput,
  receiptIdParams,
  receiptDraftInput,
  receiptSubmitInput,
  receiptCheckInput,
  receiptReopenInput,
} from '../validations/receipts.validation.js';

export const receiptsRouter = Router();
receiptsRouter.post(
  '/failed/delete',
  requireMenu('recap.receipts'),
  validate({ body: receiptDeletion }),
  removeFailedReceipts,
);
receiptsRouter.get(
  '/accurate-sync/targets',
  requireMenu('recap.receipts'),
  validate({ query: receiptFilters }),
  receiptSync.targets,
);
receiptsRouter.post(
  '/:id/accurate-sync',
  requireMenu('recap.receipts'),
  validate({ params: receiptIdParams, body: receiptSyncCheckInput }),
  receiptSync.check,
);
receiptsRouter.post(
  '/:id/accurate-sync/resolve',
  requireMenu('recap.receipts'),
  validate({ params: receiptIdParams, body: receiptSyncResolveInput }),
  receiptSync.resolve,
);
receiptsRouter.post(
  '/simulations/:invoiceId/delete',
  requireMenu('recap.receipts'),
  validate({ params: simulationInvoiceParams, body: simulationDeleteInput }),
  removeReceipt,
);
receiptsRouter.get(
  '/reference',
  requireMenu('recap.receipts'),
  validate({ query: receiptReferenceQuery }),
  receipts.reference,
);
receiptsRouter.get(
  '/',
  requireMenu('recap.receipts'),
  validate({ query: receiptFilters }),
  receipts.overview,
);
receiptsRouter.get(
  '/configuration',
  requireMenu('recap.receipts', 'recap.settings', 'command.settings'),
  validate({ query: companyScopeQuery }),
  receipts.configuration,
);
receiptsRouter.get(
  '/accounts',
  requireMenu('recap.receipts', 'recap.settings', 'command.settings'),
  validate({ query: receiptAccountQuery }),
  receipts.accounts,
);
receiptsRouter.post(
  '/mappings',
  requireMenu('recap.settings', 'command.settings'),
  validate({ body: receiptMappingInput }),
  receipts.saveMapping,
);
receiptsRouter.post(
  '/drafts',
  requireMenu('recap.receipts'),
  validate({ body: receiptPrepareInput }),
  receipts.prepare,
);
receiptsRouter.get(
  '/:id',
  requireMenu('recap.receipts'),
  validate({ params: receiptIdParams }),
  receipts.detail,
);
receiptsRouter.post(
  '/:id/check',
  requireMenu('recap.receipts'),
  validate({ params: receiptIdParams, body: receiptCheckInput }),
  receipts.check,
);
receiptsRouter.post(
  '/:id/reopen',
  requireMenu('recap.receipts'),
  validate({ params: receiptIdParams, body: receiptReopenInput }),
  receipts.reopen,
);
receiptsRouter.post(
  '/:id/submit',
  requireMenu('recap.receipts'),
  validate({ params: receiptIdParams, body: receiptSubmitInput }),
  receipts.submit,
);
receiptsRouter.post(
  '/:id',
  requireMenu('recap.receipts'),
  validate({ params: receiptIdParams, body: receiptDraftInput }),
  receipts.saveDraft,
);
