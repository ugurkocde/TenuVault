import { configuredSettingIds, explorerTenantSettings } from "./setting-usage"
import { SETTING_SCOPES } from "../../shared/intune/settings-explorer"
import { approvalMessage } from "../../shared/intune/approval"
import { matchesTenantPolicyName } from "../../shared/intune/policy-name"
import { randomUUID } from "node:crypto"
import { graphCaller, readLive, requesterContext, Restorer, type ApprovalContext, type GraphCall, type RestoreOutcome } from "../../portal/lib/policies/graph-restore"
import { INTERNAL_API_ORIGIN } from "../../shared/constants"
import { record, type RecordJson } from "../../shared/frameworks/policies"
import { normalizeBackupStatus } from "../../portal/lib/backup-health"
import { INTUNE_TYPES, typeForFolder, type Item } from "../../shared/intune/registry"
import { writeBlocker } from "../../shared/intune/restore-plan"
import { normalizeScope } from "../../shared/intune/scope"
import { policySettingIndex, settingLabel, VALIDATED_FOLDERS, validatePolicy } from "../../shared/oib/compare"
import { conflictPairs } from "../../shared/oib/conflicts"
import { extractOibId } from "../../shared/oib/manifest"
import { compareToTenant, policyVersion } from "../../shared/oib/match"
import { definitionIdsOf, describePolicy, policyChanges, type OibPolicyChanges, type OibPolicySettings } from "../../shared/oib/policy-settings"
import { replaceTenantVariables } from "../../shared/oib/variables"
import { AssignmentSpecError, BUILT_IN_TARGET_NAMES, REPORTS_SET_AS_DIRECT, alreadyTargeted, assignmentKey, assignmentsFor, excludesFor, assignsAnything, conflictingGroups, directAssignments, emptySpec, groupOf, mergeAssignments, oibScope, parseSpec, sameAssignments, writableAssignment, type OibAssignmentSpec } from "../../shared/oib/assignments"
import { installedRunObjects, isFullValidation, OIB_BACKUP_REUSE_MINUTES, OIB_PLATFORMS, type DeployItem, type OibApproval, type ReassignedObject, type RunObject, type UpdatedObject, type OibAssignmentSnapshot, type OibAssignMode, type OibPolicyAssignments, type OibBackupChoice, type OibBackupOptions, type OibComparison, type OibUpdateReview, type OibPlatform, type OibProgress, type OibRecentBackup, type OibRun, type PolicyValidation, type TenantPolicy, type UndoResult, type ValidationRun } from "../../shared/oib/types"
import { backupGaps, describeMissing, describeStatus, folderLabel } from "../backup/completeness"
import { oibIdentity, sameOibIdentity, type OibIdentity } from "../../shared/oib/identity"
import { activeOibCustomizations, annotateValidation, settingValueHash, tenantContentHash, versionAcceptance } from "./acceptance"
import { installedSnapshot, prepareUpgrade, resetSetting } from "./upgrade"
import { hashOf } from "../features/change-sets/model"
import { DOMAINS } from "../features/domains"
import { listInstalls, recordQuickStartInstall } from "../features/baseline-upgrades/service"
import { defaultSources } from "../features/baseline-upgrades/sources"
import type { CustomizationRecord } from "../features/standards/service"
import { createCustomization, listCustomizations, retireCustomization } from "../features/standards/service"
import { apiBody, type FeatureDeps } from "../features/deps"
import { withTenantWrite } from "../features/write-lock"
import { backupBeforeWrite } from "../backup/before-write"
import type { KeyValueStore } from "../storage/secure-store"
import { approvalCompletionWarning, onApprovalSettled, restoreApprovals, type ApprovalCompletion, type OibApprovalLink } from "../storage/restore-approvals"
import { FrameworkError, tokenFor } from "../frameworks/service"
import { settingNameOf } from "../../shared/intune/drift-format"
import { catalogNames, getSettingsCatalogEntry, searchSettingsCatalog, settingsCatalogCategories } from "../settings-catalog/catalog"
import { resolveSettingNames } from "../settings-catalog/names"
import { loadPack, oibDownloads, oibVersions, resolveMain, type LoadedPack } from "./source"
import { groupCounts } from "./group-counts"
import type { TenantRecords } from "../features/records"
import { isTenantConflictScan, type TenantConflictScan, type TenantConflictScanResult } from "../../shared/oib/tenant-conflicts"
import { scanTenantConflicts } from "./tenant-conflicts"
import { checkSpec, listFilters, lookupGroups, readCurrentAssignments, searchGroups } from "./assignments"

/**
 * OpenIntuneBaseline deployments, comparison and validation (the OIBDeployer flows).
 *
 * Deployments can back the tenant up first, create policies under their OIB names (assigned to the
 * device and user groups chosen for them, or unassigned) and update outdated policies in place
 * without touching their assignments. Manage assignments changes the assignments of deployed
 * policies. Every run keeps the IDs it created, the previous version of everything it updated and
 * the previous assignments of what it reassigned, so it can be undone. Comparison and validation
 * only read the tenant.
 */

const GRAPH_BETA = "https://graph.microsoft.com/beta/"
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OBJECT_ID = /^[A-Za-z0-9_-]{1,100}$/
const RUNS_KEPT = 20
/** How long after a write without a clear answer undo keeps its record while the policy still shows the old assignments. */
const PENDING_SETTLE_MS = 10 * 60_000
const VALIDATIONS_KEPT = 50
const MAX_HISTORY_CHARS = 16_000_000
const MAX_INVENTORY_PAGES = 1000
/** Backup folder names the backup routes write (and the dated folders of older versions). */
const BACKUP_FOLDER = /^(backup-\d{4}-\d{2}-\d{2}-\d{6}|\d{4}-\d{2}-\d{2})$/
/** Newest finished backups inspected for reuse; older ones are past the reuse window in practice. */
const RECENT_CANDIDATES = 3
/** Polling of the pre-change backup; tests shorten it. */
export const OIB_BACKUP_POLLING = { intervalMs: 2000 }
/** Graph answers a driver update profile create with a bare 403 when the tenant lacks the Windows Autopatch entitlement. */
const DRIVER_LICENSE_NOTE = "Driver update profiles need a Windows license with the Autopatch entitlement (Microsoft 365 Business Premium, E3, E5, F3, A3 or A5)."
const failure = (folder: string, error: string) =>
  folder === "DriverUpdateProfiles" && /^An error has occurred|forbidden/i.test(error) ? `${error.replace(/\.?\s*$/, ".")} ${DRIVER_LICENSE_NOTE}` : error

let features: FeatureDeps | undefined

export function setOibFeatures(deps: FeatureDeps | undefined): void {
  features = deps
}

let store: KeyValueStore | null = null
let workflowRecords: TenantRecords | null = null
const conflictScans = new Map<string, Promise<TenantConflictScanResult>>()
const savedConflictScans = new Map<string, { raw: string; scan: TenantConflictScan }>()
const progress = new Map<string, OibProgress>()

/** The encrypted app store that keeps runs and validation history; set once at startup. */
export function setOibStore(value: KeyValueStore | null, records: TenantRecords | null = null): void {
  if (value !== store) savedConflictScans.clear()
  store = value
  workflowRecords = records
}

// Multi Admin Approval

/**
 * Runs whose job is still writing. The job records what its own changes did, including one that
 * Intune approved straight away, so completions reported meanwhile only touch the run's approvals.
 */
const activeRuns = new Map<string, OibRun>()

/** The justification an admin entered for Multi Admin Approval; undefined when none was given. */
function justificationOf(value: unknown): string | undefined {
  if (value == null || value === "") return undefined
  if (typeof value !== "string" || !value.trim() || value.length > 700) throw new FrameworkError("Enter a justification of 1 to 700 characters.")
  return value.trim()
}

/**
 * Records a change that waits for Multi Admin Approval in the run, so the run (and its undo) is kept
 * until the change is completed, rejected or withdrawn. False when the outcome is not an approval
 * request TenuVault keeps (no signed-in requester, or another admin's request already holds the policy).
 */
function awaiting(run: OibRun, outcome: Pick<RestoreOutcome, "approvalId" | "approvalState">, link: OibApprovalLink): boolean {
  if (!outcome.approvalId || !outcome.approvalState) return false
  // Only a request that is still open and belongs to this change: Intune may answer with a request
  // another run (or a restore) already holds, and a quick status read may already show it rejected.
  const record = restoreApprovals(run.tenantId).find((entry) => entry.id === outcome.approvalId)
  if (!record || record.oib?.key !== link.key || ["completed", "rejected", "cancelled", "expired", "stale"].includes(record.status)) return false
  run.approvals = [...(run.approvals ?? []).filter((entry) => entry.key !== link.key), { key: link.key, name: link.name, action: link.action, state: outcome.approvalState }]
  return true
}

/**
 * Requests approval for writes a run sends itself (assignment changes and deletes). Only with an
 * interactive sign-in: an app-only token has no admin to request approval.
 */
function approverFor(graph: GraphCall, token: string, tenant: string, justification: string | undefined): Restorer | undefined {
  const approvalContext: ApprovalContext | undefined = requesterContext(token, tenant, justification)
  return approvalContext ? new Restorer(graph, { mode: "replace", assignments: true, approvalContext }) : undefined
}

/** Why a change answered with an approval request that this run does not hold was not made. */
const heldElsewhere = (outcome: Pick<RestoreOutcome, "approvalId" | "partial">) => outcome.approvalId && !outcome.partial
  ? "Intune already has an approval request for this change, or it was closed right away. Nothing was changed by this run; check Waiting for approval."
  : undefined

/**
 * Requests approval for one item of a run; a refusal (the policy changed since it was read) or a
 * failed read fails that item only, so the run goes on with the others.
 */
async function requestFor(approver: Restorer, request: Parameters<Restorer["requestApproval"]>[0]): Promise<RestoreOutcome> {
  try {
    return await approver.requestApproval(request)
  } catch (error) {
    return { success: false, path: request.path, retryable: false, error: `Approval could not be requested: ${message(error)}` }
  }
}

/** The message a change that waits for approval shows in a run's results. */
export function approvalNote(state: OibApproval["state"]): string {
  return state === "required" ? "Multi Admin Approval protects this policy. Enter a justification and submit it in Waiting for approval." : "Sent to Intune for approval. Complete it in Waiting for approval once a second admin approves it."
}

/** Applies a change to a saved run; a run whose job is still writing gets it in memory, when `active` allows. */
function updateRun(tenant: string, runId: string, change: (run: OibRun) => void, active: boolean): void {
  if (!store) return
  const live = activeRuns.get(runId)
  if (live) {
    if (active) change(live)
    return
  }
  const run = readRuns(tenant.toLowerCase()).find((entry) => entry.runId === runId)
  if (!run) return
  change(run)
  saveRun(run)
}

const upsert = <T extends { id: string }>(list: T[], value: T) => {
  const index = list.findIndex((entry) => entry.id.toLowerCase() === value.id.toLowerCase())
  if (index < 0) list.push(value)
  else list[index] = value
}
const without = <T extends { id: string }>(list: T[], id: string) => list.filter((entry) => entry.id.toLowerCase() !== id.toLowerCase())

/** Records what an approved change did in its run, so undo covers it like any other change. */
export function applyApprovedChange(run: OibRun, link: OibApprovalLink, outcome: ApprovalCompletion): void {
  // A later step of the same change (such as the assignments of a new policy) may wait for approval again.
  if (!outcome.approvalId) run.approvals = run.approvals?.filter((entry) => entry.key !== link.key)
  const id = outcome.policyId
  if (!id) return
  const warnings = outcome.warnings?.length ? { warnings: outcome.warnings } : {}
  const partial = !outcome.success
  switch (link.action) {
    case "create": {
      const planned = (link.entry as { assignment?: RunObject["assignment"] } | undefined)?.assignment
      const assigned = planned ? outcome.success ? { assignment: planned } : outcome.approvalId ? {} : { assignmentUnknown: true } : {}
      const copyOf = link.unassignedCopyOf ?? (link.fromExistingPolicy ? true as const : undefined)
      upsert(run.created, { folder: link.folder, id, name: link.name, ...(copyOf && { unassignedCopyOf: copyOf }), ...(partial ? { partial: true } : {}), ...warnings, ...assigned })
      break
    }
    case "update": {
      const entry = link.entry as Pick<UpdatedObject, "previousName" | "before"> | undefined
      upsert(run.updated, { folder: link.folder, id, name: link.name, previousName: entry?.previousName ?? link.name, ...(entry?.before ? { before: entry.before } : {}), ...(partial ? { partial: true } : {}), ...warnings })
      break
    }
    case "assign": {
      const entry = link.entry as ReassignedObject | undefined
      if (outcome.success && entry) upsert(run.reassigned ??= [], { ...entry, id })
      break
    }
    case "undo-remove":
      if (outcome.success) run.created = without(run.created, id)
      break
    case "undo-restore":
      if (outcome.success) run.updated = without(run.updated, id)
      break
    case "undo-reassign":
      if (outcome.success && run.reassigned) run.reassigned = without(run.reassigned, id)
      break
  }
  if (!outcome.success && !outcome.approvalId) run.failed.push({ name: link.name, error: `Completed after approval, but ${outcome.error ?? "a later step failed. Check the policy in Intune."}` })
}

