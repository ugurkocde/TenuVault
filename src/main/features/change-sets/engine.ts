import { executionMetadata } from "../../api/execution-metadata"
import { cisExceptionBlockers } from "../cis-remediation/exceptions"
import { changedRoots, cisSettings } from "./cis-settings"
import { randomUUID } from "node:crypto"
import { bindRestoreConnection } from "../../restore/dispatch"
import { AuditEventType, AuditResult, AuditSeverity, type CreateAuditLogInput } from "../../../portal/lib/audit/types"
import type { GraphCall } from "../../../portal/lib/policies/graph-restore"
import { GROUP_CHECK_GUIDANCE, GROUP_CHECK_REQUIRED } from "../../../shared/group-access"
import { changeSetTitle } from "../../../shared/sync-wording"
import { assignmentsUnread } from "../../../shared/intune/read"
import { typeForFolder, type IntuneType, type Item } from "../../../shared/intune/registry"
import { isGraphId } from "../../../shared/security"
import { replaceTenantVariables } from "../../../shared/oib/variables"
import { PlanRequired } from "../../../shared/plans"
import type { FeatureDeps, RecoveryScope } from "../deps"
import { recordGovernanceAudit } from "../governance-audit"
import { DOMAINS } from "../domains"
import type { Stored } from "../records"
import { FeatureError } from "../route"
import { withTenantWrite } from "../write-lock"
import { cisBenchmarksAllowed } from "../../frameworks/service"
import { assignmentNames, groupState } from "../promotion/targets"
import { requirePreChangeBackup } from "./backup"
import { checkListingAccess, type VerifiedPolicies, createListingMemo, GraphReadError, observe, readBack, readCurrent, sameNameIds, writeOperation, type Observation } from "./graph"
import {
  incompleteReason,
  READ_IN_FULL,
  assignmentTargets,
  combinedFingerprint,
  containsRedaction,
  containsSecret,
  contentHashOf,
  diffConfigurations,
  emptyResult,
  hashOf,
  irreversibleSteps,
  matchesProposed,
  MAX_OPERATIONS,
  operationFingerprint,
  resultSummary,
  sameAssignments,
  sanitizeSnapshot,
  snapshotHash,
  statusFromResults,
  UNSUPPORTED_RECOVERY,
  unsupportedReason,
  type ChangeOperation,
  type ChangeSetContent,
  type ChangeSetRecord,
  type ChangeSetStatus,
  type DependencyRef,
  type DiffEntry,
  type OperationAction,
  type OperationResult,
  type OperationSource,
} from "./model"

/**
 * The internal change-set write engine. Workflows (promotion #145, baseline upgrades #144,
 * standards) create and apply their tenant writes through these functions, so every write
 * gets the same review binding, pre-change backup and capture, journaled writes, read-back
 * and rollback evidence. It has no route or screen of its own; each workflow exposes the
 * review and apply steps of its change sets.
 *
 * Lifecycle: createChangeSet (in-review) -> previewChangeSet -> approveChangeSet (approved,
 * bound to content hash and target fingerprint) -> applyChangeSet (applying -> applied,
 * partial, failed or uncertain; call again to retry) -> previewRollback ->
 * createRollbackChangeSet (a new change set that goes through the same review).
 *
 * Every function takes the target tenant; records live under that tenant, so another tenant's
 * change set is simply not found.
 */

/** Immutable proposal and capture records. Not a listed domain; see the final report. */
export const CONTENT_DOMAIN = DOMAINS.changeSetContent

export interface OperationInput {
  /** Registry folder, for example "ConfigurationPolicies". */
  folder: string
  action: OperationAction
  /** Existing target object for update and delete. */
  targetId?: string | null
  /** Needed for delete when the name should not be read from the tenant; otherwise from `proposed`. */
  name?: string
  /** Full desired configuration for create and update (a snapshot as readObject returns it). */
  proposed?: Item | null
  /**
   * Reviewed, target-resolved assignments to set; null or absent leaves assignments untouched
   * on update and creates the object unassigned.
   */
  cisRoots?: string[]
  cisBase?: string
  assignmentBase?: string
  assignments?: Item[] | null
  source?: OperationSource | null
}

export interface ApplyInput {
  linkedCheckId?: string
  contentHash: string
  confirmed: boolean
  /**
   * Reasons the dependencies the owning workflow resolved (mapped filters, scope tags,
   * reusable settings, groups) changed since planning; empty when unchanged. Called before the
   * apply is claimed and again after the pre-change backup, right before writing. Any reason
   * marks the change set stale and nothing is written.
   */
  dependencyCheck?: () => Promise<string[]>
  /** One-step approval must not consume a later, different review. */
  targetFingerprint?: string
  /**
   * "new" (the default) runs the full pre-change backup and fails closed. "none" skips it and
   * is accepted only for Sync change sets of kind "change"; the pre-change capture still runs,
   * so rollback works. Every other workflow and every rollback is refused with 400. The choice
   * of the first claimed apply is stored; a later apply naming another one is refused with 409,
   * and one naming none uses the stored choice.
   */
  backup?: "new" | "none"
  /**
   * Resolves the backup choice inside the tenant write, right before the claim, in place of
   * `backup`. A workflow that stores its own choice (Sync, at approval) reads it here, under the
   * same serialization as its approvals, so the two never disagree. May throw to refuse.
   */
  resolveBackup?: () => "new" | "none" | undefined
  /**
   * Called with the latest record while the tenant write is still held, once an attempt was
   * claimed, also when it failed after writing started. What the owning workflow records from
   * the results is so never interleaved with another apply to this tenant. A throw is logged
   * and never changes the outcome.
   */
  onSettled?: (record: Stored<ChangeSetRecord>) => void
}

const session = randomUUID()
export function abandonedDialog(record: ChangeSetRecord) {
  return record.origin.workflow === "cis-remediation" && record.status === "in-review" && !!record.dialogSession && record.dialogSession !== session
}

export interface CreateChangeSetInput {
  acknowledged?: string
  dialog?: boolean
  title: string
  ticket?: string | null
  origin?: { workflow: string; recordId?: string | null }
  sourceTenantId?: string | null
  sourceVersion?: string | null
  operations: OperationInput[]
  dependencies?: DependencyRef[]
  kind?: "change" | "rollback"
  rollbackOf?: string | null
}

export interface OperationPreview {
  key: string
  folder: string
  action: OperationAction
  name: string
  targetId: string | null
  targetState: "present" | "missing" | "not-applicable"
  fingerprint: string
  diff: DiffEntry[]
  diffTruncated: boolean
  blockers: string[]
  warnings: string[]
  irreversible: string[]
  /** Direct assignments now and after the write, when the operation sets them. `current` is null when they could not be read. */
  conflicts?: string[]
  retainedAssignments?: Item[] | null
  assignments?: { current: Item[] | null; proposed: Item[]; same: boolean }
  result: OperationResult
}

export interface ChangeSetPreview {
  id: string
  status: ChangeSetRecord["status"]
  contentHash: string
  targetFingerprint: string
  observedAt: string
  operations: OperationPreview[]
  /** Names of the groups and filters in the assignments of scripts, remediations and feature updates, by lower-case ID. */
  assignmentNames?: Record<string, string>
  affectedObjects: Array<{ name: string; id: string | null; action: OperationAction }>
  blockers: string[]
  irreversible: string[]
  unsupportedRecovery: string[]
  /** Whether the stored approval still matches this content and target state. */
  approval: { valid: boolean; reason: string | null }
  notice: string
}

export interface RollbackPreview {
  completed?: string[]
  acknowledgement?: string
  assignmentNames?: Record<string, string>
  changeSetId: string
  operations: Array<{ key: string; action: OperationAction; name: string; targetId: string | null; blocked: string | null; warnings: string[]; currentAssignments?: Item[]; changedSinceCreate?: boolean; diffTruncated?: boolean; diff: DiffEntry[] }>
  manual: string[]
  irreversible: string[]
  unsupportedRecovery: string[]
  notice: string
}

/** Why a stale change set is refused; the same wording on every route and screen. */
export const STALE = "This change set is stale and can no longer be approved or applied. Preview the change again to create a new change set."

const NOTICE = "Applying writes operations one by one. There is no atomic tenant transaction and no guaranteed reversal: a failure leaves earlier operations in place, and rollback is a new reviewed change set."

type Actor = string | null
type Stored_ = Stored<ChangeSetRecord>

// ---------------------------------------------------------------------------------------------
// Reading

/** Every change set of a tenant, newest first. Free on every plan (stored records). */
export function listChangeSets(deps: FeatureDeps, tenantId: string): Stored_[] {
  return deps.records.list<ChangeSetRecord>(DOMAINS.changeSets, tenantId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/** One change set of a tenant, or a 404 FeatureError. */
export function getChangeSet(deps: FeatureDeps, tenantId: string, id: string): Stored_ {
  const record = deps.records.get<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id)
  if (!record) throw new FeatureError("This change set does not exist for this tenant.", 404)
  return record
}

function content(deps: FeatureDeps, tenantId: string, id: string): ChangeSetContent {
  const record = deps.records.get<ChangeSetContent>(CONTENT_DOMAIN, tenantId, id)
  if (!record) throw new FeatureError("The frozen content of this change set is missing. Create a new change set.", 409)
  return record
}

function typeOf(folder: string): IntuneType {
  const type = typeForFolder(folder)
  if (!type) throw new FeatureError(`${folder} is not supported.`)
  return type
}

/** With a recovery scope, the Graph client is acquired under recovery authorization (features/recovery.ts). */
async function reader(deps: FeatureDeps, tenantId: string, recovery?: RecoveryScope): Promise<GraphCall> {
  return recovery ? deps.graph(tenantId, { recovery }) : deps.graph(tenantId)
}

/**
 * CIS-origin change sets may only read or write the tenant while the tenant's plan includes
 * CIS Benchmarks. This is checked here as well as in the CIS workflow so a generic change-set
 * action cannot bypass a plan that ended for a CIS deployment.
 *
 * Recovery is the exception: rolling back CIS changes that were already applied writes the
 * captured pre-change state back, never CIS content, so it stays available after the plan
 * ends: previewRollback and createRollbackChangeSet do not check the plan, and `recovery` is
 * true for a change set of kind "rollback", which only createRollbackChangeSet makes from an
 * applied change set. Review, approval, integrity, lineage and target checks apply to it as
 * to any change.
 */
function requireCisChangeSetEnabled(workflow: string, tenantId: string, recovery = false): void {
  if (workflow === "cis-remediation" && !recovery && !cisBenchmarksAllowed(tenantId)) throw new PlanRequired("cisRemediation")
}

/** A rollback change set: recovery of an earlier applied change set, made by createRollbackChangeSet only. */
function isRecovery(record: Pick<ChangeSetRecord, "kind" | "rollbackOf">): boolean {
  return record.kind === "rollback" && typeof record.rollbackOf === "string" && record.rollbackOf.length > 0
}

/**
 * The recovery scope of a rollback change set: the applied change set it rolls back. Graph
 * access and the pre-change backup of a rollback are authorized for that scope even after the
 * tenant's license ended; nothing else in the engine asks for it.
 */
function recoveryScope(record: Pick<ChangeSetRecord, "kind" | "rollbackOf">): RecoveryScope | undefined {
  return isRecovery(record) ? { changeSetId: record.rollbackOf! } : undefined
}

/** Checks the CIS Benchmarks plan immediately before every Graph attempt made through this caller. */
export function gatedGraph(graph: GraphCall, workflow: string, tenantId: string, recovery = false): GraphCall {
  if (workflow !== "cis-remediation" || recovery) return bindRestoreConnection(graph, tenantId)
  return bindRestoreConnection(async (method, path, body, callOptions) => {
    requireCisChangeSetEnabled(workflow, tenantId)
    return graph(method, path, body, {
      ...callOptions,
      beforeAttempt: () => {
        callOptions?.beforeAttempt?.()
        requireCisChangeSetEnabled(workflow, tenantId)
      },
    })
  }, tenantId)
}

/** Graph failures become plain 502 answers; plan and feature errors pass through. */
function asFeatureError(error: unknown, prefix: string): never {
  if (error instanceof FeatureError || error instanceof PlanRequired) throw error
  const status = error instanceof GraphReadError && error.status === 403 ? 403 : 502
  throw new FeatureError(`${prefix} ${error instanceof Error ? error.message : String(error)}`.trim(), status)
}

// ---------------------------------------------------------------------------------------------
// Creation

function validateAssignments(value: unknown): Item[] | null {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.length > 200) throw new FeatureError("Assignments must be a list of at most 200 entries.")
  for (const entry of value) {
    const target = (entry as Item | null)?.target
    if (!entry || typeof entry !== "object" || !target || typeof target !== "object" || Array.isArray(target) || typeof (target as Item)["@odata.type"] !== "string") throw new FeatureError("Each assignment needs a target with an @odata.type.")
  }
  return structuredClone(value as Item[])
}

