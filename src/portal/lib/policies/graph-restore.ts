import { profileBody, profiles, supportedProfile } from "../../../shared/intune/apple-enrollment"
import { isGraphId } from "../../../shared/security"
import { CORPORATE_IDENTIFIER_IMPORT, corporateIdentifierImportError, CreateRefusedError } from "../../../shared/intune/corporate-identifiers"
import { fetchPrecondition } from "../../../shared/fetch-precondition"
import { bindRestoreConnection, dispatchIdentityRestore, restoreConnectionTenant } from "../../../main/restore/dispatch"
import { RestoreMappings } from "./restore-mappings"
import { graphContinuation } from "../../../shared/graph-continuation"
import { auditChanges } from "../audit/restore-changes"
import type { AuditApproval, AuditChange, AuditRestoreStep } from "../audit/types"
import { approvalSignal, approvalMessage, type ApprovalSignal } from "../../../shared/intune/approval"
import { approvalCompleted, restoreApprovals, saveRestoreApproval, removeRestoreApproval, type OibApprovalLink, type RestoreApproval, type ApprovalStep } from "../../../main/storage/restore-approvals"
import { parseDependencyMappings } from "../../../shared/intune/recovery"
import { dependencyReferences, type DependencyReference } from "../../../shared/intune/dependencies"
import { createHash, randomUUID } from "node:crypto"
import { restoreCapability, TUNNEL_MISSING, tunnelConfigurationId, typeForFolder, type GraphVersion, type IntuneType, type Item, type Json, type Step } from "../../../shared/intune/registry"

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
import { buildRestorePlan, buildUpdatePlan, NotRestorableError, RESTORED_COPY_PREFIX, resolveStep, restoreBlocker, writeBlocker, type WriteOperation } from "../../../shared/intune/restore-plan"
import { assignmentsUnread, detailPath, graphVersion, listPath, locateObject, readObject, type GraphReader } from "../../../shared/intune/read"
import { comparableSnapshot, comparisonProfile, sameSnapshot, withoutTokenSync } from "../../../shared/intune/compare"
import { savedPolicyId, saveWrite, removeWrite, writeKey, writeRecords } from "../../../main/storage/restore-journal"
import { describeRequirement, moduleForFolder, restorePermissionBlocker, SERVICES_PAGE, type GrantedPermissions } from "../../../shared/services/modules"
import { TENANT_ADMIN, adminCenterLink, type AdminLink } from "../../../shared/intune/admin-links"
import { restoreAdminCenter } from "../../../shared/services/presentation"
import { policyReferences, referenceLabel, referencePath, TENANT_KINDS, uncheckedReferencesWarning, type PolicyReference } from "../../../shared/intune/conditional-access"

/** A read that failed because the object no longer exists. */
class Gone extends Error {}

/**
 * Sends restore plans to Microsoft Graph.
 *
 * "copy" creates a [Restored] copy next to the current object. "replace" updates the object when it
 * still exists, or recreates it under its original name. Objects recreated with a new ID are
 * remembered, so later snapshots in the same restore that reference them point to the new ID.
 */

export type RestoreMode = "copy" | "replace"

export interface RestoreOptions {
  guardedRunId?: string
  identityOrigin?: import("../../../shared/intune/restore-guards").RestoreOrigin
  operationId?: string
  auditProgress?: (outcome: RestoreOutcome) => void
  auditApprovalDispatched?: () => void
  auditApprovalCompleted?: (outcome: RestoreOutcome) => void
  auditSubmitted?: (outcome: RestoreOutcome) => void
  approvalContext?: ApprovalContext
  /** Marks approval requests as started by an OpenIntuneBaseline run (see OibApprovalLink). */
  approvalLink?: OibApprovalLink
  mode: RestoreMode
  /** Stable tenant/source binding for repair requests across API calls. */
  repairScope?: string
  assignments: boolean
  /** Name prefix for copies; "[Restored]" unless given. An empty string keeps the original name. */
  prefix?: string
  /**
   * The snapshot comes from another tenant: scope tags go back to Default and assignments are
   * never copied, because those IDs only exist in the source tenant.
   */
  crossTenant?: boolean
  /**
   * Replace mode only: false leaves an object that no longer exists live deleted and reports it as
   * missing instead of creating a new object from the snapshot. Defaults to true.
   */
  recreateMissing?: boolean
  /** A reviewed replacement may recreate only when the preview also found no live object. */
  verifyTarget?: (path: string, id: string | null) => void
  verifyMissing?: (path: string) => void
  /**
   * The permissions in the token the writes use (see shared/services/token). A service module whose
   * restore permission is missing is reported before any write. Unknown permissions block nothing.
   */
  granted?: GrantedPermissions
  clientId?: string
}

/** The signed-in admin who requests Multi Admin Approval, and the justification Intune shows the approver. */
export interface ApprovalContext { tenantId: string; requesterId: string; requesterName?: string; justification?: string }

/**
 * The requester of approval requests, from a delegated Graph token of the tenant. App-only tokens
 * have no user to request approval, so they get no approval flow.
 */
export function requesterContext(token: string, tenantId: string, justification?: string): ApprovalContext | undefined {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"))
    if (typeof claims.oid === "string" && claims.scp && typeof claims.tid === "string" && claims.tid.toLowerCase() === tenantId.toLowerCase()) return { tenantId, requesterId: claims.oid as string, requesterName: typeof claims.name === "string" ? claims.name : typeof claims.preferred_username === "string" ? claims.preferred_username : typeof claims.upn === "string" ? claims.upn : undefined, justification }
  } catch { /* No approval flow without a delegated requester identity. */ }
  return undefined
}

export interface RestoreOutcome {
  guardedRunId?: string
  replacedReferences?: import("../../../shared/intune/restore-references").ReplacedReference[]
  auditSourceId?: string
  auditPlanned?: AuditChange[]
  auditApplied?: AuditChange[]
  auditApprover?: AuditApproval
  auditUncertain?: boolean
  auditSteps?: AuditRestoreStep[]
  approval?: ApprovalSignal
  approvalId?: string
  approvalState?: "required" | "submitted"
  success: boolean
  path: string
  policyId?: string
  policyName?: string
  /** unchanged: replace in place found the object already matching the backup and left it alone. */
  action?: "created" | "updated" | "skipped" | "unchanged"
  error?: string
  warnings?: string[]
  /** False when a write may have completed and blindly repeating it could duplicate data. */
  retryable?: boolean
  partial?: boolean
  repairToken?: string
  /** Replace with recreateMissing false found the object deleted and left it so. */
  missing?: boolean
  /** Where the admin opens the object that is now in the tenant (Intune or Entra admin center). */
  adminLink?: AdminLink
}

/** Adds the admin center link of the object a restore wrote or found, never of one it refused or left deleted. */
function withAdminLink(path: string, outcome: RestoreOutcome, item: Item): RestoreOutcome {
  if (outcome.approval) return { ...outcome, adminLink: TENANT_ADMIN("multiAdminApproval") }
  if (!outcome.policyId || outcome.action === "skipped" || outcome.missing) return outcome
  const folder = path.split("/")[1] ?? ""
  const named = outcome.policyName ? { ...item, displayName: outcome.policyName, name: outcome.policyName } : item
  const adminLink = adminCenterLink(folder, outcome.policyId, named)
  return adminLink ? { ...outcome, adminLink } : outcome
}

export interface GraphCallOptions {
  /** Checked immediately before every network attempt, including retries and token refresh. */
  beforeAttempt?: () => void
  onWriteDispatched?: () => void
  consistencyLevel?: "eventual"
  exactBody?: string
  approvalCode?: string
  justification?: string
  /** Snapshot object ID a creation restores. Recorded in the write journal for later replace runs. */
  sourceId?: string
  copy?: boolean
  /** The Microsoft Graph version the path is relative to; beta when left out. */
  version?: GraphVersion
  /** Headers the type of the object needs on its requests. They never replace the sign-in or the approval headers. */
  headers?: Readonly<Record<string, string>>
  /** Answer a throttled or unauthorized write as it is instead of sending it again later, for writes based on a read that may be stale by then. */
  noRetry?: boolean
}

export type GraphCall = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: Item, options?: GraphCallOptions) => Promise<{ status: number; body: Item; approval?: ApprovalSignal; rawBody?: string; retryAfter?: string | null }>

const GRAPH = "https://graph.microsoft.com/beta/"
const graphRoot = (version: GraphVersion) => `https://graph.microsoft.com/${version}/`
/** Far above any real collection; stops a listing whose continuation links never end. */
const MAX_LIST_PAGES = 5_000

export interface GraphRetryOptions {
  refreshToken?: () => Promise<string>
  retryForbiddenWrite?: () => boolean
  tenant?: string
  sleep?: (milliseconds: number) => Promise<void>
  /** Default per-attempt check for calls made through this caller. */
  beforeAttempt?: () => void
}
function matchesCreationFields(expected: Json, actual: Json | undefined): boolean {
  if (expected && typeof expected === "object" && !Array.isArray(expected) && supportedProfile(expected) &&
      actual && typeof actual === "object" && !Array.isArray(actual)) {
    expected = comparisonProfile(expected)
    actual = comparisonProfile(actual)
  }
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.length === actual.length && expected.every((entry, index) => matchesCreationFields(entry, actual[index]))
  if (expected && typeof expected === "object") return !!actual && typeof actual === "object" && !Array.isArray(actual) && Object.entries(expected).every(([key, value]) => matchesCreationFields(value, actual[key]))
  return expected === actual
}

