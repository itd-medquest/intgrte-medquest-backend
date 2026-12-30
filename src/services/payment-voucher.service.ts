import {
  approvalJobTitle,
  voucherJobTitles,
  approvalTitleRoles,
} from '../utils/pv-approval-title.js';
import { createHash, randomUUID } from 'node:crypto';
import { loadImage } from '@napi-rs/canvas';
import { config } from '../config/env.js';
import * as repo from '../repositories/payment-vouchers.repository.js';
import * as userRepo from '../repositories/user.repository.js';
import * as profileRepo from '../repositories/user-profiles.repository.js';
import * as policyRepo from '../repositories/user-access.repository.js';
import { create as audit } from '../repositories/audit-logs.repository.js';
import { withTransaction, type DbExecutor } from '../repositories/unit-of-work.repository.js';
import { lockActorAccess } from './access.service.js';
import {
  environment,
  actorFrom,
  ownDirectory,
  canSeeList,
  canSeeVoucher,
  personFor,
  requirePVMenu,
  resolveApprovals,
} from './payment-voucher-access.service.js';
import {
  pvViews,
  departments,
  type PVState,
  type Voucher,
  type PVList,
  type Approval,
  type Signature,
  type PVView,
  roleNames,
} from '../types/pv-workflow.types.js';
import { saveVoucher } from '../utils/pv-save.js';
import { listProgressVouchers, voucherProgressHistory } from '../utils/pv-list-progress.js';
import { makePurchaseDelivery } from '../utils/pv-purchase.js';
import {
  createList,
  decideList,
  decideVoucher,
  completeList,
  voucherApprovalRole,
  isApprovalAssignedTo,
  canApproveVoucher,
  event,
} from '../utils/pv-workflow.js';
import { HttpError } from '../utils/http-error.js';
import type {
  SavePVInput,
  ApprovalTitleInput,
  DecisionPVInput,
  SavePVListInput,
  CompletePVInput,
  PVAssignmentInput,
} from '../validations/pv-workflow.validation.js';
import { roleAccess } from '../config/access.js';
import { nextReference, referenceYear } from '../utils/pv-reference.js';
import { synchronizePendingApprovals } from './payment-voucher-assignment.service.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function state(context?: DbExecutor): Promise<PVState> {
  const records = await repo.documents(context);
  return {
    schema: 1,
    revision: 0,
    vouchers: records.flatMap((record) =>
      'requesterId' in record.payload ? [record.payload] : [],
    ),
    lists: records.flatMap((record) => ('voucherIds' in record.payload ? [record.payload] : [])),
  };
}
export async function snapshot(actorId: string) {
  const [env, records] = await Promise.all([environment(), state()]);
  const actor = actorFrom(env, actorId);
  if (
    !pvViews.some(
      (view) =>
        actor.role === 'super_admin' ||
        actor.access?.some((grant) => grant.workspace === 'recap' && grant.menus.includes(view)),
    )
  )
    throw new HttpError(403, 'Anda tidak memiliki akses Payment Voucher.');
  const counters = await repo.voucherCounters(referenceYear());
  const directory = ownDirectory(env, actor);
  const lists = records.lists.filter((list) => canSeeList(env, actor, list));
  const companies = env.companies.filter((company) =>
    directory.some((person) => person.companyIds.includes(company.id)),
  );
  return {
    ...records,
    lists,
    vouchers: records.vouchers
      .filter((voucher) => canSeeVoucher(env, actor, voucher, records.lists))
      .map((voucher) => {
        const list = records.lists.find((list) => list.voucherIds.includes(voucher.id));
        const { purchaseDelivery: _delivery, ...visible } = voucher;
        return {
          ...visible,
          purchaseSync:
            voucher.purchaseSync ??
            (voucher.status === 'ready' && !list ? { status: 'needs_review' as const } : undefined),
          history: voucherProgressHistory(voucher, list),
          payment: list
            ? {
                status: list.status,
                paidAt: list.paidAt,
                servicesApproval: list.approvals.find((approval) => approval.role === 'services'),
              }
            : undefined,
        };
      }),
    directory,
    companies,
    nextReferences: Object.fromEntries(
      companies.map((company) => {
        try {
          const next = counters.find((counter) => counter.companyId === company.id)?.next;
          return [
            company.id,
            next === undefined
              ? nextReference(records, company.id)
              : next > 9999
                ? null
                : String(next).padStart(4, '0'),
          ];
        } catch {
          return [company.id, null];
        }
      }),
    ),
    approvers: companies.flatMap((company) =>
      (['checker', 'head', 'director'] as const).flatMap((role) =>
        (role === 'head' ? departments : ['Operasional']).flatMap((department) => {
          try {
            const approval = resolveApprovals(env, actorId)(company.id, role, false, department);
            return [
              { companyId: company.id, ...approval, ...(role === 'head' ? { department } : {}) },
            ];
          } catch {
            return [];
          }
        }),
      ),
    ),
  };
}
async function validateSignature(signature: Signature) {
  if (signature.method === 'qr') return { method: 'qr' as const };
  if (!signature.image || !/^data:image\/(?:png|jpeg);base64,[a-z0-9+/=]+$/i.test(signature.image))
    throw new HttpError(422, 'Tanda tangan harus berupa gambar PNG atau JPG yang valid.');
  const data = Buffer.from(signature.image.split(',')[1], 'base64');
  if (data.length > 500000) throw new HttpError(422, 'Ukuran tanda tangan terlalu besar.');
  try {
    const image = await loadImage(data);
    if (image.width > 1280 || image.height > 640) throw new Error();
  } catch {
    throw new HttpError(422, 'Gambar tanda tangan tidak valid atau terlalu besar.');
  }
  return signature;
}
async function attachProofs(document: Voucher | PVList, context: DbExecutor) {
  for (const approval of document.approvals) {
    if (approval.status !== 'approved' || !approval.signature || approval.verificationUrl) continue;
    const profile = await profileRepo.findByUser(approval.personId, context);
    if (!profile?.employeeCode)
      throw new HttpError(422, 'Lengkapi kode karyawan pada profil sebelum menandatangani.');
    approval.employeeCode = profile.employeeCode;
    const token = randomUUID();
    approval.verificationUrl = `${config.FRONTEND_URL.replace(/\/$/, '')}/payment-voucher/verify/${token}`;
    await repo.insertProof(
      {
        token,
        documentId: document.id,
        version: document.version,
        role: approval.role,
        personId: approval.personId,
        name: approval.name,
        documentNumber: document.number,
        approvedAt: approval.at ?? new Date().toISOString(),
        digest: hash(approval.signature),
      },
      context,
    );
  }
}
type MutationResult = { id: string };
export async function command(
  actorId: string,
  commandId: string,
  operation: string,
  input: unknown,
  menu: PVView,
  work: (context: DbExecutor) => Promise<MutationResult>,
) {
  try {
    return await withTransaction(async (tx) => {
      await repo.lock(tx);
      await lockActorAccess(actorId, `recap.${menu}`, tx);
      const fingerprint = hash({ operation, input });
      const previous = await repo.command(commandId, tx);
      if (previous) {
        if (previous.actorId !== actorId || previous.fingerprint !== fingerprint)
          throw new HttpError(409, 'Identitas permintaan sudah digunakan untuk perubahan lain.');
        return previous.result;
      }
      const result = await work(tx);
      await repo.insertCommand({ id: commandId, actorId, fingerprint, result }, tx);
      await audit(
        {
          id: randomUUID(),
          actorId,
          action: `payment-voucher.${operation}`,
          entityId: result.id,
          details: { commandId },
        },
        tx,
      );
      return result;
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof Error && !('code' in error)) throw new HttpError(422, error.message);
    throw error;
  }
}
export function deleteDraft(
  actorId: string,
  id: string,
  input: { commandId: string; version: number },
) {
  return command(
    actorId,
    input.commandId,
    'delete-draft',
    { id, ...input },
    'pvRequests',
    async (tx) => {
      const record = await repo.document(id, tx);
      if (!record || !('requesterId' in record.payload))
        throw new HttpError(404, 'Draft tidak ditemukan.');
      const voucher = record.payload;
      if (voucher.requesterId !== actorId)
        throw new HttpError(403, 'Hanya pemilik draft yang dapat menghapusnya.');
      personFor(await environment(tx), actorId, 'requester', voucher.companyId, voucher.department);
      if (voucher.status !== 'draft' || voucher.version !== input.version)
        throw new HttpError(409, 'Pengajuan telah berubah atau sudah diajukan. Muat ulang daftar.');
      // Retain signed revisions, source files and the original reference for audit.
      await repo.updateDocument(
        id,
        { ...voucher, deletedAt: new Date().toISOString(), version: voucher.version + 1 },
        tx,
      );
      return { id };
    },
  );
}
export function savePV(actorId: string, input: SavePVInput, id?: string) {
  return command(
    actorId,
    input.commandId,
    id ? 'update' : 'create',
    { id, ...input },
    'pvRequests',
    async (tx) => {
      const [env, current] = await Promise.all([environment(tx), state(tx)]);
      const person = personFor(env, actorId, 'requester', input.companyId, input.department);
      const profile = await profileRepo.findByUser(actorId, tx);
      if (input.submit && !profile?.employeeCode)
        throw new HttpError(422, 'Lengkapi kode karyawan pada profil sebelum menyimpan PV.');
      const previous = id ? current.vouchers.find((voucher) => voucher.id === id) : undefined;
      if (id && (!previous || previous.version !== input.expectedVersion))
        throw new HttpError(409, 'Pengajuan berubah atau tidak ditemukan. Muat ulang rincian.');
      const sourceIds = [
        ...new Set(
          input.invoices.flatMap((invoice) => (invoice.sourceId ? [invoice.sourceId] : [])),
        ),
      ];
      const attachmentIds = [
        ...new Set(input.attachmentIds ?? previous?.attachments?.map((file) => file.sourceId)),
      ];
      const sources = await repo.files([...sourceIds, ...attachmentIds], tx);
      let attachmentBytes = 0;
      const attachments = attachmentIds.map((sourceId) => {
        const file = sources.find((item) => item.id === sourceId);
        if (
          !file ||
          file.purpose !== 'attachment' ||
          file.companyId !== input.companyId ||
          (file.documentId ? file.documentId !== id : file.ownerId !== actorId)
        )
          throw new HttpError(403, 'Lampiran bukan milik pengajuan atau PT ini.');
        attachmentBytes += file.size;
        return { sourceId, name: file.name, size: file.size };
      });
      if (attachmentBytes > 25 * 1024 * 1024)
        throw new HttpError(422, 'Total lampiran tambahan maksimal 25 MB.');
      for (const sourceId of sourceIds) {
        const source = sources.find((source) => source.id === sourceId);
        if (
          !source ||
          source.companyId !== input.companyId ||
          source.purpose !== 'invoice' ||
          (source.documentId ? source.documentId !== id : source.ownerId !== actorId)
        )
          throw new HttpError(403, 'Dokumen sumber bukan milik pengajuan atau PT ini.');
      }
      const signature = input.submit
        ? await validateSignature(input.signature)
        : { method: 'qr' as const };
      const next = saveVoucher(
        current,
        {
          ...input,
          attachments,
          invoices: input.invoices.map((invoice) => ({
            ...invoice,
            fileName:
              sources.find((source) => source.id === invoice.sourceId)?.name ?? invoice.fileName,
          })),
        },
        person,
        signature,
        input.submit,
        input.reviewed,
        previous,
        resolveApprovals(env, actorId),
      );
      const voucher = id ? next.vouchers.find((voucher) => voucher.id === id) : next.vouchers[0];
      if (!voucher) throw new HttpError(409, 'Pengajuan tidak ditemukan.');
      if (profile?.employeeCode)
        voucher.endOfData = {
          employeeCode: profile.employeeCode,
          actorId,
          at: new Date().toISOString(),
        };
      if (!previous) {
        const year = referenceYear();
        const sequence = await repo.nextSequence(input.companyId, 'voucher', tx, {
          year,
          initial: Number(nextReference(current, input.companyId, year)),
        });
        voucher.referenceNumber = String(sequence).padStart(4, '0');
        voucher.referenceYear = year;
        const company = env.companies.find((company) => company.id === input.companyId)!;
        voucher.number = `PV/${company.short}/${year}/${voucher.referenceNumber}`;
        await repo.insertDocument(
          {
            id: voucher.id,
            kind: 'voucher',
            companyId: voucher.companyId,
            version: voucher.version,
            payload: voucher,
            createdBy: actorId,
          },
          tx,
        );
      }
      await attachProofs(voucher, tx);
      await repo.updateDocument(voucher.id, voucher, tx);
      await repo.attachFiles([...sourceIds, ...attachmentIds], voucher.id, tx);
      return { id: voucher.id };
    },
  );
}
export function decidePV(
  actorId: string,
  id: string,
  input: DecisionPVInput,
  kind: 'voucher' | 'list',
) {
  return command(
    actorId,
    input.commandId,
    `${kind}.decide`,
    { id, ...input },
    'pvApprovals',
    async (tx) => {
      const [env, current] = await Promise.all([environment(tx), state(tx)]);
      const document =
        kind === 'voucher'
          ? current.vouchers.find((item) => item.id === id)
          : current.lists.find((item) => item.id === id);
      if (!document) throw new HttpError(404, 'Dokumen tidak ditemukan.');
      const actor = actorFrom(env, actorId);
      const role =
        kind === 'voucher' && 'requesterId' in document
          ? voucherApprovalRole(document)
          : document.approvals.find(
              (item) =>
                isApprovalAssignedTo(item, actorId) &&
                item.role === input.role &&
                ['director', 'services'].includes(item.role) &&
                item.status === 'pending',
            )?.role;
      if (!role) throw new HttpError(409, 'Dokumen ini tidak menunggu keputusan Anda.');
      if (role !== input.role)
        throw new HttpError(409, 'Peran aktif tidak sesuai dengan tahap persetujuan ini.');
      const person = personFor(
        env,
        actor.id,
        role,
        document.companyId,
        'department' in document ? document.department : 'Operasional',
      );
      const position =
        'requesterId' in document
          ? (() => {
              const titleRole = approvalTitleRoles.find((item) => item === role);
              return titleRole ? voucherJobTitles(document)[titleRole] : '';
            })()
          : (() => {
              const step = document.approvals.find((item) => item.role === role);
              return step ? approvalJobTitle(step) : '';
            })();
      if (
        kind === 'voucher' &&
        'requesterId' in document &&
        role === 'checker' &&
        !input.returned
      ) {
        if (input.reviewed !== true)
          throw new HttpError(
            422,
            'Konfirmasikan bahwa rincian PV dan dokumen Accurate sudah diperiksa sebelum menyetujui.',
          );
        if (document.purchaseReview && input.purchaseRevision !== (document.purchaseRevision ?? 0))
          throw new HttpError(
            409,
            'Pemeriksaan dokumen Accurate berubah. Muat ulang dan periksa kembali sebelum menyetujui.',
          );
      }
      if (
        kind === 'voucher' &&
        'requesterId' in document &&
        role === 'checker' &&
        !input.returned &&
        document.purchaseHeader &&
        !document.purchaseReview
      )
        throw new HttpError(
          422,
          'Lengkapi dan simpan pemeriksaan dokumen Accurate sebelum approval Checked by.',
        );
      if (!input.returned && input.jobTitle !== undefined && input.jobTitle.trim() !== position)
        throw new HttpError(409, 'Jabatan PV terkunci pada tahap ini.');
      const signature = input.returned
        ? { method: 'qr' as const }
        : await validateSignature(input.signature);
      const next =
        kind === 'voucher'
          ? decideVoucher(
              current,
              id,
              person,
              signature,
              input.returned,
              input.reason,
              input.version,
            )
          : decideList(current, id, person, signature, input.returned, input.reason, input.version);
      const updated =
        kind === 'voucher'
          ? next.vouchers.find((item) => item.id === id)
          : next.lists.find((item) => item.id === id);
      if (!updated) throw new HttpError(404, 'Dokumen tidak ditemukan.');
      await attachProofs(updated, tx);
      if (
        kind === 'voucher' &&
        'requesterId' in updated &&
        updated.status === 'ready' &&
        !input.returned
      ) {
        try {
          updated.purchaseDelivery = makePurchaseDelivery(
            updated,
            actorId,
            role === 'checker' ? 'checker' : 'director',
          );
          updated.purchaseSync = { status: 'queued' };
          updated.history.push(
            event(
              person,
              updated.purchaseReview?.destination === 'payment'
                ? 'Kas & Bank - Pembayaran masuk antrean sinkronisasi Accurate'
                : updated.purchaseReview?.destination === 'expense'
                  ? 'Pencatatan Beban masuk antrean sinkronisasi Accurate'
                  : 'Faktur Pembelian masuk antrean sinkronisasi Accurate',
              updated.version,
            ),
          );
        } catch {
          updated.purchaseSync = {
            status: 'needs_review',
            error: 'Checked by perlu melengkapi data pencatatan sebelum dikirim ke Accurate.',
          };
          updated.history.push(
            event(person, 'Sinkronisasi Accurate menunggu pemeriksaan Checked by', updated.version),
          );
        }
      }
      await repo.updateDocument(id, updated, tx);
      if (kind === 'list' && 'voucherIds' in updated)
        for (const voucher of listProgressVouchers(current, next, updated))
          await repo.updateDocument(voucher.id, voucher, tx);
      return { id };
    },
  );
}
export async function updateApprovalTitle(
  actorId: string,
  id: string,
  input: ApprovalTitleInput,
  kind: 'voucher' | 'list',
) {
  if (kind !== 'voucher') throw new HttpError(409, 'Jabatan PV terkunci pada tahap ini.');
  const record = await repo.document(id);
  const menu =
    record &&
    'requesterId' in record.payload &&
    ['draft', 'returned'].includes(record.payload.status)
      ? 'pvRequests'
      : 'pvApprovals';
  return command(
    actorId,
    input.commandId,
    'voucher.approval-title',
    { id, ...input },
    menu,
    async (tx) => {
      const [env, current] = await Promise.all([environment(tx), state(tx)]);
      const document = current.vouchers.find((item) => item.id === id);
      if (!document) throw new HttpError(404, 'Dokumen tidak ditemukan.');
      if (document.version !== input.version)
        throw new HttpError(409, 'Versi dokumen berubah. Muat ulang sebelum mengubah jabatan.');
      if (!['draft', 'returned', 'checker'].includes(document.status))
        throw new HttpError(409, 'Jabatan PV terkunci pada tahap ini.');
      if (
        document.status === 'checker' &&
        document.approvalFlow === 'checked-last' &&
        document.approvals.some((step) => step.role === input.role && step.status === 'approved')
      )
        throw new HttpError(409, 'Jabatan yang sudah ditandatangani tidak dapat diubah.');
      const editingRole = document.status === 'checker' ? 'checker' : 'requester';
      requirePVMenu(
        actorFrom(env, actorId),
        editingRole === 'checker' ? 'pvApprovals' : 'pvRequests',
      );
      const person = personFor(env, actorId, editingRole, document.companyId, document.department);
      if (
        editingRole === 'requester'
          ? document.requesterId !== actorId
          : !canApproveVoucher(document, person)
      )
        throw new HttpError(
          403,
          'Hanya Admin pengaju atau PIC Checked by pada tahap aktif yang dapat mengubah jabatan.',
        );
      const titles = voucherJobTitles(document);
      const previous = titles[input.role];
      document.approvalJobTitles = { ...titles, [input.role]: input.jobTitle };
      const step = document.approvals.find((item) => item.role === input.role);
      if (step) step.jobTitle = input.jobTitle;
      document.history.push(
        event(
          person,
          'Jabatan penandatangan diperbarui',
          document.version,
          roleNames[input.role] + ': ' + previous + ' -> ' + input.jobTitle,
        ),
      );
      await repo.updateDocument(id, document, tx);
      return { id };
    },
  );
}
export function saveList(actorId: string, input: SavePVListInput) {
  return command(actorId, input.commandId, 'list.submit', input, 'pvLists', async (tx) => {
    const [env, current] = await Promise.all([environment(tx), state(tx)]);
    const person = personFor(env, actorId, 'finance', input.companyId);
    const previous = input.previousId
      ? current.lists.find((list) => list.id === input.previousId)
      : undefined;
    if (input.previousId && (!previous || previous.version !== input.expectedVersion))
      throw new HttpError(409, 'PV List berubah. Muat ulang rincian.');
    const signature = await validateSignature(input.signature);
    const next = createList(
      current,
      input.companyId,
      input.voucherIds,
      person,
      signature,
      input.notes,
      previous,
      input.financeFields,
      resolveApprovals(env, actorId),
      input.fundingBanks,
    );
    if (
      input.voucherIds.some(
        (id) =>
          current.vouchers.find((voucher) => voucher.id === id)?.purchaseSync?.status !== 'synced',
      )
    )
      throw new HttpError(
        422,
        'PV belum berhasil disinkronkan ke Accurate. Tunggu sinkronisasi selesai sebelum submit PV List.',
      );
    const list = previous ? next.lists.find((item) => item.id === previous.id) : next.lists[0];
    if (!list) throw new HttpError(409, 'PV List tidak ditemukan.');
    if (!previous) {
      const sequence = await repo.nextSequence(input.companyId, 'list', tx);
      list.number = `PVL/${env.companies.find((company) => company.id === input.companyId)!.short}/${new Date().getFullYear()}/${String(sequence).padStart(4, '0')}`;
      await repo.insertDocument(
        {
          id: list.id,
          kind: 'list',
          companyId: list.companyId,
          version: list.version,
          payload: list,
          createdBy: actorId,
        },
        tx,
      );
    }
    await attachProofs(list, tx);
    await repo.updateDocument(list.id, list, tx);
    for (const voucher of listProgressVouchers(current, next, list))
      await repo.updateDocument(voucher.id, voucher, tx);
    return { id: list.id };
  });
}
export function completePayment(actorId: string, id: string, input: CompletePVInput) {
  return command(
    actorId,
    input.commandId,
    'payment.complete',
    { id, ...input },
    'pvPayments',
    async (tx) => {
      const [env, current] = await Promise.all([environment(tx), state(tx)]);
      const list = current.lists.find((item) => item.id === id);
      if (!list || list.version !== input.version)
        throw new HttpError(409, 'PV List berubah atau tidak ditemukan.');
      const person = personFor(env, actorId, 'services', list.companyId);
      let proof = '';
      if (input.proofId) {
        const file = await repo.file(input.proofId, tx);
        if (
          !file ||
          file.ownerId !== actorId ||
          file.companyId !== list.companyId ||
          file.purpose !== 'payment' ||
          file.documentId
        )
          throw new HttpError(403, 'Bukti pembayaran tidak valid untuk PT ini.');
        proof = file.name;
      }
      const next = completeList(current, list, person, proof, input.notes);
      const updated = next.lists.find((item) => item.id === id)!;
      updated.proofId = input.proofId;
      await repo.updateDocument(id, updated, tx);
      for (const voucher of listProgressVouchers(current, next, updated))
        await repo.updateDocument(voucher.id, voucher, tx);
      if (input.proofId) await repo.attachFiles([input.proofId], id, tx);
      return { id };
    },
  );
}
export async function assignmentContext(actorId: string, userId: string) {
  const env = await environment();
  if (actorFrom(env, actorId).role !== 'super_admin')
    throw new HttpError(403, 'Hanya Super Admin yang dapat mengatur penugasan.');
  const user = env.accounts.find((item) => item.id === userId);
  if (!user) throw new HttpError(404, 'Pengguna aktif tidak ditemukan.');
  const saved = env.assignments.find((item) => item.userId === userId);
  return {
    companies: env.companies,
    assignment: {
      userId,
      name: user.name,
      menus: saved?.menus ?? [],
      scopes: saved?.scopes ?? [],
      version: saved?.version ?? 0,
    },
  };
}
export async function saveAssignments(actorId: string, userId: string, input: PVAssignmentInput) {
  return withTransaction(async (tx) => {
    await repo.lock(tx);
    await userRepo.lockForBootstrap(tx);
    await userRepo.lockByIds([actorId, userId], tx);
    const env = await environment(tx);
    if (actorFrom(env, actorId).role !== 'super_admin')
      throw new HttpError(403, 'Hanya Super Admin yang dapat mengatur penugasan.');
    const user = actorFrom(env, userId);
    const existing = env.assignments.find((item) => item.userId === userId);
    if ((existing?.version ?? 0) !== input.version)
      throw new HttpError(409, 'Penugasan berubah. Muat ulang pengguna.');
    if (
      input.scopes.some((scope) => !env.companies.some((company) => company.id === scope.companyId))
    )
      throw new HttpError(422, 'Perusahaan tidak tersedia.');
    await repo.saveAssignment(
      { userId, menus: input.menus, scopes: input.scopes, version: input.version + 1 },
      tx,
    );
    const previous = await policyRepo.find(userId, tx);
    const grants = (previous?.grants ?? roleAccess(user.role)).map((grant) => ({
      ...grant,
      menus: grant.menus.filter((menu) => !pvViews.some((view) => view === menu)),
    }));
    let recap = grants.find((grant) => grant.workspace === 'recap');
    if (!recap) {
      recap = { workspace: 'recap', menus: [] };
      grants.push(recap);
    }
    recap.menus.push(...input.menus);
    await policyRepo.save(
      {
        userId,
        grants: grants.filter((grant) => grant.menus.length),
        version: (previous?.version ?? 0) + 1,
      },
      tx,
    );
    const updatedEnvironment = await environment(tx);
    await synchronizePendingApprovals(
      updatedEnvironment,
      actorId,
      [...new Set([...(existing?.scopes ?? []), ...input.scopes].map((scope) => scope.companyId))],
      userId,
      tx,
    );
    await audit(
      {
        id: randomUUID(),
        actorId,
        action: 'payment-voucher.assignment',
        entityId: userId,
        details: { menus: input.menus, scopes: input.scopes, version: input.version + 1 },
      },
      tx,
    );
    return { ok: true };
  });
}
export async function verifyProof(token: string, voucherId?: string) {
  const proof = await repo.proof(token);
  if (!proof) return { valid: false as const, reason: 'not_found' as const };
  const document = await repo.document(proof.documentId);
  const approval = document?.payload.approvals.find((approval) =>
    approval.verificationUrl?.endsWith(`/${token}`),
  );
  const valid =
    !!document &&
    document.version === proof.version &&
    document.payload.status !== 'returned' &&
    approval?.status === 'approved' &&
    approval.personId === proof.personId &&
    approval.role === proof.role &&
    hash(approval.signature) === proof.digest;
  if (!valid || !document || !approval)
    return { valid: false as const, reason: 'no_longer_valid' as const };
  const payload = document.payload;
  const voucherIds = 'voucherIds' in payload ? payload.voucherIds : [payload.id];
  if (voucherId && !voucherIds.includes(voucherId))
    return { valid: false as const, reason: 'wrong_document' as const };
  const rows =
    'voucherIds' in payload
      ? await repo.documentsByIds(voucherId ? [voucherId] : voucherIds)
      : [document];
  const vouchers = rows.flatMap((row) => {
    if ('voucherIds' in row.payload) return [];
    const voucher = row.payload;
    return [
      {
        referenceNumber: voucher.referenceNumber ?? null,
        documentNumber: voucher.number,
        submittedAt:
          voucher.approvals.find((item) => item.role === 'requester' && item.status === 'approved')
            ?.at ?? null,
      },
    ];
  });
  if (!vouchers.length) return { valid: false as const, reason: 'wrong_document' as const };
  return {
    valid: true as const,
    name: proof.name,
    role: proof.role,
    employeeCode: approval.employeeCode ?? null,
    documentKind: 'voucherIds' in payload ? ('list' as const) : ('voucher' as const),
    documentNumber: proof.documentNumber,
    version: proof.version,
    approvedAt: proof.approvedAt,
    timeZone: 'Asia/Jakarta',
    vouchers,
  };
}