/** Change sets kept before the oldest ones that never wrote and nothing refers to are dropped. */
export const KEPT_CHANGE_SETS = 1000
/** Workflow records that name change sets (pending, adopted, batches, deployments, rollbacks). */
const REFERENCING_DOMAINS = [DOMAINS.adoptions, DOMAINS.baselineUpgrades, DOMAINS.promotions, DOMAINS.customBaselineDeployments, DOMAINS.cisRemediations]

/** Every ID a current workflow record of the tenant names, without its history. */
function referencedIds(deps: FeatureDeps, tenantId: string): Set<string> {
  const ids = new Set<string>()
  for (const domain of REFERENCING_DOMAINS) {
    for (const { history: _history, ...record } of deps.records.list<object>(domain, tenantId)) {
      for (const id of JSON.stringify(record).match(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi) ?? []) ids.add(id.toLowerCase())
    }
  }
  return ids
}

/**
 * Retention before a new change set is stored. Only change sets that never wrote (rejected or
 * stale, without a pre-change capture) and that no workflow record or rollback names are
 * dropped, then frozen content no remaining change set uses. Applied change sets and their
 * captures stay as rollback evidence.
 */
function retain(deps: FeatureDeps, tenantId: string): void {
  const referenced = referencedIds(deps, tenantId)
  for (const record of listChangeSets(deps, tenantId)) if (record.rollbackOf) referenced.add(record.rollbackOf.toLowerCase())
  deps.records.prune<ChangeSetRecord>(DOMAINS.changeSets, tenantId, KEPT_CHANGE_SETS, (record) => (record.status === "rejected" || record.status === "stale") && !record.preChange && !referenced.has(record.id.toLowerCase()))
  const used = new Set(listChangeSets(deps, tenantId).flatMap((record) => [record.proposalId, ...(record.preChange ? [record.preChange.captureId] : [])]))
  deps.records.prune<ChangeSetContent>(CONTENT_DOMAIN, tenantId, KEPT_CHANGE_SETS, (record) => !used.has(record.id))
}

/**
 * Freezes operations into a new change set in review. Reads the target once to name delete
 * targets and to compute the proposed diff; refuses unsupported types and actions, missing
 * update targets and content that still carries redacted values.
 */
export async function createChangeSet(deps: FeatureDeps, tenantId: string, input: CreateChangeSetInput, actor: Actor): Promise<Stored_> {
  return freezeChangeSet(deps, tenantId, input, actor)
}

async function freezeChangeSet(deps: FeatureDeps, tenantId: string, input: CreateChangeSetInput, actor: Actor, prepared?: Map<string, Observation>, undoIncomplete = false): Promise<Stored_> {
  // Only createRollbackChangeSet makes a change set of kind "rollback".
  const recovery = input.kind === "rollback" && !!input.rollbackOf
  requireCisChangeSetEnabled(input.origin?.workflow ?? "change-sets", tenantId, recovery)
  const tenant = tenantId.toLowerCase()
  const resolveVariables = input.kind !== "rollback" && ["custom-baseline", "baseline-upgrade", "standard-adoption"].includes(input.origin?.workflow ?? "")
  if (!input.title.trim() || input.title.length > 200) throw new FeatureError("A title of at most 200 characters is required.")
  if (!Array.isArray(input.operations) || !input.operations.length) throw new FeatureError("Select at least one operation.")
  if (input.operations.length > MAX_OPERATIONS) throw new FeatureError(`A change set holds at most ${MAX_OPERATIONS} operations. Split the change.`)
  const graph = gatedGraph(await reader(deps, tenant, recovery ? { changeSetId: input.rollbackOf! } : undefined), input.origin?.workflow ?? "change-sets", tenantId, recovery)
  const listings = createListingMemo()
  const operations: ChangeOperation[] = []
  const entries: ChangeSetContent["entries"] = {}
  const deletes: Record<string, string> = {}
  const seenTargets = new Set<string>()
  for (const [index, operation] of input.operations.entries()) {
    const unsupported = unsupportedReason(operation.folder, operation.action)
    if (unsupported) throw new FeatureError(unsupported)
    const type = typeOf(operation.folder)
    const key = `op-${index + 1}`
    const targetId = operation.action === "create" ? null : operation.targetId ?? null
    if (operation.action !== "create" && !isGraphId(targetId)) throw new FeatureError("Update and delete operations need the target object's ID.")
    if (targetId) {
      if (seenTargets.has(targetId.toLowerCase())) throw new FeatureError("An object appears in more than one operation. Keep one operation per object.")
      seenTargets.add(targetId.toLowerCase())
    }
    const proposed = operation.action === "delete" ? null : operation.proposed ?? null
    if (operation.action !== "delete") {
      if (!proposed || typeof proposed !== "object" || Array.isArray(proposed)) throw new FeatureError("Create and update operations need the proposed configuration.")
      if (containsRedaction(proposed)) throw new FeatureError("The proposed configuration contains redacted values and cannot be written.")
      if (containsSecret(proposed)) throw new FeatureError("The proposed configuration contains a secret value Intune masks. Secrets are never copied or written back; set them in Intune.")
    }
    const assignments = operation.action === "delete" ? null : validateAssignments(operation.assignments)
    // Freeze the target's values before review so writes, retries and read-back agree.
    let body = proposed ? (() => { const { assignments: _a, ...rest } = structuredClone(proposed); return resolveVariables ? replaceTenantVariables(rest as Item, tenant) : rest as Item })() : null
    let observed: Observation
    requireCisChangeSetEnabled(input.origin?.workflow ?? "change-sets", tenantId, recovery)
    try {
      observed = prepared?.get(targetId ?? "") ?? await observe(graph, type, { action: operation.action, targetId, name: String(body?.[type.nameKey] ?? operation.name ?? "") }, listings)
    } catch (error) {
      asFeatureError(error, "The target tenant could not be read.")
    }
    if (operation.action !== "create" && !observed.snapshot) throw new FeatureError(`The target object of operation ${index + 1} does not exist in this tenant.`, 409)
    const name = String(body?.[type.nameKey] ?? observed.snapshot?.[type.nameKey] ?? operation.name ?? "").trim()
    if (!name) throw new FeatureError("Every operation needs an object name.")
    if (recovery && operation.action === "delete" && input.origin?.workflow === "cis-remediation") {
      const original = getChangeSet(deps, tenant, input.rollbackOf!)
      const created = original.operations.find(op => op.action === "create" && original.results[op.key]?.objectId === targetId)
      if (!created || !observed.snapshot || observed.redacted || !Array.isArray(observed.snapshot.assignments) || assignmentsUnread(type, observed.snapshot)) throw new FeatureError(STALE, 409)
      if (original.results[created.key]?.readBackHash !== observed.fingerprint) deletes[targetId!] = observed.fingerprint
      operation.cisBase = observed.fingerprint
    }
    if (input.origin?.workflow === "cis-remediation" && operation.action === "update" && !operation.assignmentBase && body && observed.snapshot) {
      if (recovery) {
        const original = getChangeSet(deps, tenant, input.rollbackOf!)
        const undo = undoSettings(deps, tenant, original, targetId!, observed.snapshot, body)
        operation.cisBase = observed.fingerprint
        operation.cisRoots = undo.roots
        body = undo.body
      } else {
        if (operation.cisBase !== observed.fingerprint) throw new FeatureError("The target tenant changed since your preview. Preview again before approving.", 409)
        body = cisSettings(observed.snapshot, body, operation.cisRoots ?? []).body
      }
    }
    if (recovery && operation.assignmentBase && observed.snapshot) {
      const prior = getChangeSet(deps, tenant, input.rollbackOf!)
      const original = prior.operations.find(op => op.targetId === targetId && op.assignmentBase)
      const expected = original && content(deps, tenant, prior.proposalId).entries[original.key]?.assignments
      if (!expected || !Array.isArray(observed.snapshot.assignments) || !sameAssignments(expected, observed.snapshot.assignments)) throw new FeatureError("The target tenant changed since your preview. Preview again before approving.", 409)
      operation.assignmentBase = observed.fingerprint
      const { assignments: _scope, ...liveBody } = observed.snapshot
      body = liveBody as Item
    }
    if (operation.assignmentBase && (operation.action !== "update" || !assignments || type.folder !== "ConfigurationPolicies" ||
        input.origin?.workflow !== "cis-remediation" || operation.assignmentBase !== observed.fingerprint ||
        !Array.isArray(observed.snapshot?.assignments) || assignmentsUnread(type, observed.snapshot))) {
      throw new FeatureError("The target tenant changed since your preview. Preview again before approving.", 409)
    }
    const kept = recovery && operation.action === "update" && body && observed.snapshot ? keepFixedValues(type.folder, name, body, observed.snapshot) : null
    if (kept) body = kept.proposed
    const diff = diffConfigurations(type, operation.action === "create" ? null : observed.snapshot, body)
    operations.push({
      key,
      folder: type.folder,
      action: operation.action,
      targetId,
      name: name.slice(0, 300),
      source: operation.source ?? null,
      proposedHash: body ? hashOf(body) : null,
      ...(operation.cisRoots ? { cisRoots: operation.cisRoots } : {}),
      ...(operation.cisBase ? { cisBase: operation.cisBase } : {}),
      ...(operation.assignmentBase ? { assignmentBase: operation.assignmentBase } : {}),
      setsAssignments: assignments !== null,
      assignmentsHash: assignments ? hashOf(assignments) : null,
      diff: diff.entries,
      diffTruncated: diff.truncated,
      ...(kept?.notes.length ? { notes: kept.notes } : {}),
    })
    entries[key] = { body, assignments }
  }
  if (Object.keys(deletes).length && input.acknowledged !== hashOf({ id: input.rollbackOf, deletes })) {
    throw new FeatureError("The created policy changed. Review and acknowledge the current policy before deleting it.", 409)
  }
  retain(deps, tenant)
  const proposal = deps.records.create<ChangeSetContent>(CONTENT_DOMAIN, tenant, { title: input.title, status: "frozen", summary: "Frozen proposal of a change set.", kind: "proposal", changeSetId: null, entries }, { actor, reason: "Froze the proposed content" })
  const base: Omit<ChangeSetRecord, "contentHash"> = {
    title: input.title.trim(),
    status: "in-review",
    summary: `${operations.length} operation${operations.length === 1 ? "" : "s"} waiting for review.`,
    kind: input.kind ?? "change",
    ...(input.dialog ? { dialogSession: session } : {}),
    origin: { workflow: input.origin?.workflow ?? "change-sets", recordId: input.origin?.recordId ?? null },
    targetTenantId: tenant,
    sourceTenantId: input.sourceTenantId?.toLowerCase() ?? null,
    sourceVersion: input.sourceVersion ?? null,
    ticket: input.ticket?.trim() || null,
    operations,
    dependencies: input.dependencies ?? [],
    proposalId: proposal.id,
    review: null,
    preChange: null,
    results: Object.fromEntries(operations.map((operation) => [operation.key, emptyResult()])),
    rollbackOf: input.rollbackOf ?? null,
    ...(undoIncomplete ? { undoIncomplete: true } : {}),
    attempts: 0,
    lastError: null,
  }
  try {
    return deps.records.create<ChangeSetRecord>(DOMAINS.changeSets, tenant, { ...base, contentHash: contentHashOf(base) }, { actor, reason: input.kind === "rollback" ? "Created a rollback change set for review" : "Created a change set for review" })
  } catch (error) {
    discardProposal(deps, tenant, proposal.id)
    throw error
  }
}