onApprovalSettled({
  completed(record, outcome) {
    const link = record.oib
    if (link) updateRun(record.tenantId, link.runId, (run) => {
      applyApprovedChange(run, link, outcome)
      if (!outcome.success || outcome.approvalId || link.fromExistingPolicy || (link.action !== "create" && link.action !== "update")) return
      const change = (link.entry as { customization?: CustomizationOutcome } | undefined)?.customization
      void saveInstall(run).then(installId => {
        if (change) saveCustomizationOutcome(run, change, installId)
      }).catch(() => {
        updateRun(record.tenantId, link.runId, saved => {
          saved.failed.push({ name: link.name, error: "The approved change finished but its baseline or customizations could not be recorded." })
        }, false)
      })
    }, false)
  },
  completedOutside(record) {
    const link = record.oib
    const error = approvalCompletionWarning(record)
    if (link && error) updateRun(record.tenantId, link.runId, (run) => {
      run.approvals = run.approvals?.filter((entry) => entry.key !== link.key)
      run.failed.push({ name: link.name, error })
    }, true)
  },
  closed(record) {
    const link = record.oib
    if (!link) return
    // Another request for the same change (a later step) may still be open.
    const open = restoreApprovals(record.tenantId).some((entry) => entry.id !== record.id && entry.oib?.key === link.key && !["completed", "rejected", "cancelled", "expired"].includes(entry.status))
    if (!open) updateRun(record.tenantId, link.runId, (run) => { run.approvals = run.approvals?.filter((entry) => entry.key !== link.key) }, true)
  },
  submitted(record) {
    const link = record.oib
    if (link) updateRun(record.tenantId, link.runId, (run) => { run.approvals = run.approvals?.map((entry) => entry.key === link.key ? { ...entry, state: "submitted" } : entry) }, true)
  },
})

/** The commit Quick Start deployed when no other release was chosen. */
const QUICKSTART_PINNED_COMMIT = "616c4de853f975819f4d1106dc92fe620f4c78d6"

/**
 * Moves Quick Start runs (earlier versions) into the OpenIntuneBaseline history, so the policies
 * they created can still be undone here and recorded as installed baselines. Run IDs are kept.
 * The original records stay under quickstart:migrated:<tenant>; nothing is deleted. Saved OIB
 * framework workspaces are left untouched.
 */
export function migrateLegacyOibRuns(target: { keys(): string[]; get(key: string): string | null; set(key: string, value: string): void; delete(key: string): void }): void {
  for (const key of target.keys()) {
    if (!key.startsWith("quickstart:runs:")) continue
    const tenant = key.slice("quickstart:runs:".length)
    const text = target.get(key)
    let legacy: unknown
    try {
      legacy = JSON.parse(text ?? "[]")
    } catch {
      // Unreadable records are kept as they are rather than dropped.
      continue
    }
    if (!Array.isArray(legacy)) continue
    let existing: OibRun[] = []
    try {
      const parsed: unknown = JSON.parse(target.get(runsKey(tenant)) ?? "[]")
      if (Array.isArray(parsed)) existing = parsed as OibRun[]
    } catch {
      continue
    }
    const migrated = legacy.filter(record).flatMap((run): OibRun[] => {
      if (typeof run.runId !== "string" || !Array.isArray(run.created) || !run.created.length || existing.some((entry) => entry.runId === run.runId)) return []
      const platform = typeof run.platform === "string" && Object.hasOwn(OIB_PLATFORMS, run.platform) ? (run.platform as OibPlatform) : null
      if (!platform) return []
      const reference = typeof run.reference === "string" ? run.reference : "OpenIntuneBaseline Quick Start"
      const short = /([0-9a-f]{7})\s*$/.exec(reference)?.[1]
      return [{
        runId: run.runId, tenantId: tenant, createdAt: typeof run.createdAt === "string" ? run.createdAt : new Date(0).toISOString(), kind: "deploy", platform, reference,
        ...(short && QUICKSTART_PINNED_COMMIT.startsWith(short) ? { commit: QUICKSTART_PINNED_COMMIT } : {}), legacy: "quickstart",
        ...(typeof run.backupFolder === "string" ? { backupFolder: run.backupFolder } : {}), ...(typeof run.pilotGroupId === "string" ? { pilotGroupId: run.pilotGroupId } : {}),
        created: run.created.filter(record).flatMap((item) => typeof item.folder === "string" && typeof item.id === "string" && typeof item.name === "string"
          ? [{ folder: item.folder, id: item.id, name: item.name, ...(item.partial === true ? { partial: true } : {}), ...(Array.isArray(item.warnings) ? { warnings: item.warnings.map(String) } : {}) }] : []),
        updated: [], failed: Array.isArray(run.failed) ? run.failed.filter(record).map((entry) => ({ name: String(entry.name ?? ""), error: String(entry.error ?? "") })) : [],
        skipped: Array.isArray(run.skipped) ? run.skipped.filter(record).map((entry) => ({ name: String(entry.name ?? ""), reason: "Already in the tenant." })) : [],
      }]
    })
    const runs = [...migrated, ...existing].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    // Written before the legacy key moves, so an interrupted start migrates again next time.
    if (migrated.length) target.set(runsKey(tenant), JSON.stringify(runs))
    target.set(`quickstart:migrated:${tenant}`, text ?? "[]")
    target.delete(key)
  }
}

function platformOf(value: unknown): OibPlatform {
  if (typeof value !== "string" || !Object.hasOwn(OIB_PLATFORMS, value)) throw new FrameworkError("Choose a supported OpenIntuneBaseline platform.")
  return value as OibPlatform
}

function tenantOf(value: unknown): string {
  if (typeof value !== "string" || !GUID.test(value)) throw new FrameworkError("Select a signed-in tenant first.")
  return value.toLowerCase()
}

