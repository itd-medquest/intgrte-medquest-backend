import { defaultApprovalTitles, voucherJobTitles, approvalJobTitle } from './pv-approval-title.js';
import { amountPrecisionMessage, currencyOf, validAmount } from './pv-currency.js';
import type {
  Approval,
  Person,
  PVState,
  PVList,
  Signature,
  TrackingEvent,
  Voucher,
  FinanceFields,
} from '../types/pv-workflow.types.js';
import type { ApprovalResolver } from '../types/pv-workflow.types.js';
export function isApprovalAssignedTo(approval: Approval, personId: string) {
  return approval.status === 'pending'
    ? (approval.eligibleApprovers?.some((person) => person.personId === personId) ??
        approval.personId === personId)
    : approval.personId === personId;
}
function voucherRoles(voucher: Voucher) {
  // Keep previously signed prototype records readable under their original workflow.
  if (voucher.approvalFlow === 'checked-last')
    return ['requester', 'head', 'director', 'checker'] as const;
  return voucher.approvalFlow === 'checked-first' ||
    voucher.approvals.some((item) => item.role === 'checker')
    ? (['requester', 'checker', 'head', 'director'] as const)
    : (['requester', 'head', 'director'] as const);
}
export function voucherApprovalRole(voucher: Voucher) {
  return voucher.status === 'checker'
    ? 'checker'
    : voucher.status === 'head'
      ? 'head'
      : voucher.status === 'director'
        ? 'director'
        : null;
}
export function canApproveVoucher(voucher: Voucher, person: Person) {
  const role = voucherApprovalRole(voucher);
  const roles = voucherRoles(voucher);
  const index = roles.findIndex((item) => item === role);
  return (
    role === person.role &&
    person.companyIds.includes(voucher.companyId) &&
    index > 0 &&
    voucher.approvals.length === roles.length &&
    roles.every((role) => voucher.approvals.filter((item) => item.role === role).length === 1) &&
    voucher.approvals.some(
      (item) =>
        item.role === role && isApprovalAssignedTo(item, person.id) && item.status === 'pending',
    ) &&
    roles
      .slice(0, index)
      .every(
        (previous) =>
          voucher.approvals.filter((item) => item.role === previous && item.status === 'approved')
            .length === 1,
      )
  );
}
export const event = (
  person: Person,
  action: string,
  version: number,
  note?: string,
): TrackingEvent => ({
  id: crypto.randomUUID(),
  actor: person.name,
  role: person.role,
  action,
  version,
  note,
  at: new Date().toISOString(),
});
export const eligibleVouchers = (state: PVState, companyId: string, excludingList?: string) =>
  state.vouchers.filter(
    (voucher) =>
      voucher.companyId === companyId &&
      voucher.status === 'ready' &&
      voucher.approvals.length === voucherRoles(voucher).length &&
      voucherRoles(voucher).every(
        (role) =>
          voucher.approvals.filter((item) => item.role === role && item.status === 'approved')
            .length === 1,
      ) &&
      !state.lists.some(
        (list) => list.id !== excludingList && list.voucherIds.includes(voucher.id),
      ),
  );