function discardProposal(deps: FeatureDeps, tenantId: string, proposalId: string): void {
  try { deps.records.remove(CONTENT_DOMAIN, tenantId, proposalId) } catch { /* Preserve the original write error. */ }
}

/**
 * Removes operations before apply. The content changes, so the content hash changes and any
 * approval is dropped: a fresh review is required.
 */
export async function reviseChangeSet(deps: FeatureDeps, tenantId: string, id: string, removeKeys: string[], actor: Actor): Promise<Stored_> {
  const record = getChangeSet(deps, tenantId, id)
  const recovery = isRecovery(record)
  requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
  if (record.status === "stale") throw new FeatureError(STALE, 409)
  if (!["in-review", "approved", "rejected"].includes(record.status)) throw new FeatureError("Only change sets that were not applied can be revised.", 409)
  const operations = record.operations.filter((operation) => !removeKeys.includes(operation.key))
  if (operations.length === record.operations.length) throw new FeatureError("Select operations to remove.")
  if (!operations.length) throw new FeatureError("A change set keeps at least one operation. Reject it instead.")
  const previous = content(deps, tenantId, record.proposalId)
  const entries = Object.fromEntries(operations.map((operation) => [operation.key, previous.entries[operation.key] ?? { body: null, assignments: null }]))
  const proposal = deps.records.create<ChangeSetContent>(CONTENT_DOMAIN, tenantId, { title: record.title, status: "frozen", summary: "Frozen proposal of a revised change set.", kind: "proposal", changeSetId: record.id, entries }, { actor, reason: "Froze the revised content" })
  try {
    const revised = deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id, (current) => {
      const next = { ...current, operations, proposalId: proposal.id, review: null, status: "in-review" as const, results: Object.fromEntries(operations.map((operation) => [operation.key, current.results[operation.key] ?? emptyResult()])), summary: "Revised; waiting for a fresh review." }
      return { ...next, contentHash: contentHashOf(next) }
    }, { actor, reason: `Removed ${removeKeys.length} operation(s); approval cleared` })
    if (!revised) throw new FeatureError("This change set does not exist for this tenant.", 404)
    return revised
  } catch (error) {
    discardProposal(deps, tenantId, proposal.id)
    throw error
  }
}

// ---------------------------------------------------------------------------------------------
// Review

/** Checks that stored operations and content still hash to what was frozen. */
function integrity(deps: FeatureDeps, tenantId: string, record: ChangeSetRecord): { entries: ChangeSetContent["entries"]; problem: string | null } {
  let entries: ChangeSetContent["entries"]
  try {
    entries = content(deps, tenantId, record.proposalId).entries
  } catch (error) {
    return { entries: {}, problem: error instanceof Error ? error.message : String(error) }
  }
  if (contentHashOf(record) !== record.contentHash) return { entries, problem: "The stored operations no longer match their content hash." }
  for (const operation of record.operations) {
    const entry = entries[operation.key]
    if (!entry) return { entries, problem: `The frozen content of ${operation.name} is missing.` }
    if ((entry.body ? hashOf(entry.body) : null) !== operation.proposedHash) return { entries, problem: `The frozen content of ${operation.name} changed after it was reviewed.` }
    if ((entry.assignments ? hashOf(entry.assignments) : null) !== operation.assignmentsHash) return { entries, problem: `The reviewed assignments of ${operation.name} changed.` }
  }
  return { entries, problem: null }
}

/** Checks the groups a rollback would restore, including exclusions. */
async function rollbackGroupBlockers(graph: GraphCall, tenant: string, assignments: Item[] | null | undefined, permissionMessage = GROUP_CHECK_REQUIRED): Promise<string[]> {
  const ids = new Set<string>()
  for (const assignment of assignments ?? []) {
    const groupId = (assignment.target as Item | undefined)?.groupId
    if (typeof groupId === "string" && groupId) ids.add(groupId.toLowerCase())
  }
  const groups = await Promise.all([...ids].map(async (id) => ({ id, ...await groupState(graph, id) })))
  const blockers: string[] = []
  if (groups.some((group) => group.state === "unknown")) blockers.push(permissionMessage)
  const missing = groups.filter((group) => group.state === "missing").map((group) => group.id)
  if (missing.length) {
    blockers.push(missing.length === 1
      ? `1 group this policy was assigned to before no longer exists in ${tenant}: ${missing[0]}. Restore any recoverable groups in Entra (eligible groups keep their ID for 30 days), or restore this policy and its assignments manually.`
      : `${missing.length} groups this policy was assigned to before no longer exist in ${tenant}: ${missing.join(", ")}. Restore any recoverable groups in Entra (eligible groups keep their ID for 30 days), or restore this policy and its assignments manually.`)
  }
  for (const group of groups) {
    if (group.state === "unassignable") blockers.push(`Intune cannot assign "${group.name ?? group.id}": it is a distribution list.`)
  }
  return blockers
}

/** What a write does to the direct assignments. A new object has none yet. */
function previewAssignments(type: IntuneType, live: Item | null, reviewed: Item[]): NonNullable<OperationPreview["assignments"]> {
  const current = live && (assignmentsUnread(type, live) || !Array.isArray(live.assignments)) ? null : assignmentTargets(live?.assignments)
  return { current, proposed: assignmentTargets(reviewed), same: current !== null && sameAssignments(reviewed, current) }
}

// A one-click confirmation approves the exact preview already shown. Cache
// only its binding, never policy contents. Separate approvals still read live.
type Binding = Pick<ChangeSetPreview, "observedAt" | "targetFingerprint" | "blockers" | "contentHash"> & { operations: Array<{ key: string; fingerprint: string }> }
const bindings = new WeakMap<FeatureDeps["records"], Map<string, Binding>>()

/**
 * Reads the target now and explains what applying would do: affected objects, fresh diff,
 * blockers, irreversible steps and unsupported recovery areas, with the content hash and
 * target fingerprint an approval must bind to. Never writes.
 */
export async function previewChangeSet(deps: FeatureDeps, tenantId: string, id: string): Promise<ChangeSetPreview> {
  const record = getChangeSet(deps, tenantId, id)
  const recovery = isRecovery(record)
  requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
  const tenantName = recovery ? deps.tenant(tenantId)?.name || tenantId : tenantId
  const { entries, problem } = integrity(deps, tenantId, record)
  const graph = gatedGraph(await reader(deps, tenantId, recoveryScope(record)), record.origin.workflow, tenantId, recovery)
  const listings = createListingMemo()
  const operations: OperationPreview[] = []
  const fingerprints: Record<string, string> = {}
  for (const operation of record.operations) {
    const type = typeOf(operation.folder)
    const blockers: string[] = []
    const warnings: string[] = [...(operation.notes ?? [])]
    let observed: Observation
    requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
    try {
      observed = await observe(graph, type, operation, listings, record.origin.workflow === "cis-remediation" ? entries[operation.key]?.body : null)
      if (recovery) blockers.push(...await rollbackGroupBlockers(graph, tenantName, entries[operation.key]?.assignments))
    } catch (error) {
      asFeatureError(error, "The target tenant could not be read.")
    }
    if (record.origin.workflow === "cis-remediation" && operation.action === "update" && !operation.assignmentBase && operation.cisBase !== observed.fingerprint) blockers.push(operation.cisBase ? "The target tenant changed since your preview. Preview again before approving." : LEGACY_PLAN)
    if (operation.assignmentBase && operation.assignmentBase !== observed.fingerprint) blockers.push("The target tenant changed since your preview. Preview again before approving.")
    if (record.origin.workflow === "cis-remediation" && operation.action === "delete" && operation.cisBase !== observed.fingerprint) blockers.push(operation.cisBase ? STALE : LEGACY_PLAN)
    if (record.origin.workflow === "cis-remediation" && operation.action === "delete" && observed.snapshot &&
        (!Array.isArray(observed.snapshot.assignments) || assignmentsUnread(type, observed.snapshot))) blockers.push(`The current assignments of "${operation.name}" could not be read, so they are not replaced. Try again later.`)
    fingerprints[operation.key] = observed.fingerprint
    if (operation.action !== "create" && !observed.snapshot) blockers.push(`${operation.name} no longer exists in the target tenant.`)
    if (operation.action === "create" && observed.sameNameIds.length) warnings.push(`${observed.sameNameIds.length} object(s) named "${operation.name}" already exist; this creates another one.`)
    if (observed.redacted && operation.action !== "create") warnings.push(`${operation.name} holds values Intune masks. They are not stored in the capture, so a rollback of this object is not supported.`)
    const incomplete = operation.action === "update" && observed.snapshot ? incompleteReason(operation.folder, operation.name, observed.snapshot) : undefined
    if (incomplete) blockers.push(incomplete)
    // What the write replaces could then neither be shown nor put back.
    if (operation.action === "update" && operation.setsAssignments && observed.snapshot && !Array.isArray(observed.snapshot.assignments)) blockers.push(`The current assignments of "${operation.name}" could not be read, so they are not replaced. Try again later.`)
    const body = entries[operation.key]?.body ?? null
    // The rollback holds the values Intune keeps as they were when it was planned. Writing them over a later edit would undo that edit.
    if (recovery && operation.action === "update" && observed.snapshot && body && record.results[operation.key]?.status !== "verified" && fixedValueChanged(operation.folder, body, observed.snapshot, !!operation.notes?.length)) {
      blockers.push(`"${operation.name}" changed in Intune after this rollback was planned. Reject this rollback and create it again.`)
    }
    const diff = operation.action === "update" && observed.snapshot && body ? diffConfigurations(type, observed.snapshot, body) : { entries: operation.diff, truncated: operation.diffTruncated }
    operations.push({
      key: operation.key,
      folder: operation.folder,
      action: operation.action,
      name: operation.name,
      targetId: operation.targetId,
      targetState: operation.action === "create" ? "not-applicable" : observed.snapshot ? "present" : "missing",
      fingerprint: observed.fingerprint,
      ...(observed.conflicts ? { conflicts: observed.conflicts } : {}),
      diff: diff.entries,
      diffTruncated: diff.truncated,
      blockers,
      warnings,
      irreversible: irreversibleSteps(operation),
      ...(record.origin.workflow === "cis-remediation" && operation.action !== "create"
        ? { retainedAssignments: Array.isArray(observed.snapshot?.assignments) ? observed.snapshot.assignments as Item[] : null } : {}),
      ...(operation.setsAssignments ? { assignments: previewAssignments(type, observed.snapshot, entries[operation.key]?.assignments ?? []) } : {}),
      result: record.results[operation.key] ?? emptyResult(),
    })
  }
  const blockers = [...new Set([...(problem ? [problem] : []), ...operations.flatMap((operation) => operation.blockers), ...cisExceptionBlockers(deps, record)])]
  // The review of these types names whom a write reaches. Without the names it shows the IDs.
  const reached = operations.flatMap(operation => operation.assignments && (operation.retainedAssignments !== undefined || READ_IN_FULL.has(operation.folder)) ? [...(operation.assignments?.current ?? []), ...(operation.assignments?.proposed ?? [])] : operation.retainedAssignments ?? [])
  const names = reached.length ? await assignmentNames(graph, reached, []).catch(() => ({})) : undefined
  const targetFingerprint = combinedFingerprint(fingerprints)
  if (record.origin.workflow === "cis-remediation" && !recovery && record.operations.some(op => op.action === "create")) {
    const cache = bindings.get(deps.records) ?? new Map<string, Binding>()
    if (cache.size >= 100) cache.delete(cache.keys().next().value!)
    cache.set(tenantId + ":" + id, { targetFingerprint, observedAt: deps.now().toISOString(), contentHash: record.contentHash,
      blockers: [...blockers], operations: operations.map(({ key, fingerprint }) => ({ key, fingerprint })) })
    bindings.set(deps.records, cache)
  }
  const review = record.review
  let reason: string | null = null
  if (!review || review.decision !== "approved") reason = "Not approved."
  else if (review.contentHash !== record.contentHash) reason = "The content changed after approval."
  else if (recovery && blockers.length) reason = blockers.join(" ")
  else if (review.targetFingerprint !== targetFingerprint) reason = "The target tenant changed after approval."
  return {
    id: record.id,
    status: record.status,
    contentHash: record.contentHash,
    targetFingerprint,
    observedAt: deps.now().toISOString(),
    operations,
    ...(names ? { assignmentNames: names } : {}),
    affectedObjects: record.operations.map((operation) => ({ name: operation.name, id: operation.targetId ?? record.results[operation.key]?.objectId ?? null, action: operation.action })),
    blockers,
    irreversible: operations.flatMap((operation) => operation.irreversible),
    unsupportedRecovery: UNSUPPORTED_RECOVERY,
    approval: { valid: reason === null, reason },
    notice: NOTICE,
  }
}

