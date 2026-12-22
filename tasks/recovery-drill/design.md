# Guided recovery drill: design

Date: 2026-11-29. Branch `feat/recovery-drill` (based on `origin/release/0.6`). Source: decision 7 in the website DR/BCP plan (`tasks/dr-bcp-2026-11/plan.md`, commit 553f25a) and section 6 of the customer gap analysis.

Goal: a small wizard that rehearses an Intune recovery and leaves an audit record. Pick a backup and a scope, restore it as unassigned copies (same tenant or a lab tenant), time it, compare each created copy with its backup, and save a PDF log. The same run gives the measured RTO numbers for the website (decision 6).

## Scope

- Intune configuration only: the types the restore route can already create as copies (`restoreOrder()` in `src/shared/intune/registry.ts`). No Entra, Conditional Access or directory restore in a drill.
- Always copy mode, never replace, never assignments. Copies get a `[Drill]` name prefix so they are easy to find and are never mistaken for production objects.
- Target: the backup's own tenant, or another connected tenant (lab), using the existing `targetTenants` path of `/api/restore-backup`.
- Delete only through the confirmed "Delete drill copies" action, limited to the IDs the drill recorded. The PDF lists each copy's new object ID and whether it was deleted.
- Not in scope: Entra groups, CA, scheduled or recurring drills, emailing the PDF.

## Flow and data model

1. **Pick**: backup (list from storage), target tenant, items (reuse `/api/list-backup-contents` and the existing item picker). Cap: 50 items per drill.
2. **Run**: the renderer calls `/api/restore-backup` with `mode: "copy"`, `assignments: false`, a new optional `prefix: "[Drill]"` body field (today the prefix is not settable; the field accepts only that one value or the existing default, so nothing else changes), and a `progressId` for the existing progress poll. Timer: wall clock start and end in main, plus the server-measured `duration`.
3. **Verify** (new main-side action `drills/verify`): for each created object, `readLive(graph, type, newId)` in the target tenant, put the backup name back, drop assignments (and normalize `roleScopeTagIds` for a lab tenant, as `forOtherTenant()` does), then `compareObjects()` against the backup snapshot with the same secret redaction as View Changes. Result per item: `match`, `differs` (field list, values redacted), `missing` (read failed), or `notRestored` (restore failed or skipped, with reason). Read-only Graph calls with the scopes backup already holds.
4. **Record**: one `TenantRecords` entry per drill in a new `drills` domain: `{ id, startedAt, finishedAt, restoreSeconds, verifySeconds, totalSeconds, backupId, backupTakenAt, sourceTenantId, targetTenantId, appVersion, plan, operator (signed-in UPN, masked like the backup log), items: [{ path, type, name, sourceId, newId, restoreOutcome, verifyOutcome, differences }] }`. Kept 2 years, pruned like other records.
5. **PDF log** (jsPDF, `src/shared/pdf` blocks, same branding rules as other PDFs): cover (tenant, date, operator, version), KPI row (items, restored, matched, differs, failed; restore time, verify time, total time, items per minute; backup age at drill time as the RPO observed), facts (backup ID and timestamp, source and target tenant IDs, mode "unassigned copies, `[Drill]` prefix"), item table (type, name, source ID, new ID, restore result, verify result, start and end timestamps), differences section, "what this drill does not prove" box (assignments, group dependencies, external artifacts such as certificates and app content, decision time). Saved through the existing `reports:saveFile` dialog.
6. **History**: a small table of past drills on the same tab with a "Download PDF" per run (regenerated from the record).

## Permissions

No new Graph scopes. Restore uses the existing restore access check (`RestoreAccess`); verification reads with the backup read scopes. A lab target needs restore access in that tenant, as any copy to another tenant does today.

## Plan gating

New feature `recoveryDrill` (Pro). The drill's restore call still passes the existing restore gates (`fullRestore` for more than one item, `bulkActions` for another tenant). The drill tab shows the usual locked preview or `UpgradeNote` when a gate blocks.

## UX

A "Recovery drill" tab on Backup & Restore (`/portal/backup?tab=drill`), next to Restore. Four steps in one card: Backup and target, Items, Run (progress bar and live timer), Result (KPIs, item table, Save PDF log). Plain copy, no promise of an RTO: the result says "Measured in this drill".

## Tests

- Route: `prefix` accepts only the drill value, defaults unchanged, cross-tenant keeps working (`test/restore.test.ts`).
- Verify: match, differs (with secret redaction), missing, not restored; lab-tenant normalization (`test/feature-drills.test.ts` with `fake-graph`).
- Record and history: create, list, prune.
- PDF: text extraction contains IDs, timestamps, times, and no secret values (`test/pdf-text.ts`).
- Plan gates: the drill obeys the chosen gates (`test/plan-gates.test.ts`).
- Renderer: wizard steps and disabled states (`test/renderer-hooks`).
- Lab: one live drill in the lab tenant, same tenant and lab-to-lab if gating allows, screenshots for the PR, numbers recorded for the RTO guide.

## Decisions (Ugur, 2026-11-29)

1. Plan gate: a new `recoveryDrill` feature, lowest plan Pro. Community sees the locked preview.
2. Target tenant: restoring into another tenant stays MSP only (existing `bulkActions` gate). Pro drills run in the same tenant.
3. Cleanup: a confirmed "Delete drill copies" button. It deletes only the object IDs that this drill created and recorded, after an explicit confirmation, and skips any object that no longer carries the drill prefix.
4. Scope: Intune configuration only.

Public plan or pricing text for the feature goes in the PR description as a proposal only.

## As built (2026-11-29)

- Route: `POST /api/recovery-drill` with `run`, `delete-copies`, `get-status`, `get-drill`, `get-pdf` (`src/main/features/drills`). The run goes through the app's own `/api/restore-backup`, so the restore gates, disclaimer and audit events apply unchanged.
- `delete-copies` is a recovery action like a rollback: deleting a drill's own copies stays possible after a downgrade. Starting a drill needs `recoveryDrill` (Pro), and a drill into another tenant also needs `bulkActions` (MSP). Open for Ugur: confirm that cleanup should stay free. Limit: when the target tenant has no active license at all (for example after an MSP license expired for a lab tenant), the app cannot sign in to it for the cleanup and refuses with a clear message; the copy IDs are in the PDF log. Making that work needs the licensing recovery authorization extended to drills.
- The record is created before anything is read. Copy IDs are stored as soon as the restore reports them, and a drill still marked running at app start is closed as failed so its copies can be deleted.
- Partial results and results that stop at an approval step keep their copy ID. An approval at the create step is reported with a warning that the copy may appear later outside the drill.
- Encrypted OMA-URI values are never compared or stored. Stored error texts are redacted.
- Operator: the signed-in admin's display name, as other feature records store it (not masked).
- Retention: up to 200 drills per tenant. A drill whose copies may still be in the tenant is never pruned.
- Lab results: `tasks/recovery-drill/lab-drill-2026-11-29.md`.