const sourceKey = (id: string) => GUID.test(id) ? id.toLowerCase() : id

export function graphCaller(token: string, fetchImpl: typeof fetch = fetch, options: GraphRetryOptions = {}): GraphCall {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  return bindRestoreConnection(async (method, path, body, callOptions = {}) => {
    const beforeAttempt = callOptions.beforeAttempt ?? options.beforeAttempt
    beforeAttempt?.()
    const source = method === "POST" && callOptions.sourceId ? sourceKey(callOptions.sourceId) : undefined
    const createsObject = method === "POST" && path !== CORPORATE_IDENTIFIER_IMPORT &&
      (Boolean(source) || path === "groups" || path.split("/").length === 2 || path.endsWith("/createInstance"))
    const name = body?.displayName ?? body?.name ?? body?.profileName
    const label = typeof name === "string" ? name.replace(/[\r\n\t]/g, " ").slice(0, 240) : undefined
    const readOnly = method === "GET" || (method === "POST" && path === "directoryObjects/getByIds")
    // Adding an existing member is idempotent and handled by restoreMembers. Recording
    // every reference twice would rewrite the encrypted store for every group member.
    const addMember = method === "POST" && /^groups\/[a-f0-9-]{36}\/members\/\$ref$/i.test(path)
    const key = options.tenant && !readOnly && !addMember
      ? writeKey(options.tenant, method, path, source && callOptions.copy ? ["copy", source, body] : source || path === "groups" ? [source, body] : body) : undefined
    if (key) {
      const records = writeRecords()
      // Before 0.6.6 policy keys omitted the source. Never replay a matching
      // uncertain legacy request, including one that did not record its source.
      const legacyKey = source && path !== "groups" ? writeKey(options.tenant!, method, path, body) : undefined
      const matches = records.filter(entry => entry.key === key ||
        (legacyKey && entry.key === legacyKey && (!entry.sourceId || sourceKey(entry.sourceId) === source)))
      // Changing a field or the casing of a GUID cannot settle a lost creation response.
      if (matches.some(entry => entry.state === "uncertain") || (source && records.some(entry =>
        entry.state === "uncertain" && entry.method === method && entry.path === path &&
        entry.tenant.toLowerCase() === options.tenant!.toLowerCase() && entry.sourceId && sourceKey(entry.sourceId) === source))) {
        throw new RestoreReconcileRequired()
      }
      const previous = matches.find(entry => entry.state === "reconciled")
      if (previous) {
        if (!createsObject || (source && !previous.sourceId)) {
          // A replace that still matches has already returned unchanged after a fresh
          // read. A past confirmation is not proof this write is still applied.
          throw new RestoreReconcileRequired('A previous write was marked applied, but the current change is not verified. Review Restore write history in Settings and choose "Allow a new operation" before sending it again.')
        }
        if (!previous.objectId || !label || !/^[a-zA-Z0-9_-]{1,200}$/.test(previous.objectId)) throw new Error(`This reconciled creation has no verifiable identity. Complete recovery manually in ${restoreAdminCenter(path)}.`)
        const reader = graphCaller(token, fetchImpl, { ...options, tenant: undefined, beforeAttempt })
        let current: { status: number; body: Item }
        if (path.endsWith("/createInstance")) {
          const intent = await readLive(reader, typeForFolder("EndpointSecurityIntents")!, previous.objectId)
          const templateId = path.split("/")[2]
          if (!intent || typeof intent.templateId !== "string" || intent.templateId.toLowerCase() !== templateId?.toLowerCase() || !Array.isArray(intent.settings)) throw new Error("The reconciled intent or its settings could not be verified. No follow-up writes were sent.")
          current = { status: 200, body: { ...intent, settingsDelta: intent.settings } }
        } else current = await reader("GET", `${path}/${encodeURIComponent(previous.objectId)}`, undefined, { version: callOptions.version })
        const sameId = current.body.id === previous.objectId || (GUID.test(previous.objectId) && typeof current.body.id === "string" && current.body.id.toLowerCase() === previous.objectId.toLowerCase())
        if (current.status !== 200 || !sameId || !matchesCreationFields(body!, current.body)) throw new Error(`The reconciled object does not match the original creation request, or its fields cannot be verified. No follow-up writes were sent. Review the ID and complete recovery manually in ${restoreAdminCenter(path)}.`)
        // Keep a resumed repair protected from capacity eviction for its full window.
        saveWrite({ ...previous, at: new Date().toISOString() })
        return { status: 200, body: previous.objectId ? { id: previous.objectId } : {} }
      }
    }
    let refreshed = false
    let retriedForbidden = false
    for (let attempt = 0; attempt < 4; attempt++) {
      beforeAttempt?.()
      if (key) saveWrite({ key, tenant: options.tenant!, method, path, at: new Date().toISOString(), state: "uncertain", label, ...(callOptions.sourceId ? { sourceId: callOptions.sourceId, copy: callOptions.copy } : {}) })
      let response: Response
      try {
        callOptions.onWriteDispatched?.()
        response = await fetchImpl(`${callOptions.version && callOptions.version !== "beta" ? graphRoot(callOptions.version) : GRAPH}${path}`, {
          method,
          headers: { ...callOptions.headers, Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}), ...(callOptions.consistencyLevel ? { ConsistencyLevel: callOptions.consistencyLevel } : {}), ...(callOptions.approvalCode ? { "x-msft-approval-code": callOptions.approvalCode } : callOptions.justification ? { "x-msft-approval-justification": Buffer.from(callOptions.justification, "utf8").toString("base64") } : {}) },
          body: callOptions.exactBody ?? (body && method !== "DELETE" ? JSON.stringify(body) : undefined),
          signal: AbortSignal.timeout(60_000),
        })
      } catch (error) {
        if (key && fetchPrecondition(error)) removeWrite(key)
        if (method === "GET" && attempt < 3) { await sleep(1000 * 2 ** attempt); continue }
        throw error
      }
      const text = await response.text()
      const successfulCount = response.ok && path.endsWith("/$count")
      let parsed: Item = {}
      try { parsed = text && !successfulCount ? JSON.parse(text) as Item : {} } catch { /* An unreadable success remains uncertain. */ }
      const approval = approvalSignal(response.status, parsed, response.headers)
      const rejected = response.status >= 400 && response.status < 500 && response.status !== 408
      if (key && rejected) removeWrite(key)
      if (response.status === 401 && options.refreshToken && !refreshed && attempt < 3 && !callOptions.noRetry) {
        beforeAttempt?.()
        refreshed = true; token = await options.refreshToken(); continue
      }
      if (response.status === 403 && !approval && method !== "GET" && method !== "DELETE" && !retriedForbidden && attempt < 3 &&
        !callOptions.noRetry && options.refreshToken && options.retryForbiddenWrite?.()) {
        retriedForbidden = true
        await sleep(5_000)
        beforeAttempt?.()
        token = await options.refreshToken()
        continue
      }
      const retry = !callOptions.noRetry && (response.status === 429 || (method === "GET" && [408, 500, 502, 503, 504].includes(response.status)))
      if (retry && attempt < 3) {
        const header = response.headers.get("retry-after")
        const seconds = header && /^\d+(?:\.\d+)?$/.test(header) ? Number(header) : NaN
        const requested = Number.isFinite(seconds) ? seconds * 1000 : header ? Date.parse(header) - Date.now() : NaN
        const delay = Number.isFinite(requested) ? Math.max(0, requested) : 1000 * 2 ** attempt
        // Do not retry earlier than a server delay that exceeds our bounded retry window.
        if (delay <= 30_000) { await sleep(delay); continue }
      }
      const importError = key && response.ok ? corporateIdentifierImportError(path, parsed) : undefined
      if (key && importError instanceof CreateRefusedError) removeWrite(key)
      const objectId = typeof parsed?.id === "string" && parsed.id.trim() ? parsed.id : undefined
      // An unusable creation ID leaves the outcome uncertain. In particular a
      // group ID must be usable by the live lookup before another POST is safe.
      const identified = objectId && (path !== "groups" || GUID.test(objectId)) && (!path.endsWith("/enrollmentProfiles") || isGraphId(objectId))
      if (key && response.ok && !importError && (!createsObject || identified)) {
        saveWrite({ key, tenant: options.tenant!, method, path, at: new Date().toISOString(), state: "complete", label,
          ...(callOptions.sourceId ? { sourceId: callOptions.sourceId, copy: callOptions.copy } : {}), ...(objectId ? { objectId } : {}) })
      }
      return { status: response.status, body: parsed, ...(response.status === 429 ? { retryAfter: response.headers.get("retry-after") } : {}), ...(successfulCount ? { rawBody: text } : {}), ...(approval ? { approval } : {}) }
    }
    throw new Error("Microsoft Graph retry limit reached")
  }, options.tenant)
}

const errorMessage = (body: Item, status: number) => {
  const error = body.error as Item | undefined
  const message = typeof error?.message === "string" ? error.message : ""
  // Intune wraps some errors in a JSON string with a Message property.
  try {
    const inner = JSON.parse(message) as { Message?: string }
    if (inner.Message) return inner.Message.split(" - Operation ID")[0]!
  } catch {
    /* plain message */
  }
  return message || `Microsoft Graph returned ${status}`
}