/**
 * Records an approval bound to the exact content hash and the target fingerprint the
 * reviewer saw in the preview. The target is read again; if it changed since that preview
 * the approval is refused (409) and a fresh preview is needed.
 */
export async function approveChangeSet(deps: FeatureDeps, tenantId: string, id: string, input: { oneClick?: boolean; contentHash: string; targetFingerprint: string; reviewer?: string | null; note?: string | null }, actor: Actor): Promise<Stored_> {
  const record = getChangeSet(deps, tenantId, id)
  if (abandonedDialog(record)) throw new FeatureError(STALE, 409)
  const recovery = isRecovery(record)
  requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
  if (record.status === "stale") throw new FeatureError(STALE, 409)
  if (!["in-review", "approved"].includes(record.status)) throw new FeatureError("Only change sets in review can be approved.", 409)
  const cached = input.oneClick && !recovery && record.origin.workflow === "cis-remediation" ? bindings.get(deps.records)?.get(tenantId + ":" + id) : undefined
  const preview = cached?.contentHash === record.contentHash ? cached : await previewChangeSet(deps, tenantId, id)
  requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
  // A one-click review may reuse an earlier preview. Exceptions can change independently.
  const protectedSettings = cached ? cisExceptionBlockers(deps, record) : []
  if (protectedSettings.length) throw new FeatureError(protectedSettings[0]!, 409)
  if (preview.blockers.length) throw new FeatureError(`This change set cannot be approved: ${preview.blockers.join(" ")}`, 409)
  if (input.contentHash !== record.contentHash) throw new FeatureError("The change set content differs from what you reviewed. Review it again.", 409)
  if (input.targetFingerprint !== preview.targetFingerprint) throw new FeatureError("The target tenant changed since your preview. Preview again before approving.", 409)
  requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
  const at = deps.now().toISOString()
  const approved = deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id, (current) => {
    if (current.status !== record.status || current.contentHash !== record.contentHash || current.attempts !== record.attempts || current.review?.decidedAt !== record.review?.decidedAt) throw new FeatureError("The change set changed while the apply started. Review it again.", 409)
    return {
      ...current,
      status: "approved",
      summary: `Approved by ${input.reviewer?.trim() || actor || "an administrator"}; not applied yet.`,
      review: {
        decision: "approved",
        contentHash: record.contentHash,
        targetFingerprint: preview.targetFingerprint,
        operationFingerprints: Object.fromEntries(preview.operations.map((operation) => [operation.key, operation.fingerprint])),
        observedAt: preview.observedAt,
        reviewer: input.reviewer?.trim() || actor,
        actor,
        note: input.note?.trim() || null,
        decidedAt: at,
      },
    }
  }, { actor, reason: "Approved the reviewed content and target state" })
  if (!approved) throw new FeatureError(STALE, 409)
  await recordGovernanceAudit(deps, tenantId, actor, { eventType: AuditEventType.CHANGE_SET_APPROVED, action: "Approve change set", resourceId: record.id, resourceName: record.title, link: decidingLink(record.origin.workflow), details: { workflow: record.origin.workflow, originRecordId: record.origin.recordId, changeSetId: record.id, reviewer: input.reviewer?.trim() || actor, note: input.note?.trim() || null, operations: record.operations.length } })
  return approved
}

/** Records a rejection. A rejected change set is never applied. */
export async function rejectChangeSet(deps: FeatureDeps, tenantId: string, id: string, input: { reviewer?: string | null; note?: string | null }, actor: Actor): Promise<Stored_> {
  const record = getChangeSet(deps, tenantId, id)
  if (!["in-review", "stale", "approved"].includes(record.status)) throw new FeatureError("Only change sets that were not applied can be rejected.", 409)
  const at = deps.now().toISOString()
  const rejected = deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id, (current) => ({
    ...current,
    status: "rejected",
    summary: abandonedDialog(current) ? "Abandoned review. Open a new preview." : `Rejected by ${input.reviewer?.trim() || actor || "an administrator"}.`,
    review: { decision: "rejected", contentHash: current.contentHash, targetFingerprint: "", operationFingerprints: {}, observedAt: at, reviewer: input.reviewer?.trim() || actor, actor, note: input.note?.trim() || null, decidedAt: at },
  }), { actor, reason: "Rejected" })!
  await recordGovernanceAudit(deps, tenantId, actor, { eventType: AuditEventType.CHANGE_SET_REJECTED, action: "Reject change set", resourceId: record.id, resourceName: record.title, link: decidingLink(record.origin.workflow), details: { workflow: record.origin.workflow, originRecordId: record.origin.recordId, changeSetId: record.id, reviewer: input.reviewer?.trim() || actor, note: input.note?.trim() || null, operations: record.operations.length } })
  return rejected
}

// ---------------------------------------------------------------------------------------------
// Apply

/**
 * Invalidates the approval of a change set that never wrote. A stale change set is finished:
 * the workflows release its objects, so it is never approved or applied again and the change
 * is previewed anew. With a capture, keep the review and results for retry or rollback.
 */
function markStale(deps: FeatureDeps, tenantId: string, record: Stored_, reason: string, actor: Actor): never {
  const updated = deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenantId, record.id, (current) => {
    // Under the tenant write lock, only "applying" observed before our claim means an
    // interrupted attempt. A failed check after our own claim is settled by the apply catch.
    const interrupted = current.status === "applying" && current.attempts === record.attempts
    const status = !current.preChange ? "stale" : interrupted ? "uncertain" : current.status
    return { ...current, status, review: current.preChange ? current.review : null, lastError: reason, summary: current.preChange ? `${reason} Nothing was written in this attempt.` : `${reason} ${STALE}` }
  }, { actor, reason: `Approval invalidated: ${reason}` })
  throw new FeatureError(updated?.status === "stale" ? `${reason} Nothing was written. ${STALE}` : `${reason} Nothing was written in this attempt.`, 409)
}

/**
 * One audit entry per claimed apply attempt, with the origin workflow and the operation
 * counts, like the OpenIntuneBaseline recorder. A rollback is a change set of its own, so
 * its apply is recorded as a rollback. Recording never changes the apply outcome: a failed
 * audit write is logged and the result stands (the audit route queues the event for retry).
 */
/** The screen that decides a workflow's change sets, for audit log links. */
export function decidingLink(workflow: string): string {
  switch (workflow) {
    case "promotion": return "/portal/changes/promotion"
    case "sync": return "/portal/sync"
    case "baseline-upgrade": return "/portal/changes/baseline-upgrades"
    case "standard-adoption": return "/portal/governance/standards"
    case "custom-baseline": return "/portal/baselines"
    case "cis-remediation": return "/portal/frameworks/cis-benchmarks?view=history"
    default: return "/portal/changes"
  }
}