export function signApproval(
  items: Approval[],
  person: Person,
  signature: Signature,
  returned: boolean,
  reason: string,
  jobTitle?: string,
) {
  if (returned && reason.trim().length < 10)
    throw new Error('Isi alasan pengembalian minimal 10 karakter.');
  if (signature.method !== 'qr' && !signature.image && !returned)
    throw new Error('Unggah atau gambar tanda tangan terlebih dahulu.');
  return items.map((item) =>
    item.role === person.role && item.status === 'pending' && isApprovalAssignedTo(item, person.id)
      ? {
          ...item,
          personId: person.id,
          name: person.name,
          status: returned ? ('returned' as const) : ('approved' as const),
          at: new Date().toISOString(),
          reason: returned ? reason.trim() : undefined,
          signature: returned ? undefined : signature,
          jobTitle: returned
            ? undefined
            : defaultApprovalTitles[person.role]
              ? jobTitle?.trim() || defaultApprovalTitles[person.role]
              : undefined,
        }
      : item,
  );
}
export function decideVoucher(
  state: PVState,
  id: string,
  person: Person,
  signature: Signature,
  returned: boolean,
  reason: string,
  expectedVersion?: number,
): PVState {
  const voucher = state.vouchers.find((item) => item.id === id);
  if (!voucher) throw new Error('Pengajuan tidak ditemukan.');
  if (expectedVersion !== undefined && voucher.version !== expectedVersion)
    throw new Error('Versi pengajuan berubah. Buka ulang rincian sebelum menyetujui.');
  const role = voucherApprovalRole(voucher);
  if (!canApproveVoucher(voucher, person))
    throw new Error('Pengajuan ini belum menjadi tugas approval PIC yang dipilih.');
  const titles = voucherJobTitles(voucher);
  const approvals = signApproval(
    voucher.approvals,
    person,
    signature,
    returned,
    reason,
    person.role === 'head' ? titles.head : person.role === 'director' ? titles.director : undefined,
  );
  const steps = voucherRoles(voucher);
  const next = steps[steps.findIndex((step) => step === role) + 1];
  if (next === 'requester') throw new Error('Tahap persetujuan tidak valid.');
  const status: Voucher['status'] = returned ? 'returned' : (next ?? 'ready');
  return {
    ...state,
    vouchers: state.vouchers.map((item) =>
      item.id === id
        ? {
            ...item,
            approvals,
            approvalJobTitles: titles,
            status,
            history: [
              ...item.history,
              event(
                person,
                returned
                  ? 'Pengajuan dikembalikan ke Admin pengaju'
                  : role === 'checker'
                    ? 'Pengajuan diperiksa dan ditandatangani Checked by'
                    : 'Pengajuan disetujui dan ditandatangani',
                item.version,
                reason,
              ),
            ],
          }
        : item,
    ),
  };
}
export function decideList(
  state: PVState,
  id: string,
  person: Person,
  signature: Signature,
  returned: boolean,
  reason: string,
  expectedVersion?: number,
): PVState {
  const list = state.lists.find((item) => item.id === id);
  if (expectedVersion !== undefined && list?.version !== expectedVersion)
    throw new Error('Versi PV List berubah. Buka ulang rincian sebelum menyetujui.');
  if (
    !list ||
    list.status !== 'approval' ||
    !['director', 'services'].includes(person.role) ||
    !person.companyIds.includes(list.companyId) ||
    !list.approvals.some(
      (item) =>
        item.role === person.role &&
        isApprovalAssignedTo(item, person.id) &&
        item.status === 'pending',
    )
  )
    throw new Error('PV List ini belum menjadi tugas approval PIC yang dipilih.');
  const step = list.approvals.find((item) => item.role === person.role);
  const approvals = signApproval(
    list.approvals,
    person,
    signature,
    returned,
    reason,
    step ? approvalJobTitle(step) : undefined,
  );
  const status: PVList['status'] = returned
    ? 'returned'
    : approvals.every((item) => item.status === 'approved')
      ? 'processing'
      : 'approval';
  return {
    ...state,
    lists: state.lists.map((item) =>
      item.id === id
        ? {
            ...item,
            approvals,
            status,
            history: [
              ...item.history,
              event(
                person,
                returned
                  ? 'PV List dikembalikan ke Admin PV List'
                  : 'PV List disetujui dan ditandatangani',
                item.version,
                reason,
              ),
              ...(status === 'processing'
                ? [event(person, 'Approval lengkap. Pembayaran masuk status Proses', item.version)]
                : []),
            ],
          }
        : item,
    ),
  };
}
export function createList(
  state: PVState,
  companyId: string,
  ids: string[],
  person: Person,
  signature: Signature,
  notes: string,
  previous: PVList | undefined,
  financeFields: Record<string, FinanceFields> | undefined,
  approval: ApprovalResolver,
  fundingBanks?: PVList['fundingBanks'],
): PVState {
  if (person.role !== 'finance' || !person.companyIds.includes(companyId))
    throw new Error('Pilih Admin PV List yang ditugaskan untuk PT ini.');
  if (
    previous &&
    (!state.lists.some(
      (item) =>
        item.id === previous.id &&
        item.version === previous.version &&
        item.status === 'returned' &&
        item.companyId === companyId,
    ) ||
      previous.status !== 'returned' ||
      previous.checkedById !== person.id)
  )
    throw new Error('PV List tidak dapat direvisi oleh PIC ini.');
  const available = eligibleVouchers(state, companyId, previous?.id);
  if (
    !ids.length ||
    new Set(ids).size !== ids.length ||
    !ids.every((id) => available.some((voucher) => voucher.id === id))
  )
    throw new Error(
      'Pilih PV dari satu PT yang sudah ditandatangani lengkap dan belum digunakan dalam PV List lain.',
    );
  if (
    !fundingBanks ||
    Object.keys(fundingBanks).length !== ids.length ||
    ids.some((id) => !['BCA', 'BNI'].includes(fundingBanks[id]))
  )
    throw new Error('Pilih bank sumber BCA atau BNI untuk setiap PV yang dipilih.');
  if (signature.method !== 'qr' && !signature.image)
    throw new Error('Lengkapi tanda tangan Admin PV List.');
  if (financeFields)
    for (const id of ids) {
      const fields = financeFields[id];
      if (
        fields &&
        !fields.accounts.every((row) =>
          [row.debit, row.credit].every(
            (value) =>
              validAmount(value, currencyOf(available.find((item) => item.id === id)!)) &&
              value >= 0,
          ),
        )
      )
        throw new Error(
          `Periksa nominal Debit / Credit. Nilai tidak boleh negatif. ${amountPrecisionMessage}`,
        );
    }
  const version = (previous?.version ?? 0) + 1;
  const list: PVList = {
    id: previous?.id ?? crypto.randomUUID(),
    number:
      previous?.number ??
      `PVL/${companyId.toUpperCase()}/${new Date().getFullYear()}/${String(state.lists.length + 1).padStart(3, '0')}`,
    companyId,
    voucherIds: ids,
    fundingBanks: Object.fromEntries(ids.map((id) => [id, fundingBanks[id]])),
    checkedById: person.id,
    checkedBy: person.name,
    status: 'approval',
    approvals: [
      {
        role: 'finance',
        personId: person.id,
        name: person.name,
        status: 'approved',
        at: new Date().toISOString(),
        signature,
      },
      approval(companyId, 'director'),
      approval(companyId, 'services'),
    ],
    version,
    createdAt: previous?.createdAt ?? new Date().toISOString(),
    notes,
    history: [
      ...(previous?.history ?? []),
      event(
        person,
        previous ? 'PV List direvisi dan diajukan kembali' : 'PV List diperiksa dan diajukan',
        version,
      ),
    ],
  };
  return {
    ...state,
    vouchers: state.vouchers.map((voucher) =>
      ids.includes(voucher.id) && financeFields?.[voucher.id]
        ? {
            ...voucher,
            finance: financeFields[voucher.id],
            history: [
              ...voucher.history,
              event(person, 'Data Finance PV diperiksa bersama pengajuan PV List', voucher.version),
            ],
          }
        : voucher,
    ),
    lists: previous
      ? state.lists.map((item) => (item.id === previous.id ? list : item))
      : [list, ...state.lists],
  };
}
export function completeList(
  state: PVState,
  list: PVList,
  person: Person,
  proof: string,
  note: string,
): PVState {
  const current = state.lists.find((item) => item.id === list.id);
  if (
    person.role !== 'services' ||
    !person.companyIds.includes(list.companyId) ||
    !current ||
    current.version !== list.version ||
    current.status !== 'processing' ||
    !current.approvals.every((item) => item.status === 'approved') ||
    !current.approvals.some((item) => item.role === 'services' && item.personId === person.id)
  )
    throw new Error('Status pembayaran atau PIC berubah. Muat ulang rincian.');
  const paidAt = new Date().toISOString();
  return {
    ...state,
    lists: state.lists.map((item) =>
      item.id === list.id
        ? {
            ...item,
            status: 'done',
            paidAt,
            proof: proof || undefined,
            history: [
              ...item.history,
              event(
                person,
                'Pembayaran ditandai Selesai',
                item.version,
                note || 'Transfer di luar sistem telah selesai.',
              ),
            ],
          }
        : item,
    ),
  };
}