/**
 * The error of a refused write. Entra puts the useful part in innerError.message (for example "1007:
 * Incoming ConditionalAccessPolicy object ... does not match the schema"), and a 403 on a service with
 * a token pre-check usually means the app registration or the admin's role does not cover it.
 */
const writeError = (type: IntuneType, body: Item, status: number) => {
  const entry = moduleForFolder(type.folder)
  let message = errorMessage(body, status)
  if (!entry?.module.precheck) return message
  const inner = ((body.error as Item | undefined)?.innerError as Item | undefined)?.message
  if (typeof inner === "string" && inner && !message.includes(inner)) message = `${message} ${inner}`
  // Restores run as the signed-in admin, so the delegated permissions are the ones to name.
  const needed = entry.part.restore.delegated
  if (status !== 403 || needed === "unsupported") return message
  return `Microsoft refused to change ${entry.module.label} (${message}). The TenuVault app registration needs the ${describeRequirement(needed)} permission with admin consent, and your account an admin role that may change it: ${entry.module.roles.replace(/\.$/, "")}. ${SERVICES_PAGE} in Settings shows what is missing.`
}

function forOtherTenant(snapshot: Item): Item {
  const copy = structuredClone(snapshot)
  delete copy.assignments
  delete copy.roleAssignments
  if (Array.isArray(copy.roleScopeTagIds)) copy.roleScopeTagIds = ["0"]
  return copy
}

interface Repair {
  operationId?: string
  expectedCurrent?: Item
  scope: string
  path: string
  type: IntuneType
  id: string
  body: Item
  action: "created" | "updated"
  steps: Step[]
  priorSteps: number
  expires: number
}
const repairs = new Map<string, Repair>()

export class DependencyMappingError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

export class ApprovalCompletionRefused extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

export class RestoreReconcileRequired extends Error {
  constructor(message = "A previous write has an uncertain outcome. Reconcile it in Settings before retrying.") { super(message) }
}

export class Restorer {
  private writeDispatched = false

  private trackWrite(): Pick<NonNullable<Parameters<GraphCall>[3]>, "onWriteDispatched"> {
    return { onWriteDispatched: () => { this.writeDispatched = true } }
  }

  private readonly mappings = new RestoreMappings()
  /** Live dependency checks by Graph path, so a shared dependency is read once per restore. */
  private readonly liveDependencies = new Map<string, boolean>()
  private readonly instanceScope = randomUUID()
  private readonly options: Readonly<RestoreOptions>
  /** The OIB run change the current restore belongs to, for approval requests it pauses on. */
  private link?: OibApprovalLink

  constructor(
    private readonly graph: GraphCall,
    options: RestoreOptions,
  ) {
    this.options = { ...options }
    if (options.crossTenant && options.mode !== "copy") throw new Error("Cross-tenant recovery supports copies only")
  }

  async mapDependencies(input: unknown): Promise<void> {
    if (!this.options.crossTenant) throw new Error("Dependency mappings require a cross-tenant copy")
    const mappings = parseDependencyMappings(input)
    for (const mapping of mappings) {
      const type = typeForFolder(mapping.folder)!
      const response = await this.graph("GET", `${type.path}/${encodeURIComponent(mapping.targetId)}`)
      if (response.status !== 200 || typeof response.body.id !== "string" || response.body.id.toLowerCase() !== mapping.targetId.toLowerCase()) throw new DependencyMappingError("A mapped dependency is missing or unreadable in the target tenant", response.status)
    }
    for (const mapping of mappings) this.mappings.remember(typeForFolder(mapping.folder)!.path, mapping.sourceId, mapping.targetId, true)
  }

  mapGroups(mappings: ReadonlyArray<{ sourceId: string; targetId: string }>): void {
    for (const mapping of mappings) this.mappings.remember("groups", mapping.sourceId, mapping.targetId, true)
  }

  /** `link` ties approval requests this restore pauses on to an OpenIntuneBaseline run change. */
  async restore(path: string, snapshot: Item, link?: OibApprovalLink, verifyCurrent?: (current: Item) => void): Promise<RestoreOutcome> {
    this.writeDispatched = false
    this.link = link ?? this.options.approvalLink
    try {
      return withAdminLink(path, { ...await this.restoreOnce(path, snapshot, verifyCurrent), auditSourceId: typeof snapshot.id === "string" ? snapshot.id : undefined }, snapshot)
    } finally {
      this.link = undefined
    }
  }

  /**
   * Pauses a single write that a workflow sent itself (an assignment change or a delete) and got
   * an approval signal for: the request is recorded like a restore step, submitted when the context
   * has a justification, and completed later from the approval list after the live object is
   * checked against the version read now.
   */
  async requestApproval(request: { folder: string; path: string; step: Step; objectId: string; name: string; signal: ApprovalSignal; link?: OibApprovalLink }): Promise<RestoreOutcome> {
    const type = typeForFolder(request.folder)
    if (!type) throw new Error("This policy type is not known to TenuVault.")
    let baseline: Item | undefined
    if (request.signal.kind !== "locked-by-other") {
      try { baseline = await this.current(type, request.objectId) } catch { /* Reported by pauseApproval as not fingerprinted. */ }
    }
    this.link = request.link ?? this.options.approvalLink
    try {
      return await this.pauseApproval(type, request.path, request.step, [], { [type.nameKey]: request.name }, "updated", request.signal, request.objectId, baseline)
    } finally {
      this.link = undefined
    }
  }

  private async restoreOnce(path: string, snapshot: Item, verifyCurrent?: (current: Item) => void): Promise<RestoreOutcome> {
    const folder = path.split("/")[1] ?? ""
    const type = typeForFolder(folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : folder)
    if (!type) return { success: false, path, error: "This backup file is not an Intune type TenuVault can restore." }
    // A type without a restore capability is refused before anything of it is read or written.
    if (restoreCapability(type) === "none") return { success: false, path, action: "skipped", retryable: false, error: writeBlocker(type, "create") }
    if (type.restoreSafety === "identity") return dispatchIdentityRestore(this.graph, { path, snapshot, origin: this.options.crossTenant ? "cross-tenant" : this.options.identityOrigin ?? "restore", runId: this.options.guardedRunId })
    const unpermitted = restorePermissionBlocker(type.folder, this.options.granted, this.options.clientId)
    if (unpermitted) return { success: false, path, action: "skipped", retryable: false, error: unpermitted }
    const source = this.mappings.apply(type, this.options.crossTenant ? forOtherTenant(snapshot) : snapshot)
    // A backup that could not read the assignments must not replace the live ones with an empty list.
    const unread = this.options.assignments && !this.options.crossTenant && assignmentsUnread(type, snapshot)
    const assignments = this.options.assignments && !this.options.crossTenant && !unread
    const withNote = (outcome: RestoreOutcome): RestoreOutcome => unread && outcome.success
      ? { ...outcome, warnings: [...(outcome.warnings ?? []), "Assignments were not restored: this backup was made by an earlier TenuVault version that could not read them. Assign the policy in Intune."] }
      : outcome
    try {
      if (this.options.mode === "replace" && typeof snapshot.id === "string") {
        const target = await resolveReplacement(this.graph, type, snapshot, !this.options.crossTenant)
        this.options.verifyTarget?.(path, target?.id ?? null)
        if (target) {
          const { id, object: current } = target
          verifyCurrent?.(current)
          if (target.recreated) this.mappings.remember(type.path, snapshot.id, id)
          if (target.profileSource) return await this.update(type, path, this.mappings.apply(type, target.profileSource), id, current, assignments)
          if (this.matches({ ...source, id }, current, assignments)) {
            const name = type.singleton?.name ?? current[type.nameKey] ?? current.displayName ?? current.name
            return withNote({ success: true, path, policyId: id, policyName: typeof name === "string" ? name : undefined, action: "unchanged" })
          }
          return withNote(await this.update(type, path, source, id, current, assignments))
        }
      }
      if (type.folder === "AppleAutomatedEnrollment") return { success: false, path, action: "skipped", retryable: false, error: type.inPlaceOnly }
      if (this.options.mode === "replace") this.options.verifyMissing?.(path)
      if (this.options.mode === "replace" && this.options.recreateMissing === false) return { success: false, path, policyId: typeof snapshot.id === "string" ? snapshot.id : undefined, action: "skipped", missing: true, retryable: false, error: "The object no longer exists in Intune, so it was not recreated." }
      const blocker = restoreBlocker(type, source)
      if (blocker) return { success: false, path, action: "skipped", error: blocker }
      return withNote(await this.create(type, path, source, snapshot, assignments))
    } catch (error) {
      const refusal = fetchPrecondition(error)
      if (refusal) return { success: false, path, retryable: true, auditUncertain: false, error: `Not sent, nothing was changed: ${refusal.message}` }
      return { success: false, path, retryable: false, auditUncertain: this.writeDispatched, error: error instanceof Error ? error.message : String(error) }
    }
  }

  private auditStep(type: IntuneType, step: Step, baseline?: Item, create = false): AuditChange[] {
    if (step.kind === "assignments") return [{ operation: "assign", field: "assignments" }]
    const recording = Boolean(this.options.auditProgress || this.options.auditSubmitted)
    return auditChanges(type, create ? "create" : "update", step.body, baseline, recording)
  }

