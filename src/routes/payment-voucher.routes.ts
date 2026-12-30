import { approvalTitleInput } from '../validations/pv-workflow.validation.js';
import {
  purchaseSaveInput,
  purchaseRetryInput,
  purchaseMasterQuery,
} from '../validations/pv-purchase.validation.js';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import * as pv from '../controllers/payment-voucher.controller.js';
import { uploadVendorInvoice } from '../middlewares/payment-voucher-upload.js';
import { admin, requireMenu } from '../middlewares/authorize.js';
import { validate } from '../middlewares/validate.js';
import { pvSourceBody, readVendorInvoiceBody } from '../validations/payment-voucher.validation.js';
import {
  deleteDraftInput,
  savePVInput,
  decisionPVInput,
  savePVListInput,
  completePVInput,
  pvAssignmentInput,
  pvParams,
} from '../validations/pv-workflow.validation.js';
import * as alerts from '../controllers/approval-notifications.controller.js';
import { pushInput } from '../validations/approval-notifications.validation.js';
export const paymentVoucherRouter = Router();
paymentVoucherRouter.get('/notifications', requireMenu('recap.pvApprovals'), alerts.pending);
paymentVoucherRouter.post(
  '/notifications/push',
  requireMenu('recap.pvApprovals'),
  validate({ body: pushInput }),
  alerts.subscribe,
);
paymentVoucherRouter.post(
  '/notifications/push/delete',
  requireMenu('recap.pvApprovals'),
  alerts.unsubscribe,
);
paymentVoucherRouter.get(
  '/purchase-masters',
  requireMenu('recap.pvApprovals'),
  validate({ query: purchaseMasterQuery }),
  pv.purchaseMasters,
);
paymentVoucherRouter.post(
  '/vouchers/:id/purchase',
  requireMenu('recap.pvApprovals'),
  validate({ params: pvParams, body: purchaseSaveInput }),
  pv.savePurchase,
);
paymentVoucherRouter.post(
  '/vouchers/:id/purchase/retry',
  requireMenu('recap.pvApprovals'),
  validate({ params: pvParams, body: purchaseRetryInput }),
  pv.retryPurchase,
);
paymentVoucherRouter.get(
  '/state',
  requireMenu('recap.pvRequests', 'recap.pvLists', 'recap.pvPayments', 'recap.pvApprovals'),
  pv.snapshot,
);
paymentVoucherRouter.get('/assignments/:id', admin, validate({ params: pvParams }), pv.assignments);
paymentVoucherRouter.post(
  '/assignments/:id',
  admin,
  validate({ params: pvParams, body: pvAssignmentInput }),
  pv.saveAssignment,
);
const readLimit = rateLimit({
  windowMs: 60000,
  limit: 12,
  keyGenerator: (req) => req.actor.id,
  message: { error: 'Terlalu banyak pembacaan dokumen. Coba kembali satu menit lagi.' },
});
paymentVoucherRouter.post(
  '/read-invoice',
  requireMenu('recap.pvRequests'),
  readLimit,
  uploadVendorInvoice,
  validate({ body: pvSourceBody }),
  pv.readInvoice,
);
paymentVoucherRouter.post(
  '/attachments',
  requireMenu('recap.pvRequests'),
  readLimit,
  uploadVendorInvoice,
  validate({ body: readVendorInvoiceBody }),
  pv.uploadAttachment,
);
paymentVoucherRouter.post(
  '/payment-proof',
  requireMenu('recap.pvPayments'),
  uploadVendorInvoice,
  validate({ body: readVendorInvoiceBody }),
  pv.uploadProof,
);
paymentVoucherRouter.get(
  '/files/:id',
  requireMenu('recap.pvRequests', 'recap.pvLists', 'recap.pvPayments', 'recap.pvApprovals'),
  validate({ params: pvParams }),
  pv.download,
);
paymentVoucherRouter.post(
  '/vouchers',
  requireMenu('recap.pvRequests'),
  validate({ body: savePVInput }),
  pv.create,
);
paymentVoucherRouter.post(
  '/vouchers/:id',
  requireMenu('recap.pvRequests'),
  validate({ params: pvParams, body: savePVInput }),
  pv.update,
);
paymentVoucherRouter.post(
  '/vouchers/:id/delete',
  requireMenu('recap.pvRequests'),
  validate({ params: pvParams, body: deleteDraftInput }),
  pv.deleteDraft,
);
paymentVoucherRouter.post(
  '/vouchers/:id/decision',
  requireMenu('recap.pvApprovals'),
  validate({ params: pvParams, body: decisionPVInput }),
  pv.decideVoucher,
);
paymentVoucherRouter.post(
  '/lists',
  requireMenu('recap.pvLists'),
  validate({ body: savePVListInput }),
  pv.createList,
);
paymentVoucherRouter.post(
  '/lists/:id/decision',
  requireMenu('recap.pvApprovals'),
  validate({ params: pvParams, body: decisionPVInput }),
  pv.decideList,
);
paymentVoucherRouter.post(
  '/lists/:id/complete',
  requireMenu('recap.pvPayments'),
  validate({ params: pvParams, body: completePVInput }),
  pv.complete,
);

paymentVoucherRouter.post(
  '/vouchers/:id/approval-title',
  requireMenu('recap.pvRequests', 'recap.pvApprovals'),
  validate({ params: pvParams, body: approvalTitleInput }),
  pv.updateVoucherTitle,
);
paymentVoucherRouter.post(
  '/lists/:id/approval-title',
  requireMenu('recap.pvApprovals'),
  validate({ params: pvParams, body: approvalTitleInput }),
  pv.updateListTitle,
);
