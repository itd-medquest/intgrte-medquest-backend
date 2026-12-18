## Summary

This branch adds the Payment Voucher workflow and gives Finance a traceable way to resolve differences between uploaded PDF invoices and corrected sales invoices.

## Changes

- Enforce per-user workspace permissions and company-scoped PV assignments. Support user profiles, document version checks, idempotent commands and signature verification.
- Support vendor invoice extraction, voucher approvals and returns, Accurate purchase invoice synchronization, PV List processing and payment completion.
- Add CNY parsing, validation and two-decimal calculations. Keep amounts in their original currencies.
- Improve detection of wrapped Redeemed notes. Allow manual corrections with a reason and exclude redeemed benefits from sales delivery.
- Reconcile corrected lines, package discounts and tax against the source. Keep the original payment and calculate the outstanding balance or flag excess payment.
- Require explicit approval of the current discrepancies at submission. Record the actor, timestamp, findings and original and corrected amounts for audit. Unrelated validation failures still block submission.

## Database changes and deployment order

Compared with main, the backend adds eight MySQL tables in three migrations. These migrations create tables, constraints and an index. They do not drop tables, change existing columns or backfill business records. Environments already migrated through 0008 need no additional schema changes for CNY, QR branding or invoice corrections.

| Migration | Purpose |
| --- | --- |
| 0006_user_workspace_access | Adds `user_access_policies` for versioned workspace and menu grants. Existing users without a policy retain role defaults. An explicit empty grant list denies workspace access. |
| 0007_payment_voucher_workflow | Adds `pv_assignments` for roles and company scopes, `pv_commands` for idempotent commands, `pv_counters` for per-company numbering, `pv_documents` for versioned PV and PV List records, `pv_files` for attachment metadata and `pv_proofs` for signature verification. Adds company and document references and a company index. |
| 0008_user_profile | Adds `user_profiles` for employee codes, profile images, versions and update timestamps. |

1. Confirm the target MySQL database and back up both MySQL and the attachment directories. PV files live under `data/payment-vouchers` relative to the backend working directory. Keep that storage persistent across deployments.
2. From the matching backend checkout, install dependencies with `npm ci` and run `npm run db:migrate` against the target before starting the new API and workers. The migration runner applies pending migrations in order. Do not reset the database or run development seeds.
3. Verify the migration journal and all eight tables. Check an existing user's permissions, configure company assignments, and verify profile access. Confirm the Accurate destination and `RUN_PV_WORKER` setting before enabling delivery in SIT.
4. Deploy the matching frontend. Test file retrieval, voucher numbering and signature verification. Check a corrected invoice against its original payment and audit record.

## Rollback

Pause delivery and writes, preserve new records and files, and roll back the frontend, API and workers together. Leave the additive tables in place. If a migration stops partway, compare the schema with the migration journal before retrying. Restore a coordinated backup only after reconciling intervening writes and any transactions already delivered to Accurate.

## Validation

Backend build, TypeScript checks and all 382 backend tests passed. Regression tests cover source preservation, stale versions, corrected PDF previews, rejected submissions without consent, audit records and CNY precision.

## SIT checklist

- [ ] Verify access boundaries with different users and companies.
- [ ] Exercise return, revision, duplicate command handling and QR verification.
- [ ] Use an Accurate test destination to verify purchase and sales delivery, retries and payment reconciliation.
- [ ] Check mixed-currency PV Lists and confirm that completed payments retain their supporting documents.