async function recordApplyAudit(deps: FeatureDeps, tenant: string, record: Stored_, status: ChangeSetStatus, actor: Actor, errorMessage?: string, attempt?: number, backupSkipped = false): Promise<void> {
  try {
    const results = record.operations.map((operation) => ({ operation, result: record.results[operation.key] ?? emptyResult() }))
    const count = (statuses: OperationResult["status"][]) => results.filter((entry) => statuses.includes(entry.result.status)).length
    const verifiedBy = (action: OperationAction) => results.filter((entry) => entry.operation.action === action && entry.result.status === "verified").length
    const rollback = record.kind === "rollback"
    const account = deps.actor(tenant)
    const logEntry: CreateAuditLogInput = {
      eventType: rollback ? AuditEventType.CHANGE_SET_ROLLED_BACK : AuditEventType.CHANGE_SET_APPLIED,
      action: rollback ? "Roll back change set" : "Apply change set",
      resource: { type: "policy", id: record.id, name: record.title },
      result: status === "applied" ? AuditResult.SUCCESS : status === "failed" ? AuditResult.FAILURE : AuditResult.PARTIAL,
      severity: status === "applied" ? AuditSeverity.INFO : status === "failed" ? AuditSeverity.ERROR : AuditSeverity.WARNING,
      details: {
        source: "desktop-change-sets",
        link: decidingLink(record.origin.workflow),
        workflow: record.origin.workflow,
        originRecordId: record.origin.recordId,
        changeSetId: record.id,
        kind: record.kind,
        rollbackOf: record.rollbackOf,
        status,
        attempt,
        operations: results.length,
        verified: count(["verified"]),
        failed: count(["failed"]),
        uncertain: count(["uncertain", "writing"]),
        pending: count(["pending"]),
        created: verifiedBy("create"),
        updated: verifiedBy("update"),
        deleted: verifiedBy("delete"),
        backupFolder: record.preChange?.backupFolder ?? undefined,
        backupSkipped,
        error: errorMessage ? { code: "CHANGE_SET_APPLY_FAILED", message: errorMessage } : undefined,
      },
    }
    const logged = await deps.api("/api/audit/log", tenant, {
      user: { id: account?.id ?? "unknown", email: account?.id ?? "unknown", name: account?.name ?? actor ?? "Unknown user" },
      logEntry,
    })
    if (!logged.ok) throw new Error(`Audit write failed (${logged.status})`)
  } catch {
    console.error("[audit] Failed to record change set apply")
  }
}

function saveResult(deps: FeatureDeps, tenantId: string, id: string, key: string, result: OperationResult, actor: Actor, reason: string): void {
  deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenantId, id, (current) => ({ ...current, results: { ...current.results, [key]: result } }), { actor, reason })
}

type Reconciled = { decision: "verified"; objectId: string; readBack: OperationResult["readBack"]; readBackHash?: string } | { decision: "write"; resumeAssignmentId?: string } | { decision: "stop"; status: "failed" | "uncertain"; message: string; objectId: string | null }

/**
 * Settles an operation whose previous write may or may not have happened, by reading live
 * state first. The full write is retried when the target still holds the captured state.
 * A rollback can also finish assignments when its configuration matches the proposal and
 * the assignments still match the state before the assignment write.
 */
async function reconcile(graph: GraphCall, type: IntuneType, operation: ChangeOperation, result: OperationResult, entry: { body: Item | null; assignments: Item[] | null }, captured: { body: Item | null; assignments: Item[] | null; sameNameIds: string[] }, recovery: boolean): Promise<Reconciled> {
  const reconcileProposed = (id: string, live: Item, previousAssignments: Item[] | null): Reconciled | undefined => {
    if (!matchesProposed(type, entry.body ?? {}, live)) return
    if (entry.assignments === null || (Array.isArray(live.assignments) && sameAssignments(entry.assignments, live.assignments))) return { decision: "verified", objectId: id, readBack: "match", readBackHash: snapshotHash(type, live) }
    if (!recovery && !operation.assignmentBase) return { decision: "stop", status: "uncertain", message: "The configuration matches the review, but the live assignments differ. Review the assignments in Intune.", objectId: id }
    if (previousAssignments && Array.isArray(live.assignments) && sameAssignments(previousAssignments, live.assignments)) return { decision: "write", resumeAssignmentId: id }
    return { decision: "stop", status: "uncertain", message: "The configuration matches the review, but the live assignments could not be confirmed as unchanged. Review the policy in Intune and restore its assignments manually.", objectId: id }
  }
  try {
    if (operation.action === "create") {
      let id = result.objectId
      if (!id) {
        const known = new Set(captured.sameNameIds.map((value) => value.toLowerCase()))
        const fresh = (await sameNameIds(graph, type, operation.name)).filter((value) => !known.has(value.toLowerCase()))
        if (!fresh.length) return { decision: "write" }
        if (fresh.length > 1) return { decision: "stop", status: "uncertain", message: `Several new objects named "${operation.name}" exist. Check Intune and remove duplicates before retrying.`, objectId: null }
        id = fresh[0]!
      }
      const live = await readCurrent(graph, type, id)
      if (!live) return { decision: "stop", status: "uncertain", message: "The created object no longer exists. Check Intune before retrying.", objectId: id }
      return reconcileProposed(id, live, result.objectId ? [] : null) ?? { decision: "stop", status: "uncertain", message: "An object was created but it does not match the proposed configuration. Review it in Intune.", objectId: id }
    }
    const live = await readCurrent(graph, type, operation.targetId!)
    if (operation.action === "delete") {
      if (!live) return { decision: "verified", objectId: operation.targetId!, readBack: "missing" }
    } else {
      if (!live) return { decision: "stop", status: "failed", message: "The object no longer exists in the tenant. An earlier attempt may have written to it before it was deleted; check Intune.", objectId: operation.targetId }
      const proposed = reconcileProposed(operation.targetId!, live, captured.assignments)
      if (proposed) return proposed
    }
    const sanitized = sanitizeSnapshot(type, live!).snapshot
    const before = captured.body ? operationFingerprint(operation.action, { snapshot: captured.body, sameNameIds: [] }) : "missing"
    if (operationFingerprint(operation.action, { snapshot: sanitized, sameNameIds: [] }) === before) return { decision: "write" }
    if (operation.action === "update") return { decision: "stop", status: "uncertain", message: "The object holds neither the captured nor the proposed state, so an earlier attempt may have written part of the update. It is not written again; review it in Intune or roll it back to the captured state.", objectId: operation.targetId }
    return { decision: "stop", status: "failed", message: "The object changed after the review and holds neither the captured nor the proposed state. Create a fresh review.", objectId: operation.targetId }
  } catch (error) {
    return { decision: "stop", status: "uncertain", message: `Live state could not be read to reconcile: ${error instanceof Error ? error.message : String(error)}`, objectId: result.objectId }
  }
}

/**
 * Applies an approved change set, or retries one that ended partial, failed or uncertain.
 *
 * First attempt: re-reads the target and refuses when the content hash or target fingerprint
 * no longer match the approval; runs a full backup and fails closed; captures and stores the
 * sanitized pre-change state of every affected object; then writes each operation through the
 * journaled Graph caller and reads it back. Retry: never repeats a verified operation,
 * reconciles uncertain ones from live state first, and re-checks the fingerprint of the rest.
 */
