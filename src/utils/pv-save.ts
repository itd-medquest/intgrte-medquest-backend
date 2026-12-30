import { voucherJobTitles } from './pv-approval-title.js';
import type { PurchaseHeader } from '../types/pv-purchase.types.js';
import { currencyOf, validAmount } from './pv-currency.js';
import type {
  InvoiceLine,
  ApprovalTitles,
  Person,
  PVState,
  Signature,
  Voucher,
  FinanceFields,
  DescriptionRows,
} from '../types/pv-workflow.types.js';
import type { ApprovalResolver } from '../types/pv-workflow.types.js';
import { event } from './pv-workflow.js';
import { invoiceTotals, voucherInvoices } from './pv-format.js';
import { nextReference, referenceYear, voucherReferenceYear } from './pv-reference.js';
import { descriptionTotal, seedDescriptionRows } from './pv-description-rows.js';

export type VoucherDraft = {
  purchaseHeader?: PurchaseHeader;
  jobTitle?: string;
  approvalJobTitles?: ApprovalTitles;
  companyId: string;
  department: string;
  attachments?: Voucher['attachments'];
  invoices: InvoiceLine[];
  paymentType: 'bank' | 'cash';
  paidTo: { name: string; bank: string; accountNumber: string };
  finance?: FinanceFields;
  descriptionRows?: DescriptionRows;
};
const invoiceKey = (invoice: InvoiceLine) =>
  `${invoice.vendor.trim().toLocaleLowerCase('id-ID')}::${invoice.invoiceNumber.trim().toLocaleLowerCase('id-ID')}`;