  private async create(type: IntuneType, path: string, source: Item, snapshot: Item, assignments: boolean): Promise<RestoreOutcome> {
    const plan = buildRestorePlan(type, source, {
      prefix: this.options.mode === "copy" ? (this.options.prefix ?? RESTORED_COPY_PREFIX) : undefined,
      includeAssignments: assignments,
    })
    const bodies = [plan.create, ...plan.steps, ...plan.assignments]
    const unresolved = await this.unresolved(bodies.flatMap(step => dependencyReferences(step.body)))
    if (unresolved.length) return { success: false, path, retryable: false, error: this.options.crossTenant
      ? `Unresolved target dependencies (${unresolved.join(", ")}). Copy the dependencies first or reconcile this object in the target tenant.`
      : `Unresolved dependencies (${unresolved.join(", ")}). Restore the dependencies first or reconcile this object in Intune.` }
    const references = await this.policyReferences(type, plan.create.body)
    if (references.blocking.length) return { success: false, path, action: "skipped", retryable: false, error: references.blocking.join(" ") }
    const primary = this.auditStep(type, { ...plan.create, kind: "content" }, undefined, true)
    const planned = [...primary, ...[...plan.steps, ...plan.assignments].flatMap(step => this.auditStep(type, step))]
    const created = await this.write(type, "create", "POST", plan.create.path, plan.create.body, { ...this.trackWrite(), copy: this.options.mode === "copy", sourceId: typeof snapshot.id === "string" ? snapshot.id : undefined })
    if (created.approval) return { ...await this.pauseApproval(type, path, { ...plan.create, kind: "content" }, [...plan.steps, ...plan.assignments], source, "created", created.approval, undefined, undefined, typeof snapshot.id === "string" ? snapshot.id : undefined, false, 1, bodies.length, primary), auditPlanned: planned }
    if (created.status >= 300) return { success: false, path, retryable: created.status < 500 && created.status !== 408, auditPlanned: planned, auditUncertain: created.status >= 500 || created.status === 408, error: writeError(type, created.body, created.status) }
    let createdObject: Item
    try { createdObject = type.created ? type.created(created.body) : created.body }
    catch (error) { return { success: false, path, retryable: false, auditPlanned: planned, auditUncertain: !(error instanceof CreateRefusedError), error: error instanceof Error ? error.message : String(error) } }
    const id = String(createdObject.id ?? "")
    if (!id) return { success: false, path, retryable: false, auditPlanned: planned, auditUncertain: true, error: `Microsoft Graph did not return an ID. Check ${restoreAdminCenter(type.folder)} before retrying.` }
    if (typeof snapshot.id === "string") this.mappings.remember(type.path, snapshot.id, id)
    // Graph may answer with only the ID, so the body sent (with the [Restored] name) fills the gaps.
    const outcome = await this.complete(type, path, id, { ...plan.create.body, ...createdObject }, "created", [...plan.steps, ...plan.assignments], undefined, 1, { priorChanges: primary })
    if (plan.assignments.length && type.assignmentWarning) outcome.warnings = [...(outcome.warnings ?? []), type.assignmentWarning]
    return this.withWarnings(outcome, type, source, plan.create.body, references.warnings)
  }

  /**
   * The payload references that cannot be resolved before a create. A reference is resolved when it
   * points at an object recreated or reviewed in this run. In the same tenant it is also resolved
   * when the referenced object still exists live. References that cannot be read back by ID, such
   * as secret reference values and policy set payloads, and references whose live check could not
   * be completed, keep relying on Graph to validate them on the write.
   */
  private async unresolved(references: DependencyReference[]): Promise<string[]> {
    const resolved = this.mappings.resolvedTargets()
    const unresolved = new Set<string>()
    for (const reference of references) {
      if (!reference.id) { unresolved.add(reference.path); continue }
      if (reference.id.includes("{id}") || reference.url?.includes("{id}")) continue
      const path = this.dependencyPath(reference)
      if (resolved(reference.id, path?.slice(0, path.lastIndexOf("/")))) continue
      if (this.options.crossTenant) { unresolved.add(reference.path); continue }
      if (path && (await this.existsLive(path, reference.id)) === false) unresolved.add(reference.path)
    }
    return [...unresolved]
  }

  /** The Graph path that reads a referenced object back, or undefined when no single read can check it. */
  private dependencyPath(reference: DependencyReference): string | undefined {
    if (reference.url?.startsWith(GRAPH)) return reference.url.slice(GRAPH.length).replace(/\('([^']+)'\)/g, "/$1")
    const collection = reference.key === "roleScopeTagIds" ? typeForFolder("ScopeTags")?.path
      : reference.key === "targetId" && reference.path.includes(".relationships") ? typeForFolder("Apps")?.path
      : reference.key === "notificationTemplateId" || reference.key === "notificationMessageTemplateId" ? typeForFolder("NotificationTemplates")?.path
      : reference.key === "deviceAndAppManagementAssignmentFilterId" ? typeForFolder("AssignmentFilters")?.path
      : reference.key === "groupId" ? "groups"
      : undefined
    return collection ? `${collection}/${encodeURIComponent(reference.id)}` : undefined
  }

  /**
   * Whether the referenced object exists live: true or false only when the read answers that
   * clearly, "forbidden" when the app registration may not read it, and undefined for any other
   * unclear answer (such as a server error), so a failed check never masquerades as a missing dependency.
   */
  private async existsLive(path: string, id: string): Promise<boolean | "forbidden" | undefined> {
    const cached = this.liveDependencies.get(path)
    if (cached !== undefined) return cached
    let exists: boolean | "forbidden" | undefined
    try {
      const response = await this.graph("GET", path)
      const readId = response.body?.id
      if (response.status < 300) exists = readId === undefined ? undefined : String(readId).toLowerCase() === id.toLowerCase()
      else if (response.status === 404 || (response.status === 400 && /ResourceNotFound/i.test(JSON.stringify(response.body)))) exists = false
      else if (response.status === 403) exists = "forbidden"
    } catch {
      exists = undefined
    }
    if (typeof exists === "boolean") this.liveDependencies.set(path, exists)
    return exists
  }

  /** Check only the group IDs that a planned profile write will send, including settings retained from live. */
  async unverifiedEnrollmentGroup(body: Item, remappable?: ReadonlySet<string>): Promise<{ id: string; missing: boolean } | "invalid" | undefined> {
    const groups = body.enrollmentTimeAzureAdGroupIds ?? []
    if (!Array.isArray(groups)) return "invalid"
    for (const id of groups) {
      if (typeof id !== "string" || !GUID.test(id)) return "invalid"
      const exists = await this.existsLive(`groups/${id}`, id)
      if (exists === false && remappable?.has(id.toLowerCase())) continue
      if (exists !== true) return { id, missing: exists === false }
    }
  }

  private async checkProfileReferences(body: Item): Promise<void> {
    if (await this.unverifiedEnrollmentGroup(body)) throw new Error("The enrollment groups could not be verified.")
    const token = body.companyPortalVppTokenId
    if (token != null && token !== "00000000-0000-0000-0000-000000000000" &&
      (typeof token !== "string" || !GUID.test(token) || await this.existsLive(`deviceAppManagement/vppTokens/${token}`, token) !== true)) {
      throw new Error("The Company Portal VPP token could not be verified.")
    }
  }

  private async update(type: IntuneType, path: string, source: Item, id: string, current: Item, assignments: boolean): Promise<RestoreOutcome> {
    const plan = buildUpdatePlan(type, source, id, { includeAssignments: assignments, current })
    if (type.folder === "AppleAutomatedEnrollment") {
      if (!plan.length) return this.withWarnings({ success: true, path, policyId: id, action: "unchanged" }, type, source, {}, [], current)
      for (const step of plan) await this.checkProfileReferences(step.body)
    }
    // A type that writes only what differs may find nothing it can write, such as a value Intune would reject.
    if (!plan.length) return { success: true, path, policyId: id, policyName: type.singleton?.name, action: "unchanged", warnings: ["Nothing was written: what differs from the backup cannot be restored. Review it in Intune."] }
    const written = plan[0]!.body
    const references = await this.policyReferences(type, written)
    if (references.blocking.length) return { success: false, path, policyId: id, action: "skipped", retryable: false, error: references.blocking.join(" ") }
    return this.withWarnings(await this.complete(type, path, id, source, "updated", plan, current), type, source, written, references.warnings, current)
  }

  /** Adds what the type says about the written object, and the reference warnings, to a successful outcome. */
  private withWarnings(outcome: RestoreOutcome, type: IntuneType, source: Item, written: Item, references: string[], current?: Item): RestoreOutcome {
    if (!outcome.success) return outcome
    const warnings = [...(type.warnings?.(source, written, current) ?? []), ...references]
    return warnings.length ? { ...outcome, warnings: [...(outcome.warnings ?? []), ...warnings] } : outcome
  }

