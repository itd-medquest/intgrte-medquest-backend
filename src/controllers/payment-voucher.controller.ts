import type { RequestHandler } from 'express';
import { approvalTitleInput } from '../validations/pv-workflow.validation.js';
import * as pv from '../services/payment-voucher.service.js';
import * as purchase from '../services/pv-purchase.service.js';
import {
  purchaseSaveInput,
  purchaseRetryInput,
  purchaseMasterQuery,
} from '../validations/pv-purchase.validation.js';
import * as files from '../services/payment-voucher-files.service.js';
import { validated } from '../middlewares/validate.js';
import { completeVendorRead } from '../middlewares/payment-voucher-upload.js';
import {
  deleteDraftInput,
  savePVInput,
  decisionPVInput,
  savePVListInput,
  completePVInput,
  pvAssignmentInput,
  pvParams,
  proofParams,
  proofQuery,
} from '../validations/pv-workflow.validation.js';
import { pvSourceBody, readVendorInvoiceBody } from '../validations/payment-voucher.validation.js';
const id = (res: Parameters<RequestHandler>[1]) => validated(res, pvParams, 'params').id;
export const purchaseMasters: RequestHandler = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(
    await purchase.searchPurchaseMasters(
      req.actor.id,
      validated(res, purchaseMasterQuery, 'query'),
    ),
  );
};
export const savePurchase: RequestHandler = async (req, res) => {
  res.json(
    await purchase.savePurchaseReview(req.actor.id, id(res), validated(res, purchaseSaveInput)),
  );
};
export const retryPurchase: RequestHandler = async (req, res) => {
  res.json(await purchase.retryPurchase(req.actor.id, id(res), validated(res, purchaseRetryInput)));
};
export const snapshot: RequestHandler = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await pv.snapshot(req.actor.id));
};
export const deleteDraft: RequestHandler = async (req, res) => {
  res.json(await pv.deleteDraft(req.actor.id, id(res), validated(res, deleteDraftInput)));
};
export const create: RequestHandler = async (req, res) => {
  res.status(201).json(await pv.savePV(req.actor.id, validated(res, savePVInput)));
};
export const update: RequestHandler = async (req, res) => {
  res.json(await pv.savePV(req.actor.id, validated(res, savePVInput), id(res)));
};
export const decideVoucher: RequestHandler = async (req, res) => {
  res.json(await pv.decidePV(req.actor.id, id(res), validated(res, decisionPVInput), 'voucher'));
};
export const decideList: RequestHandler = async (req, res) => {
  res.json(await pv.decidePV(req.actor.id, id(res), validated(res, decisionPVInput), 'list'));
};
export const createList: RequestHandler = async (req, res) => {
  res.status(201).json(await pv.saveList(req.actor.id, validated(res, savePVListInput)));
};
export const complete: RequestHandler = async (req, res) => {
  res.json(await pv.completePayment(req.actor.id, id(res), validated(res, completePVInput)));
};
export const assignments: RequestHandler = async (req, res) => {
  res.json(await pv.assignmentContext(req.actor.id, id(res)));
};
export const saveAssignment: RequestHandler = async (req, res) => {
  res.json(await pv.saveAssignments(req.actor.id, id(res), validated(res, pvAssignmentInput)));
};
export const verify: RequestHandler = async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(
    await pv.verifyProof(
      validated(res, proofParams, 'params').token,
      validated(res, proofQuery, 'query').pv,
    ),
  );
};
export const readInvoice: RequestHandler = async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(
      await files.storePVFile(
        req.actor.id,
        validated(res, pvSourceBody).companyId,
        req.file,
        'invoice',
        validated(res, pvSourceBody).manual === 'true',
      ),
    );
  } finally {
    completeVendorRead(res);
  }
};
export const uploadAttachment: RequestHandler = async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(
      await files.storePVFile(
        req.actor.id,
        validated(res, readVendorInvoiceBody).companyId,
        req.file,
        'attachment',
      ),
    );
  } finally {
    completeVendorRead(res);
  }
};
export const uploadProof: RequestHandler = async (req, res) => {
  try {
    res.json(
      await files.storePVFile(
        req.actor.id,
        validated(res, readVendorInvoiceBody).companyId,
        req.file,
        'payment',
      ),
    );
  } finally {
    completeVendorRead(res);
  }
};
export const download: RequestHandler = async (req, res) => {
  const file = await files.downloadPVFile(req.actor.id, id(res));
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  res.type(file.mime).send(file.data);
};

export const updateVoucherTitle: RequestHandler = async (req, res) => {
  res.json(
    await pv.updateApprovalTitle(
      req.actor.id,
      id(res),
      validated(res, approvalTitleInput),
      'voucher',
    ),
  );
};
export const updateListTitle: RequestHandler = async (req, res) => {
  res.json(
    await pv.updateApprovalTitle(req.actor.id, id(res), validated(res, approvalTitleInput), 'list'),
  );
};