export function saveVoucher(
  state: PVState,
  draft: VoucherDraft,
  person: Person,
  signature: Signature,
  submit: boolean,
  reviewed: boolean,
  previous: Voucher | undefined,
  approval: ApprovalResolver,
): PVState {
  if (person.role !== 'requester' || !person.companyIds.includes(draft.companyId))
    throw new Error('Pilih Admin pengaju yang ditugaskan untuk PT ini.');
  if (submit && !draft.invoices.length) throw new Error('Tambahkan minimal satu invoice.');
  if (submit && !draft.paidTo.name.trim()) throw new Error('Isi nama penerima pada Paid to.');
  const accounts = new Set(
    draft.invoices.flatMap((line) =>
      (line.paymentAccounts ?? []).map(
        (account) => `${account.bank.toUpperCase()}:${account.accountNumber.replace(/\D/g, '')}`,
      ),
    ),
  );
  if (
    submit &&
    draft.paymentType === 'bank' &&
    accounts.size > 1 &&
    (!draft.paidTo.bank.trim() || !draft.paidTo.accountNumber.trim())
  )
    throw new Error('Pilih satu rekening vendor atau isi rekening tujuan secara manual.');
  const invoiceCurrencies = new Set(draft.invoices.map(currencyOf));
  if (invoiceCurrencies.size > 1)
    throw new Error(
      'Invoice berbeda mata uang tidak dapat digabung dalam satu PV. Buat pengajuan PV terpisah.',
    );
  const currency = draft.invoices[0] ? currencyOf(draft.invoices[0]) : currencyOf(previous ?? {});
  if (
    draft.finance?.accounts.some(
      (row) =>
        ![row.debit, row.credit].every((value) => validAmount(value, currency) && value >= 0),
    )
  )
    throw new Error('Periksa nominal Debit / Credit sesuai mata uang PV.');
  const invoices = draft.invoices.map((line) => ({
    ...line,
    currency: currencyOf(line),
    vendor: line.vendor.trim() || (submit ? draft.paidTo.name.trim() : ''),
    invoiceNumber:
      line.invoiceNumber.trim() || (submit ? draft.purchaseHeader?.formNumber.trim() : '') || '',
    description: line.description.trim(),
  }));
  if (new Set(invoices.map((line) => line.id)).size !== invoices.length)
    throw new Error('Identitas baris invoice ganda. Muat ulang formulir.');
  for (const [index, line] of invoices.entries()) {
    if (
      submit &&
      (!line.vendor ||
        !line.invoiceNumber ||
        (!line.manualEntry && !line.fileName) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(line.date) ||
        !Number.isFinite(Date.parse(line.date)) ||
        (line.dueDate &&
          (!/^\d{4}-\d{2}-\d{2}$/.test(line.dueDate) ||
            !Number.isFinite(Date.parse(line.dueDate)))))
    )
      throw new Error(`Lengkapi vendor, nomor, tanggal, dan dokumen invoice ${index + 1}.`);
    if (
      ![line.subtotal, line.tax].every((value) => validAmount(value, currency) && value >= 0) ||
      line.items?.some((item) => !validAmount(item.amount, currency))
    )
      throw new Error(`Periksa nominal sesuai mata uang pada invoice ${index + 1}.`);
  }
  const totals = invoiceTotals(invoices);
  const descriptionRows =
    draft.descriptionRows ?? previous?.descriptionRows ?? seedDescriptionRows(invoices);
  const total = descriptionTotal(descriptionRows, submit, currency);
  if (!validAmount(totals.total, currency) || totals.total > 2147483647)
    throw new Error('Total nominal pengajuan melewati batas yang diizinkan.');
  const keys = invoices.map(invoiceKey);
  if (
    submit &&
    new Set(invoices.map((line) => line.invoiceNumber.toLocaleLowerCase('id-ID'))).size > 1
  )
    throw new Error(
      'Nomor invoice berbeda tidak dapat digabung dalam satu PV. Buat PV terpisah untuk setiap nomor invoice.',
    );
  if (
    submit &&
    state.vouchers.some(
      (item) =>
        item.id !== previous?.id &&
        item.status !== 'draft' &&
        item.companyId === draft.companyId &&
        voucherInvoices(item).some((line) => keys.includes(invoiceKey(line))),
    )
  )
    throw new Error('Salah satu invoice vendor sudah memiliki PV pada PT yang sama.');
  if (
    previous &&
    !state.vouchers.some(
      (item) =>
        item.id === previous.id &&
        item.version === previous.version &&
        item.companyId === draft.companyId &&
        ['draft', 'returned'].includes(item.status) &&
        item.requesterId === person.id,
    )
  )
    throw new Error('Pengajuan berubah atau tidak dapat diedit oleh PIC ini.');
  if (submit && !reviewed)
    throw new Error('Konfirmasikan pemeriksaan seluruh invoice sebelum mengajukan.');
  if (submit && signature.method !== 'qr' && !signature.image)
    throw new Error('Lengkapi tanda tangan Admin pengaju.');
  const version = (previous?.version ?? 0) + 1;
  const first = invoices[0] ?? {
    vendor: '',
    date: '',
    dueDate: '',
    fileName: '',
    sourceKind: 'manual' as const,
  };
  const resolve: ApprovalResolver = submit
    ? approval
    : (_company, role) => ({
        role,
        personId: role === 'requester' ? person.id : '',
        name: role === 'requester' ? person.name : 'Belum ditugaskan',
        status: 'pending',
      });
  const titles = { ...voucherJobTitles(previous ?? { approvals: [] }), ...draft.approvalJobTitles };
  if (draft.jobTitle?.trim() && !draft.approvalJobTitles?.requester)
    titles.requester = draft.jobTitle.trim();
  const voucher: Voucher = {
    attachments: draft.attachments ?? previous?.attachments,
    purchaseHeader:
      submit && draft.purchaseHeader && !draft.purchaseHeader.invoiceNumber.trim()
        ? { ...draft.purchaseHeader, invoiceNumber: first.invoiceNumber }
        : (draft.purchaseHeader ?? previous?.purchaseHeader),
    approvalJobTitles: titles,
    ...first,
    ...totals,
    currency,
    total,
    descriptionRows,
    id: previous?.id ?? crypto.randomUUID(),
    companyId: draft.companyId,
    department: draft.department,
    number:
      previous?.number ??
      `PV/${draft.companyId.toUpperCase()}/${referenceYear()}/${String(state.vouchers.length + 1).padStart(3, '0')}`,
    referenceNumber: previous?.referenceNumber ?? nextReference(state, draft.companyId),
    referenceYear: previous ? voucherReferenceYear(previous) : referenceYear(),
    invoices,
    invoiceNumber: [...new Set(invoices.map((line) => line.invoiceNumber))].join(', '),
    description: [...descriptionRows.recorded, ...descriptionRows.paid]
      .map((line) => line.description)
      .filter(Boolean)
      .join('; '),
    paymentType: draft.paymentType,
    paidTo: {
      name: draft.paidTo.name.trim(),
      bank: draft.paidTo.bank.trim(),
      accountNumber: draft.paidTo.accountNumber.trim(),
    },
    finance: draft.finance ?? previous?.finance,
    requesterId: person.id,
    requester: person.name,
    approvalFlow: 'checked-last',
    status: submit ? 'head' : 'draft',
    version,
    createdAt: previous?.createdAt ?? new Date().toISOString(),
    approvals: [
      {
        ...resolve(draft.companyId, 'requester', false, draft.department),
        jobTitle: titles.requester,
        personId: person.id,
        name: person.name,
        ...(submit ? { status: 'approved' as const, at: new Date().toISOString(), signature } : {}),
      },
      resolve(draft.companyId, 'head', false, draft.department),
      resolve(draft.companyId, 'director', false, draft.department),
      resolve(draft.companyId, 'checker', false, draft.department),
    ],
    history: [
      ...(previous?.history ?? []),
      event(
        person,
        submit ? 'Pengajuan diperiksa, ditandatangani, dan diajukan' : 'Draft pengajuan disimpan',
        version,
        `${invoices.length} invoice. ${total !== totals.total ? `Total PV ${currency === 'IDR' ? '' : currency + ' '}${total}; total invoice sumber ${currency === 'IDR' ? '' : currency + ' '}${totals.total}.` : ''} ${previous?.status === 'returned' ? 'Revisi pengajuan. Approval versi baru dimulai kembali.' : ''}`.trim(),
      ),
    ],
  };
  return {
    ...state,
    vouchers: previous
      ? state.vouchers.map((item) => (item.id === previous.id ? voucher : item))
      : [voucher, ...state.vouchers],
  };
}