  /**
   * Checks the users, groups, workload identities, named locations and authentication strengths a
   * Conditional Access policy points to, because Graph stores IDs that no longer exist without a word.
   * Blocking: a referenced named location or authentication strength that is gone, and an excluded
   * account or group that is gone (the exclusion would protect nobody, such as an emergency access
   * account recreated with a new ID). A copy to another tenant blocks on every tenant-specific
   * reference that was not recreated in this run. What cannot be checked (for example without
   * permission to read users) only warns.
   */
  private async policyReferences(type: IntuneType, body: Item): Promise<{ blocking: string[]; warnings: string[] }> {
    if (type.folder === "MicrosoftTunnelSites") {
      const id = tunnelConfigurationId(body)
      const collection = typeForFolder("MicrosoftTunnelConfigurations")!.path
      const found = id && (this.mappings.resolvedTargets()(id, collection)
        || (!this.options.crossTenant && await this.existsLive(`${collection}/${encodeURIComponent(id)}`, id) === true))
      return { blocking: found ? [] : [TUNNEL_MISSING], warnings: [] }
    }
    if (type.folder !== "ConditionalAccessPolicies") return { blocking: [], warnings: [] }
    const resolved = this.mappings.resolvedTargets()
    const missingReferences: string[] = []
    const absentIncludes: string[] = []
    const forbidden: PolicyReference[] = []
    const unanswered: PolicyReference[] = []
    for (const reference of policyReferences(body)) {
      // Only locations and strengths are remapped in Conditional Access. An
      // Intune assignment remap cannot verify a policy's directory exclusions.
      const path = referencePath(reference)
      if (path && (reference.kind === "namedLocation" || reference.kind === "authenticationStrength") &&
        resolved(reference.id, path.slice(0, path.lastIndexOf("/")))) continue
      if (this.options.crossTenant) {
        if (TENANT_KINDS.has(reference.kind)) missingReferences.push(referenceLabel(reference))
        continue
      }
      if (!path) continue
      const exists = await this.existsLive(path, reference.id)
      if (exists === "forbidden") forbidden.push(reference)
      else if (exists === undefined) unanswered.push(reference)
      else if (!exists && (reference.exclude || reference.kind === "namedLocation" || reference.kind === "authenticationStrength")) missingReferences.push(referenceLabel(reference))
      else if (!exists) absentIncludes.push(referenceLabel(reference))
    }
    const blocking = missingReferences.length
      ? [this.options.crossTenant
        ? `This policy points to objects that exist only in the source tenant (${missingReferences.join(", ")}). Copy its named locations and authentication strengths in the same run and recreate the users and groups it names, or create the policy in Entra.`
        : `This policy points to objects that no longer exist (${missingReferences.join(", ")}). Restore or recreate them first, or edit the policy in Entra: an exclusion of a deleted account protects nobody.`]
      : []
    const warnings = [
      ...(absentIncludes.length ? [`These included objects no longer exist, so the policy applies to fewer people than when it was backed up: ${absentIncludes.join(", ")}.`] : []),
      uncheckedReferencesWarning("forbidden", forbidden),
      uncheckedReferencesWarning("unanswered", unanswered),
    ].filter((warning): warning is string => Boolean(warning))
    return { blocking, warnings }
  }

  /** Whether the live object already holds the backed-up configuration (and assignments, when those are restored). */
  private matches(snapshot: Item, current: Item, assignments: boolean): boolean {
    if (assignments) return sameSnapshot(snapshot, current)
    const { assignments: _a, ...wanted } = snapshot
    const { assignments: _b, ...live } = current
    return sameSnapshot(wanted, live)
  }

  /** A repair replays only rejected/unattempted steps against the object already created. */
  repairOperationId(path: string, token: string): string | undefined {
    const entry = repairs.get(token)
    return entry?.path === path && entry.scope === this.options.repairScope ? entry.operationId : undefined
  }

  async repair(path: string, token: string): Promise<RestoreOutcome> {
    const type = typeForFolder(path.split("/")[1] ?? "")
    if (type?.restoreSafety === "identity") return dispatchIdentityRestore(this.graph, { path, snapshot: { id: token }, origin: "repair", runId: token })
    const body = repairs.get(token)?.body ?? {}
    return withAdminLink(path, await this.repairOnce(path, token), body)
  }

  private async repairOnce(path: string, token: string): Promise<RestoreOutcome> {
    const entry = repairs.get(token)
    if (!entry || entry.expires < Date.now() || entry.path !== path || entry.scope !== (this.options.repairScope ?? this.instanceScope)) {
      return { success: false, path, retryable: false, error: `Repair is unavailable or expired. Check the existing object in ${restoreAdminCenter(path)} before creating another copy.` }
    }
    // Consume before awaiting to prevent concurrent requests replaying additive steps.
    repairs.delete(token)
    // A deleted object, a copy or a replaced one, has nothing to repair or open: report it missing, without an admin link.
    const gone: RestoreOutcome = { success: false, path, policyId: entry.id, missing: true, retryable: false, error: "The object no longer exists, so it was not repaired. Start a fresh restore if you still need it." }
    if (entry.action === "updated") {
      try {
        const current = await this.current(entry.type, entry.id)
        if (!current && await this.parentGone(entry.type, entry.id)) return gone
        if (!current || !entry.expectedCurrent || !sameSnapshot(current, entry.expectedCurrent)) throw new Error("The live object changed after the failed restore. Review it and start a fresh replacement.")
      } catch (error) {
        return { success: false, path, partial: true, policyId: entry.id, retryable: false, error: error instanceof Error ? error.message : String(error) }
      }
    } else if (await this.parentGone(entry.type, entry.id)) {
      return gone
    }
    return this.complete(entry.type, path, entry.id, entry.body, entry.action, entry.steps, entry.expectedCurrent, entry.priorSteps, { operationId: entry.operationId })
  }

  /**
   * Whether a direct read of the object itself answers that it no longer exists. Only that answer
   * counts: a full read also reads child resources, and a child that is gone, or any other failure,
   * says nothing about the object.
   */
  private async parentGone(type: IntuneType, id: string): Promise<boolean> {
    if (type.singleton) return false
    try {
      const response = await this.graph("GET", `${type.path}/${encodeURIComponent(id)}`)
      return response.status === 404 || (response.status === 400 && /ResourceNotFound/i.test(JSON.stringify(response.body)))
    } catch {
      return false
    }
  }

  private async complete(type: IntuneType, path: string, id: string, body: Item, action: "created" | "updated", steps: Step[], baseline?: Item, priorSteps = action === "created" ? 1 : 0, audit: {
    operationId?: string
    priorChanges?: AuditChange[]
    approvedStep?: AuditRestoreStep
  } = {}): Promise<RestoreOutcome> {
    const { operationId = this.options.operationId, priorChanges = [], approvedStep } = audit
    const name = type.singleton?.name ?? body[type.nameKey] ?? body.displayName ?? body.name
    const applied = [...priorChanges]
    const plannedByStep = steps.map(step => this.auditStep(type, step, baseline))
    const stepResults: AuditRestoreStep[] | undefined = approvedStep && [
      approvedStep, ...steps.map(step => ({ kind: step.kind, outcome: "unattempted" as const })),
    ]
    const base = { path, policyId: id, policyName: typeof name === "string" ? name : undefined, action,
      auditPlanned: [...priorChanges, ...plannedByStep.flat()], auditApplied: applied, auditSteps: stepResults }
    const checkpoint = () => this.options.auditProgress?.({ ...base, success: false, partial: true })
    if (applied.length) checkpoint()
    // Steps kept from an earlier run (a repair, or an approval that was waiting) are checked like fresh ones.
    const blocked = steps.map((step) => writeBlocker(type, stepOperation(step))).find(Boolean)
    if (blocked) return { ...base, success: false, retryable: false, error: blocked }
    const resolved = steps.map((step) => resolveStep(step, id))
    for (const [index, step] of resolved.entries()) {
      let message: string | undefined
      let safeToRetry = false
      let response: Awaited<ReturnType<GraphCall>> | undefined
      let dispatched = false
      let partial = true
      const earlierSteps = priorSteps + index
      try {
        response = await this.write(type, stepOperation(step), step.method, step.path, step.body, { ...(step.sourceId && { sourceId: step.sourceId, copy: false }), onWriteDispatched: () => {
          dispatched = this.writeDispatched = true
          if (stepResults) { stepResults[index + 1]!.outcome = "uncertain"; checkpoint() }
        } })
        if (!response.approval) {
          if (response.status < 300) {
            if (step.sourceId && !isGraphId(response.body?.id)) throw new RestoreReconcileRequired()
            const error = corporateIdentifierImportError(step.path, response.body)
            if (error) {
              const uncertain = !(error instanceof CreateRefusedError)
              if (stepResults) stepResults[index + 1]!.outcome = uncertain ? "uncertain" : "failed"
              return { ...base, success: false, partial: priorSteps > 0 || index > 0, retryable: false, auditUncertain: uncertain, error: error.message }
            }
            if (stepResults) stepResults[index + 1]!.outcome = "applied"
            applied.push(...plannedByStep[index]!)
            checkpoint()
            continue
          }
          message = `${step.kind === "assignments" ? "Assignments" : "Settings"} could not be restored: ${writeError(type, response.body, response.status)}`
          safeToRetry = response.status < 500 && response.status !== 408
        }
      } catch (error) {
        const refusal = fetchPrecondition(error)
        if (refusal) {
          dispatched = false
          safeToRetry = true
          partial = earlierSteps > 0 || applied.length > 0
          message = partial
            ? `This step was not sent. The earlier steps were written: ${refusal.message}`
            : `Not sent, nothing was changed: ${refusal.message}`
        } else if (error instanceof RestoreReconcileRequired) {
          partial = earlierSteps > 0 || applied.length > 0
          message = error.message
        } else message = `Write outcome unknown: ${error instanceof Error ? error.message : String(error)}. Check ${restoreAdminCenter(type.folder)} before retrying.`
      }
      if (response?.approval) {
        if (stepResults) stepResults[index + 1]!.outcome = "pending"
        let live = index === 0 ? baseline : undefined
        // A later step of a new object is fingerprinted too, so completion sees changes made to it meanwhile.
        if (!live && this.options.approvalContext && response.approval.kind !== "locked-by-other") {
          try { live = await this.current(type, id) } catch { /* Retain the pending code even if the read fails. */ }
        }
        return { ...await this.pauseApproval(type, path, step, resolved.slice(index + 1), body, action, response.approval, id, live, undefined, priorSteps > 0 || index > 0, priorSteps + index + 1, priorSteps + resolved.length, plannedByStep[index], operationId), auditPlanned: base.auditPlanned, auditApplied: applied, auditSteps: stepResults }
      }
      let repairToken: string | undefined
      let expectedCurrent: Item | undefined
      if (safeToRetry && action === "updated") {
        try { expectedCurrent = await this.current(type, id) } catch { /* No repair token without a reliable baseline. */ }
        if (!expectedCurrent) { safeToRetry = false; message += ` The live object could not be checked. Review it in ${restoreAdminCenter(type.folder)} before another replacement.` }
      }
      if (safeToRetry) {
        for (const [key, entry] of repairs) if (entry.expires < Date.now()) repairs.delete(key)
        if (repairs.size >= 1000) repairs.delete(repairs.keys().next().value!)
        repairToken = randomUUID()
        repairs.set(repairToken, { scope: this.options.repairScope ?? this.instanceScope, path, type, id, body, action,
          steps: resolved.slice(index), priorSteps: Math.max(earlierSteps, applied.length ? 1 : 0), expectedCurrent, operationId, expires: Date.now() + 60 * 60 * 1000 })
      }
      const uncertain = response ? response.status >= 500 || response.status === 408 : dispatched
      if (stepResults) stepResults[index + 1]!.outcome = uncertain ? "uncertain" : "failed"
      return { ...base, success: false, partial, auditUncertain: uncertain, retryable: safeToRetry, repairToken, error: message, warnings: [message!] }
    }
    return { ...base, success: true }
  }