function requireStore(): KeyValueStore {
  if (!store) throw new FrameworkError("OpenIntuneBaseline history is not available.", 500)
  return store
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Tenant policies of the given registry folders, with the OIBID from each description. */
async function inventory(graph: GraphCall, folders: string[]): Promise<TenantPolicy[]> {
  const result: TenantPolicy[] = []
  for (const folder of new Set(folders)) {
    const type = typeForFolder(folder)
    if (!type) continue
    let next: string | undefined = `${type.path}?$select=id,${type.nameKey},description`
    // Settings Catalog pages hold 25 policies; a listing cut short would report deployed policies as missing.
    for (let page = 0; next; page++) {
      if (page >= MAX_INVENTORY_PAGES) throw new FrameworkError(`Tenant ${type.label} could not be read completely (more than ${MAX_INVENTORY_PAGES} pages).`, 502)
      const response = await graph("GET", next)
      if (response.status >= 300) throw new FrameworkError(`Tenant ${type.label} could not be read (${response.status}).`, response.status === 403 ? 403 : 502)
      for (const entry of Array.isArray(response.body.value) ? (response.body.value as Item[]) : []) {
        const name = entry[type.nameKey]
        if (typeof entry.id === "string" && typeof name === "string") result.push({ id: entry.id, name, folder, oibId: extractOibId(entry.description) })
      }
      const link = response.body["@odata.nextLink"]
      // A continuation link this reader cannot follow means the inventory is incomplete:
      // fail the read instead of reporting the policies past this page as missing.
      if (link != null && link !== "" && !(typeof link === "string" && link.startsWith(GRAPH_BETA))) throw new FrameworkError(`Tenant ${type.label} could not be read completely (unexpected continuation link).`, 502)
      next = typeof link === "string" && link ? link.slice(GRAPH_BETA.length) : undefined
    }
  }
  return result
}

const packFolders = (pack: LoadedPack) => [...new Set([...pack.items.values()].map((item) => item.folder))]

const comparisonsKey = (tenant: string) => `oib:comparisons:${tenant}`

function readComparisons(tenant: string): OibComparison[] {
  try {
    const comparisons: unknown = JSON.parse(requireStore().get(comparisonsKey(tenant)) ?? "[]")
    return Array.isArray(comparisons) ? comparisons as OibComparison[] : []
  } catch {
    return []
  }
}

function saveComparison(comparison: OibComparison): void {
  const comparisons = readComparisons(comparison.tenantId).filter(saved => saved.platform !== comparison.platform)
  comparisons.push(comparison)
  requireStore().set(comparisonsKey(comparison.tenantId), JSON.stringify(comparisons.sort((a, b) => a.comparedAt.localeCompare(b.comparedAt))))
}

export function listComparisons(tenantId: unknown): OibComparison[] {
  return readComparisons(tenantOf(tenantId))
}

const assignmentSnapshotsKey = (tenant: string) => `oib:assignment-snapshots:${tenant}`

function readAssignmentSnapshots(tenant: string): OibAssignmentSnapshot[] {
  try {
    const snapshots: unknown = JSON.parse(requireStore().get(assignmentSnapshotsKey(tenant)) ?? "[]")
    return Array.isArray(snapshots) ? snapshots as OibAssignmentSnapshot[] : []
  } catch {
    return []
  }
}

function saveAssignmentSnapshot(snapshot: OibAssignmentSnapshot): void {
  const snapshots = readAssignmentSnapshots(snapshot.tenantId).filter(saved => saved.platform !== snapshot.platform)
  snapshots.push(snapshot)
  requireStore().set(assignmentSnapshotsKey(snapshot.tenantId), JSON.stringify(snapshots.sort((a, b) => a.platform.localeCompare(b.platform))))
}

export function listAssignmentSnapshots(tenantId: unknown): OibAssignmentSnapshot[] {
  return readAssignmentSnapshots(tenantOf(tenantId))
}

const conflictScanKey = (tenant: string) => `oib:tenant-conflicts:${tenant}`

function savedConflictScan(tenant: string): TenantConflictScan | null {
  const raw = requireStore().get(conflictScanKey(tenant))
  const cached = savedConflictScans.get(tenant)
  if (cached && cached.raw === raw) return cached.scan
  savedConflictScans.delete(tenant)
  if (!raw) return null
  let result: unknown
  try { result = JSON.parse(raw) } catch { throw new FrameworkError("The saved conflict scan could not be read. Run a new scan.", 500) }
  if (!isTenantConflictScan(result) || result.tenantId !== tenant) throw new FrameworkError("The saved conflict scan could not be read. Run a new scan.", 500)
  savedConflictScans.set(tenant, { raw, scan: result })
  return result
}

function conflictCoverageRegressed(previous: TenantConflictScan, scan: TenantConflictScan): boolean {
  const coverage = new Map(scan.coverage.map(entry => [entry.folder, entry]))
  return previous.coverage.some(entry => {
    const current = coverage.get(entry.folder)
    return (entry.status === "read" && (!current || current.status === "unreadable")) ||
      (current?.read ?? 0) * 2 < entry.read
  })
}

async function conflictScan(body: RecordJson): Promise<TenantConflictScanResult> {
  const tenant = tenantOf(body.tenantId)
  if (typeof body.appId !== "string" || !/^[a-f0-9-]{36}$/i.test(body.appId)) throw new FrameworkError("Select a signed-in tenant first.")
  const targetStore = requireStore()
  if (!workflowRecords) throw new FrameworkError("Custom-baseline deployment history is unavailable; policy origins cannot be checked.", 500)
  const running = conflictScans.get(tenant)
  if (running) return running
  const result = runConflictScan(body, tenant, targetStore, workflowRecords).finally(() => conflictScans.delete(tenant))
  conflictScans.set(tenant, result)
  return result
}

async function runConflictScan(body: RecordJson, tenant: string, targetStore: KeyValueStore, records: TenantRecords): Promise<TenantConflictScanResult> {
  const graph = graphCaller((await tokenFor(body)).token, fetch, { tenant, refreshToken: async () => (await tokenFor(body, true)).token })
  const scan = await scanTenantConflicts(graph, tenant, records, readComparisons(tenant), readRuns(tenant))
  let previous: TenantConflictScan | null = null
  try {
    previous = savedConflictScan(tenant)
  } catch (error) {
    // A fresh scan can replace an invalid cache.
    if (!(error instanceof FrameworkError)) throw error
  }
  if (previous && conflictCoverageRegressed(previous, scan)) {
    return { ...scan, saved: false, warning: "This scan could not read everything, so the previous complete scan was kept." }
  }
  targetStore.set(conflictScanKey(tenant), JSON.stringify(scan))
  return { ...scan, saved: true }
}

async function assignmentSnapshot(body: RecordJson): Promise<OibAssignmentSnapshot> {
  const tenant = tenantOf(body.tenantId)
  const platform = platformOf(body.platform)
  if (!Array.isArray(body.items) || body.items.length > 200) throw new FrameworkError("The assignment snapshot selection is invalid.")
  const targets = body.items.length ? assignTargets(body.items) : []
  const pack = await loadPack(platform, body.commit, body.tag)
  const assignments = targets.length ? await readAssignments(body) : { policies: [], groupNames: {}, filterNames: {}, groupsReadable: true }
  const policies = assignments.policies
  const snapshot: OibAssignmentSnapshot = {
    tenantId: tenant,
    platform,
    commit: pack.catalog.commit,
    reference: pack.catalog.reference,
    readAt: new Date().toISOString(),
    deployed: targets.length,
    assigned: policies.filter(policy => policy.assignments && (policy.assignments.length > 0 || policy.inherited > 0)).length,
    unassigned: policies.filter(policy => policy.assignments && policy.assignments.length === 0 && policy.inherited === 0).length,
    unreadable: targets.length - policies.filter(policy => policy.assignments !== undefined && !policy.error).length,
  }
  saveAssignmentSnapshot(snapshot)
  return snapshot
}

async function compare(body: RecordJson): Promise<OibComparison> {
  const platform = platformOf(body.platform)
  const tenant = tenantOf(body.tenantId)
  const pack = await loadPack(platform, body.commit, body.tag)
  const { token } = await tokenFor(body)
  const graph = graphCaller(token)
  const tenantPolicies = await inventory(graph, packFolders(pack))
  const { matches, deprecated } = compareToTenant(pack.catalog.policies, pack.catalog.deprecated, managedPolicies(tenant, tenantPolicies))
  const now = features?.now() ?? new Date()
  const records = features ? listCustomizations(features, tenant) : []
  const candidates = matches.filter(match => match.status === "outdated" && match.tenant &&
    activeOibCustomizations(records, { platform, oibId: match.tenant.oibId, policyBaseName: oibIdentity(platform, match.tenant.name, undefined).policyBaseName }, now)
      .some(entry => entry.kind === "policy-version" && entry.tenantPolicyVersion === match.tenantVersion))
  for (let i = 0; i < candidates.length; i += 2) {
    await Promise.all(candidates.slice(i, i + 2).map(async match => {
      const target = match.tenant!
      try {
        const observed = await versionEvidence(graph, platform, target)
        if (observed.version === match.tenantVersion) match.accepted = versionAcceptance(records, observed.identity, observed.version, observed.hash, now)
      } catch {
        // An unreadable policy cannot be confirmed as accepted.
      }
    }))
  }
  const deployedOibIds = new Set(tenantPolicies.flatMap(policy => policy.oibId ? [policy.oibId] : []))
  const policyBySource = new Map(pack.catalog.policies.map(policy => [policy.source, policy]))
  for (const match of matches) {
    const policy = policyBySource.get(match.source)
    if (policy?.oibId && match.status !== "missing") deployedOibIds.add(policy.oibId)
  }
  const comparison: OibComparison = {
    tenantId: tenant, platform, commit: pack.catalog.commit, reference: pack.catalog.reference,
    comparedAt: new Date().toISOString(), tenantPolicyCount: tenantPolicies.length, matches, deprecated,
    manifestListsConflicts: pack.catalog.manifestListsConflicts,
    conflicts: conflictPairs(pack.catalog.policies).map(pair => ({
      ...pair,
      deployed: deployedOibIds.has(pair.first.oibId) && deployedOibIds.has(pair.second.oibId),
    })),
  }
  saveComparison(comparison)
  return comparison
}

// Policy settings, read only

/** The pack policy a request names by its repository path. */
async function packPolicy(body: RecordJson) {
  const platform = platformOf(body.platform)
  const tenant = tenantOf(body.tenantId)
  if (typeof body.source !== "string" || !body.source) throw new FrameworkError("Choose an OpenIntuneBaseline policy.")
  const pack = await loadPack(platform, body.commit, body.tag)
  const policy = pack.items.get(body.source)
  if (!policy) throw new FrameworkError(`${body.source} is not part of this OIB pack.`)
  // The tenant ID stands in for %OrganizationId%, as it does when the policy is deployed.
  return { tenant, policy: { ...policy, snapshot: replaceTenantVariables(policy.snapshot, tenant) } }
}

/**
 * Display names of the Settings Catalog settings in the policies: from the published catalog,
 * then Graph for what it does not hold. Names only make the list easier to read, so a failed
 * lookup is not an error: `missing` says that some or all names could not be read, and those
 * settings fall back to names from their IDs. Graph (and so a token) is only used when needed.
 */
async function namesFor(graph: () => Promise<GraphCall>, folder: string, ...policies: Item[]) {
  if (folder !== "ConfigurationPolicies") return { names: undefined, missing: false }
  const ids = definitionIdsOf(...policies)
  if (!ids.length) return { names: undefined, missing: false }
  try {
    const { names, failed } = await resolveSettingNames(ids, graph)
    return { names, missing: failed }
  } catch {
    return { names: undefined, missing: true }
  }
}

/** The settings of one OIB policy, to read before deploying it. The tenant is only read for setting names. */
async function policySettings(body: RecordJson): Promise<OibPolicySettings> {
  const { policy } = await packPolicy(body)
  const { names, missing } = await namesFor(async () => graphCaller((await tokenFor(body)).token), policy.folder, policy.snapshot)
  return { ...describePolicy(policy, names), ...(missing ? { namesMissing: true } : {}) }
}

/** What updating a tenant policy in place to this OIB policy would change. Only reads the tenant. */
async function policyChangesFor(body: RecordJson): Promise<OibPolicyChanges> {
  const { policy } = await packPolicy(body)
  if (typeof body.targetId !== "string" || !OBJECT_ID.test(body.targetId)) throw new FrameworkError("Choose the tenant policy to compare.")
  const type = typeForFolder(policy.folder)
  if (!type) throw new FrameworkError("This policy type cannot be read.")
  // Types Policy Validation does not compare are answered without reading the tenant.
  if (!VALIDATED_FOLDERS.includes(policy.folder)) return policyChanges(policy, { id: body.targetId, name: body.targetId, policy: {} })
  const graph = graphCaller((await tokenFor(body)).token)
  const live = await readLive(graph, type, body.targetId)
  if (!live) throw new FrameworkError("The tenant policy no longer exists. Compare again.", 404)
  const name = live[type.nameKey] ?? live.displayName ?? live.name
  const { names, missing } = await namesFor(async () => graph, policy.folder, policy.snapshot, live)
  return { ...policyChanges(policy, { id: body.targetId, name: typeof name === "string" ? name : body.targetId, policy: live }, names), ...(missing ? { namesMissing: true } : {}) }
}

// Runs

const runsKey = (tenant: string) => `oib:runs:${tenant}`

function readRuns(tenant: string): OibRun[] {
  try {
    const runs: unknown = JSON.parse(requireStore().get(runsKey(tenant)) ?? "[]")
    return Array.isArray(runs) ? (runs as OibRun[]) : []
  } catch {
    return []
  }
}

/** Copies belong to deployment history and should not become the target of an update or drift fix. */
function managedPolicies(tenant: string, policies: TenantPolicy[]): TenantPolicy[] {
  const copies = new Set(readRuns(tenant).flatMap(run => run.created.filter(policy => policy.unassignedCopyOf)
    .map(policy => `${policy.folder}:${policy.id.toLowerCase()}`)))
  return policies.filter(policy => !copies.has(`${policy.folder}:${policy.id.toLowerCase()}`))
}

/**
 * Saves a run, replacing an earlier version of it; a run with nothing left to undo is removed.
 * The latest RUNS_KEPT runs of deployments and fixes, and as many assignment changes, are kept within MAX_HISTORY_CHARS. Runs migrated from Quick Start
 * are outside that limit: they are small (IDs only) and are the only record of what those
 * deployments created, so they stay until they are undone.
 */
function saveRun(run: OibRun, prune = true): void {
  let runs = readRuns(run.tenantId).filter((r) => r.runId !== run.runId)
  if (run.created.length || run.updated.length || run.reassigned?.length || run.approvals?.length) runs.push(run)
  const legacy = runs.filter((r) => r.legacy === "quickstart")
  // A run with a write whose outcome is not known yet is never pruned; nor is anything while a
  // write is about to be sent (prune false), so a refused write cannot cost an older run its undo.
  // Nor is a run with a change waiting for approval: completing it records the change in that run.
  const pinned = (r: OibRun) => !prune || !!r.reassigned?.some((item) => item.pending) || !!r.approvals?.length
  // Assignment changes keep their own RUNS_KEPT, so reassigning often never pushes out a deployment's undo.
  const kept = (assign: boolean) => {
    const own = runs.filter((r) => r.legacy !== "quickstart" && (r.kind === "assign") === assign)
    const prunable = own.filter((r) => !pinned(r))
    const keep = new Set(prunable.slice(-RUNS_KEPT))
    return own.filter((r) => pinned(r) || keep.has(r))
  }
  let recent = [...kept(false), ...kept(true)].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const combine = () => [...legacy, ...recent].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  let json = JSON.stringify(combine())
  // The run being saved is never the one size cleanup removes: its undo record is the reason for saving.
  const removable = (r: OibRun) => !pinned(r) && r.runId !== run.runId
  while (json.length > MAX_HISTORY_CHARS && prune && recent.some(removable)) {
    const oldest = recent.findIndex(removable)
    recent = recent.filter((_, index) => index !== oldest)
    json = JSON.stringify(combine())
  }
  requireStore().set(runsKey(run.tenantId), json)
}

/** A run without the saved previous versions, which stay in the main process. */
function publicRun(run: OibRun): OibRun {
  return { ...run, updated: run.updated.map(({ before: _before, ...rest }) => rest), ...(run.reassigned ? { reassigned: run.reassigned.map(({ previous: _previous, applied: _applied, ...rest }) => rest) } : {}) }
}

export function listRuns(tenantId: unknown): OibRun[] {
  return readRuns(tenantOf(tenantId)).reverse().map(publicRun)
}

const post = async (path: string, payload: Record<string, unknown>) => {
  const response = await fetch(`${INTERNAL_API_ORIGIN}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
  const json: unknown = await response.json().catch(() => ({}))
  return { ok: response.ok, status: response.status, json: record(json) ? json : {} }
}

const errorText = (json: RecordJson) => (typeof json.details === "string" ? json.details : typeof json.error === "string" ? json.error : "")

/** The body for the app's storage routes, with the tenant's delegated credentials (see apiBody). */
const storageBody = (body: RecordJson, tenant: string, extra: Record<string, unknown> = {}) => apiBody(tenant, { clientId: String(body.appId ?? ""), storageAccountName: String(body.storageAccountName ?? "") }, extra)

const hasStorage = (body: RecordJson) => typeof body.storageAccountName === "string" && !!body.storageAccountName && typeof body.appId === "string" && !!body.appId

/** Registry folders a request names, each exactly as the registry spells it. */
function foldersOf(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > INTUNE_TYPES.length) throw new FrameworkError("Name the policy types the deployment writes.")
  const folders = [...new Set(value)]
  if (!folders.every((folder) => typeof folder === "string" && typeForFolder(folder)?.folder === folder)) throw new FrameworkError("Unknown policy type.")
  return folders as string[]
}

function backupChoice(value: unknown): OibBackupChoice {
  if (value === undefined || value === true) return { mode: "new" }
  if (value === false) return { mode: "none" }
  if (record(value)) {
    if (value.mode === "new" || value.mode === "none") return { mode: value.mode }
    if (value.mode === "reuse" && typeof value.folder === "string" && BACKUP_FOLDER.test(value.folder)) return { mode: "reuse", folder: value.folder }
  }
  throw new FrameworkError("Choose whether to back up now, reuse a recent backup or skip the backup.")
}

interface BackupListing { id: string; timestamp: string; status?: unknown }

/** This tenant's backups, newest first, through the app's own listing route. */
async function tenantBackups(body: RecordJson, tenant: string): Promise<BackupListing[]> {
  const listed = await post("/api/list-backups", storageBody(body, tenant))
  if (!listed.ok) throw new FrameworkError(`The backups of this tenant could not be listed. ${errorText(listed.json)}`.trim(), listed.status === 403 ? 403 : 502)
  return (Array.isArray(listed.json.backups) ? (listed.json.backups as unknown[]) : [])
    .filter((entry): entry is BackupListing => record(entry) && typeof entry.id === "string" && typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp)))
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
}

/**
 * How a listed backup covers the given folders, from its metadata.json. Null when the backup is not
 * recorded as this tenant's: backups from versions that did not record the tenant are never reused.
 */
async function inspectBackup(body: RecordJson, tenant: string, backup: BackupListing, folders: string[]): Promise<OibRecentBackup | null> {
  const contents = await post("/api/list-backup-contents", storageBody(body, tenant, { backupId: backup.id }))
  if (!contents.ok) throw new FrameworkError(`The backup ${backup.id} could not be read. ${errorText(contents.json)}`.trim(), 502)
  const metadata = record(contents.json.content) ? contents.json.content.metadata : undefined
  if (!record(metadata) || typeof metadata.TenantId !== "string" || metadata.TenantId.toLowerCase() !== tenant) return null
  const gaps = backupGaps(metadata, folders)!
  const duration = typeof metadata.DurationSeconds === "number" && metadata.DurationSeconds > 0 ? metadata.DurationSeconds * 1000 : 0
  const completed = Date.parse(backup.timestamp) + duration
  const reason = [gaps.succeeded ? "" : `The backup is not complete (${describeStatus(gaps)}).`, gaps.missing.length ? `${describeMissing(gaps)}.` : ""].filter(Boolean).join(" ")
  return {
    folder: backup.id, completedAt: new Date(completed).toISOString(), ageMinutes: Math.max(0, Math.floor((Date.now() - completed) / 60_000)),
    complete: gaps.succeeded && !gaps.missing.length, missing: gaps.missing.flatMap((entry) => entry.folders).map(folderLabel), ...(reason ? { reason } : {}),
  }
}

/** The newest finished backup of the tenant, for the backup choice before a deployment or fix. */
async function backupOptions(body: RecordJson): Promise<OibBackupOptions> {
  const tenant = tenantOf(body.tenantId)
  const folders = foldersOf(body.folders)
  if (!hasStorage(body)) return { recent: null }
  // A failed or cancelled backup holds only part of the tenant, so it never hides an older finished one.
  const finished = (await tenantBackups(body, tenant)).filter((backup) => !["running", "incomplete", "failed", "cancelled"].includes(normalizeBackupStatus(backup)))
  for (const backup of finished.slice(0, RECENT_CANDIDATES)) {
    // A backup that cannot be read is passed over, like one recorded for another tenant.
    const recent = await inspectBackup(body, tenant, backup, folders).catch(() => null)
    if (recent) return { recent }
  }
  return { recent: null }
}

/** Accepts a backup chosen for reuse only after checking it here; nothing the renderer says about it is trusted. */
async function requireReusable(body: RecordJson, tenant: string, folder: string, folders: string[]): Promise<void> {
  const backup = (await tenantBackups(body, tenant)).find((entry) => entry.id === folder)
  const found = backup ? await inspectBackup(body, tenant, backup, folders) : null
  if (!found) throw new FrameworkError(`The backup ${folder} is not recorded as this tenant's backup, so nothing was changed. Back up now instead.`)
  if (!found.complete) throw new FrameworkError(`The backup ${folder} does not hold a complete copy of the policy types this run changes, so nothing was changed. ${found.reason ?? ""} Back up now instead.`.replace(/\s+/g, " ").trim())
  if (found.ageMinutes > OIB_BACKUP_REUSE_MINUTES) throw new FrameworkError(`The backup ${folder} is more than 24 hours old, so nothing was changed. Back up now instead.`)
}

/**
 * Backs up the policy types a run writes through the app's own backup route and waits for it.
 * Returns the backup folder; any failure, or a backup that is not complete for those types,
 * stops the run before a policy changes.
 */
async function backUp(body: RecordJson, tenant: string, folders: string[], report: (update: Partial<OibProgress> & { stage: string }) => void): Promise<string> {
  const scope = normalizeScope({ excluded: INTUNE_TYPES.map((type) => type.folder).filter((folder) => !folders.includes(folder)) })
  return backupBeforeWrite({
    tenant, workflow: "oib",
    post: (path, extra) => post(path, path === "/api/list-backup-contents" ? storageBody(body, tenant, extra) : extra),
    startBody: { tenantId: body.tenantId!, appId: body.appId!, storageAccountName: body.storageAccountName!, scope },
    folders,
    now: Date.now,
    polling: { intervalMs: OIB_BACKUP_POLLING.intervalMs, timeoutMs: 60 * 60_000, sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)) },
    error: (message, status) => new FrameworkError(message, status),
    report,
  })
}

