import type { RequestHandler } from 'express';
import { validated } from '../middlewares/validate.js';
import { invoiceDeletion, receiptDeletion } from '../validations/failed-deletion.validation.js';
import { deleteFailedInvoices, deleteFailedReceipts } from '../services/failed-deletion.service.js';

export const removeFailedInvoices: RequestHandler = async (req, res) => {
  res.json(await deleteFailedInvoices(req.actor.id, validated(res, invoiceDeletion)));
};
export const removeFailedReceipts: RequestHandler = async (req, res) => {
  res.json(await deleteFailedReceipts(req.actor.id, validated(res, receiptDeletion)));
};
