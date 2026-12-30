import { removeFailedInvoices } from '../controllers/failed-deletion.controller.js';
import { invoiceDeletion } from '../validations/failed-deletion.validation.js';
import { Router } from 'express';
import * as imports from '../controllers/imports.controller.js';
import * as invoiceSync from '../controllers/invoice-reconciliation.controller.js';
import * as simulationDeletion from '../controllers/simulation-deletion.controller.js';
import { importSimulationDeleteInput } from '../validations/simulation-deletion.validation.js';
import {
  invoiceSyncCheckInput,
  invoiceSyncResolveInput,
} from '../validations/invoice-reconciliation.validation.js';
import { overview } from '../controllers/import-overview.controller.js';
import { importOverviewQuerySchema } from '../validations/import-overview.validation.js';
import { reserveImportSlot, uploadInvoiceFiles } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import {
  addItemBodySchema,
  correctItemBodySchema,
  redemptionBodySchema,
  listQuerySchema,
  packageReviewBodySchema,
  previewQuerySchema,
  removeBodySchema,
  removeFileBodySchema,
  removeItemBodySchema,
  reparseBodySchema,
  reviewBodySchema,
  reviewedBodySchema,
  submitBodySchema,
  templateQuerySchema,
  uploadBodySchema,
} from '../validations/imports.validation.js';
import {
  fileParamsSchema,
  idParamsSchema,
  itemParamsSchema,
  rowParamsSchema,
} from '../validations/params.validation.js';

export const importsRouter = Router();
importsRouter.post(
  '/failed/delete',
  validate({ body: invoiceDeletion }),
  removeFailedInvoices,
);
importsRouter.get('/template', validate({ query: templateQuerySchema }), imports.template);
importsRouter.get('/overview', validate({ query: importOverviewQuerySchema }), overview);
importsRouter.get('/', validate({ query: listQuerySchema }), imports.list);
importsRouter.post('/', uploadInvoiceFiles, validate({ body: uploadBodySchema }), imports.create);
importsRouter.get('/:id', validate({ params: idParamsSchema }), imports.detail);
importsRouter.post(
  '/:id/rows/:rowId/simulation/delete',
  validate({ params: rowParamsSchema, body: importSimulationDeleteInput }),
  simulationDeletion.removeInvoice,
);
importsRouter.post(
  '/:id/rows/:rowId/accurate-sync',
  validate({ params: rowParamsSchema, body: invoiceSyncCheckInput }),
  invoiceSync.check,
);
importsRouter.post(
  '/:id/rows/:rowId/accurate-sync/resolve',
  validate({ params: rowParamsSchema, body: invoiceSyncResolveInput }),
  invoiceSync.resolve,
);
importsRouter.post(
  '/:id/files/:fileId/reparse',
  validate({ params: fileParamsSchema, body: reparseBodySchema }),
  reserveImportSlot,
  imports.reparse,
);
importsRouter.post(
  '/:id/rows/:rowId',
  validate({ params: rowParamsSchema, body: reviewBodySchema }),
  imports.review,
);
importsRouter.post(
  '/:id/submit',
  validate({ params: idParamsSchema, body: submitBodySchema }),
  imports.submit,
);
importsRouter.get('/:id/files/:fileId', validate({ params: fileParamsSchema }), imports.download);
importsRouter.get(
  '/:id/files/:fileId/preview',
  validate({ params: fileParamsSchema, query: previewQuerySchema }),
  imports.preview,
);
importsRouter.post(
  '/:id/delete',
  validate({ params: idParamsSchema, body: removeBodySchema }),
  imports.remove,
);
importsRouter.post(
  '/:id/rows/:rowId/package',
  validate({ params: rowParamsSchema, body: packageReviewBodySchema }),
  imports.packageReview,
);
importsRouter.post(
  '/:id/rows/:rowId/reviewed',
  validate({ params: rowParamsSchema, body: reviewedBodySchema }),
  imports.reviewed,
);
importsRouter.post(
  '/:id/files/:fileId/delete',
  validate({ params: fileParamsSchema, body: removeFileBodySchema }),
  imports.removeFile,
);
importsRouter.post(
  '/:id/rows/:rowId/redemptions',
  validate({ params: rowParamsSchema, body: redemptionBodySchema }),
  imports.redemptions,
);
importsRouter.post(
  '/:id/rows/:rowId/items',
  validate({ params: rowParamsSchema, body: addItemBodySchema }),
  imports.addItem,
);
importsRouter.post(
  '/:id/rows/:rowId/items/:itemId/delete',
  validate({ params: itemParamsSchema, body: removeItemBodySchema }),
  imports.removeItem,
);
importsRouter.post(
  '/:id/rows/:rowId/items/:itemId',
  validate({ params: itemParamsSchema, body: correctItemBodySchema }),
  imports.correctItem,
);