/**
 * The backup a run asked for: a new one of the folders it writes, or the chosen recent one checked
 * again. Any failure here is marked as a backup failure (code "backup"), so the renderer can stop
 * the tenant's remaining platforms and offer a retry without reading the message.
 */
async function backupStage(body: RecordJson, tenant: string, backup: OibBackupChoice, written: string[], report: (update: Partial<OibProgress> & { stage: string }) => void): Promise<string | undefined> {
  try {
    if (backup.mode === "new") {
      report({ stage: "Backing up the tenant" })
      return await backUp(body, tenant, written, report)
    }
    if (backup.mode === "reuse") {
      report({ stage: "Checking the chosen backup" })
      await requireReusable(body, tenant, backup.folder, written)
      return backup.folder
    }
    return undefined
  } catch (error) {
    const failure = error instanceof FrameworkError ? error : new FrameworkError(`The backup could not be taken, so nothing was changed. ${message(error)}`, 502)
    failure.code = "backup"
    throw failure
  }
}

/** Progress of one running job under its key; every update keeps the job's kind and start time. */
function tracker(key: string, kind: OibProgress["kind"]) {
  const startedAt = new Date().toISOString()
  return (update: Partial<OibProgress> & { stage: string }) => {
    progress.set(key, { done: 0, total: 0, ...update, kind, startedAt })
  }
}

function deployItems(value: unknown, kind: OibRun["kind"]): DeployItem[] {
  if (!Array.isArray(value) || !value.length || value.length > 200) throw new FrameworkError("Select between 1 and 200 policies.")
  if (kind === "fix" && value.length !== 1) throw new FrameworkError("Fix one policy at a time.")
  const sources = new Set<string>()
  const targets = new Set<string>()
  return value.map((entry): DeployItem => {
    if (!record(entry) || typeof entry.source !== "string" || (entry.mode !== "create" && entry.mode !== "update")) throw new FrameworkError("The policy selection is invalid.")
    if (kind === "fix" && entry.mode !== "update") throw new FrameworkError("Choose a deployed policy to fix.")
    if (sources.has(entry.source)) throw new FrameworkError("A policy is selected twice.")
    sources.add(entry.source)
    if (entry.mode === "create") return { source: entry.source, mode: "create" }
    if (typeof entry.targetId !== "string" || !OBJECT_ID.test(entry.targetId)) throw new FrameworkError("Choose the tenant policy to update.")
    if (targets.has(entry.targetId.toLowerCase())) throw new FrameworkError("Two policies would update the same tenant policy.")
    targets.add(entry.targetId.toLowerCase())
    const review = entry.mergeReview
    if (review != null && (!record(review) || typeof review.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(review.fingerprint) ||
      !record(review.choices) || Object.values(review.choices).some(choice => choice !== "local" && choice !== "upstream"))) {
      throw new FrameworkError("Review the update choices again.")
    }
    const fixSetting = entry.fixSetting
    if (fixSetting != null && (kind !== "fix" || typeof fixSetting !== "string" || !fixSetting || fixSetting.length > 500)) throw new FrameworkError("Choose a setting to reset.")
    return { source: entry.source, mode: "update", targetId: entry.targetId,
      ...(review != null && { mergeReview: review as DeployItem["mergeReview"] }), ...(typeof fixSetting === "string" && { fixSetting }) }
  })
}

/** An assignment spec from a request, with its problems as FrameworkErrors. */
function specOf(value: unknown): OibAssignmentSpec {
  try {
    return parseSpec(value)
  } catch (error) {
    if (error instanceof AssignmentSpecError) throw new FrameworkError(error.message)
    throw error
  }
}

/**
 * The groups a deployment assigns its new policies to, or undefined when they stay unassigned. A
 * pilot group (the single field of earlier versions) assigns every new policy to that group.
 */
function deploySpec(body: RecordJson, kind: OibRun["kind"]): OibAssignmentSpec | undefined {
  const pilot = body.pilotGroupId == null || body.pilotGroupId === "" ? undefined : body.pilotGroupId
  if (pilot !== undefined && (kind !== "deploy" || typeof pilot !== "string" || !GUID.test(pilot))) throw new FrameworkError("The pilot group must be an Entra group object ID.")
  if (body.assignments == null) return pilot ? { ...emptySpec(), deviceGroups: [{ id: pilot.toLowerCase() }], userGroups: [{ id: pilot.toLowerCase() }] } : undefined
  if (kind !== "deploy" || pilot !== undefined) throw new FrameworkError("Assignments are chosen for the new policies of a deployment.")
  // Checked against the tenant even when it assigns nothing, so a wrong group or filter is never accepted.
  return specOf(body.assignments)
}

interface CustomizationOutcome {
  kept: { id: string; version: number }[]
  retired: { id: string; version: number }[]
  identity: OibIdentity
  name: string
  reference: string
}

async function saveInstall(run: OibRun, pack?: LoadedPack): Promise<string | null> {
  if (!features || (run.kind !== "deploy" && run.kind !== "fix")) return null
  const recorded = run.kind === "fix" ? run.created.filter(entry => !entry.unassignedCopyOf) : installedRunObjects(run)
  if (!recorded.some(entry => !entry.partial)) return null
  const sources = {
    ...defaultSources,
    runs: () => [run],
    ...(pack && { pack: async () => ({ ...pack.catalog, items: [...pack.items.values()] }) }),
  }
  const install = await recordQuickStartInstall(features, sources, run.tenantId, run.runId, features.actor(run.tenantId)?.id ?? null, true)
  return install.id
}

function saveCustomizationOutcome(run: OibRun, change: CustomizationOutcome, installId: string | null) {
  if (!features) return
  const actor = features.actor(run.tenantId)?.id ?? null
  const records = new Map(listCustomizations(features, run.tenantId).map(record => [record.id, record]))
  for (const entry of change.retired) {
    const current = records.get(entry.id)
    if (current?.status === "active" && current.version === entry.version) {
      retireCustomization(features, run.tenantId, entry.id, run.kind === "fix" ? "Reset to the baseline." : "The baseline no longer contains this setting.", actor)
    }
  }
  for (const entry of change.kept) {
    const current = records.get(entry.id)
    if (current?.status !== "active" || current.version !== entry.version) continue
    features.records.update<CustomizationRecord>(DOMAINS.customizations, run.tenantId, entry.id, record => ({
      ...record, ...(record.source === "oib" && { ...change.identity, oibVersion: policyVersion(change.name) }), policyName: change.name,
      baselineReference: change.reference, installId: installId ?? record.installId, version: record.version + 1,
    }), { actor, reason: "Carried the customization into the new baseline version." })
  }
}

async function planUpdate(tenant: string, pack: LoadedPack, item: DeployItem, before: Item) {
  const policy = pack.items.get(item.source)!
  const meta = pack.catalog.policies.find(entry => entry.source === item.source)!
  const snapshot = replaceTenantVariables(policy.snapshot, tenant)
  const type = typeForFolder(policy.folder)!
  const platform = pack.catalog.platform
  const localName = String(before[type.nameKey] ?? before.displayName ?? before.name ?? item.targetId)
  const identity = oibIdentity(platform, localName, before.description)
  const deps = features
  const now = deps?.now() ?? new Date()
  const all = deps ? listCustomizations(deps, tenant) : []
  const records = activeOibCustomizations(all, identity, now)
  if (deps) {
    const installIds = new Set(listInstalls(deps, tenant).filter(install => install.policies.some(entry => entry.objectId === item.targetId)).map(install => install.id))
    records.push(...all.filter(record => !record.source && record.status === "active" &&
      (!record.expiresAt || Date.parse(record.expiresAt) > now.getTime()) &&
      (!record.installId || installIds.has(record.installId)) &&
      !!record.policyName && sameOibIdentity(oibIdentity(platform, record.policyName, undefined), identity)))
  }
  const base = await installedSnapshot(platform, meta, item.targetId!, localName, before, tenant, listRuns(tenant))
  const plan = prepareUpgrade(policy.folder, base, before, snapshot, records, item.mergeReview?.choices)
  return { ...plan, records, name: policy.name }
}

function duplicateCopyReason(existing: TenantPolicy[], policy: { folder: string; name: string; snapshot: Item }, manifestId: string | undefined, targetId: string): string | undefined {
  const oibId = manifestId ?? extractOibId(policy.snapshot.description)
  const clash = existing.find(entry => entry.folder === policy.folder &&
    (matchesTenantPolicyName(entry, policy.name, targetId) ||
      (oibId && entry.oibId === oibId && entry.id.toLowerCase() !== targetId.toLowerCase())))
  if (clash) return `An unassigned copy named ${clash.name} already exists`
}

async function reviewUpdates(body: RecordJson): Promise<OibUpdateReview> {
  const tenant = tenantOf(body.tenantId)
  const pack = await loadPack(platformOf(body.platform), body.commit, body.tag)
  const kind = body.kind === "fix" ? "fix" : "deploy"
  const items = deployItems(body.items, kind).filter(item => item.mode === "update").map(item => {
    const policy = pack.items.get(item.source)
    if (!policy) throw new FrameworkError("This policy is not part of the selected OIB pack.")
    const oibId = pack.catalog.policies.find(entry => entry.source === item.source)?.oibId
    return { item, policy, oibId }
  })
  const graph = graphCaller((await tokenFor(body)).token)
  const createUnassigned = body.existingPolicyAction === "new-unassigned"
  const existing = createUnassigned ? await inventory(graph, items.map(({ policy }) => policy.folder)) : []
  const result: OibUpdateReview = { reviews: [], skipped: [] }
  for (const { item, policy, oibId } of items) {
    const reason = createUnassigned ? duplicateCopyReason(existing, policy, oibId, item.targetId!) : undefined
    if (reason) {
      result.skipped.push({ source: item.source, reason })
      continue
    }
    if (kind === "fix") continue
    const before = await readLive(graph, typeForFolder(policy.folder)!, item.targetId!)
    if (!before) throw new FrameworkError("The tenant policy no longer exists. Compare again.", 409)
    const { preview, name } = await planUpdate(tenant, pack, item, before)
    const settingNames = policy.folder === "ConfigurationPolicies" ? (await catalogNames(definitionIdsOf(policy.snapshot, before)))?.names : undefined
    result.reviews.push({ source: item.source, name, ...preview, ...(settingNames ? { settingNames } : {}) })
  }
  return result
}