export async function applyChangeSet(deps: FeatureDeps, tenantId: string, id: string, input: ApplyInput, actor: Actor): Promise<Stored_> {
  if (input.confirmed !== true) throw new FeatureError("Confirm the change, including its irreversible steps, before applying.")
  const tenant = tenantId.toLowerCase()
  // Set once the apply is claimed; from then on every exit records exactly one audit entry.
  let claimed: Stored_ | null = null
  let claimedAttempt: number | null = null
  let interrupted = false
  let scheduled = false
  function verification(current: ChangeSetRecord) {
    if (current.origin.workflow !== "cis-remediation") return {}
    const changed = Object.entries(current.results).some(([key, result]) => {
      const old = claimed?.results[key]
      const written = result.status === "verified" || result.status === "writing" || result.status === "uncertain" || result.partial
      return written && (interrupted || result.attempts > (old?.attempts ?? 0))
    })
    if (!changed) return {}
    scheduled = true
    return { cisCheck: { runId: input.linkedCheckId ?? randomUUID(), state: "pending" as const } }
  }
  let auditRecorded = false
  let backupSkipped = false
  const settle = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } finally {
      if (claimed && input.onSettled) {
        try { input.onSettled(getChangeSet(deps, tenant, id)) } catch (error) { console.error("[change-sets] Recording the settled apply failed:", error) }
      }
    }
  }
  try {
    return await withTenantWrite(tenant, "Change set apply", () => settle(async () => {
    const record = getChangeSet(deps, tenant, id)
    const requested = input.resolveBackup ? input.resolveBackup() : input.backup
    if (requested !== undefined && requested !== "new" && requested !== "none") throw new FeatureError("backup must be \"new\" or \"none\".")
    if (requested === "none" && !(record.origin.workflow === "sync" && record.kind === "change")) throw new FeatureError("Only Copy to Tenants changes may skip the pre-change backup.")
    // The first claimed apply fixes the backup choice. A change set attempted before the choice was
    // stored counts as backed up, unless its capture shows the backup was skipped.
    const stored = record.backupChoice ?? (record.preChange ? (record.preChange.backupFolder === null ? "none" : "new") : record.attempts > 0 ? "new" : null)
    if (stored && requested !== undefined && requested !== stored) throw new FeatureError(`This copy was first applied ${stored === "none" ? "without a backup" : "with a backup"}. Retry it with the same choice.`, 409)
    const backupChoice = stored ?? requested ?? "new"
    // A retry reuses the first attempt's capture; whether that attempt backed up decides the record.
    backupSkipped = record.preChange ? record.preChange.backupFolder === null : backupChoice === "none"
    if (backupSkipped && executionMetadata.getStore()?.governed) {
      const reason = "The Windows service requires a pre-change backup."
      // We hold the tenant lock and have not claimed an attempt. An interrupted
      // copy must remain available for undo or rejection after roles are enabled.
      if (record.status === "applying") {
        deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenant, id, current =>
          current.status === "applying" && current.attempts === record.attempts
            ? { ...current, status: current.preChange ? "uncertain" : "approved", lastError: reason, summary: reason }
            : current, { actor, reason })
      }
      throw new FeatureError(reason, 403)
    }
    const recovery = isRecovery(record)
    requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
    if (record.status === "stale") throw new FeatureError(STALE, 409)
    if (["in-review", "rejected"].includes(record.status)) throw new FeatureError("This change set needs an approval of its current content and target state.", 409)
    if (record.status === "applied") throw new FeatureError("This change set was already applied and verified.", 409)
    if (record.preChange && !recovery && record.origin.workflow === "cis-remediation") {
      // Refuse before reconciliation can turn an undone, uncertain write
      // back into a fresh PUT. The tenant write lock covers this check.
      const priorUndos = rollbackAttempts(deps, tenant, record)
      const undone = verifiedUndos(priorUndos)
      const unresolved = new Set<string>()
      for (const prior of priorUndos) {
        for (const op of prior.operations) {
          const result = prior.results[op.key]
          if (!op.targetId || (result?.status !== "writing" && result?.status !== "uncertain")) continue
          const verifiedAt = undone.get(op.targetId)
          if (verifiedAt && result.at && verifiedAt > result.at) continue
          unresolved.add(op.targetId)
        }
      }
      if (record.operations.some(op => {
        const result = record.results[op.key]
        return result?.status !== "verified" && unresolved.has(op.targetId ?? result?.objectId ?? "")
      })) throw new FeatureError("Reconcile the undo first.", 409)
      if (record.operations.some(op => {
        const result = record.results[op.key]
        return result?.status !== "verified" && undone.has(op.targetId ?? result?.objectId ?? "")
      })) throw new FeatureError("This change was undone. Plan again before applying it.", 409)
    }
    const review = record.review
    if (!review || review.decision !== "approved") throw new FeatureError("This change set is not approved.", 409)
    if (input.targetFingerprint !== undefined && (record.attempts !== 0 || review.targetFingerprint !== input.targetFingerprint)) throw new FeatureError("The target tenant changed since your preview. Preview again before approving.", 409)
    // A change set approved before a type lost its restore capability is refused whole, before anything is claimed or written.
    for (const operation of record.operations) {
      const unsupported = unsupportedReason(operation.folder, operation.action)
      if (unsupported) throw new FeatureError(unsupported, 409)
    }
    if (record.origin.workflow === "cis-remediation" && record.operations.some(op =>
      op.action !== "create" && !op.assignmentBase && !op.cisBase)) throw new FeatureError(LEGACY_PLAN, 409)
    if (input.contentHash !== record.contentHash || review.contentHash !== record.contentHash) markStale(deps, tenant, record, "The content changed after approval.", actor)
    if (record.origin.workflow === "cis-remediation" && record.operations.some(op =>
      (op.action === "update" || op.action === "delete") && !op.assignmentBase && (!op.cisBase || op.cisBase !== review.operationFingerprints[op.key]))) throw new FeatureError("The target tenant changed since your preview. Preview again before approving.", 409)
    const { entries, problem } = integrity(deps, tenant, record)
    if (problem) markStale(deps, tenant, record, problem, actor)
    requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
    // Exception edits use this same tenant write lock. Check the latest list under the lock,
    // including on retry, before claiming the apply or starting the backup.
    const staleBefore = [...((await input.dependencyCheck?.()) ?? []), ...cisExceptionBlockers(deps, record)]
    if (staleBefore.length) markStale(deps, tenant, record, staleBefore.join(" "), actor)
    const tenantName = recovery ? deps.tenant(tenant)?.name || tenant : tenant

    // Claim the change set before anything slow, so approve, reject and revise refuse it
    // while the backup runs, and a change made in between is detected instead of overwritten.
    const claimedFrom = record.status
    interrupted = claimedFrom === "applying"
    const claimedRecord = deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenant, id, (current) => {
      if (current.status !== claimedFrom || current.contentHash !== record.contentHash || current.review?.decidedAt !== review.decidedAt) throw new FeatureError("The change set changed while the apply started. Review it again.", 409)
      return { ...current, status: "applying", attempts: current.attempts + 1, backupChoice: current.backupChoice ?? backupChoice, lastError: null, summary: record.preChange ? "Retrying." : backupSkipped ? "Capturing the pre-change state before applying." : "Backing up before applying." }
    }, { actor, reason: record.preChange ? "Retry started" : backupSkipped ? "Apply started without a pre-change backup" : "Apply started; running the pre-change backup" })
    claimed = claimedRecord!
    claimedAttempt = claimedRecord!.attempts

    let preChange = record.preChange
    let captured: ChangeSetContent["entries"] = {}
    const capturedNames: Record<string, string[]> = {}
    let graph: GraphCall
    let gated: GraphCall
    let writer: GraphCall
    let listings = createListingMemo()
    try {
      graph = await reader(deps, tenant, recoveryScope(record))
      // Acquired before anything is marked as applying: a sign-in or plan failure here hands
      // the change set back through the catch below instead of leaving it stuck in "applying".
      // Scripts need a permission of their own, so without this check a mixed change set could stop halfway.
      const folders = [...new Set(record.operations.map((operation) => operation.folder))]
      const writes = folders.some((folder) => READ_IN_FULL.has(folder)) ? { writes: folders } : {}
      writer = gatedGraph(await deps.graph(tenant, recovery ? { journal: true, recovery: recoveryScope(record), ...writes } : { journal: true, ...writes }), record.origin.workflow, tenantId, recovery)
      requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
      gated = gatedGraph(graph, record.origin.workflow, tenantId, recovery)
      const checkGroups = async () => {
        if (!recovery) return
        for (const operation of record.operations) {
          const result = record.results[operation.key]
          if (result?.status === "verified" || (result?.status === "approval" && result.partial)) continue
          const blockers = await rollbackGroupBlockers(gated, tenantName, entries[operation.key]?.assignments, record.preChange ? GROUP_CHECK_GUIDANCE : GROUP_CHECK_REQUIRED)
          if (blockers.length) markStale(deps, tenant, record, `${operation.name}: ${blockers.join(" ")}${record.preChange ? " Resolve the group checks and retry." : ""}`, actor)
        }
      }
      await checkGroups()
      if (!preChange) {
        const check = async (afterBackup = false) => {
          const observations: Record<string, Observation> = {}
          const checkedFolders = new Set<string>()
          for (const operation of record.operations) {
            requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
            try {
              if (!afterBackup && record.origin.workflow === "cis-remediation" && operation.action === "create") {
                if (!checkedFolders.has(operation.folder)) {
                  await checkListingAccess(gated, typeOf(operation.folder))
                  checkedFolders.add(operation.folder)
                }
                continue
              }
              observations[operation.key] = await observe(gated, typeOf(operation.folder), operation, listings, record.origin.workflow === "cis-remediation" ? entries[operation.key]?.body : null)
            } catch (error) {
              asFeatureError(error, "The target tenant could not be read, so nothing was written.")
            }
            if (observations[operation.key]!.fingerprint !== review.operationFingerprints[operation.key]) markStale(deps, tenant, record, `${operation.name} changed in the target tenant after approval.`, actor)
          }
          return observations
        }
        await check()
        requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
        const backupFolder = backupSkipped ? null : await requirePreChangeBackup(deps, tenant, [...new Set(record.operations.map((operation) => operation.folder))], recoveryScope(record))
        // The backup takes time: confirm the claim still holds, then re-check dependencies and
        // the target and read the capture that rollback relies on right before writing.
        requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
        const latest = getChangeSet(deps, tenant, id)
        if (latest.status !== "applying" || latest.contentHash !== record.contentHash || latest.review?.decidedAt !== review.decidedAt) throw new FeatureError("The change set changed during the backup. Nothing was written; review it again.", 409)
        const staleAfterBackup = (await input.dependencyCheck?.()) ?? []
        if (staleAfterBackup.length) markStale(deps, tenant, record, staleAfterBackup.join(" "), actor)
        listings = createListingMemo()
        const observations = await check(true)
        await checkGroups()
        captured = Object.fromEntries(record.operations.map((operation) => {
          const observed = observations[operation.key]!
          return [operation.key, { body: observed.snapshot, assignments: observed.snapshot && Array.isArray(observed.snapshot.assignments) ? (observed.snapshot.assignments as Item[]) : null }]
        }))
        const capture = deps.records.create<ChangeSetContent>(CONTENT_DOMAIN, tenant, { title: record.title, status: "frozen", summary: "Pre-change capture of a change set.", kind: "capture", changeSetId: record.id, entries: captured }, { actor, reason: "Captured the pre-change state" })
        preChange = {
          capturedAt: deps.now().toISOString(),
          backupFolder,
          captureId: capture.id,
          objects: record.operations.map((operation) => {
            const observed = observations[operation.key]!
            return { key: operation.key, objectId: operation.targetId, name: operation.name, state: observed.snapshot ? "present" : "absent", redacted: observed.redacted, sameNameIds: observed.sameNameIds }
          }),
        }
      } else {
        captured = content(deps, tenant, preChange.captureId).entries
      }
      requireCisChangeSetEnabled(record.origin.workflow, tenantId, recovery)
    } catch (error) {
      // Nothing was written in this attempt: hand the change set back in its previous state.
      const message = error instanceof Error ? error.message : String(error)
      const previous: ChangeSetRecord["status"] = claimedFrom === "applying" ? (record.preChange ? "uncertain" : "approved") : claimedFrom
      deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenant, id, (current) => ({ ...current, status: current.status === "applying" ? previous : current.status, lastError: message, summary: current.status === "applying" ? `Not applied: ${message}` : current.summary }), { actor, reason: `Apply stopped before writing: ${message}` })
      auditRecorded = true
      await recordApplyAudit(deps, tenant, record, "failed", actor, message, claimedAttempt!, backupSkipped)
      throw error
    }
    for (const object of preChange.objects) capturedNames[object.key] = object.sameNameIds
    const firstAttempt = !record.preChange
    const change = preChange
    deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenant, id, (current) => ({ ...current, status: "applying", preChange: change, lastError: null, summary: "Applying." }), { actor, reason: firstAttempt ? (change.backupFolder === null ? "Backup skipped and pre-change state captured; applying" : "Backup succeeded and pre-change state captured; applying") : "Retrying; reconciling earlier outcomes first" })

    const verifiedPolicies = (): VerifiedPolicies => {
      const latest = getChangeSet(deps, tenant, id)
      const verified: VerifiedPolicies = new Map()
      for (const op of latest.operations) {
        const result = latest.results[op.key]
        if (result?.status !== "verified" || !result.objectId || !result.readBackHash) continue
        verified.set(result.objectId.toLowerCase(), { hash: result.readBackHash, before: captured[op.key]?.body ?? null })
      }
      return verified
    }
    // Final read for every CIS operation, including retries and both kinds
    // of Undo. Resolve groups first so no network work separates this read
    // and capture from the journaled policy write.
    const beforeCisWrite = async (op: ChangeOperation, entry: ChangeSetContent["entries"][string]) => {
      const type = typeOf(op.folder)
      if (op.assignmentBase) {
        const blockers = await rollbackGroupBlockers(gated, tenantName, entry.assignments, GROUP_CHECK_GUIDANCE)
        if (blockers.length) throw new FeatureError(blockers.join(" "), 409)
      }
      const fresh = await observe(gated, type, op, listings, entry.body, op.action === "create" ? verifiedPolicies() : undefined)
      if (fresh.redacted || fresh.fingerprint !== review.operationFingerprints[op.key] ||
          (op.action !== "create" && (!fresh.snapshot || !Array.isArray(fresh.snapshot.assignments) || assignmentsUnread(type, fresh.snapshot)))) {
        throw new FeatureError("The target tenant changed since your preview. Preview again before approving.", 409)
      }
      let proposed = entry.body
      if (op.action === "update" && !op.assignmentBase) {
        if (!fresh.snapshot || !proposed || fresh.fingerprint !== op.cisBase) throw new FeatureError(STALE, 409)
        proposed = cisSettings(fresh.snapshot, proposed, op.cisRoots ?? []).body
      }
      const capture = { body: fresh.snapshot, assignments: fresh.snapshot ? fresh.snapshot.assignments as Item[] : null }
      const saved = deps.records.update<ChangeSetContent>(CONTENT_DOMAIN, tenant, change.captureId, row => ({
        ...row, entries: { ...row.entries, [op.key]: capture },
      }), { actor, reason: "Captured the pre-change state" })
      if (!saved) throw new FeatureError("The frozen content of this change set is missing. Create a new change set.", 409)
      captured[op.key] = capture
      return proposed
    }
    operations: for (const operation of record.operations) {
      const type = typeOf(operation.folder)
      const current = getChangeSet(deps, tenant, id).results[operation.key] ?? emptyResult()
      if (current.status === "verified" || (current.status === "approval" && current.partial)) continue
      const stopIfCisRevoked = (): boolean => {
        if (record.origin.workflow !== "cis-remediation" || recovery || cisBenchmarksAllowed(tenantId)) return false
        saveResult(deps, tenant, id, operation.key, {
          ...current,
          status: current.status === "writing" || current.status === "uncertain" ? "uncertain" : "failed",
          message: current.status === "writing" || current.status === "uncertain" ? STALE : "Not written: the tenant's plan no longer includes CIS Benchmarks remediation.",
          at: deps.now().toISOString(),
        }, actor, `Stopped ${operation.name}: the plan no longer includes CIS Benchmarks`)
        return true
      }
      if (stopIfCisRevoked()) break operations
      const entry = entries[operation.key]!
      const at = () => deps.now().toISOString()
      let resumeAssignmentId: string | undefined
      const reconciling = current.status === "uncertain" || current.status === "writing"
      if (reconciling) {
        const settled = await reconcile(gated, type, operation, current, entry, {
          body: captured[operation.key]?.body ?? null,
          assignments: captured[operation.key]?.assignments ?? null,
          sameNameIds: capturedNames[operation.key] ?? [],
        }, recovery)
        if (stopIfCisRevoked()) break operations
        if (settled.decision === "verified") {
          saveResult(deps, tenant, id, operation.key, { ...current, status: "verified", objectId: settled.objectId, readBack: settled.readBack, ...(settled.readBackHash ? { readBackHash: settled.readBackHash } : {}), message: "Reconciled from live state; not written again.", at: at() }, actor, `Reconciled ${operation.name}: verified without a repeat write`)
          continue
        }
        if (settled.decision === "stop") {
          saveResult(deps, tenant, id, operation.key, { ...current, status: record.origin.workflow === "cis-remediation" ? "uncertain" : settled.status, objectId: settled.objectId, message: settled.message, at: at() }, actor, `Reconciled ${operation.name}: ${settled.status}`)
          continue
        }
        resumeAssignmentId = settled.resumeAssignmentId
      }
      if (!firstAttempt && !reconciling && record.origin.workflow !== "cis-remediation") {
        let observed: Observation | null = null
        try {
          observed = await observe(gated, type, operation)
        } catch (error) {
          if (stopIfCisRevoked()) break operations
          saveResult(deps, tenant, id, operation.key, { ...current, status: current.status, message: `The target could not be read before retrying: ${error instanceof Error ? error.message : String(error)}`, at: at() }, actor, `Could not re-check ${operation.name}`)
          continue
        }
        if (stopIfCisRevoked()) break operations
        if (observed.fingerprint !== review.operationFingerprints[operation.key]) {
          saveResult(deps, tenant, id, operation.key, { ...current, status: "failed", message: "The object changed after approval. Nothing was written in this attempt; create a fresh review.", at: at() }, actor, `${operation.name} changed after approval`)
          continue
        }
      }
      if (stopIfCisRevoked()) break operations
      let proposed = entry.body
      if (record.origin.workflow === "cis-remediation") {
        try {
          proposed = await beforeCisWrite(operation, entry)
        } catch (error) {
          if (stopIfCisRevoked()) break operations
          saveResult(deps, tenant, id, operation.key, { ...current, status: reconciling ? "uncertain" : "failed", message: error instanceof Error ? error.message : String(error), at: at() }, actor, `Could not re-check ${operation.name}`)
          continue
        }
        if (stopIfCisRevoked()) break operations
      }
      const attempt: OperationResult = { ...current, status: "writing", attempts: current.attempts + 1, message: null, readBack: null, at: at() }
      saveResult(deps, tenant, id, operation.key, attempt, actor, `Writing ${operation.name}`)
      const outcome = await writeOperation(writer, type, {
        action: operation.action,
        targetId: operation.targetId,
        proposed,
        assignments: entry.assignments,
        current: captured[operation.key]?.body ?? null,
        assignmentBlockers: recovery && !operation.assignmentBase ? () => rollbackGroupBlockers(gated, tenantName, entry.assignments, GROUP_CHECK_GUIDANCE) : undefined,
        assignmentOnly: !!operation.assignmentBase,
        resumeAssignmentId: operation.assignmentBase ? operation.targetId! : resumeAssignmentId,
      }, (createdId) => {
        saveResult(deps, tenant, id, operation.key, { ...attempt, objectId: createdId }, actor, `Created ${operation.name}`)
      })
      if (outcome.state === "approval") {
        saveResult(deps, tenant, id, operation.key, { ...attempt, status: "approval", partial: outcome.partial, objectId: outcome.objectId, message: outcome.message, at: at() }, actor, `${operation.name} needs Multi Admin Approval`)
        continue
      }
      if (outcome.state === "rejected" && reconciling && record.origin.workflow === "cis-remediation") {
        saveResult(deps, tenant, id, operation.key, { ...attempt, status: "uncertain", message: outcome.message, at: at() }, actor, `Could not re-check ${operation.name}`)
        continue
      }
      if (outcome.state === "rejected") {
        saveResult(deps, tenant, id, operation.key, { ...attempt, status: "failed", objectId: outcome.objectId, message: outcome.notSent ? `Not sent, nothing was changed. ${outcome.message}` : `Microsoft Graph rejected the write; nothing was changed. ${outcome.message}`, at: at() }, actor, `${operation.name} was rejected`)
        continue
      }
      if (outcome.state === "unknown") {
        saveResult(deps, tenant, id, operation.key, { ...attempt, status: "uncertain", objectId: outcome.objectId, message: `${outcome.message} Retry reconciles from live state before writing again.`, at: at() }, actor, `${operation.name} has an uncertain outcome`)
        continue
      }
      const check = await readBack(gated, type, { action: operation.action, objectId: outcome.objectId, proposed: entry.body, assignments: entry.assignments })
      const status: OperationResult["status"] = check.state === "match" ? "verified" : "uncertain"
      const message = check.state === "match" ? "Written and verified by read-back." : check.state === "denied" ? `Written, but the read-back was denied or failed (${check.message}). The outcome is unverified.` : check.state === "missing" ? "Written, but the object could not be found on read-back." : "Written, but the read-back differs from the proposed configuration."
      const readBackHash = check.state === "match" && check.live ? snapshotHash(type, check.live) : undefined
      saveResult(deps, tenant, id, operation.key, { ...attempt, status, objectId: outcome.objectId, readBack: check.state, readBackHash, message, at: at() }, actor, `${operation.name}: ${status}`)
    }
    const final = getChangeSet(deps, tenant, id)
    const results = final.operations.map((operation) => final.results[operation.key] ?? emptyResult())
    const status = statusFromResults(results)
    const updated = deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenant, id, (current) => ({ ...current, ...verification(current), status, summary: resultSummary(results) }), { actor, reason: `Apply finished: ${status}` })!
    auditRecorded = true
    await recordApplyAudit(deps, tenant, updated, status, actor, undefined, claimedAttempt!, backupSkipped)
    return updated
    }))
  } catch (error) {
    // A throw from the write loop or the final update: writes may have happened, so the
    // claimed attempt still gets its failure entry, with the results recorded so far. The
    // change set itself must not stay in "applying" either, or it looks still running and
    // rollback, approval, rejection and revision all refuse it.
    if (claimed && !auditRecorded) {
      const message = error instanceof Error ? error.message : String(error)
      let latest: Stored_ = claimed
      try { latest = getChangeSet(deps, tenant, id) } catch { /* keep the claimed snapshot */ }
      try {
        const results = latest.operations.map((operation) => latest.results[operation.key] ?? emptyResult())
        const status = statusFromResults(results)
        const settled = deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, tenant, id, (current) => current.status === "applying" ? { ...current, ...verification(current), status, lastError: message, summary: `${resultSummary(results)} Apply failed: ${message}` } : current, { actor, reason: `Apply failed after writing started: ${message}` })
        if (settled) latest = settled
      } catch { /* The record store itself failed; the audit entry below still records the attempt. */ }
      await recordApplyAudit(deps, tenant, latest, "failed", actor, message, claimedAttempt!, backupSkipped)
    }
    throw error
  } finally {
    if (scheduled && deps.recheckCis) {
      // Verification can never change the outcome of an already journaled write.
      try {
        if (getChangeSet(deps, tenant, id).cisCheck?.state === "pending") void deps.recheckCis(tenant, id).catch(() => undefined)
      } catch { /* The persisted attempt remains resumable. */ }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Rollback

/** The description, empty when it holds only spaces, as Intune treats it for a remediation. */
const described = (object: Item): string => String(object.description ?? "").trim()

/**
 * The captured configuration with the values of the live object that Intune would keep whatever a rollback sends,
 * and a note for each: an empty description of a remediation and the Windows 10 fallback of a feature update profile.
 */
function keepFixedValues(folder: string, name: string, captured: Item, live: Item): { proposed: Item; notes: string[] } {
  if (folder === "Remediations" && !described(captured) && described(live)) {
    return { proposed: { ...captured, description: live.description ?? "" }, notes: [`Intune cannot clear the description of a remediation, so "${name}" keeps the current one.`] }
  }
  const fallback = "installLatestWindows10OnWindows11IneligibleDevice"
  if (folder === "FeatureUpdateProfiles" && (captured[fallback] ?? false) !== (live[fallback] ?? false)) {
    return { proposed: { ...captured, [fallback]: live[fallback] ?? false }, notes: [`Intune cannot change the Windows 10 fallback of a feature update profile, so "${name}" keeps the current one.`] }
  }
  return { proposed: captured, notes: [] }
}

/** Whether the live object no longer has the kept values a rollback was planned with. `kept` is true when the plan took them from the live object. */
function fixedValueChanged(folder: string, planned: Item, live: Item, kept: boolean): boolean {
  if (folder === "Remediations") return (kept || !described(planned)) && described(planned) !== described(live)
  const fallback = "installLatestWindows10OnWindows11IneligibleDevice"
  return folder === "FeatureUpdateProfiles" && (planned[fallback] ?? false) !== (live[fallback] ?? false)
}

const LEGACY_PLAN = "This change was prepared in an older version. Plan again before applying it."
const MANUAL_UNDO = "The policy or its assignments could not be verified. Review the policy and restore it manually in Intune."

function undoSettings(deps: FeatureDeps, tenant: string, original: ChangeSetRecord, id: string, live: Item, before: Item) {
  const op = original.operations.find(item => item.action === "update" && item.targetId === id && !item.assignmentBase)
  const applied = op && content(deps, tenant, original.proposalId).entries[op.key]?.body
  if (!op || !applied || hashOf(applied) !== op.proposedHash) throw new FeatureError("The content changed after approval.", 409)
  const roots = op.cisRoots ?? changedRoots(before, applied)
  return { roots, ...cisSettings(live, before, roots, applied) }
}

function rollbackAttempts(deps: FeatureDeps, tenantId: string, record: Stored_) {
  if (record.origin.workflow !== "cis-remediation" || record.kind !== "change") return []
  return listChangeSets(deps, tenantId).filter(prior => prior.rollbackOf === record.id)
}

function verifiedUndos(attempts: Stored_[]) {
  const latest = new Map<string, string>()
  for (const prior of attempts) {
    for (const op of prior.operations) {
      const result = prior.results[op.key]
      if (op.targetId && result?.status === "verified" && result.at && result.at > (latest.get(op.targetId) ?? "")) latest.set(op.targetId, result.at)
    }
  }
  return latest
}

function inverseOperations(deps: FeatureDeps, tenantId: string, record: Stored_): { inputs: Array<OperationInput & { key: string; blocked: string | null; warnings: string[] }>; manual: string[] } {
  if (!record.preChange) throw new FeatureError("This change set was never applied, so there is nothing to roll back.", 409)
  const captured = content(deps, tenantId, record.preChange.captureId).entries
  const inputs: Array<OperationInput & { key: string; blocked: string | null; warnings: string[] }> = []
  const manual: string[] = []
  const done = verifiedUndos(rollbackAttempts(deps, tenantId, record))
  for (const operation of record.operations) {
    const result = record.results[operation.key] ?? emptyResult()
    const undoneAt = done.get(operation.targetId ?? result.objectId ?? "")
    // A previous build could retry the original after Undo. In that case
    // the later write must still be offered for recovery.
    if (undoneAt && result.at && undoneAt > result.at) continue
    const object = record.preChange.objects.find((entry) => entry.key === operation.key)
    const snapshot = captured[operation.key]?.body ?? null
    if (result.status === "pending" || result.status === "failed") continue
    const warnings = result.status === "verified" ? [] : [`The outcome of "${operation.name}" was ${result.status}; the rollback is based on the captured state and live state is re-read at review.`]
    const source = { tenantId: record.targetTenantId, objectId: operation.targetId, version: record.preChange.capturedAt, label: `Pre-change capture of "${record.title}"` }
    if (operation.action === "create") {
      if (!result.objectId) {
        manual.push(`Check Intune for an object named "${operation.name}" created by this change set; its ID was never returned, so it cannot be removed automatically.`)
        continue
      }
      inputs.push({ key: operation.key, folder: operation.folder, action: "delete", targetId: result.objectId, name: operation.name, source, blocked: null, warnings })
      continue
    }
    const redacted = object?.redacted || containsRedaction(snapshot)
    if (!snapshot) {
      manual.push(`"${operation.name}" did not exist when the change set was applied; nothing was captured for it.`)
      continue
    }
    const blocked = redacted ? `"${operation.name}" holds values Intune masks; they were not stored, so it cannot be written back automatically.`
      : operation.action === "update" && operation.setsAssignments && !Array.isArray(snapshot.assignments) ? `The assignments of "${operation.name}" before the change could not be read, so they cannot be written back automatically.`
      : incompleteReason(operation.folder, operation.name, snapshot) ?? null
    if (operation.action === "update") {
      if (operation.assignmentBase && !result.readBackHash) {
        manual.push(`The current assignments of "${operation.name}" could not be read, so they are not replaced. Try again later.`)
        continue
      }
      inputs.push({ key: operation.key, folder: operation.folder, action: "update", ...(operation.assignmentBase ? { assignmentBase: result.readBackHash } : {}), targetId: operation.targetId, proposed: snapshot, assignments: operation.setsAssignments ? assignmentTargets(snapshot.assignments) : null, source, blocked, warnings })
    } else {
      inputs.push({ key: operation.key, folder: operation.folder, action: "create", proposed: snapshot, assignments: null, source, blocked, warnings: [...warnings, `"${operation.name}" is recreated with a new ID and without assignments. Review targeting separately.`] })
      manual.push(`Recreate the assignments of "${operation.name}" after reviewing targeting; the recreated object is unassigned.`)
    }
  }
  return { inputs, manual }
}

/**
 * What rolling back an applied change set would do, based on its captured pre-change state
 * and the live target now. Read only. Rollback is always a new change set with its own
 * review, backup, capture and read-back. Recovery works on every plan, so a CIS deployment
 * stays recoverable after the plan that allowed it ended.
 */
export async function previewRollback(deps: FeatureDeps, tenantId: string, id: string): Promise<RollbackPreview> {
  return (await prepareRollback(deps, tenantId, getChangeSet(deps, tenantId, id))).preview
}

// Build the preview and the safe subset from the same observations. Creation
// repeats this step and freezes those reads. Approval and apply still re-read.
async function prepareRollback(deps: FeatureDeps, tenantId: string, record: Stored_) {
  const cis = record.origin.workflow === "cis-remediation"
  const prepared = new Map<string, Observation>()
  const { inputs, manual } = inverseOperations(deps, tenantId, record)
  const graph = await reader(deps, tenantId, { changeSetId: record.id })
  const tenantName = deps.tenant(tenantId)?.name || tenantId
  const operations: RollbackPreview["operations"] = []
  const completed: string[] = []
  const deletes: Record<string, string> = {}
  for (const input of inputs) {
    const type = typeOf(input.folder)
    let live: Item | null = null
    const warnings = [...input.warnings]
    try {
      if (cis && input.targetId) {
        const observed = await observe(graph, type, { action: input.action, targetId: input.targetId, name: input.name ?? "" })
        live = observed.snapshot
        if (!live && input.action === "delete") {
          if (record.results[input.key]?.status === "verified") {
            completed.push(`"${input.name}" is already deleted.`)
            continue
          }
          input.blocked = `Creation was not verified. Check Intune for policy "${input.targetId}" before deleting it manually.`
        } else if (!live || observed.redacted || !Array.isArray(live.assignments) || assignmentsUnread(type, live) || incompleteReason(input.folder, input.name ?? "", live)) {
          input.blocked = MANUAL_UNDO
        }
        prepared.set(input.targetId, observed)
      } else live = input.targetId ? await readCurrent(graph, type, input.targetId) : null
    } catch (error) {
      if (cis) input.blocked = MANUAL_UNDO
      else warnings.push(`The live object could not be read: ${error instanceof Error ? error.message : String(error)}`)
    }
    if ((!cis || !input.blocked) && input.action !== "create" && input.targetId && !live) warnings.push(`"${input.name}" no longer exists in the tenant.`)
    const kept = input.action === "update" && live && input.proposed ? keepFixedValues(input.folder, input.name ?? String(input.proposed[type.nameKey] ?? ""), input.proposed, live) : null
    if (!input.blocked && kept && live && input.proposed && cis && !input.assignmentBase) {
      try {
        const undo = undoSettings(deps, tenantId, record, input.targetId!, sanitizeSnapshot(type, live).snapshot, input.proposed)
        if (undo.alreadyRestored) {
          completed.push(`"${live[type.nameKey] ?? input.name}" is already at the original value.`)
          continue
        }
        kept.proposed = undo.body
      } catch (error) {
        input.blocked = error instanceof FeatureError ? error.message : STALE
      }
    }
    if (kept) warnings.push(...kept.notes)
    let diff = input.assignmentBase || input.blocked ? [] : kept && live ? diffConfigurations(type, sanitizeSnapshot(type, live).snapshot, kept.proposed).entries : input.action === "create" && input.proposed ? diffConfigurations(type, null, input.proposed).entries : []
    let blocked = input.blocked
    if (!blocked && input.assignmentBase) {
      const expected = content(deps, tenantId, record.proposalId).entries[input.key]?.assignments
      if (!expected || !live || !Array.isArray(live.assignments) || assignmentsUnread(type, live) || !sameAssignments(expected, live.assignments)) blocked = MANUAL_UNDO
    }
    if (!blocked && input.assignments) {
      try {
        blocked = (await rollbackGroupBlockers(graph, tenantName, input.assignments)).join(" ") || null
      } catch (error) {
        if (cis) blocked = MANUAL_UNDO
        else asFeatureError(error, "The destination groups could not be read.")
      }
    }
    const deletingPolicy = input.action === "delete" && record.origin.workflow === "cis-remediation"
    if (cis && blocked && !blocked.includes("manually")) warnings.push(MANUAL_UNDO)
    let changedSinceCreate = false
    let diffTruncated = false
    if (deletingPolicy && live && input.targetId && !blocked) {
      const hash = snapshotHash(type, live)
      if (record.results[input.key]?.readBackHash !== hash) {
        changedSinceCreate = true
        deletes[input.targetId] = hash
        const original = content(deps, tenantId, record.proposalId).entries[input.key]?.body
        const comparison = diffConfigurations(type, original ?? null, sanitizeSnapshot(type, live).snapshot)
        diff = comparison.entries
        diffTruncated = comparison.truncated
      }
    }
    operations.push({ ...(changedSinceCreate ? { changedSinceCreate, diffTruncated } : {}), ...(deletingPolicy && Array.isArray(live?.assignments) ? { currentAssignments: live.assignments as Item[] } : {}), key: input.key, action: input.action, name: record.origin.workflow === "cis-remediation" && live?.name ? String(live.name) : input.name ?? String(input.proposed?.[type.nameKey] ?? ""), targetId: input.targetId ?? null, blocked, warnings, diff })
  }
  const targets = operations.flatMap(op => op.currentAssignments ?? [])
  const names = targets.length ? await assignmentNames(graph, targets, []).catch(() => ({})) : undefined
  const preview: RollbackPreview = {
    ...(completed.length ? { completed } : {}),
    ...(Object.keys(deletes).length ? { acknowledgement: hashOf({ id: record.id, deletes }) } : {}),
    ...(names ? { assignmentNames: names } : {}),
    changeSetId: record.id,
    operations,
    manual,
    irreversible: operations.filter((operation) => !operation.blocked).flatMap((operation) => irreversibleSteps({ action: operation.action, name: operation.name, setsAssignments: false })),
    unsupportedRecovery: UNSUPPORTED_RECOVERY,
    notice: "Rollback writes the captured pre-change state back as a new reviewed change set. It is not an atomic transaction and does not guarantee the previous state on devices.",
  }
  const eligible = new Set(operations.filter(op => !op.blocked).map(op => op.key))
  return { preview, prepared, inputs: inputs.filter(op => eligible.has(op.key)) }
}

/** Creates the rollback change set (in review) from the captured state; blocked parts are left out and reported. */
export async function createRollbackChangeSet(deps: FeatureDeps, tenantId: string, id: string, input: { acknowledged?: string; title?: string | null; ticket?: string | null }, actor: Actor): Promise<Stored_> {
  const record = getChangeSet(deps, tenantId, id)
  if (record.kind === "rollback") throw new FeatureError("A rollback is itself rolled back by a new reviewed change, not by a rollback of a rollback.", 409)
  if (record.status === "applying") throw new FeatureError("This change set is being applied. Wait for its results before planning a rollback.", 409)
  const open = listChangeSets(deps, tenantId).find((entry) => entry.rollbackOf === record.id && ["in-review", "approved", "stale", "applying"].includes(entry.status))
  if (open) throw new FeatureError(`A rollback of this change set is already open ("${changeSetTitle(open)}"). Apply or reject it first.`, 409)
  const { inputs, prepared, preview } = record.origin.workflow === "cis-remediation"
    ? await prepareRollback(deps, tenantId, record)
    : { ...inverseOperations(deps, tenantId, record), prepared: undefined, preview: undefined }
  const usable = inputs.filter((entry) => !entry.blocked).map(({ key: _key, blocked: _blocked, warnings: _warnings, ...operation }) => operation)
  if (!usable.length) throw new FeatureError("Nothing in this change set can be rolled back automatically. See the manual steps in the rollback preview.", 409)
  return freezeChangeSet(deps, tenantId, {
    acknowledged: input.acknowledged,
    title: input.title?.trim() || `Rollback of ${changeSetTitle(record)}`.slice(0, 200),
    ticket: input.ticket ?? record.ticket,
    origin: { workflow: record.origin.workflow, recordId: record.origin.recordId },
    sourceTenantId: record.targetTenantId,
    sourceVersion: record.preChange?.capturedAt ?? null,
    operations: usable,
    kind: "rollback",
    rollbackOf: record.id,
  }, actor, prepared, !!preview && (preview.operations.length > usable.length || !!preview.manual.length))
}