  private async pauseApproval(type: IntuneType, path: string, step: Step, remaining: Step[], source: Item, action: "created" | "updated", signal: ApprovalSignal, objectId?: string, baseline?: Item, snapshotId?: string, partial = false, stepNumber = partial ? 2 : 1, totalSteps = stepNumber + remaining.length, auditPlanned?: AuditChange[], operationId = this.options.operationId): Promise<RestoreOutcome> {
    const context = this.options.approvalContext
    const base: RestoreOutcome = { success: false, path, policyId: objectId, partial, retryable: false, approval: signal, auditPlanned, error: approvalMessage(signal, type.label, partial ? `The ${action === "created" ? `object was created (${objectId})` : "earlier update steps were written"}.` : undefined) }
    if (!context || this.options.crossTenant || signal.kind === "locked-by-other") return base
    // A later step of a new object is held only with a fingerprint too, so completion can check it.
    if ((action === "updated" || objectId) && !baseline && signal.kind !== "pending") return { ...base, error: `${base.error} The live object could not be fingerprinted. Review it before submitting.` }
    // A delete carries no body: the approved request must be the same bodiless DELETE.
    const exact = (entry: Step): ApprovalStep => ({ method: entry.method, path: entry.path, kind: entry.kind, sourceId: entry.sourceId, body: entry.body && entry.method !== "DELETE" && !entry.path.endsWith("/setDefaultProfile") ? JSON.stringify(entry.body) : undefined })
    // A new copy is listed by the name it gets, not by the name in the backup.
    const created = action === "created" && !objectId && step.method !== "DELETE" ? step.body : undefined
    const name = created?.[type.nameKey] ?? created?.displayName ?? source[type.nameKey] ?? source.displayName ?? source.name
    const link = this.link
    const record: RestoreApproval = { id: signal.kind === "pending" ? signal.code : randomUUID(), tenantId: context.tenantId, requesterId: context.requesterId, requesterName: context.requesterName, origin: link ? "oib" : "restore", ...(link ? { oib: link } : {}), operationId, auditPlanned, backupPath: path, snapshotId: step.sourceId ?? snapshotId, repairScope: this.options.repairScope,
      label: typeof name === "string" ? name : type.label, folder: type.folder, operation: step.kind === "assignments" ? "assign" : step.method === "DELETE" ? "delete" : action === "created" && !objectId ? "create" : "update",
      step: exact(step), remaining: remaining.map(exact), objectId, fingerprint: baseline ? approvalFingerprint(baseline, this.options.assignments) : undefined, submittedAt: new Date().toISOString(), status: signal.kind === "pending" ? "needsApproval" : "justification-required", justification: context.justification ?? "", stepNumber, totalSteps, action, source, assignments: this.options.assignments, mode: this.options.mode }
    if (signal.kind === "pending" && restoreApprovals(context.tenantId).some(entry => entry.id === signal.code)) return { ...base, approvalId: signal.code, approvalState: "submitted", error: "Already submitted for approval" }
    saveRestoreApproval(record)
    if (signal.kind === "justification-required" && record.justification.trim()) return this.submitApproval(record)
    const outcome: RestoreOutcome = { ...base, approvalId: record.id, approvalState: signal.kind === "pending" ? "submitted" : "required", error: signal.kind === "pending" ? "Submitted for approval" : base.error }
    if (signal.kind === "pending") {
      this.options.auditSubmitted?.(outcome)
      try { await this.refreshApproval(record) } catch { /* The pending record is already durable. */ }
    }
    return outcome
  }

  async refreshApproval(record: RestoreApproval): Promise<RestoreApproval> {
    this.checkApprovalOwner(record, false)
    if (record.continuationPending || ["justification-required", "completed", "rejected", "cancelled", "expired"].includes(record.status)) return record
    const response = await this.graph("GET", `deviceManagement/operationApprovalRequests/${encodeURIComponent(record.id)}`)
    const latest = restoreApprovals(record.tenantId).find(entry => entry.id === record.id) ?? record
    // Completion may have started or finished in TenuVault while the status read was in flight.
    if (latest.continuationPending || latest.status === "completed") return latest
    if (response.status === 404) { record = { ...latest, status: "expired" }; saveRestoreApproval(record); return record }
    if (response.status !== 200) throw new Error(errorMessage(response.body, response.status))
    const approver = response.body.approver as { user?: { id?: string; displayName?: string; Upn?: string }; application?: { id?: string; appId?: string; displayName?: string } } | null
    const person = approver?.user
    const application = approver?.application
    const auditApprover: AuditApproval = { system: "intune", requestId: record.id,
      principalId: person?.id, displayName: person?.displayName ?? application?.displayName,
      upn: person?.Upn, applicationId: application?.id ?? application?.appId,
      justificationPresent: Boolean(response.body.approvalJustification) }
    record = { ...latest, auditApprover, status: latest.status === "stale" && response.body.status === "approved" ? "stale" : typeof response.body.status === "string" ? response.body.status : record.status, expiresAt: typeof response.body.expirationDateTime === "string" ? response.body.expirationDateTime : record.expiresAt, approverNote: typeof response.body.approvalJustification === "string" ? response.body.approvalJustification : undefined,
      ...(response.body.status === "completed" ? { completedOutside: true } : {}) }
    saveRestoreApproval(record)
    return record
  }

  private checkApprovalOwner(record: RestoreApproval, requester = true): void {
    const context = this.options.approvalContext
    if (!context || context.tenantId.toLowerCase() !== record.tenantId.toLowerCase()) throw new Error("Sign in to the request's tenant")
    if (requester && (!context.requesterId || context.requesterId.toLowerCase() !== record.requesterId.toLowerCase())) throw new Error("Only the original requester can complete or withdraw this request")
  }

  async submitApproval(record: RestoreApproval, justification = record.justification): Promise<RestoreOutcome> {
    this.checkApprovalOwner(record)
    if (record.status !== "justification-required") throw new Error("This item was already submitted")
    if (!justification.trim() || justification.length > 700) throw new Error("Enter a justification of 1 to 700 characters")
    // Intune may let a justified write through without waiting, so the object is checked as before a completion.
    await this.requireUnchanged(record, approvalType(record))
    const response = await this.write(approvalType(record), approvalOperation(record), record.step.method, record.step.path, record.step.body ? JSON.parse(record.step.body) as Item : undefined, { exactBody: record.step.body, justification, sourceId: record.snapshotId, copy: record.mode === "copy" })
    if (response.approval?.kind === "pending") {
      const draftId = record.id
      const code = response.approval.code
      const existing = restoreApprovals(record.tenantId).find(entry => entry.id === code)
      if (existing && existing.step.body !== record.step.body) return { success: false, path: record.backupPath, partial: record.stepNumber > 1, policyId: record.objectId, approvalId: record.id, approval: response.approval, retryable: false, error: "A different change to this object is already waiting for approval in Intune. Complete or withdraw it first." }
      record = existing ?? { ...record, id: response.approval.code, status: "needsApproval", requesterName: this.options.approvalContext?.requesterName ?? record.requesterName, justification }
      saveRestoreApproval(record)
      // The local draft is terminal once Intune has issued a code.
      const draft = restoreApprovals(record.tenantId).find(entry => entry.id === draftId && entry.status === "justification-required")
      // A draft that resolved to another change's request no longer waits for its own run.
      if (draft && draft.id !== record.id) removeRestoreApproval(record.tenantId, draft.id, Boolean(draft.oib && draft.oib.key !== record.oib?.key))
      const outcome: RestoreOutcome = { success: false, path: record.backupPath, policyId: record.objectId, partial: record.stepNumber > 1, retryable: false, approval: response.approval, approvalId: record.id, approvalState: "submitted", auditPlanned: record.auditPlanned, error: `${record.stepNumber > 1 ? "Earlier restore steps were written. " : ""}${existing ? "Already submitted for approval" : "Submitted for approval"}`, adminLink: TENANT_ADMIN("multiAdminApproval") }
      if (!existing) this.options.auditSubmitted?.(outcome)
      try { await this.refreshApproval(record) } catch { /* Keep the durable request when status is unavailable. */ }
      return outcome
    }
    if (response.status < 300) return this.resumeApproval(record, response.body)
    return { success: false, path: record.backupPath, policyId: record.objectId, retryable: false, approval: response.approval, error: response.approval ? approvalMessage(response.approval, typeForFolder(record.folder)!.label, record.stepNumber > 1 ? "Earlier restore steps were written." : undefined) : errorMessage(response.body, response.status) }
  }