async function deploy(body: RecordJson, kind: OibRun["kind"]): Promise<OibRun> {
  const platform = platformOf(body.platform)
  const tenant = tenantOf(body.tenantId)
  const items = deployItems(body.items, kind)
  const existingPolicyAction = body.existingPolicyAction
  if (existingPolicyAction !== undefined && existingPolicyAction !== "replace" && existingPolicyAction !== "new-unassigned") {
    throw new FrameworkError("Choose how to deploy updates to existing policies.")
  }
  const createUnassigned = existingPolicyAction === "new-unassigned"
  const spec = deploySpec(body, kind)
  const justification = justificationOf(body.justification)
  // Undo puts back the previous version saved in the run, so an update may skip the backup too.
  const backup = backupChoice(body.backup)
  if (backup.mode !== "none" && !hasStorage(body)) throw new FrameworkError("Choose where backups for this tenant are stored in Settings first, or skip the backup.")
  requireStore()
  return withTenantWrite(tenant, kind === "fix" ? "OpenIntuneBaseline drift fix" : "OpenIntuneBaseline deployment", async () => {
    const report = tracker(tenant, kind)
    let active: string | undefined
    try {
      report({ stage: "Loading the OIB pack" })
      const pack = await loadPack(platform, body.commit, body.tag)
      const chosen = items.map((item) => {
        const policy = pack.items.get(item.source)
        if (!policy) throw new FrameworkError(`${item.source} is not part of this OIB pack.`)
        return { ...item, policy, meta: pack.catalog.policies.find((entry) => entry.source === item.source) }
      })
      const { token } = await tokenFor(body)
      const graph = graphCaller(token, fetch, { tenant, refreshToken: async () => (await tokenFor(body, true)).token })
      const written = [...new Set(chosen.map((item) => item.policy.folder))]
      // Assignments are for new policies; a request that creates none cannot carry groups that are never checked.
      if (spec && !chosen.some((item) => item.mode === "create")) throw new FrameworkError("Assignments are chosen for new policies, and this deployment creates none. Nothing was changed.")
      // Groups and filters are checked before the backup, so a wrong group changes nothing.
      let checked: Awaited<ReturnType<typeof checkSpec>> | undefined
      if (spec && chosen.some((item) => item.mode === "create")) {
        report({ stage: "Checking the groups and filters" })
        checked = await checkSpec(graph, spec)
      }
      const backupFolder = await backupStage(body, tenant, backup, written, report)
      const run: OibRun = {
        runId: randomUUID(), tenantId: tenant, createdAt: new Date().toISOString(), kind, platform, reference: pack.catalog.reference, commit: pack.catalog.commit,
        ...(backupFolder ? { backupFolder } : {}), backupMode: backup.mode, ...(checked && assignsAnything(checked.spec) ? { assignments: checked.spec } : {}), created: [], updated: [], failed: [], skipped: [],
      }
      active = run.runId
      activeRuns.set(run.runId, run)
      // Tokens of an interactive sign-in name the admin, who can then request Multi Admin Approval.
      const approvalContext = requesterContext(token, tenant, justification)
      report({ stage: "Checking existing policies" })
      const creates = chosen.filter((item) => item.mode === "create" || createUnassigned)
      // The refresh-capable caller: the token from before a long pre-deploy backup may have expired since.
      const existing = await inventory(graph, creates.map((item) => item.policy.folder))
      const creator = new Restorer(graph, { mode: "copy", prefix: "", assignments: !!checked && assignsAnything(checked.spec), approvalContext })
      // A policy deleted after it was read is reported, never recreated under an ID the run would not record.
      const unassignedCreator = createUnassigned ? new Restorer(graph, { mode: "copy", prefix: "", assignments: false, approvalContext }) : null
      const replacer = new Restorer(graph, { mode: "replace", assignments: false, recreateMissing: false, approvalContext })
      const changes: CustomizationOutcome[] = []
      for (const [index, item] of chosen.entries()) {
        const { policy } = item
        report({ stage: `${item.mode === "create" || createUnassigned ? "Creating" : "Updating"} ${policy.name}`, done: index, total: chosen.length })
        let snapshot = replaceTenantVariables(policy.snapshot, tenant)
        const path = `oib/${policy.folder}/${policy.source.split("/").pop()}`
        if (item.mode === "create") {
          // A policy the tenant already has (same OIBID, or same type and name) is left alone rather than duplicated.
          const clash = existing.find((entry) => entry.folder === policy.folder && ((item.meta?.oibId && entry.oibId === item.meta.oibId) || entry.name.toLowerCase() === policy.name.toLowerCase()))
          if (clash) {
            run.skipped!.push({ name: policy.name, reason: `Already in the tenant as ${clash.name}.` })
            continue
          }
          const type = typeForFolder(policy.folder)
          // Device groups for device policies, user groups for user policies (OIB marks each).
          const planned = checked && assignsAnything(checked.spec) ? assignmentsFor({ folder: policy.folder, scope: oibScope(item.meta ?? { name: policy.name }), typeLabel: type?.label, exclusionsUnsupported: type?.exclusionsUnsupported }, platform, checked.spec) : undefined
          if (planned?.include && (!type?.assign || writeBlocker(type, "assign"))) {
            run.failed.push({ name: policy.name, error: "TenuVault cannot write assignments for this policy type. The policy was not created." })
            continue
          }
          const link: OibApprovalLink = { runId: run.runId, key: randomUUID(), action: "create", kind, name: policy.name, folder: policy.folder,
            ...(planned?.include ? { entry: { assignment: { include: planned.include, exclude: planned.exclude } } } : {}) }
          const outcome = await creator.restore(path, { ...snapshot, assignments: planned?.assignments ?? [] }, link)
          if (outcome.policyId) {
            existing.push({ folder: policy.folder, id: outcome.policyId, name: policy.name, oibId: item.meta?.oibId })
            const warnings = [...(outcome.warnings ?? []), ...(planned?.notes ?? [])]
            // Counted only when every step succeeded: a partial creation may have stopped before the assignments.
            const assigned = planned?.include ? outcome.success ? { assignment: { include: planned.include, exclude: planned.exclude } } : { assignmentUnknown: true } : {}
            run.created.push({ folder: policy.folder, id: outcome.policyId, name: policy.name, ...(outcome.partial ? { partial: true } : {}), ...(warnings.length ? { warnings } : {}), ...assigned })
            // Saved after every object, so an interrupted run can still be undone.
            saveRun(run)
          }
          if (awaiting(run, outcome, link)) saveRun(run)
          else if (!outcome.success) run.failed.push({ name: policy.name, error: heldElsewhere(outcome) ?? failure(policy.folder, outcome.error ?? "Creation failed; check Intune before retrying.") })
        } else {
          if (unassignedCreator) {
            const reason = duplicateCopyReason(existing, policy, item.meta?.oibId, item.targetId!)
            if (reason) {
              run.skipped!.push({ name: policy.name, reason })
              continue
            }
          }
          const type = typeForFolder(policy.folder)!
          let before: Item | undefined
          try {
            before = await readLive(graph, type, item.targetId!)
          } catch (error) {
            run.failed.push({ name: policy.name, error: `The current policy could not be read, so it was not changed: ${message(error)}` })
            continue
          }
          if (!before) {
            run.failed.push({ name: policy.name, error: "The tenant policy no longer exists. Compare again." })
            continue
          }
          const previous = before[type.nameKey] ?? before.displayName ?? before.name
          const previousName = typeof previous === "string" ? previous : item.targetId!
          const nextIdentity = oibIdentity(platform, policy.name, snapshot.description)
          const change: CustomizationOutcome = { kept: [], retired: [], identity: nextIdentity, name: policy.name, reference: pack.catalog.reference }
          const ids = (records: { id: string; version: number }[]) => records.map(({ id, version }) => ({ id, version }))
          try {
            if (kind === "deploy") {
              const plan = await planUpdate(tenant, pack, item, before)
              if (plan.preview.blockers.length) throw new Error(plan.preview.blockers.join(" "))
              if (item.mergeReview && (item.mergeReview.fingerprint !== plan.preview.fingerprint ||
                Object.keys(item.mergeReview.choices).some(key => !plan.preview.conflicts.some(setting => setting.key === key)))) {
                throw new Error("This policy or its customizations changed since the review. Review the update again.")
              }
              if (!item.mergeReview && (plan.removed.length || (plan.preview.baseKnown && plan.preview.conflicts.length) ||
                plan.records.some(record => !record.kind) || policy.folder === "GroupPolicyConfigurations")) {
                throw new Error("Review the update and its customizations before deploying.")
              }
              snapshot = plan.snapshot
              change.kept = ids(plan.kept)
              change.retired = ids([...plan.removed, ...plan.overwritten])
              if (policy.folder !== "GroupPolicyConfigurations") change.retired.push(...ids(plan.records.filter(record => record.kind === "policy-version")))
            } else {
              if (item.fixSetting) snapshot = resetSetting(policy.folder, before, snapshot, item.fixSetting)
              if (features) {
                const records = activeOibCustomizations(listCustomizations(features, tenant), oibIdentity(platform, previousName, before.description), features.now())
                change.retired = ids(records.filter(record => item.fixSetting ? !record.kind && record.settingKey === item.fixSetting : true))
              }
            }
          } catch (error) {
            run.failed.push({ name: policy.name, error: message(error) })
            continue
          }
          if (unassignedCreator) {
            const unassignedCopyOf = { id: item.targetId!, name: previousName }
            const link: OibApprovalLink = { runId: run.runId, key: randomUUID(), action: "create", kind, name: policy.name, folder: policy.folder, fromExistingPolicy: true, unassignedCopyOf }
            const { id: _existingId, roleScopeTagIds: _existingTags, ...copy } = snapshot
            const outcome = await unassignedCreator.restore(path, {
              ...copy, [type.nameKey]: policy.name, ...(Array.isArray(policy.snapshot.roleScopeTagIds) && { roleScopeTagIds: policy.snapshot.roleScopeTagIds }), assignments: [],
            }, link)
            if (outcome.policyId) {
              existing.push({ folder: policy.folder, id: outcome.policyId, name: policy.name, oibId: item.meta?.oibId })
              run.created.push({ folder: policy.folder, id: outcome.policyId, name: policy.name, unassignedCopyOf,
                ...(outcome.partial ? { partial: true } : {}), ...(outcome.warnings?.length ? { warnings: outcome.warnings } : {}) })
              saveRun(run)
            }
            if (awaiting(run, outcome, link)) saveRun(run)
            else if (!outcome.success) run.failed.push({ name: policy.name, error: heldElsewhere(outcome) ?? outcome.error ?? "Creation failed; check Intune before retrying." })
            continue
          }
          // The pack's Default scope tag is for new policies; an update keeps the tenant's own tags.
          const { roleScopeTagIds: _packTags, ...content } = snapshot
          const link: OibApprovalLink = { runId: run.runId, key: randomUUID(), action: "update", kind, name: policy.name, folder: policy.folder, entry: { previousName, before, customization: change } }
          const preimage = hashOf(before)
          const outcome = await replacer.restore(path, { ...content, ...(Array.isArray(before.roleScopeTagIds) ? { roleScopeTagIds: before.roleScopeTagIds } : {}), id: item.targetId! }, link, current => {
            if (hashOf(current) !== preimage) throw new Error("The tenant policy changed before it could be updated. Review it again.")
          })
          if (outcome.success && !outcome.partial && !outcome.approvalId) changes.push(change)
          if (outcome.action === "unchanged") {
            run.skipped!.push({ name: policy.name, reason: "Already matches the baseline." })
            continue
          }
          if (outcome.success || outcome.partial) {
            run.updated.push({ folder: policy.folder, id: item.targetId!, name: policy.name, previousName, before,
              ...(outcome.partial ? { partial: true } : {}), ...(outcome.warnings ? { warnings: outcome.warnings } : {}) })
            saveRun(run)
          }
          if (awaiting(run, outcome, link)) saveRun(run)
          else if (outcome.missing) run.failed.push({ name: policy.name, error: "The tenant policy no longer exists. Compare again." })
          else if (!outcome.success) run.failed.push({ name: policy.name, error: heldElsewhere(outcome) ?? outcome.error ?? "The update failed; check Intune before retrying." })
        }
      }
      saveRun(run)
      let installId: string | null = null
      try {
        installId = await saveInstall(run, pack)
      } catch {
        run.failed.push({ name: "Baseline upgrades", error: "The deployment finished but the baseline install could not be recorded." })
      }
      for (const change of changes) {
        try {
          saveCustomizationOutcome(run, change, installId)
        } catch {
          run.failed.push({ name: change.name, error: "The policy was updated but its documented customizations could not be saved." })
        }
      }
      saveRun(run)
      return publicRun(run)
    } finally {
      if (active) activeRuns.delete(active)
      progress.delete(tenant)
    }
  })
}

// Manage assignments

/**
 * Deployed OIB policies a request names: the pack policy and the tenant policy it matched, and for
 * a change the direct assignments the admin reviewed (`expected`), so nothing unseen is replaced.
 */
function assignTargets(value: unknown, reviewed = false): Array<{ source: string; targetId: string; expected?: Item[]; after?: Item[] }> {
  if (!Array.isArray(value) || !value.length || value.length > 200) throw new FrameworkError("Select between 1 and 200 deployed policies.")
  const targets = new Set<string>()
  return value.map((entry) => {
    if (!record(entry) || typeof entry.source !== "string" || typeof entry.targetId !== "string" || !OBJECT_ID.test(entry.targetId)) throw new FrameworkError("The policy selection is invalid.")
    if (targets.has(entry.targetId.toLowerCase())) throw new FrameworkError("A tenant policy is selected twice.")
    targets.add(entry.targetId.toLowerCase())
    if (!reviewed) return { source: entry.source, targetId: entry.targetId }
    if (!Array.isArray(entry.expected) || entry.expected.length > 500 || !entry.expected.every(record)) throw new FrameworkError("Review the current assignments of every policy first.")
    if (!Array.isArray(entry.after) || entry.after.length > 500 || !entry.after.every(record)) throw new FrameworkError("Review the current assignments of every policy first.")
    return { source: entry.source, targetId: entry.targetId, expected: entry.expected as Item[], after: entry.after as Item[] }
  })
}

/**
 * The tenant policy each OIB policy matches now, by the comparison's own rules over the tenant's
 * current inventory: a target that is no longer the match (a newer copy appeared, or the match
 * became ambiguous) is not changed.
 */
async function currentMatches(graph: GraphCall, tenant: string, pack: LoadedPack, folders: string[]): Promise<Map<string, string>> {
  const { matches } = compareToTenant(pack.catalog.policies, pack.catalog.deprecated, managedPolicies(tenant, await inventory(graph, folders)))
  return new Map(matches.flatMap((match) => (match.tenant ? [[match.source, match.tenant.id.toLowerCase()] as const] : [])))
}

const NOT_THE_POLICY = "This tenant policy is not the deployed copy of this OIB policy. Compare again."
const ADD_EXCLUSION_APP_PROTECTION = "Excluded groups cannot be added to an app protection policy that is already assigned: Intune reports its policy set assignments as direct ones, so an exclusion could remove protection from people a policy set targets. Nothing was changed; add groups without exclusions, or change the exclusions in Intune."
const REPLACE_APP_PROTECTION = "Replace is not available for app protection policies: Intune reports their policy set assignments as direct ones, so replacing could remove them. Nothing was changed; add groups instead."

/** The registry type of a pack policy, when its assignments can be written with /assign. */
function assignableType(folder: string) {
  const type = typeForFolder(folder)
  return type && type.assign && type.assign !== "post" && !writeBlocker(type, "assign") ? { ...type, assign: type.assign } : undefined
}

