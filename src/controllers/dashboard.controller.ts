import type { RequestHandler } from 'express';
import { validated } from '../middlewares/validate.js';
import { getDashboard, voucherCounts } from '../services/dashboard.service.js';
import { invoiceFiltersSchema } from '../validations/invoices.validation.js';

export const overview: RequestHandler = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await getDashboard(validated(res, invoiceFiltersSchema, 'query'), req.actor));
};

export const paymentVouchers: RequestHandler = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await voucherCounts(req.actor));
};