  /** Refuses (and marks stale) a request whose object changed since the request was recorded. */
  private async requireUnchanged(record: RestoreApproval, type: IntuneType): Promise<void> {
    if (!record.fingerprint || !record.objectId) return
    const live = await this.current(type, record.objectId)
    if (!live || approvalFingerprint(live, record.assignments) !== record.fingerprint) {
      saveRestoreApproval({ ...record, status: "stale" })
      throw new Error("The live object changed after submission. Review it and start a fresh restore.")
    }
  }

  async completeApproval(record: RestoreApproval): Promise<RestoreOutcome> {
    this.checkApprovalOwner(record)
    if (record.continuationPending && record.objectId) return this.resumeApproval(record, { id: record.objectId })
    record = await this.refreshApproval(record)
    if (record.status !== "approved") throw new Error("This request is not approved")
    const type = approvalType(record)
    // Without a baseline from submission time, a live read now cannot show whether someone changed the object meanwhile.
    if (record.action === "updated" && record.objectId && !record.fingerprint) throw new Error("TenuVault could not read this object when the request was sent, so it cannot check whether it changed since. Review it in Intune, then withdraw this request and restore again.")
    await this.requireUnchanged(record, type)
    const bodies = [record.step, ...record.remaining].flatMap(step => step.body ? [JSON.parse(step.body) as Item] : [])
    const unresolved = await this.unresolved(bodies.flatMap(body => dependencyReferences(body)))
    if (unresolved.length) throw new Error(`Unresolved dependencies (${unresolved.join(", ")}). Restore them before completing this request.`)
    const references = await this.policyReferences(type, record.step.body ? JSON.parse(record.step.body) as Item : {})
    if (references.blocking.length) throw new Error(references.blocking.join(" "))
    const response = await this.write(type, approvalOperation(record), record.step.method, record.step.path, record.step.body ? JSON.parse(record.step.body) as Item : undefined, { exactBody: record.step.body, approvalCode: record.id, sourceId: record.snapshotId, copy: record.mode === "copy", onWriteDispatched: this.options.auditApprovalDispatched })
    if (response.status === 403) {
      try { await this.refreshApproval(record) } catch { /* Preserve the completion error. */ }
      throw new ApprovalCompletionRefused("Intune refused to complete this request. It may have expired, been changed, or been completed already. Check it in the Intune admin center.", response.status)
    }
    if (response.status >= 300) {
      const message = errorMessage(response.body, response.status)
      if (response.status >= 400 && response.status < 500 && response.status !== 408) throw new ApprovalCompletionRefused(message, response.status)
      throw new Error(message)
    }
    return this.resumeApproval(record, response.body, references.warnings)
  }

  private async resumeApproval(record: RestoreApproval, response: Item, warnings: string[] = []): Promise<RestoreOutcome> {
    const type = approvalType(record)
    // A type created through an action answers with a result list; its hook reads the created object, or says it was not created.
    let created: Item = response
    if (!record.objectId && type.created) {
      try { created = type.created(response) } catch (error) { return { success: false, path: record.backupPath, retryable: false, auditUncertain: !(error instanceof CreateRefusedError), error: error instanceof Error ? error.message : String(error) } }
    }
    if (record.objectId && !record.continuationPending) {
      const error = corporateIdentifierImportError(record.step.path, response)
      if (error) return { success: false, path: record.backupPath, policyId: record.objectId, retryable: false, auditUncertain: !(error instanceof CreateRefusedError), error: error.message }
    }
    const id = record.objectId ?? (typeof created.id === "string" ? created.id : undefined)
    const confirmed = record.auditPlanned ?? [record.step.kind === "assignments"
      ? { operation: "assign", field: "assignments" } as const
      : { operation: record.operation === "create" ? "create" : "update" } as const]
    const approval = record.auditApprover ?? { system: "intune" as const, requestId: record.id }
    const approvedStep: AuditRestoreStep = { kind: record.step.kind, outcome: "applied" }
    this.options.auditProgress?.({
      path: record.backupPath, success: false, partial: true, action: record.action, policyId: id, auditApprover: approval,
      auditPlanned: confirmed, auditApplied: confirmed, auditSteps: [approvedStep],
    })
    if (!id) throw new Error("Microsoft Graph did not return an object ID. Check Intune before continuing.")
    saveRestoreApproval({ ...record, objectId: id, status: "approved", continuationPending: true })
    const next = new Restorer(this.graph, { ...this.options, mode: record.mode, assignments: record.assignments, repairScope: record.repairScope, operationId: record.operationId ?? this.options.operationId ?? record.id, approvalLink: record.oib,
      auditProgress: outcome => this.options.auditProgress?.({ ...outcome, auditApprover: approval }),
      approvalContext: { ...this.options.approvalContext!, justification: `${record.justification.slice(0, 686)} (${record.remaining[0]?.kind ?? "content"})` } })
    const steps = record.remaining.map(step => ({ ...step, body: step.body ? JSON.parse(step.body) as Item : {} }))
    // A completed delete leaves nothing to read back.
    const baseline = record.action === "updated" && record.operation !== "delete" ? await this.current(type, id) : undefined
    next.link = record.oib
    // Later steps and the result name a new object as it was created, for example with the prefix of a copy.
    const sent = record.action === "created" && !record.objectId && record.step.body ? JSON.parse(record.step.body) as Item : undefined
    const sentName = sent?.[type.nameKey]
    const source = typeof sentName === "string" ? { ...record.source, [type.nameKey]: sentName } : record.source
    const outcome = await next.complete(type, record.backupPath, id, source, record.action, steps, baseline, record.stepNumber, { priorChanges: confirmed, approvedStep })
    this.options.auditApprovalCompleted?.({ ...outcome, auditApprover: approval })
    saveRestoreApproval({ ...record, objectId: id, status: "completed", continuationPending: false,
      continuationIncomplete: !outcome.success || outcome.partial || !!outcome.approvalId || undefined })
    approvalCompleted(record, { success: outcome.success, policyId: id, partial: outcome.partial, approvalId: outcome.approvalId, warnings: outcome.warnings, error: outcome.error })
    if (record.assignments && type.assignmentWarning) outcome.warnings = [...(outcome.warnings ?? []), type.assignmentWarning]
    return withAdminLink(record.backupPath, { ...next.withWarnings(outcome, type, record.source, record.step.body ? JSON.parse(record.step.body) as Item : {}, warnings), auditApprover: outcome.approvalId ? undefined : approval }, record.source)
  }

  /** The live object read like a backup, or undefined when it was deleted. */
  current(type: IntuneType, id: string): Promise<Item | undefined> {
    return readLive(this.graph, type, id)
  }

  /**
   * Sends one write for a type. Every write of a restore passes here, so a type whose restore
   * capability does not allow it is refused before the request, however the restore came about: a
   * fresh plan, a repair, or an approval that was waiting.
   */
  private write(type: IntuneType, operation: WriteOperation, method: "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: Item, options?: GraphCallOptions): ReturnType<GraphCall> {
    const blocked = writeBlocker(type, operation) ?? (type.folder === "PolicySets" ? restorePermissionBlocker(type.folder, this.options.granted, this.options.clientId) : undefined)
    if (blocked) throw new NotRestorableError(blocked)
    if (type.folder === "AppleAutomatedEnrollment") {
      if (!/^deviceManagement\/depOnboardingSettings\/[^/]+\/enrollmentProfiles(?:\/[^/]+(?:\/setDefaultProfile)?)?$/.test(path)) throw new NotRestorableError(type.inPlaceOnly)
      if (path.endsWith("/setDefaultProfile")) return this.graph(method, path, undefined, options)
      if (!body || !supportedProfile(body)) throw new NotRestorableError(type.inPlaceOnly)
      return this.checkProfileReferences(body).then(() => this.graph(method, path, body, options))
    }
    return this.graph(method, path, body, options)
  }
}

/** What a step of a restore plan does to the tenant. */
const stepOperation = (step: Pick<Step, "kind" | "method">): WriteOperation => (step.kind === "assignments" ? "assign" : step.method === "DELETE" ? "delete" : "update")