/** The current direct assignments of deployed policies, with group and filter names where they can be read. */
async function readAssignments(body: RecordJson): Promise<{ policies: OibPolicyAssignments[]; groupNames: Record<string, string>; filterNames: Record<string, string>; groupsReadable: boolean }> {
  const platform = platformOf(body.platform)
  const tenant = tenantOf(body.tenantId)
  const targets = assignTargets(body.items)
  const pack = await loadPack(platform, body.commit, body.tag)
  const graph = graphCaller((await tokenFor(body)).token)
  const matched = await currentMatches(graph, tenant, pack, [...new Set(targets.flatMap(({ source }) => pack.items.get(source)?.folder ?? []))])
  const policies: OibPolicyAssignments[] = []
  for (const { source, targetId } of targets) {
    const policy = pack.items.get(source)
    const base = { source, targetId, name: policy?.name ?? source, folder: policy?.folder ?? "", inherited: 0 }
    const type = policy ? assignableType(policy.folder) : undefined
    if (!policy || !type) {
      policies.push({ ...base, error: policy ? "The assignments of this policy type cannot be managed here." : "This policy is not part of the loaded OIB pack." })
      continue
    }
    try {
      const live = await readCurrentAssignments(graph, type, targetId)
      if (!live) policies.push({ ...base, error: "The tenant policy no longer exists. Compare again." })
      else if (matched.get(source) !== targetId.toLowerCase()) policies.push({ ...base, name: live.name ?? base.name, error: NOT_THE_POLICY })
      else {
        const direct = directAssignments(live.assignments)
        const inheritedGroups = live.assignments.filter((entry) => !direct.includes(entry)).map((entry) => (entry.target as Item | undefined)?.groupId).filter((id): id is string => typeof id === "string").map((id) => id.toLowerCase())
        policies.push({ ...base, name: live.name ?? base.name, assignments: direct.map(writableAssignment), inherited: live.assignments.length - direct.length, ...(inheritedGroups.length ? { inheritedGroups } : {}) })
      }
    } catch (error) {
      policies.push({ ...base, error: `The current assignments could not be read: ${message(error)}` })
    }
  }
  const groupIds = policies.flatMap((policy) => (policy.assignments ?? []).map((entry) => (entry.target as Item | undefined)?.groupId).filter((id): id is string => typeof id === "string"))
  // Names only make the review easier to read; a failed read (not a refused one) shows IDs without blaming permissions.
  const groups = groupIds.length ? await lookupGroups(graph, groupIds).catch(() => ({ readable: true, groups: [], missing: [] })) : { readable: true, groups: [], missing: [] }
  const usesFilters = policies.some((policy) => (policy.assignments ?? []).some((entry) => typeof (entry.target as Item | undefined)?.deviceAndAppManagementAssignmentFilterId === "string"))
  const filters = usesFilters ? await listFilters(graph).catch(() => []) : []
  return {
    policies,
    groupNames: Object.fromEntries(groups.groups.map((group) => [group.id, group.displayName])),
    filterNames: Object.fromEntries(filters.map((filter) => [filter.id, filter.displayName])),
    groupsReadable: groups.readable,
  }
}

/**
 * Adds the chosen groups to the assignments of deployed OIB policies, or replaces their direct
 * assignments (with nothing, to remove them). Assignments from policy sets are left alone. The
 * previous direct assignments of every changed policy are kept in the run, so undo can put them back.
 */
async function assign(body: RecordJson): Promise<OibRun> {
  const platform = platformOf(body.platform)
  const tenant = tenantOf(body.tenantId)
  const targets = assignTargets(body.items, true)
  if (body.mode !== "add" && body.mode !== "replace") throw new FrameworkError("Choose whether to add the groups or replace the assignments.")
  const mode: OibAssignMode = body.mode
  const spec = specOf(body.assignments)
  if (mode === "add" && !assignsAnything(spec)) throw new FrameworkError("Choose at least one device or user group, All devices or All users to add.")
  const backup = backupChoice(body.backup)
  if (backup.mode !== "none" && !hasStorage(body)) throw new FrameworkError("Choose where backups for this tenant are stored in Settings first, or skip the backup.")
  const justification = justificationOf(body.justification)
  requireStore()
  return withTenantWrite(tenant, "OpenIntuneBaseline assignments", async () => {
    const report = tracker(tenant, "assign")
    let active: string | undefined
    try {
      report({ stage: "Loading the OIB pack" })
      const pack = await loadPack(platform, body.commit, body.tag)
      const chosen = targets.map((target) => {
        const policy = pack.items.get(target.source)
        if (!policy) throw new FrameworkError(`${target.source} is not part of this OIB pack.`)
        const type = assignableType(policy.folder)
        if (!type) throw new FrameworkError(`The assignments of ${policy.name} cannot be managed here.`)
        return { ...target, policy, type, meta: pack.catalog.policies.find((entry) => entry.source === target.source) }
      })
      const { token } = await tokenFor(body)
      const graph = graphCaller(token, fetch, { tenant, refreshToken: async () => (await tokenFor(body, true)).token })
      report({ stage: "Checking the groups and filters" })
      const checked = await checkSpec(graph, spec)
      const written = [...new Set(chosen.map((item) => item.policy.folder))]
      const backupFolder = await backupStage(body, tenant, backup, written, report)
      // Matched right before the writes, so a copy added during the backup is seen.
      report({ stage: "Checking the deployed policies" })
      const matched = await currentMatches(graph, tenant, pack, written)
      // The run's own record is the journal of these writes: the restore write journal would replay an
      // old answer for an identical later write instead of sending it.
      // A token taken now, after the backup: the writer never refreshes and resends (see noRetry).
      const writer = graphCaller((await tokenFor(body)).token, fetch)
      const run: OibRun = {
        runId: randomUUID(), tenantId: tenant, createdAt: new Date().toISOString(), kind: "assign", platform, reference: pack.catalog.reference, commit: pack.catalog.commit,
        ...(backupFolder ? { backupFolder } : {}), backupMode: backup.mode, assignments: checked.spec, assignMode: mode, created: [], updated: [], reassigned: [], failed: [], skipped: [],
      }
      active = run.runId
      activeRuns.set(run.runId, run)
      const approver = approverFor(graph, token, tenant, justification)
      for (const [index, item] of chosen.entries()) {
        const { policy, type } = item
        report({ stage: `Assigning ${policy.name}`, done: index, total: chosen.length })
        // Only the name and the assignments, read right before the comparison and the write.
        let live: Awaited<ReturnType<typeof readCurrentAssignments>>
        try {
          live = await readCurrentAssignments(graph, type, item.targetId)
        } catch (error) {
          run.failed.push({ name: policy.name, error: `The current assignments could not be read, so nothing was changed: ${message(error)}` })
          continue
        }
        if (!live) {
          run.failed.push({ name: policy.name, error: "The tenant policy no longer exists. Compare again." })
          continue
        }
        const name = live.name ?? policy.name
        if (matched.get(item.source) !== item.targetId.toLowerCase()) {
          run.failed.push({ name, error: NOT_THE_POLICY })
          continue
        }
        // Intune reports policy-set assignments of iOS and Android app protection as direct, so a
        // replace could remove targeting that comes from a policy set: only adding is offered there.
        if (mode === "replace" && REPORTS_SET_AS_DIRECT.has(policy.folder)) {
          run.failed.push({ name, error: REPLACE_APP_PROTECTION })
          continue
        }
        const current = directAssignments(live.assignments).map(writableAssignment)
        // An exclusion added to an app protection policy that is already assigned could reach people a
        // policy set targets through another group (Intune reports set assignments as direct), so it is refused.
        // Any assignment counts here, including ones Graph does report as coming from a policy set.
        if (mode === "add" && REPORTS_SET_AS_DIRECT.has(policy.folder) && live.assignments.length && excludesFor(oibScope(item.meta ?? { name: policy.name }), checked.spec, policy.folder).length) {
          run.failed.push({ name, error: ADD_EXCLUSION_APP_PROTECTION })
          continue
        }
        // Only what the admin reviewed is changed: a policy whose assignments changed since goes back to review.
        if (!sameAssignments(current, item.expected ?? [])) {
          run.failed.push({ name, error: "The assignments changed after the review, so nothing was changed. Review them again." })
          continue
        }
        const planned = assignmentsFor({ folder: policy.folder, scope: oibScope(item.meta ?? { name: policy.name }), typeLabel: type.label, exclusionsUnsupported: type.exclusionsUnsupported }, platform, checked.spec)
        if (mode === "replace" && planned.builtInOnlyUnsupported) {
          run.skipped!.push({ name, reason: BUILT_IN_ONLY_UNSUPPORTED })
          continue
        }
        if (mode === "add" && !planned.assignments.length) {
          run.skipped!.push({ name, reason: "No group was chosen for this policy's scope." })
          continue
        }
        const keepExisting = REPORTS_SET_AS_DIRECT.has(policy.folder)
        // App protection: a group targeted through a policy set counts as targeted too, so it is not added
        // again as a direct entry (set entries themselves are never written).
        const inherited = live.assignments.filter((entry) => !directAssignments([entry]).length).map(writableAssignment)
        const additions = keepExisting ? planned.assignments.filter((entry) => !alreadyTargeted(inherited, [entry]).length) : planned.assignments
        const next = mode === "replace" ? planned.assignments : mergeAssignments(current, additions, { keepExisting })
        // What is written must be what the review showed as "After": anything that changed the outcome
        // since (a policy set, a filter, the merge) sends the policy back to review.
        if (!sameAssignments(next, item.after ?? [])) {
          run.failed.push({ name, error: "The assignments changed after the review, so nothing was changed. Review them again." })
          continue
        }
        if (sameAssignments(current, next)) {
          run.skipped!.push({ name, reason: "Already assigned this way." })
          continue
        }
        const conflicts = conflictingGroups(next).map((id) => checked.groupNames[id] ?? id)
        const untouched = mode === "add" && REPORTS_SET_AS_DIRECT.has(policy.folder) ? alreadyTargeted([...current, ...inherited], planned.assignments).map((id) => checked.groupNames[id] ?? BUILT_IN_TARGET_NAMES[id as keyof typeof BUILT_IN_TARGET_NAMES] ?? id) : []
        const warnings = [...planned.notes, ...(conflicts.length ? [`${conflicts.join(", ")} ${conflicts.length === 1 ? "is" : "are"} both included and excluded; the exclusion wins.`] : []),
          ...(untouched.length ? [`${untouched.join(", ")} ${untouched.length === 1 ? "is" : "are"} already targeted by this app protection policy and ${untouched.length === 1 ? "was" : "were"} left as ${untouched.length === 1 ? "it is" : "they are"}.`] : [])]
        const entry: NonNullable<OibRun["reassigned"]>[number] = { folder: policy.folder, id: item.targetId, name, previous: current, applied: next, pending: true, pendingAt: new Date().toISOString(),
          ...assignmentCount(mode, current, next, planned), ...(warnings.length ? { warnings } : {}) }
        // Saved before the write, so a write that lands while the answer or the app is lost can still be undone.
        run.reassigned!.push(entry)
        saveRun(run, false)
        let response: Awaited<ReturnType<GraphCall>>
        try {
          // Never sent again later: a retry after throttling could overwrite assignments changed in the meantime.
          response = await writer("POST", `${type.path}/${encodeURIComponent(item.targetId)}/assign`, { [type.assign.key]: next }, { noRetry: true })
        } catch (error) {
          // The outcome is unknown: the entry stays, and undo puts the previous assignments back either way.
          entry.pendingAt = new Date().toISOString()
          entry.warnings = [...(entry.warnings ?? []), "The answer from Microsoft Graph was lost, so the change may or may not have been made. Check the policy in Intune; undo puts the previous assignments back."]
          run.failed.push({ name, error: `The outcome is unknown: ${message(error)}` })
          saveRun(run)
          continue
        }
        // A timeout or server error can come after Graph made the change: keep the undo record.
        if (response.status === 408 || response.status >= 500) {
          entry.pendingAt = new Date().toISOString()
          entry.warnings = [...(entry.warnings ?? []), `Microsoft Graph answered ${response.status}, so the change may or may not have been made. Check the policy in Intune; undo puts the previous assignments back.`]
          run.failed.push({ name, error: `The outcome is unknown: Microsoft Graph returned ${response.status}.` })
          saveRun(run)
          continue
        }
        if (response.status >= 300) {
          run.reassigned = run.reassigned!.filter((other) => other !== entry)
          if (response.approval && approver) {
            const { pending: _pending, pendingAt: _pendingAt, ...applied } = entry
            const link: OibApprovalLink = { runId: run.runId, key: randomUUID(), action: "assign", kind: "assign", name, folder: policy.folder, entry: applied }
            const outcome = await requestFor(approver, { folder: policy.folder, path: `oib/${policy.folder}/${item.targetId}.json`, objectId: item.targetId, name, signal: response.approval, link,
              step: { method: "POST", path: `${type.path}/${encodeURIComponent(item.targetId)}/assign`, body: { [type.assign.key]: next }, kind: "assignments" } })
            if (awaiting(run, outcome, link)) { saveRun(run); continue }
            // Intune let the justified request through without waiting.
            if (outcome.success) { run.reassigned!.push(applied); saveRun(run); continue }
            run.failed.push({ name, error: heldElsewhere(outcome) ?? outcome.error ?? approvalMessage(response.approval, type.label) })
            saveRun(run)
            continue
          }
          const error = (response.body.error as Item | undefined)?.message
          run.failed.push({ name, error: response.approval ? approvalMessage(response.approval, type.label) : typeof error === "string" && error ? error : `Microsoft Graph returned ${response.status}` })
          saveRun(run)
          continue
        }
        delete entry.pending
        saveRun(run)
      }
      saveRun(run)
      return publicRun(run)
    } finally {
      if (active) activeRuns.delete(active)
      progress.delete(tenant)
    }
  })
}

/**
 * The groups a reassigned policy was assigned to, for the result: the planned list for replace,
 * and for add only the entries the change really adds (an app protection add leaves groups it
 * already targets alone).
 */
const BUILT_IN_ONLY_UNSUPPORTED = "This policy type takes no All users or All devices target and no group of its kind was chosen, so its assignments were left as they are."

function assignmentCount(mode: OibAssignMode, current: Item[], next: Item[], planned: { include: number; exclude: number }): { assignment?: { include: number; exclude: number } } {
  if (mode === "replace") return planned.include || planned.exclude ? { assignment: { include: planned.include, exclude: planned.exclude } } : {}
  const before = new Set(current.map(assignmentKey))
  const added = next.filter((entry) => !before.has(assignmentKey(entry)))
  const exclude = added.filter((entry) => String((entry.target as Item | undefined)?.["@odata.type"] ?? "").includes("exclusion")).length
  return added.length ? { assignment: { include: added.length - exclude, exclude } } : {}
}

/** Deletes the objects a run created and puts back the previous version of what it updated. */
async function undo(body: RecordJson): Promise<UndoResult> {
  const tenant = tenantOf(body.tenantId)
  const justification = justificationOf(body.justification)
  return withTenantWrite(tenant, "OpenIntuneBaseline undo", async () => {
    const run = readRuns(tenant).find((r) => r.runId === body.runId)
    if (!run) throw new FrameworkError("This run was already undone or is not recorded on this device.", 404)
    const report = tracker(tenant, "undo")
    activeRuns.set(run.runId, run)
    const total = run.created.length + run.updated.length + (run.reassigned?.length ?? 0)
    try {
      // No count yet: "1 of 6" would read as if something were being undone.
      report({ stage: "Signing in" })
      const { token } = await tokenFor(body)
      const graph = graphCaller(token, fetch, { tenant, refreshToken: async () => (await tokenFor(body, true)).token })
      const results: UndoResult["results"] = []
      const created: OibRun["created"] = []
      const updated: OibRun["updated"] = []
      const approver = approverFor(graph, token, tenant, justification)
      const linkFor = (action: OibApprovalLink["action"], item: { folder: string; name: string }): OibApprovalLink => ({ runId: run.runId, key: randomUUID(), action, kind: "undo", name: item.name, folder: item.folder })
      /** A change held for approval stays in the run; the result says what to do next. */
      const held = (outcome: Pick<RestoreOutcome, "approvalId" | "approvalState">, link: OibApprovalLink, result: Omit<UndoResult["results"][number], "done">): boolean => {
        if (!awaiting(run, outcome, link)) return false
        results.push({ ...result, done: false, approval: outcome.approvalState!, error: approvalNote(outcome.approvalState!) })
        return true
      }
      for (const item of run.created) {
        report({ stage: `Deleting ${item.name}`, done: results.length, total })
        const type = typeForFolder(item.folder)
        // Deleting is a write like any other: a type without that restore capability is left to the admin.
        const refused = type ? writeBlocker(type, "delete") : undefined
        if (!type || refused || !OBJECT_ID.test(item.id)) {
          results.push({ name: item.name, id: item.id, action: "removed", done: false, error: refused ?? "The recorded object cannot be removed automatically. Delete it in Intune." })
          created.push(item)
          continue
        }
        const response = await graph("DELETE", `${type.path}/${item.id}`)
        // Settings Catalog answers 400 ResourceNotFound for deleted policies instead of 404.
        const gone = response.status < 300 || response.status === 404 || (response.status === 400 && /ResourceNotFound/i.test(JSON.stringify(response.body)))
        if (gone) results.push({ name: item.name, id: item.id, action: "removed", done: true })
        else if (response.approval && approver) {
          const link = linkFor("undo-remove", item)
          const outcome = await requestFor(approver, { folder: item.folder, path: `oib/${item.folder}/${item.id}.json`, objectId: item.id, name: item.name, signal: response.approval, link,
            step: { method: "DELETE", path: `${type.path}/${item.id}`, body: {}, kind: "content" } })
          if (outcome.success) results.push({ name: item.name, id: item.id, action: "removed", done: true })
          else {
            if (!held(outcome, link, { name: item.name, id: item.id, action: "removed" })) results.push({ name: item.name, id: item.id, action: "removed", done: false, error: heldElsewhere(outcome) ?? outcome.error ?? approvalMessage(response.approval, type.label) })
            created.push(item)
          }
        } else {
          const error = (response.body.error as Item | undefined)?.message
          results.push({ name: item.name, id: item.id, action: "removed", done: false, error: response.approval ? approvalMessage(response.approval, type.label) : typeof error === "string" && error ? error : `Microsoft Graph returned ${response.status}` })
          created.push(item)
        }
      }
      // A policy the admin deleted since the run stays deleted: undo does not recreate it as a new, untracked policy.
      const restorer = new Restorer(graph, { mode: "replace", assignments: false, recreateMissing: false, approvalContext: requesterContext(token, tenant, justification) })
      for (const item of run.updated) {
        report({ stage: `Restoring ${item.previousName}`, done: results.length, total })
        if (!item.before) {
          results.push({ name: item.previousName, id: item.id, action: "restored", done: false, error: "No previous version was saved for this policy. Restore it from a backup." })
          updated.push(item)
          continue
        }
        const link = linkFor("undo-restore", { folder: item.folder, name: item.previousName })
        const outcome = await restorer.restore(`oib/${item.folder}/${item.id}.json`, item.before, link)
        if (outcome.success) results.push({ name: item.previousName, id: item.id, action: "restored", done: true })
        else if (held(outcome, link, { name: item.previousName, id: item.id, action: "restored" })) updated.push(item)
        else if (heldElsewhere(outcome)) {
          results.push({ name: item.previousName, id: item.id, action: "restored", done: false, error: heldElsewhere(outcome) })
          updated.push(item)
        }
        else if (outcome.missing) results.push({ name: item.previousName, id: item.id, action: "restored", done: true, note: "already deleted in Intune, so the previous version was not recreated" })
        else {
          results.push({ name: item.previousName, id: item.id, action: "restored", done: false, error: outcome.error ?? "The previous version could not be put back." })
          updated.push(item)
        }
      }
      const reassigned: NonNullable<OibRun["reassigned"]> = []
      // Assignment writes go around the restore write journal and are never resent, as in assign().
      // Only runs that changed assignments need the writer, so other undos never wait on another token.
      const writer = run.reassigned?.length ? graphCaller((await tokenFor(body)).token, fetch) : undefined
      for (const item of run.reassigned ?? []) {
        report({ stage: `Putting back the assignments of ${item.name}`, done: results.length, total })
        const type = assignableType(item.folder)
        if (!type || !OBJECT_ID.test(item.id) || !Array.isArray(item.previous)) {
          results.push({ name: item.name, id: item.id, action: "reassigned", done: false, error: "The previous assignments were not saved for this policy. Assign it in Intune." })
          reassigned.push(item)
          continue
        }
        const groupIds = item.previous.map(groupOf).filter(Boolean)
        const groups = await lookupGroups(graph, groupIds).catch(() => ({ readable: false, missing: [] }))
        // Undo only takes back this run's change: read the current assignments just before writing.
        let live: Awaited<ReturnType<typeof readCurrentAssignments>>
        try {
          live = await readCurrentAssignments(graph, type, item.id)
        } catch (error) {
          results.push({ name: item.name, id: item.id, action: "reassigned", done: false, error: `The current assignments could not be read, so nothing was changed: ${message(error)}` })
          reassigned.push(item)
          continue
        }
        if (!live) {
          results.push({ name: item.name, id: item.id, action: "reassigned", done: true, note: "already deleted in Intune" })
          continue
        }
        const now = directAssignments(live.assignments).map(writableAssignment)
        if (sameAssignments(now, item.previous)) {
          // A write whose answer was lost may still be on its way: keep its record for a while.
          if (item.pending && Date.now() - Date.parse(item.pendingAt ?? run.createdAt) < PENDING_SETTLE_MS) {
            results.push({ name: item.name, id: item.id, action: "reassigned", done: false, error: "The outcome of the change is not known yet. Try Undo again in a few minutes." })
            reassigned.push(item)
            continue
          }
          results.push({ name: item.name, id: item.id, action: "reassigned", done: true, note: "already assigned as before the run" })
          continue
        }
        if (!item.applied || !sameAssignments(now, item.applied)) {
          results.push({ name: item.name, id: item.id, action: "reassigned", done: false, error: "The assignments changed after this run. Undo would remove those changes, so nothing was changed. Adjust the assignments in Intune or with Assignments." })
          reassigned.push(item)
          continue
        }
        if (groups.readable && groups.missing.length) {
          const count = groups.missing.length
          results.push({ name: item.name, id: item.id, action: "reassigned", done: false, error: `${count} ${count === 1 ? "group" : "groups"} this policy was assigned to no longer exist (${groups.missing.join(", ")}). Undo did not change this policy; assign it again in Assignments.` })
          reassigned.push(item)
          continue
        }
        const warning = groups.readable ? undefined : "Groups could not be checked because TenuVault cannot read groups in this tenant."
        const result = { name: item.name, id: item.id, action: "reassigned" as const, ...(warning ? { warning } : {}) }
        let response: Awaited<ReturnType<GraphCall>>
        try {
          response = await writer!("POST", `${type.path}/${encodeURIComponent(item.id)}/assign`, { [type.assign.key]: item.previous }, { noRetry: true })
        } catch (error) {
          // A lost answer stops only this policy: its entry stays for the next undo, the others go on.
          results.push({ ...result, done: false, error: `The outcome is unknown: ${message(error)}. Check the policy in Intune and undo again.` })
          reassigned.push(item)
          continue
        }
        const notFound = response.status === 404 || (response.status === 400 && /ResourceNotFound/i.test(JSON.stringify(response.body)))
        // A not-found answer only clears the record once a read confirms the policy itself is gone.
        const gone = notFound && await readCurrentAssignments(graph, type, item.id).then((policy) => !policy, () => false)
        if (response.status < 300) results.push({ ...result, done: true })
        else if (gone) results.push({ ...result, done: true, note: "already deleted in Intune" })
        else if (response.approval && approver) {
          const link = linkFor("undo-reassign", item)
          const outcome = await requestFor(approver, { folder: item.folder, path: `oib/${item.folder}/${item.id}.json`, objectId: item.id, name: item.name, signal: response.approval, link,
            step: { method: "POST", path: `${type.path}/${encodeURIComponent(item.id)}/assign`, body: { [type.assign.key]: item.previous }, kind: "assignments" } })
          if (outcome.success) results.push({ ...result, done: true })
          else {
            if (!held(outcome, link, result)) results.push({ ...result, done: false, error: heldElsewhere(outcome) ?? outcome.error ?? approvalMessage(response.approval, type.label) })
            reassigned.push(item)
          }
        } else {
          const error = (response.body.error as Item | undefined)?.message
          results.push({ ...result, done: false, error: response.approval ? approvalMessage(response.approval, type.label) : typeof error === "string" && error ? error : `Microsoft Graph returned ${response.status}` })
          reassigned.push(item)
        }
      }
      const remaining = { ...run, created, updated, ...(run.reassigned ? { reassigned } : {}) }
      saveRun(remaining)
      return { run: created.length || updated.length || reassigned.length || remaining.approvals?.length ? publicRun(remaining) : null, results }
    } finally {
      activeRuns.delete(run.runId)
      progress.delete(tenant)
    }
  })
}

// Validation

const validationsKey = (tenant: string) => `oib:validations:${tenant}`

function readValidations(tenant: string): ValidationRun[] {
  try {
    const runs: unknown = JSON.parse(requireStore().get(validationsKey(tenant)) ?? "[]")
    return Array.isArray(runs) ? (runs as ValidationRun[]) : []
  } catch {
    return []
  }
}

/**
 * The validations kept within the count and size limits, newest first. The oldest single-policy
 * check goes first; a full validation (Validate all) is only removed when no single-policy check
 * is left, so single checks never push out the validation that sets the OIB score.
 */
export function keepValidations(runs: ValidationRun[], maxRuns = VALIDATIONS_KEPT, maxChars = MAX_HISTORY_CHARS): ValidationRun[] {
  const kept = [...runs]
  const over = () => kept.length > maxRuns || (kept.length > 1 && JSON.stringify(kept).length > maxChars)
  while (over()) {
    let index = kept.length - 1
    while (index >= 0 && isFullValidation(kept[index]!)) index--
    kept.splice(index >= 0 ? index : kept.length - 1, 1)
  }
  return kept
}

/** Saves the history and reports whether the validation with `runId` was kept. */
function saveValidations(tenant: string, runs: ValidationRun[], runId?: string): boolean {
  const kept = keepValidations(runs)
  requireStore().set(validationsKey(tenant), JSON.stringify(kept))
  return runId === undefined || kept.some((run) => run.runId === runId)
}

/**
 * Validates the selected policies. `saved` says whether the result is in Saved validations: a
 * single-policy check is not kept when every retained entry is a full validation, which is never
 * removed to make room for it.
 */