/** The type a stored approval request is for. A request for a type this version does not know is never sent. */
function approvalType(record: RestoreApproval): IntuneType {
  const type = typeForFolder(record.folder)
  if (!type) throw new Error("This request is for a type TenuVault does not know, so it was not sent. Withdraw it and restore again.")
  return type
}

const approvalOperation = (record: RestoreApproval): WriteOperation => record.operation

/**
 * The live object with the snapshot's locateBy value (see IntuneType.locateBy), read like a backup,
 * or undefined when the type has none or no single object matches.
 */
export function locateLive(graph: GraphCall, type: IntuneType, snapshot: Item): Promise<Item | undefined> {
  return locateObject(type, snapshot, liveReader(graph, type))
}

/**
 * The object an earlier replace run created for this snapshot after the original was deleted,
 * found in the authenticated tenant's write journal and verified live by name.
 */
export async function recreatedLive(graph: GraphCall, type: IntuneType, snapshot: Item): Promise<{ id: string; object: Item } | undefined> {
  const name = snapshot[type.nameKey] ?? snapshot.displayName ?? snapshot.name
  if (typeof name !== "string" || !name || typeof snapshot.id !== "string") return undefined
  const label = name.replace(/[\r\n\t]/g, " ").slice(0, 240)
  const tenant = restoreConnectionTenant(graph)
  if (!tenant) return undefined
  const records = writeRecords()
  const source = sourceKey(snapshot.id)
  const creationPath = type.createPath?.(snapshot) ?? type.path
  // Only creations recorded for this exact snapshot qualify. A name match alone could bind
  // two different policies that share a display name, and legacy records have no source ID.
  const candidates = records.filter(record =>
    (record.state === "complete" || record.state === "reconciled") && record.method === "POST" &&
    record.tenant.toLowerCase() === tenant.toLowerCase() && record.sourceId && sourceKey(record.sourceId) === source &&
    typeof record.objectId === "string" && record.objectId && record.objectId !== snapshot.id &&
    !record.copy && record.path === creationPath &&
    (record.copy === false || (record.copy === undefined && record.label?.trim() && record.label === label)))
  const ids = new Set(candidates.reverse().map(record => record.objectId!))
  // Before explicit copy markers, a matching creation label was required.
  for (const saved of [savedPolicyId(tenant, creationPath, source), savedPolicyId(tenant, creationPath, source, label)]) {
    if (saved && saved !== snapshot.id) ids.add(saved)
  }
  for (const id of ids) {
    // An inconclusive read (anything other than a confirmed deletion, which reads back as
    // undefined) must stop the restore instead of falling through to a duplicate create.
    const object = await readLive(graph, type, id)
    if (!object) continue
    const liveName = object[type.nameKey] ?? object.displayName ?? object.name
    if (liveName !== name) throw new Error("The earlier restored object has a different name. Review it in Intune before creating another copy.")
    return { id, object }
  }
  return undefined
}

/** Use the original profile ID for journal lookups and only bind a replacement verified in this token. */
function appleProfileSource(graph: GraphCall, type: IntuneType, snapshot: Item, current: Item): Item {
  const tenant = restoreConnectionTenant(graph)
  const path = `${type.path}/${encodeURIComponent(String(current.id))}/enrollmentProfiles`
  const records = tenant ? writeRecords().reverse().filter(r => r.tenant.toLowerCase() === tenant.toLowerCase() &&
    r.method === "POST" && r.path === path && !r.copy && r.sourceId) : []
  const live = profiles(current)
  const enrollmentProfiles = profiles(snapshot).map(profile => {
    const { adminAccountPassword: _password, ...clean } = profile
    if (!tenant || !supportedProfile(clean) || !isGraphId(clean.id) || live.some(p => p.id === clean.id)) return clean
    const record = records.find(r => r.sourceId === clean.id)
    if (records.some(r => r.sourceId === clean.id && r.state === "uncertain")) throw new RestoreReconcileRequired()
    const id = record?.objectId ?? savedPolicyId(tenant, path, clean.id)
    const match = id && live.find(p => p.id === id)
    if (!match && record?.state === "reconciled") throw new RestoreReconcileRequired()
    if (!match) return clean
    if (match.displayName !== clean.displayName || match["@odata.type"] !== clean["@odata.type"] ||
      (record?.state === "reconciled" && !matchesCreationFields(profileBody(clean), profileBody(match)))) throw new RestoreReconcileRequired()
    return { ...clean, id }
  })
  return { ...snapshot, enrollmentProfiles }
}

/** Preview and execution must agree about an existing replacement before offering recreation. */
export async function resolveReplacement(graph: GraphCall, type: IntuneType, snapshot: Item, allowAlternate = true): Promise<{ id: string; object: Item; recreated: boolean; profileSource?: Item } | undefined> {
  if (typeof snapshot.id !== "string") return undefined
  const original = await readLive(graph, type, snapshot.id)
  if (type.folder === "AppleAutomatedEnrollment") {
    let object = original
    const matches = (entry: Item) => entry.appleIdentifier === snapshot.appleIdentifier && entry.tokenName === snapshot.tokenName
    if (!object && allowAlternate && typeof snapshot.appleIdentifier === "string" && snapshot.appleIdentifier.trim() &&
        typeof snapshot.tokenName === "string" && snapshot.tokenName.trim()) {
      const found = (await liveReader(graph, type).list(type.path)).filter(matches)
      if (found.length === 1 && isGraphId(found[0]!.id)) object = await readLive(graph, type, found[0]!.id)
      if (object && !matches(object)) return undefined
    }
    if (!object || !isGraphId(object.id)) return undefined
    return { id: object.id, object, recreated: false, profileSource: appleProfileSource(graph, type, snapshot, object) }
  }
  if (original) return { id: snapshot.id, object: original, recreated: false }
  if (!allowAlternate) return undefined
  const located = type.locateBy ? await locateLive(graph, type, snapshot) : undefined
  if (located && typeof located.id === "string") return { id: located.id, object: located, recreated: false }
  const earlier = await recreatedLive(graph, type, snapshot)
  return earlier && { ...earlier, recreated: true }
}

/** The live object read like a backup, or undefined when it was deleted. */
export async function readLive(graph: GraphCall, type: IntuneType, id: string): Promise<Item | undefined> {
  try {
    return await readObject(type, id, liveReader(graph, type, detailPath(type, id)))
  } catch (error) {
    if (error instanceof Gone) return undefined
    throw error
  }
}

/**
 * Reads through the restore's Graph caller, from the Graph version and with the headers the type
 * names, so the live object is read the way its backup was; a deleted object reads as Gone.
 */
function liveReader(graph: GraphCall, type: IntuneType, primaryPath?: string): GraphReader {
  const root = graphRoot(graphVersion(type))
  // Types on beta without headers are read exactly as before.
  const shape = type.apiVersion || type.headers ? { version: graphVersion(type), ...(type.headers ? { headers: type.headers } : {}) } : undefined
  const reader: GraphReader = {
    detailVersion: graphVersion(type),
    get: async (path) => {
      const primary = path === primaryPath
      primaryPath = undefined
      let request = path
      let requestShape = shape
      if (/^https?:/i.test(path)) {
        const url = new URL(path)
        const version = url.pathname.split("/")[1] as GraphVersion
        if (url.origin !== "https://graph.microsoft.com" || url.username || url.password || url.hash || ![graphVersion(type), ...(type.additionalReadVersions ?? [])].includes(version)) throw new Error("Invalid Graph read address")
        request = url.pathname.slice(version.length + 2) + url.search
        if (version !== graphVersion(type)) requestShape = { ...shape, version }
      }
      const response = requestShape ? await graph("GET", request, undefined, requestShape) : await graph("GET", request)
      // Only the primary detail request can prove deletion. A missing child or
      // continuation leaves the live state unknown, even when Graph says ResourceNotFound.
      if (primary && (response.status === 404 || (response.status === 400 && /ResourceNotFound/i.test(JSON.stringify(response.body))))) throw new Gone()
      if (response.status !== 200) throw new Error(errorMessage(response.body, response.status))
      return response.body
    },
    list: async (start) => {
      const items: Item[] = []
      let next: string | undefined = start
      const seen = new Set<string>()
      while (next) {
        if (seen.size >= MAX_LIST_PAGES) throw new Error(`Microsoft Graph listing did not finish after ${MAX_LIST_PAGES} pages`)
        const request = graphContinuation(new URL(start, root).href, new URL(next, root).href, seen, start === listPath(type) ? type.filter : undefined)
        const page = await reader.get(request)
        if (!Array.isArray(page?.value) || page.value.some(item => !item || typeof item !== "object" || Array.isArray(item))) throw new Error("Microsoft Graph returned an invalid collection")
        items.push(...(page.value as Item[]))
        const link = page["@odata.nextLink"]
        if (link !== undefined && (typeof link !== "string" || !link.trim())) throw new Error("Microsoft Graph returned an invalid continuation link")
        next = link
      }
      return items
    },
  }
  return reader
}

export { NotRestorableError }

export function approvalFingerprint(value: Item, assignments = true): string {
  const snapshot = comparableSnapshot(withoutTokenSync(value)) as Item
  if (!assignments) delete snapshot.assignments
  return createHash("sha256").update(stableJson(snapshot)).digest("hex")
}

function stableJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key]!)}`).join(",")}}`
  return JSON.stringify(value)
}