async function validate(body: RecordJson): Promise<ValidationRun & { saved: boolean }> {
  const platform = platformOf(body.platform)
  const tenant = tenantOf(body.tenantId)
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 200) throw new FrameworkError("Select between 1 and 200 matched policies.")
  const targets = body.items.map((entry) => {
    if (!record(entry) || typeof entry.source !== "string" || typeof entry.targetId !== "string" || !OBJECT_ID.test(entry.targetId)) throw new FrameworkError("The policy selection is invalid.")
    return { source: entry.source, targetId: entry.targetId }
  })
  requireStore()
  const pack = await loadPack(platform, body.commit, body.tag)
  const { token } = await tokenFor(body)
  const graph = graphCaller(token, fetch, { tenant, refreshToken: async () => (await tokenFor(body, true)).token })
  const key = `${tenant}:validate`
  const report = tracker(key, "validate")
  const results: PolicyValidation[] = []
  const customizations = features ? listCustomizations(features, tenant) : []
  try {
    for (let i = 0; i < targets.length; i += 2) {
      report({ stage: "Validating settings", done: i, total: targets.length })
      results.push(...await Promise.all(targets.slice(i, i + 2).map(async ({ source, targetId }): Promise<PolicyValidation> => {
        const policy = pack.items.get(source)
        const base = { source, name: policy?.name ?? source, folder: policy?.folder ?? "", tenantPolicyId: targetId, tenantPolicyName: targetId }
        if (!policy) return { ...base, status: "error", error: "This policy is not part of the loaded OIB pack." }
        if (!VALIDATED_FOLDERS.includes(policy.folder)) return { ...base, status: "unsupported", error: "This policy type is not validated setting by setting." }
        const wanted = replaceTenantVariables(policy.snapshot, tenant)
        const expectedSettings = validatePolicy(policy.folder, wanted, wanted)?.totalOib
        const countedBase = { ...base, expectedSettings }
        const type = typeForFolder(policy.folder)!
        try {
          const live = await readLive(graph, type, targetId)
          if (!live) return { ...countedBase, status: "error", error: "The tenant policy no longer exists. Compare again." }
          const name = live[type.nameKey] ?? live.displayName ?? live.name
          const settingNames = policy.folder === "ConfigurationPolicies" ? (await catalogNames(definitionIdsOf(wanted, live)))?.names : undefined
          const result = validatePolicy(policy.folder, wanted, live, settingNames ? id => settingNameOf(id, settingNames) ?? settingLabel(id) : undefined)!
          if (settingNames && !result.compliant) result.settingNames = settingNames
          const liveSettings = policySettingIndex(policy.folder, live)
          for (const diff of [...result.mismatches, ...result.oibOnly, ...result.tenantOnly]) {
            diff.tenantValueHash = settingValueHash(liveSettings?.get(diff.settingDefinitionId)?.value)
          }
          const tenantPolicyName = typeof name === "string" ? name : targetId
          const identity = oibIdentity(platform, tenantPolicyName, live.description)
          return annotateValidation({ ...countedBase, identity, tenantPolicyName, status: result.compliant ? "compliant" : "drifted", result }, customizations, features?.now() ?? new Date())
        } catch (error) {
          return { ...countedBase, status: "error", error: message(error) }
        }
      })))
    }
  } finally {
    progress.delete(key)
  }
  const selection = body.selection === "single" || body.selection === "all" ? body.selection : undefined
  const run: ValidationRun = { runId: randomUUID(), tenantId: tenant, platform, commit: pack.catalog.commit, reference: pack.catalog.reference, validatedAt: new Date().toISOString(), validationVersion: 1, ...(selection && { selection }), results }
  // Re-checking a single policy is not kept as a separate history entry.
  const saved = body.save !== false && saveValidations(tenant, [run, ...readValidations(tenant)], run.runId)
  return { ...run, saved }
}

function acceptanceContext(body: RecordJson) {
  const tenant = tenantOf(body.tenantId)
  if (!features) throw new FrameworkError("Customization storage is unavailable.", 503)
  return { tenant, deps: features, owner: features.actor(tenant)?.id ?? "" }
}

function acceptanceOptions(body: RecordJson, now: Date) {
  const { reason, expiresAt } = body
  if (reason != null && (typeof reason !== "string" || reason.length > 700)) throw new FrameworkError("Enter a reason of up to 700 characters.")
  if (expiresAt != null && (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= now.getTime())) {
    throw new FrameworkError("Choose an expiry in the future.")
  }
  return { reason: typeof reason === "string" ? reason.trim() : "", expiresAt: typeof expiresAt === "string" ? new Date(expiresAt).toISOString() : null }
}

async function acceptSettings(body: RecordJson) {
  const { tenant, deps, owner } = acceptanceContext(body)
  const options = acceptanceOptions(body, deps.now())
  if (typeof body.source !== "string" || typeof body.targetId !== "string") throw new FrameworkError("Choose a policy from a current validation.")
  const settings = body.settings
  if (!Array.isArray(settings) || !settings.length || settings.length > 1500 ||
    settings.some(entry => !record(entry) || typeof entry.key !== "string" || typeof entry.hash !== "string" || !/^[a-f0-9]{64}$/.test(entry.hash))) {
    throw new FrameworkError("Choose settings from a current validation.")
  }
  const run = await validate({ ...body, items: [{ source: body.source, targetId: body.targetId }], save: false })
  const policy = run.results[0]!
  if (!policy.identity || !policy.result || policy.result.compliant) throw new FrameworkError("Validate this policy again before accepting differences.", 409)
  const diffs = new Map([...policy.result.mismatches, ...policy.result.oibOnly, ...policy.result.tenantOnly].map(diff => [diff.settingDefinitionId, diff]))
  const requested = new Map<string, string>()
  for (const entry of settings) {
    if (record(entry) && typeof entry.key === "string" && typeof entry.hash === "string") requested.set(entry.key, entry.hash)
  }
  for (const [key, hash] of requested) {
    if (diffs.get(key)?.tenantValueHash !== hash) throw new FrameworkError("The setting changed. Validate this policy again before accepting differences.", 409)
  }
  const existing = activeOibCustomizations(listCustomizations(deps, tenant), policy.identity, deps.now())
  const installId = listInstalls(deps, tenant).find(install => install.policies.some(entry => entry.objectId === policy.tenantPolicyId))?.id ?? null
  for (const [settingKey, valueHash] of requested) {
    if (existing.some(entry => !entry.kind && entry.settingKey === settingKey && entry.valueHash === valueHash)) continue
    const diff = diffs.get(settingKey)!
    for (const entry of existing.filter(entry => !entry.kind && entry.settingKey === settingKey)) {
      retireCustomization(deps, tenant, entry.id, "Accepted the current value.", owner || null)
    }
    createCustomization(deps, tenant, {
      ...options, ...policy.identity, oibVersion: policyVersion(policy.tenantPolicyName), source: "oib", title: diff.label, settingKey, valueHash, value: null,
      installId, baselineReference: run.reference, policyName: policy.tenantPolicyName, owner,
    }, owner || null)
  }
  return annotateValidation(policy, listCustomizations(deps, tenant), deps.now())
}

async function versionEvidence(graph: GraphCall, platform: OibPlatform, target: TenantPolicy) {
  const type = typeForFolder(target.folder)!
  const live = await readLive(graph, type, target.id)
  const name = live?.[type.nameKey]
  if (!live || typeof name !== "string") throw new FrameworkError("The tenant policy could not be read. Compare again.", 409)
  return { name, identity: oibIdentity(platform, name, live.description), version: policyVersion(name), hash: tenantContentHash(target.folder, live) }
}

async function acceptVersion(body: RecordJson) {
  const { tenant, deps, owner } = acceptanceContext(body)
  const options = acceptanceOptions(body, deps.now())
  const platform = platformOf(body.platform)
  const pack = await loadPack(platform, body.commit, body.tag)
  const { token } = await tokenFor(body)
  const graph = graphCaller(token)
  const inventoryItems = await inventory(graph, packFolders(pack))
  const { matches } = compareToTenant(pack.catalog.policies, pack.catalog.deprecated, managedPolicies(tenant, inventoryItems))
  const match = matches.find(match => match.source === body.source && match.tenant?.id === body.targetId && match.status === "outdated")
  if (!match?.tenant) throw new FrameworkError("This policy no longer has an update available. Compare again.", 409)
  const { name, identity, version, hash } = await versionEvidence(graph, platform, match.tenant)
  if (version !== match.tenantVersion || (version ?? null) !== (body.tenantVersion ?? null)) throw new FrameworkError("The tenant version changed. Compare again.", 409)
  const existing = listCustomizations(deps, tenant)
  const active = versionAcceptance(existing, identity, version, hash, deps.now())
  if (active) return active
  for (const entry of activeOibCustomizations(existing, identity, deps.now()).filter(entry => entry.kind === "policy-version")) {
    retireCustomization(deps, tenant, entry.id, "Accepted the current policy version.", owner || null)
  }
  const created = createCustomization(deps, tenant, {
    ...options, ...identity, source: "oib", kind: "policy-version", tenantPolicyVersion: version, tenantContentHash: hash,
    title: name, settingKey: "Policy version", value: version ?? null, installId: null, baselineReference: pack.catalog.reference,
    policyName: name, owner,
  }, owner || null)
  return versionAcceptance([created], identity, version, hash, deps.now())
}

function unaccept(body: RecordJson) {
  const { tenant, deps, owner } = acceptanceContext(body)
  const entry = listCustomizations(deps, tenant).find(entry => entry.id === body.id && entry.source === "oib")
  if (!entry) throw new FrameworkError("This acceptance does not exist.", 404)
  if (entry.status === "active") retireCustomization(deps, tenant, entry.id, "Acceptance undone.", owner || null)
  return { id: entry.id }
}

function annotatedHistory(tenant: string): ValidationRun[] {
  const saved = readValidations(tenant)
  if (!features) return saved
  const records = listCustomizations(features, tenant)
  const now = features.now()
  return saved.map(run => ({ ...run, results: run.results.map(policy => annotateValidation(policy, records, now)) }))
}

export async function handleOib(body: RecordJson): Promise<unknown> {
  switch (body.action) {
    case "oib-source":
      return resolveMain()
    case "oib-versions":
      return oibVersions(body.retry === true)
    case "oib-downloads":
      return { downloads: oibDownloads() }
    case "oib-load":
      return (await loadPack(platformOf(body.platform), body.commit, body.tag)).catalog
    case "oib-compare":
      return compare(body)
    case "oib-comparisons":
      return { comparisons: listComparisons(body.tenantId) }
    case "oib-conflict-scan": {
      const { settings: _settings, settingsLimited: _limited, ...scan } = await conflictScan(body)
      return scan
    }
    case "oib-conflict-scan-saved": {
      const saved = savedConflictScan(tenantOf(body.tenantId))
      if (!saved) return { scan: null }
      const { settings: _settings, settingsLimited: _limited, ...scan } = saved
      return { scan }
    }
    case "settings-explorer-search": {
      const scope = SETTING_SCOPES.find(entry => entry === body.scope)
      const ids = body.configured === true ? configuredSettingIds(savedConflictScan(tenantOf(body.tenantId))) : undefined
      const result = await searchSettingsCatalog(
        typeof body.query === "string" ? body.query.slice(0, 200) : "",
        typeof body.category === "string" ? body.category.slice(0, 1000) : "",
        typeof body.page === "number" && Number.isSafeInteger(body.page) ? body.page : 0,
        { ...(scope ? { scope } : {}), ...(ids !== undefined ? { ids: ids ?? new Set<string>() } : {}) },
      )
      return ids === undefined ? result : { ...result, scanned: ids !== null }
    }
    case "settings-explorer-categories":
      return settingsCatalogCategories()
    case "settings-explorer-get":
    case "settings-explorer-usage": {
      if (typeof body.id !== "string" || !body.id || body.id.length > 1000) throw new FrameworkError("Choose a setting.")
      if (body.action === "settings-explorer-get") return getSettingsCatalogEntry(body.id)
      return explorerTenantSettings(savedConflictScan(tenantOf(body.tenantId)), body.id)
    }
    case "oib-assignment-snapshot":
      return assignmentSnapshot(body)
    case "oib-assignment-snapshots":
      return { snapshots: listAssignmentSnapshots(body.tenantId) }
    case "oib-policy-settings":
      return policySettings(body)
    case "oib-policy-changes":
      return policyChangesFor(body)
    case "oib-review-update":
      return reviewUpdates(body)
    case "oib-deploy":
      return deploy(body, "deploy")
    case "oib-fix":
      return deploy(body, "fix")
    case "oib-undo":
      return undo(body)
    case "oib-assign":
      return assign(body)
    case "oib-assignments-read":
      return readAssignments(body)
    case "oib-groups": {
      tenantOf(body.tenantId)
      return searchGroups(graphCaller((await tokenFor(body)).token), typeof body.query === "string" ? body.query : "")
    }
    case "oib-group-counts": {
      const tenant = tenantOf(body.tenantId)
      return { counts: await groupCounts(graphCaller((await tokenFor(body)).token), tenant, String(body.appId), body.ids) }
    }
    case "oib-group-lookup": {
      tenantOf(body.tenantId)
      const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string" && GUID.test(id)).slice(0, 100) : []
      return lookupGroups(graphCaller((await tokenFor(body)).token), ids)
    }
    case "oib-filters": {
      tenantOf(body.tenantId)
      return { filters: await listFilters(graphCaller((await tokenFor(body)).token)) }
    }
    case "oib-backup-options":
      return backupOptions(body)
    case "oib-runs":
      return { runs: listRuns(body.tenantId) }
    case "oib-progress": {
      const tenant = tenantOf(body.tenantId)
      return progress.get(body.scope === "validate" ? `${tenant}:validate` : tenant) ?? null
    }
    case "oib-accept":
      return body.kind === "policy-version" ? acceptVersion(body) : acceptSettings(body)
    case "oib-unaccept":
      return unaccept(body)
    case "oib-validate":
      return validate(body)
    case "oib-validations":
      return { runs: annotatedHistory(tenantOf(body.tenantId)) }
    case "oib-validation-delete": {
      const tenant = tenantOf(body.tenantId)
      saveValidations(tenant, readValidations(tenant).filter((run) => run.runId !== body.runId))
      return { runs: annotatedHistory(tenant) }
    }
    default:
      throw new FrameworkError("Unknown OpenIntuneBaseline action.")
  }
}
