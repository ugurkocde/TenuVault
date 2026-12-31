import { oauthSignInCode, signInLogCode } from "../../shared/sign-in-errors"
import { FAILED_ITEM_BACKUP_PREFIX, isBackupName, isFailedItemBackup, parseBackupName } from "../../shared/intune/backup-names"
import { ownedRemnant, REMNANT_RECOVERY_DAYS, completeHalf, copyableHalf, matchingCompanions } from "../../shared/backup-companion"
import { backupContainer, isLargeBackup, LARGE_BACKUP_CONTAINER, untrustedTimeFolder, untrustedTimeMarker } from "../../shared/backup-storage"
import { captureLarge } from "./large"
import { expandedEntraScope } from "../../shared/intune/entra-scope"
import { MANAGED_DEVICES_PATH, attachIntuneKeys, collectIntuneDeviceKeys } from "./device-keys"
import { LARGE_JOB_MS, LARGE_TYPE_MS, LARGE_TYPE_REQUESTS, largeIndexes, type LargeIndexes } from "../../shared/large-backup"
import { isGuid, isSafeArchivePath, normalizeGuid } from "../../shared/security"
import { backupTypeUse } from "../../shared/services/backup-use"
import { maskBackupAccountIdentifiers } from "../../shared/backup-log"
import { auditUserFromToken } from "../api/audit-sink"
import type { AuditUser } from "~/lib/audit/types"
export { assertStorageAccountName } from "../../shared/storage-account"
export { ProtectedBlobError, isImmutabilityRefusal } from "./request"
import { createHash, randomUUID } from "node:crypto"
import { COPY_HOLD, COPY_READY, BACKUP_ASSIGNED_GROUPS_FILE, BACKUP_FORMAT_VERSION, BACKUP_CANCELLED_MESSAGE, BACKUP_CONTAINER, BACKUP_OWNER_FILE, BACKUP_RUN_RECORD_FILE, MAX_BACKUP_ARCHIVE_BYTES } from "../../shared/constants"
import { datedInFuture, retentionBackupTime, type RetentionPolicy } from "../../shared/backup-retention"
import { resolveBackupOwnership, type OwnershipFile } from "../../shared/backup-ownership"
import { archiveIntuneAudit, auditArchiveFailure } from "./audit-archive"
import { AUDIT_ARCHIVE_FILE, AUDIT_ARCHIVE_WARNING, auditArchivePartialMessage, type AuditArchiveEntry } from "../../shared/intune/audit-archive"
import { BlobLeaseError, BlobWriter, type BlobProtection, type ContainerProtection, ReplacementChangedError, wasDeleteConfirmedUnchanged, type ExpectedReplacement } from "./blob-writer"
import { createRetentionLeaseManager, hardLinksUnsupportedWarning, LEASE_DURATION_MS, LEASE_DURATION_SECONDS, leaseFailureKey, PERMANENT_LEASE_FAILURE_RUNS, permanentLeaseFailureWarning } from "./retention-lease"
import { RetentionBudget, RetentionBudgetError, RETENTION_LIMITS, type RetentionLimits } from "./retention-budget"
import { readRetentionProgress, retentionIdentity, type DeletionJournalEntry, type FreshVerificationProgress, type RetentionProgressStore } from "./retention-progress"
import { selectTierCopies, type TierCopies } from "./retention-tiers"
import { RetentionManifestMismatch, verifyHalf, type VerifiedHalf } from "./retention-verification"
import { stagingHold, writeStagingRecord } from "./copy-staging"
import { GraphSession, type GraphItem, type ReadControl } from "./graph-session"
import { ReadBudgetError, typeReadBudget, withReadBudget } from "./read-budget"
import { GRAPH, REQUEST_TIMEOUT_MS, BlobClaimError, DeleteConditionError, ImmutableBlobError, GraphError, GraphUnansweredError, InventoryDamagedError, ProtectedBlobError, RequestTimeoutError, RetryableStorageError, StorageError, StorageResponseError, LargeStorageError, TokenError, isUnreachable, providerErrorCode, providerStatus, requestFailure, withAbort, withRequestTimeout } from "./request"
import { RetryDelayError, sleep } from "../graph-retry"
import { isLocalAccount } from "../storage/blob-emulator"
import { releaseLocalRetentionGuard } from "../storage/local-blob-store"
import { FetchApplicationError } from "../api/network-error"
import { INTUNE_TYPES, itemName, typeForFolder, type GraphVersion, type IntuneType, type Item } from "../../shared/intune/registry"
import { GraphResponseValidationError } from "../../shared/graph-response-validation"
import { credentialExpiry, type ExpiringCredential } from "../../shared/intune/expiring"
import { readEntries, ExpansionRecoveryError, ScopeDiscoveryError, OrganizationResolutionError, organizationReader, graphVersion, detailPath, listPath, listSnapshot, readObject, withMaskedSecrets, type GraphReader } from "../../shared/intune/read"
import { comparableSnapshot, roleAssignmentSnapshot, withoutTokenSync } from "../../shared/intune/compare"
import type { BackupItems } from "../../shared/intune/backup-changes"
import { EVERYTHING, includedTypes, normalizeScope, restorableFolders, type BackupScope } from "../../shared/intune/scope"
import { backupNeed, canBackUp, DEFAULT_SELECTION, describeRequirement, disabledFolders, MODULES, OMA_SECRET_RESTORE_SCOPE, moduleForFolder, SERVICES_PAGE, signedInOnly, type Requirement, type ServiceSelection, type SignInMode } from "../../shared/services/modules"
import { extractAssignmentGroupIds, hasCompleteMembership, isDynamicGroup, parseAssignedGroupsFile, memberTypeFromOData, parseAssignedGroupSnapshot, type AssignedGroupMember, type AssignedGroupsFile } from "../../shared/intune/assigned-groups"
import { hasGroupReadPermission } from "../../shared/group-access"
import { grantedPermissions } from "../../shared/services/token"
import { MAX_ITEM_ERRORS, type BackupNotice, type BackupResults, type BackupTypeResult } from "../../shared/backup-results"
import { classifyAnswer, coverageOf, recordedCoverage, manifestOutcomes, nothingRead, nothingReadReason, signInRefused, skipReason, type Coverage, type RunOutcomes, type SkipCause, type TypeOutcome } from "../../shared/backup-outcomes"

/** The deletions of one pass. The first check runs before every backup, the second before every attempt to start deleting one. */
type PendingCleanup = (beforeDelete: () => void, checkRule: () => void) => Promise<number>

/** Longest wait for the length of a container policy, with sign-in and the search for a moved account. */
const POLICY_LOOKUP_TIMEOUT_MS = 60_000

/** Not retried: the whole cleanup ends and starts again with the new settings on the next run. */
class RetentionSettingsError extends FetchApplicationError {
  constructor() { super(new Error("The retention settings changed during cleanup")) }
}

/** Not retried: the copies that take the place of a backup were checked before the first attempt, and may be gone after the wait. */
class DeleteDeferredError extends FetchApplicationError {
  constructor() { super(new Error("Storage did not confirm the first deletion")) }
}

class RetentionClockError extends Error {
  constructor(message: string, readonly untrustedSource = false) {
    super(message)
  }
}

type TimeRejectReason = "non-2xx" | "redirect" | "cross-origin" | "age" | "date"

const HOUR_MS = 3600_000
const ORIGIN_SKEW_MS = 5 * 60_000
const NO_TRUSTED_TIME = "TenuVault could not verify the time with Microsoft. Old backups were kept."
const ORIGIN_TIME_MISMATCH = "Microsoft Graph and Azure Storage reported different times. Old backups were kept."
const DAY_MS = 86400_000

function sameIdentities(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [name, etag] of a) {
    if (b.get(name) !== etag) return false
  }
  return true
}

/**
 * Runs Intune backups from the desktop app as the signed-in admin.
 *
 * Output matches the TenuVault Azure Automation runbook (folder layout and metadata.json), so the
 * shared restore, drift detection, download and history features work the same for
 * backups made by the app and by the Azure Automation runbook. The destination is the
 * tenant's storage account: either the customer's Azure storage account or the
 * encrypted store on this device (served through the fetch bridge).
 */

export type BackupStatus = "Queued" | "Running" | "Completed" | "Failed" | "Cancelled"

export interface BackupJob {
  id: string
  tenantId: string
  storageAccountName: string
  status: BackupStatus
  progress: number
  progressMessage: string
  throttleRetryAt?: number
  canRetryFailed?: boolean
  retryOf?: string
  startTime: string
  endTime?: string
  exception?: string
  backupFolder?: string
  /** Policies and types that could not be read; above zero the backup on disk is partial. */
  failures?: number
  /** Policies saved by a run that reached its manifest. */
  totalPolicies?: number
  /** Registry folders whose list could not be read, for notifications. */
  failedTypes?: string[]
  /** Whose tokens the run reads and writes with: the signed-in admin's, or the tenant's Backup Reader. */
  authMode?: BackupAuthMode
  /** Failed because the Backup Reader could not be used; retrying or signing in cannot fix that. */
  credentialError?: true
  /** Set when the job failed because Microsoft or the storage account could not be reached, including timeouts. */
  unreachable?: boolean
  accessRefused?: boolean
  repeatedRefusal?: boolean
  /** A manifest PUT was dispatched, but the final response did not confirm it. */
  commitUnconfirmed?: boolean
  log: string[]
  /** Per type results and notices for progress views, filled as the run goes; absent until the run starts. */
  results?: BackupResults
  /** Whether every selected type was read. Set with the outcomes; the job's status does not follow it. */
  coverage?: Coverage
  /** The only gaps in this successful run were pre-declared Backup Reader permission exclusions. */
  readerExclusionsOnly?: true
  /** How every selected type ended, once the run has ended after choosing what to read. */
  outcomes?: RunOutcomes
  /** Apple credentials this run saved, with their expiry dates, for expiry alerts. Names and dates only. */
  expiringCredentials?: ExpiringCredential[]
}

export type BackupTrigger = "manual" | "scheduled" | "tray"

/**
 * - delegated: the signed-in admin's tokens, so MFA and Conditional Access apply.
 * - app-only: the tenant's read-only Backup Reader, for scheduled backups, and for every backup with app sign-in on.
 */
export type BackupAuthMode = "delegated" | "app-only"

/** The tokens one backup run uses for Microsoft Graph and Azure Storage, chosen once when it starts. */
export interface RunTokens {
  mode: BackupAuthMode
  registrationId?: string
  /** The Backup Reader certificate a run captured, so a renewed reader is never credited with it. */
  readerCertificate?: string
  auditUser?: AuditUser
  /** `fresh`: a token Microsoft issues now instead of a cached one, which proves that the sign-in still works. */
  graph: (options?: { fresh?: boolean }) => Promise<string>
  storage: () => Promise<string>
  /**
   * Type folders these tokens have no permission for by design; the run leaves them out and records
   * why. Asked once when the run starts: a Backup Reader answers from the roles in its token.
   */
  excludedTypes?: () => Promise<string[]>
}

export interface BackupRequest {
  scheduleNeedsPro?: boolean
  tenantId: string
  clientId: string
  storageAccountName: string
  /** What to back up; everything when left out. */
  scope?: BackupScope
  trigger?: BackupTrigger
  /** A scheduled backup's slot, as an ISO timestamp. Retries of one slot share it. */
  slot?: string
}

type FailedItems = Map<string, Map<string, string>>
type RetryTarget = Pick<BackupRequest, "tenantId" | "clientId" | "storageAccountName">

interface FailedItemRetry {
  target: RetryTarget
  items: FailedItems
}

interface BackupRetry extends FailedItemRetry {
  source: BackupJob
}

export interface CopyIntent {
  sharedHold?: boolean
  tenantId: string
  jobId: string
  backupId: string
  storageAccountName: string
  auth: BackupAuthMode
  manifest: string
  companion?: string
}

type CopyDecision = boolean | "role-denied"

export interface BackupEngineDeps {
  authorizeRun?: (tenant: string, selection: ServiceSelection) => Promise<void | ServiceSelection>
  governedRetention?: (tenant: string, account: string) => Promise<number | undefined>
  /** The main-process fetch (bridged, so local storage accounts are served from disk). */
  fetch: typeof fetch
  /** `fresh`: a token Microsoft issues now instead of a cached one. */
  getToken: (tenantId: string, clientId: string, scope: string, fresh?: boolean) => Promise<string>
  /**
   * The tenant's Backup Reader tokens, or null when it has none. Asked for scheduled backups, and
   * for manual and tray backups of a tenant whose app sign-in is on (`readsAsApp`). Without app
   * sign-in those always use the admin's own sign-in.
   */
  unattendedTokens?: (request: BackupRequest) => RunTokens | null
  /** Whether this backup reads with the app although nobody scheduled it. */
  readsAsApp?: (tenantId: string) => boolean
  /**
   * The services and opt-in areas turned on for the tenant (see shared/services/modules). Types of a
   * service or area that is off are never backed up, whatever the scope says. When left out, the
   * services that are on by default.
   */
  services?: (tenantId: string) => ServiceSelection
  /** Backups older than this many days are deleted after each backup, except monthly and yearly copies; 0 keeps everything. */
  retentionDays?: (tenantId: string) => number
  /** The monthly and yearly copies to keep beyond the daily window. */
  retentionTiers?: (tenantId: string) => RetentionPolicy
  retentionLimits?: RetentionLimits
  retentionProgress?: RetentionProgressStore
  recoveryKeyFingerprint?: () => string
  /** Whether each backup also saves the tenant's Intune audit events. */
  archiveIntuneAudit?: (tenantId: string) => boolean
  now?: () => Date
  /** Items read at the same time. Graph throttling (429) pauses every reader. */
  concurrency?: number
  /**
   * Called once when a request got a job of its own, as it is queued with the tokens it captured. A
   * request that joined a running job, or was refused because of one, started nothing and is not announced.
   */
  onQueued?: (job: BackupJob, request: BackupRequest) => void
  /** Record an encrypted intent before the final commit, without waiting for any transfer. */
  prepareCopy?: (intent: CopyIntent) => void
  copyConfigured?: (job: BackupJob) => CopyDecision | Promise<CopyDecision>
  holdRetention?: (tenant: string, jobId: string) => boolean | "follower" | "unconfirmed"
  /** A desktop that loses cleanup ownership must stop even a partially deleted folder. */
  retentionRevoked?: (jobId: string) => boolean
  sharedRetention?: (tenant: string, account: string, days: number) => Promise<number>
  /** The days a time policy on a whole Azure container protects a file after its creation, or undefined when unknown. */
  containerPolicyDays?: (tenant: string, account: string, container: string, signal: AbortSignal) => Promise<number | undefined>
  /** Called once before the job reads Graph or starts writing its assigned folder. */
  onStarted?: (job: BackupJob, request: BackupRequest, tokens: RunTokens) => void
  /** Called once when a job has ended, with the request that started it. */
  onFinished?: (job: BackupJob, request: BackupRequest, tokens?: RunTokens) => void
  /**
   * Called once for a run that got as far as choosing what to read, before onFinished, with how each
   * selected type ended. The same outcomes are in the backup's manifest when the run wrote one.
   */
  onOutcomes?: (outcomes: RunOutcomes, request: BackupRequest) => void
  /** Whether the tenant enrolled through the onboarding wizard. */
  wizardConnection?: (tenantId: string) => boolean
  /** Permission claims or explicit response scopes for the Graph token. */
  graphGrant?: (token: string) => ReturnType<typeof grantedPermissions>
  /** Permission names of a Graph token the run used, for health only; never changes its outcomes. */
  onToken?: (runId: string, granted: ReturnType<typeof grantedPermissions>) => void
}

/** A Graph path in the primary version or an explicitly declared sub-resource version. Paging is validated by GraphSession.list. */
function graphUrl(version: GraphVersion, path: string, additional: readonly GraphVersion[] = []): string {
  if (!URL.canParse(path)) return `${GRAPH}/${version}/${path}`
  const link = new URL(path)
  if (link.origin !== GRAPH || ![version, ...additional].some(allowed => link.pathname.startsWith(`/${allowed}/`))) throw new GraphResponseValidationError("Invalid Graph continuation link")
  return path
}

/** Types covered by the original DeviceManagementConfiguration permission. */
const ORIGINAL_FOLDERS = new Set(["DeviceConfigurations", "CompliancePolicies", "ConfigurationPolicies", "GroupPolicyConfigurations"])

const MAX_JOBS = 25

/** A successful completion marker must fit the same byte budget as every manifest reader. */
export function serializeManifest(metadata: Record<string, unknown>, limit = MAX_BACKUP_ARCHIVE_BYTES): string {
  const pretty = JSON.stringify(metadata, null, 2)
  if (Buffer.byteLength(pretty) <= limit) return pretty
  const compact = JSON.stringify(metadata)
  if (Buffer.byteLength(compact) > limit) throw new Error("Backup metadata exceeds the 32 MiB read limit. Choose a smaller backup scope.")
  return compact
}
const CONCURRENCY = 8
export const JOB_DEADLINE_MS = 30 * 60_000
export const MANIFEST_COMMIT_GRACE_MS = 2 * 60_000
/** How long a run that stopped early may spend recording its folder as a failed backup. */
export const FAILED_MANIFEST_GRACE_MS = 30_000

/** Another writer already claimed this backup folder, so this backup wrote nothing. */
export class BackupFolderTakenError extends StorageError {
  constructor(readonly folder: string) {
    super(`Backup folder ${folder} is already in use by another backup for this tenant and storage. Nothing from this backup was written. Wait for the other backup to finish, then try again.`)
    this.name = "BackupFolderTakenError"
  }
}
class BackupCancelledError extends Error {}

/**
 * Set by a run once it owns its backup folder: the manifest it would record if it stopped now.
 * `committing` is set when the real manifest write starts, after which nothing else may write one.
 */
interface StoppedRun {
  manifest?: (status: "Failed" | "Cancelled", error: string, outcomes: RunOutcomes) => Record<string, unknown>
  committing: boolean
  committed?: boolean
  /** The service whose failures stopped the run, if one did. */
  stoppedBy?: () => NetworkService | null
  /** Set once the run has chosen what to read: how each selected type ended if the run stopped now. */
  outcomes?: (status: "Failed" | "Cancelled") => RunOutcomes
}

/**
 * What a run saved, whether the network answered any of its requests, and how many recorded
 * failures had a cause that was neither the network nor an HTTP response (for example a sign-in
 * Microsoft refused, or a local storage error). A run is unreachable only when it saved nothing,
 * got no HTTP response and failed only because Microsoft or the storage could not be reached.
 */
interface RunOutcome {
  saved: number
  answered: boolean
  otherFailures: number
}

/** Records a failure that is not a connection failure when it is caught, before an abort can replace it. */
function recordFailure(outcome: RunOutcome, error: unknown): void {
  if (!isUnreachable(error)) outcome.otherFailures++
}

/**
 * The job's fetch, recording what each Graph or Azure Storage request ended with as soon as it
 * ends, before status handling, retries, the circuit or a timeout can replace it with another
 * error: any HTTP response, or a failure other than a connection failure. Responses for a local
 * storage account (`localHost`) come from this device, not the network. A request that ends
 * because the job aborted it says nothing new: the abort reason is classified where it is raised.
 */
function answeredFetch(
  fetchImpl: typeof fetch,
  outcome: RunOutcome,
  localHost: string | null,
  timeOrigins: ReadonlySet<string>,
  onOriginCall: (origin: string) => void,
  observeTime: (origin: string, time: number, tick: number) => void,
  onTimeRejected: (origin: string, reason: TimeRejectReason) => void,
): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    const timeSource = timeOrigins.has(url.origin)
    if (timeSource) onOriginCall(url.origin)
    let response: Response
    try {
      response = await fetchImpl(input, timeSource ? { ...init, cache: "no-store" } : init)
    } catch (error) {
      if (!init?.signal?.aborted) recordFailure(outcome, error)
      throw error
    }
    // A network error response (status 0) is not an answer.
    if (response.type !== "error" && response.status !== 0 && url.hostname !== localHost) outcome.answered = true
    if (timeSource) {
      if (!response.ok) {
        onTimeRejected(url.origin, "non-2xx")
      } else if (response.redirected) {
        onTimeRejected(url.origin, "redirect")
      } else if (response.url && new URL(response.url).origin !== url.origin) {
        onTimeRejected(url.origin, "cross-origin")
      } else if (Number(response.headers.get("age") ?? 0) !== 0) {
        onTimeRejected(url.origin, "age")
      } else {
        const date = response.headers.get("date")
        const time = Date.parse(date ?? "")
        if (Number.isFinite(time) && new Date(time).toUTCString() === date) observeTime(url.origin, time, performance.now())
        else onTimeRejected(url.origin, "date")
      }
    }
    return response
  }
}

function checkRetentionClock(wall: number, trusted: number): void {
  const difference = Math.abs(wall - trusted)
  if (difference > HOUR_MS) {
    throw new RetentionClockError(`Your computer's clock differs from Microsoft's time by about ${(difference / HOUR_MS).toFixed(1)} hours. Old backups are kept until it is corrected.`)
  }
}

type NetworkService = "Microsoft Graph" | "backup storage"

/** Repeated 401 or 403 responses mean the role behind them is gone, so the job stops instead of grinding the whole work list. */
export const CONSECUTIVE_AUTH_FAILURE_LIMIT = 5

/** One service outage must stop the job before readers drain every policy or type. */
export class NetworkCircuit {
  private readonly controller = new AbortController()
  private readonly combined: AbortSignal
  private readonly consecutiveFailures: Record<NetworkService, number> = { "Microsoft Graph": 0, "backup storage": 0 }
  /** By scope: the storage, and each service read from Microsoft Graph, so one service's answers never count for another. */
  private readonly consecutiveAuthFailures = new Map<string, { status: number; count: number }>()
  /** The service whose failures opened the circuit. */
  stoppedBy: NetworkService | null = null

  /** `threshold`: the consecutive requests without an answer that stop the job. */
  constructor(readonly threshold: number, signal?: AbortSignal, private readonly deadline?: number) {
    this.combined = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal
  }

  get signal(): AbortSignal {
    if (this.deadline !== undefined && Date.now() >= this.deadline) this.controller.abort(jobDeadlineError())
    return this.combined
  }

  /** `scope` names whose auth failures the success ends: the network service itself, or one service read from it. */
  succeeded(service: NetworkService, scope: string = service): void {
    this.signal.throwIfAborted()
    this.consecutiveFailures[service] = 0
    this.consecutiveAuthFailures.delete(scope)
  }

  /** `cause` is the failure that trips the circuit, kept so the job can tell an unreachable service apart. */
  failed(service: NetworkService, cause?: unknown): void {
    this.signal.throwIfAborted()
    if (++this.consecutiveFailures[service] < this.threshold) return
    this.stoppedBy = service
    this.controller.abort(new Error(`Backup stopped: ${service} did not respond for ${this.consecutiveFailures[service]} consecutive requests. Earlier policies in this run were saved; the backup is incomplete.`, { cause }))
    this.signal.throwIfAborted()
  }

  /** Counts consecutive responses with the same 401 or 403 status within a scope; a success or a different status starts over. */
  authFailed(service: NetworkService, status: number, message: string, scope: string = service): void {
    this.signal.throwIfAborted()
    if (status !== 401 && status !== 403) return
    const previous = this.consecutiveAuthFailures.get(scope)
    const count = previous?.status === status ? previous.count + 1 : 1
    this.consecutiveAuthFailures.set(scope, { status, count })
    if (count < CONSECUTIVE_AUTH_FAILURE_LIMIT) return
    this.stoppedBy = service
    this.controller.abort(new Error(message))
    this.signal.throwIfAborted()
  }
}

async function tokenOrStop<T>(get: () => Promise<T>, outcome?: RunOutcome): Promise<T> {
  try {
    return await get()
  } catch (error) {
    if (outcome) recordFailure(outcome, error)
    // Token acquisition errors can reach the job, manifest and history through several paths.
    // Keep the original cause for classification and use only fixed text for a raw silent refusal.
    const message = error instanceof Error ? error.message : String(error)
    const oauth = error instanceof Error && "errorCode" in error &&
      error.name !== "ServerError" && error.name !== "SignInRequiredError" ? oauthSignInCode(error.errorCode) : undefined
    const reason = oauth === "interaction_required" || oauth === "login_required" || oauth === "invalid_grant"
      ? `Microsoft sign-in (${signInLogCode(message) ?? oauth}). Sign in again to this tenant.`
      : maskBackupAccountIdentifiers(message)
    throw new TokenError(reason, { cause: error })
  }
}

export class BackupEngine {
  private readonly retentionProgress = new Map<string, string>()
  /** The latest policy end of kept backups, over both halves of a mixed run. */
  private readonly latestPolicyEnd = new WeakMap<BackupJob, number>()
  /** Storage accounts that answered a listing with immutability options, so refusing them later means nothing. */
  private readonly reportsProtection = new Set<string>()
  private readonly jobs = new Map<string, BackupJob>()
  private readonly failedItemRetries = new WeakMap<BackupJob, FailedItemRetry>()
  private readonly running = new Map<string, { job: BackupJob; key: string; mode: BackupAuthMode }>()
  private readonly executions = new Map<string, { controller: AbortController; done: Promise<BackupJob> }>()
  /** Existing capture runs FIFO, one tenant at a time. Streaming runs yield this turn before their large phase. */
  private queueTail: Promise<void> = Promise.resolve()
  /** Jobs started but not finished yet, the running one plus every queued one. */
  private pending = 0

  constructor(private readonly deps: BackupEngineDeps) {}

  /** Whether the selected scope includes an enabled streaming type. */
  hasLargeTypes(tenantId: string, scope: BackupScope = EVERYTHING): boolean {
    const off = new Set(disabledFolders(this.deps.services?.(tenantId) ?? DEFAULT_SELECTION))
    return includedTypes(normalizeScope(scope)).some(type => type.volume === "large" && !off.has(type.folder))
  }

  get(jobId: string): BackupJob | undefined {
    return this.jobs.get(jobId)
  }

  /** The run ids of the tenant's unfinished jobs, whatever started them. */
  liveRuns(tenantId: string): string[] {
    const active = this.running.get(tenantId.toLowerCase())
    return active ? [active.job.id] : []
  }

  /** Includes jobs still writing a terminal manifest after releasing the tenant's running slot. */
  isRunActive(tenantId: string, storageAccountName: string, id: string): boolean {
    const job = this.jobs.get(id)
    return this.executions.has(id) && job?.tenantId.toLowerCase() === tenantId.toLowerCase()
      && job.storageAccountName.toLowerCase() === storageAccountName.toLowerCase()
  }

  /** Whether a backup to storage on this device is queued, running or still writing its manifest. */
  hasLocalWork(): boolean {
    return [...this.executions.keys()].some((id) => isLocalAccount(this.jobs.get(id)?.storageAccountName))
  }

  /** Waits for the same bounded execution used by manual and scheduled jobs. */
  waitForJob(job: BackupJob): Promise<BackupJob> {
    return this.executions.get(job.id)?.done ?? Promise.resolve(job)
  }

  cancel(jobId: string): BackupJob | undefined {
    const job = this.jobs.get(jobId)
    if (job?.status === "Running" || job?.status === "Queued") this.executions.get(jobId)?.controller.abort(new BackupCancelledError(`${BACKUP_CANCELLED_MESSAGE} This run is never offered as a complete backup.`))
    return job
  }

  /** The source job supplies every ID, the connection and the backup destination. */
  retryFailed(source: BackupJob): BackupJob | undefined {
    const retry = this.failedItemRetries.get(source)
    if (this.get(source.id) !== source || !retry || !source.canRetryFailed || this.running.has(source.tenantId.toLowerCase())) return
    const scope = { excluded: INTUNE_TYPES.filter(type => !retry.items.has(type.folder)).map(type => type.folder) }
    source.canRetryFailed = false
    this.failedItemRetries.delete(source)
    return this.startRun({ ...retry.target, scope, trigger: "manual" }, { ...retry, source })
  }

  /**
   * Starts a backup in the background. One backup per tenant runs at a time. A request joins the
   * running backup only when tenant, storage account and scope match, and never a Backup Reader run
   * with the admin's sign-in: a manual backup is never served by the Backup Reader. A scheduled
   * request may join a run with the admin's sign-in, which reads at least as much. Any other request
   * gets a failed job of its own, so a scheduled full backup can never ride on a narrower manual one.
   */
  start(request: BackupRequest): BackupJob {
    return this.startRun(request)
  }

  private startRun(request: BackupRequest, retry?: BackupRetry): BackupJob {
    const tenantKey = request.tenantId.toLowerCase()
    const tokens = this.runTokens(request)
    const key = `${request.storageAccountName.toLowerCase()}\n${normalizeScope(request.scope ?? EVERYTHING).excluded.join(",")}${retry ? `\n${retry.source.id}` : ""}`
    const active = this.running.get(tenantKey)
    if (active) {
      const joinable = active.mode === "delegated" || tokens.mode === "app-only"
      if (active.key === key && joinable) return active.job
      const conflict: BackupJob = {
        id: `desktop-${randomUUID()}`,
        tenantId: request.tenantId,
        storageAccountName: request.storageAccountName,
        status: "Failed",
        progress: 100,
        progressMessage: "Backup failed",
        startTime: this.now().toISOString(),
        endTime: this.now().toISOString(),
        exception: active.key === key
          ? "A backup with the Backup Reader is running for this tenant. Wait for it to finish, then try again."
          : "A different backup is already running for this tenant. Wait for it to finish, then try again.",
        log: [],
      }
      this.write(conflict, `Backup failed: ${conflict.exception}`)
      this.jobs.set(conflict.id, conflict)
      this.prune()
      this.finished(conflict, request)
      return conflict
    }

    const controller = new AbortController()
    const queued = this.pending > 0
    this.pending++
    const job: BackupJob = {
      id: `desktop-${randomUUID()}`,
      tenantId: request.tenantId,
      storageAccountName: request.storageAccountName,
      status: queued ? "Queued" : "Running",
      progress: queued ? 0 : 5,
      progressMessage: queued ? "Waiting for another backup to finish..." : retry ? "Retrying failed items..." : "Starting backup...",
      startTime: this.now().toISOString(),
      authMode: tokens.mode,
      ...(retry && { retryOf: retry.source.id }),
      log: [],
    }
    const failedItems: FailedItems = retry
      ? new Map([...retry.items].map(([folder, items]) => [folder, new Map(items)]))
      : new Map()
    this.jobs.set(job.id, job)
    this.running.set(tenantKey, { job, key, mode: tokens.mode })
    this.prune()
    if (queued) this.write(job, "Queued behind another tenant's backup; backups run one at a time.")
    // A failing listener must not keep the job from running.
    try {
      this.deps.onQueued?.(job, request)
    } catch (error) {
      console.warn("[backup] Could not announce the start of a backup:", error)
    }

    let releaseTurn: () => void = () => {}
    const turnDone = new Promise<void>(resolve => { releaseTurn = resolve })
    const outcome: RunOutcome = { saved: 0, answered: false, otherFailures: 0 }
    const stopped: StoppedRun = { committing: false }
    let timer: ReturnType<typeof setTimeout> | undefined
    let legacyTimer: ReturnType<typeof setTimeout> | undefined
    // The deadline and the start time count from when the run actually starts, not from when it was queued.
    const execute = async () => {
      if (controller.signal.aborted) throw controller.signal.reason
      job.status = "Running"
      job.progress = 5
      job.progressMessage = retry ? "Retrying failed items..." : "Starting backup..."
      // Backup folders use second precision. Allow a new claim even after a very fast source run.
      const wall = this.now()
      if (isFailedItemBackup(retry?.source.backupFolder) && retry?.source.backupFolder?.endsWith(folderTimestamp(wall))) {
        await sleep(1000 - wall.getUTCMilliseconds(), controller.signal)
      }
      job.startTime = this.now().toISOString()
      const selection = this.deps.services?.(request.tenantId) ?? DEFAULT_SELECTION
      const off = new Set(disabledFolders(selection))
      const large = includedTypes(normalizeScope(request.scope ?? EVERYTHING)).some(type => type.volume === "large" && !off.has(type.folder))
      const duration = large ? LARGE_JOB_MS : JOB_DEADLINE_MS
      const deadline = Date.now() + duration
      timer = setTimeout(() => controller.abort(jobDeadlineError(duration)), duration)
      timer.unref?.()
      // The existing phase keeps its original deadline even in a mixed backup.
      const ordinaryDeadline = deadline - duration + JOB_DEADLINE_MS
      if (large) { legacyTimer = setTimeout(() => controller.abort(jobDeadlineError()), JOB_DEADLINE_MS); legacyTimer.unref?.() }
      await this.run(job, request, selection, tokens, controller.signal, deadline, outcome, stopped, () => { if (legacyTimer) clearTimeout(legacyTimer); releaseTurn() }, failedItems, retry, ordinaryDeadline, () => { if (legacyTimer) clearTimeout(legacyTimer) })
    }
    // A queued backup cancelled before its turn settles at once instead of holding its tenant
    // until every backup ahead of it has finished. Its place in the chain still waits for those
    // backups (see queueTail below), so the next queued backup cannot jump ahead of them.
    const previous = this.queueTail
    const waitForTurn = () => new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(controller.signal.reason)
      if (controller.signal.aborted) return onAbort()
      controller.signal.addEventListener("abort", onAbort, { once: true })
      void previous.then(() => {
        controller.signal.removeEventListener("abort", onAbort)
        resolve()
      })
    })
    // An unqueued backup begins synchronously inside start(), as it did before the queue existed.
    const done = (queued ? waitForTurn().then(execute) : execute())
      .catch(async (error: unknown) => {
        job.status = error instanceof BackupCancelledError ? "Cancelled" : "Failed"
        job.exception = error instanceof Error ? error.message : String(error)
        // Classified before the failed manifest is written, which goes around the run's fetch and cannot change it.
        if (job.status === "Failed" && isUnreachable(error) && !outcome.saved && !outcome.answered && !outcome.otherFailures) job.unreachable = true
        if (job.status === "Failed" && tokens.mode === "app-only" && causedBy(error, "BackupReaderError")) job.credentialError = true
        job.progressMessage = job.status === "Cancelled" ? "Backup cancelled" : "Backup failed"
        this.write(job, `${job.progressMessage}: ${job.exception}`)
        if (job.unreachable && (this.deps.retentionDays?.(job.tenantId) ?? 0) > 0) this.write(job, NO_TRUSTED_TIME, "warning")
        // A run that committed its manifest before it failed keeps the outcomes that manifest records.
        if (stopped.outcomes && !job.outcomes) this.conclude(job, stopped.outcomes(job.status))
        const outcomes = job.outcomes
        // A storage that stopped answering or refused access would not take the manifest either.
        if (!stopped.manifest || !outcomes || stopped.committing || stopped.stoppedBy?.() === "backup storage") return
        // The run is over, so a backup started while the manifest is written gets its own job instead of joining this one.
        if (this.running.get(tenantKey)?.job === job) this.running.delete(tenantKey)
        await this.recordStopped(job, request, tokens, stopped.manifest(job.status, job.exception, outcomes))
      })
      .finally(() => {
        releaseTurn()
        if (legacyTimer) clearTimeout(legacyTimer)
        if (timer) clearTimeout(timer)
        controller.abort(new Error("Backup finished"))
        job.progress = 100
        job.throttleRetryAt = undefined
        job.endTime = this.now().toISOString()
        if (this.running.get(tenantKey)?.job === job) this.running.delete(tenantKey)
        this.executions.delete(job.id)
        this.pending--
        const outstanding = retry && !stopped.committed ? retry.items : failedItems
        if (job.status !== "Cancelled" && (tokens.mode === "delegated" || request.trigger !== "scheduled") && outstanding.size > 0) {
          const { tenantId, clientId, storageAccountName } = request
          this.failedItemRetries.set(job, { target: { tenantId, clientId, storageAccountName }, items: outstanding })
          job.canRetryFailed = true
        }
        this.finished(job, request, tokens)
      })
      .then(() => job)
    // Existing runs release their turn only when fully settled. Streaming runs release before
    // their large phase; each page then waits for the tenants that have queued a turn.
    this.queueTail = Promise.all([previous, turnDone]).then(() => undefined)
    this.executions.set(job.id, { controller, done })
    return job
  }

  /** Backup Reader tokens for a scheduled backup of a tenant that has one, or with app sign-in for any backup; otherwise the admin's. */
  private runTokens(request: BackupRequest): RunTokens {
    const unattended = request.trigger === "scheduled" || this.deps.readsAsApp?.(request.tenantId) ? this.deps.unattendedTokens?.(request) : null
    if (unattended) return unattended
    return {
      mode: "delegated",
      graph: (options) => (options?.fresh ? this.deps.getToken(request.tenantId, request.clientId, `${GRAPH}/.default`, true) : this.deps.getToken(request.tenantId, request.clientId, `${GRAPH}/.default`)),
      storage: () => this.deps.getToken(request.tenantId, request.clientId, "https://storage.azure.com/.default"),
    }
  }

  /** A failing listener must not change how the job ended. */
  private finished(job: BackupJob, request: BackupRequest, tokens?: RunTokens): void {
    try {
      if (job.outcomes && !job.retryOf) this.deps.onOutcomes?.(job.outcomes, request)
    } catch (error) {
      console.warn("[backup] Could not hand over the outcomes of a backup:", error)
    }
    try {
      this.deps.onFinished?.(job, request, tokens)
    } catch (error) {
      console.warn("[backup] Could not record the end of a backup:", error)
    }
  }

  /** Puts the run's outcomes and its coverage on the job, where progress views and the listeners read them. */
  private conclude(job: BackupJob, outcomes: RunOutcomes): void {
    job.outcomes = outcomes
    job.coverage = outcomes.coverage
    if (job.results) job.results.coverage = outcomes.coverage
  }

  private async run(job: BackupJob, request: BackupRequest, configured: ServiceSelection, tokens: RunTokens, signal: AbortSignal, deadline: number, outcome: RunOutcome, stopped: StoppedRun, releaseTurn: () => void, failedItems: FailedItems, retry?: BackupRetry, ordinaryDeadline = deadline, endOrdinary: () => void = () => {}): Promise<void> {
    const started = this.now()
    const startedTick = performance.now()
    const readVersion = (type: IntuneType) => graphVersion(type)
    const readGrant = (token: string): ReturnType<typeof grantedPermissions> =>
      this.deps.graphGrant ? this.deps.graphGrant(token) : grantedPermissions(token)
    const local = isLocalAccount(request.storageAccountName)
    const storageHost = `${request.storageAccountName.toLowerCase()}.blob.core.windows.net`
    const storageOrigin = `https://${storageHost}`
    const timeOrigins = new Set(local ? [GRAPH] : [GRAPH, storageOrigin])
    // Compare against time measured within this run, independent of the device wall clock.
    const calledOrigins = new Set<string>()
    const observations = new Map<string, { time: number; tick: number }>()
    const timeRejections = new Map<string, Set<TimeRejectReason>>()
    let latestObservation: { time: number; tick: number } | undefined
    const fetchImpl = answeredFetch(
      this.deps.fetch,
      outcome,
      local ? storageHost : null,
      timeOrigins,
      origin => { calledOrigins.add(origin) },
      (origin, time, tick) => {
        const observation = { time, tick }
        const previous = observations.get(origin)
        if (!previous || tick >= previous.tick) observations.set(origin, observation)
        if (!latestObservation || tick >= latestObservation.tick) latestObservation = observation
      },
      (origin, reason) => {
        let reasons = timeRejections.get(origin)
        if (!reasons) {
          reasons = new Set()
          timeRejections.set(origin, reasons)
        }
        reasons.add(reason)
      },
    )
    const formatTimeRejections = (missing: string[]): string => {
      const labels: Record<TimeRejectReason, string> = {
        age: "an Age header",
        redirect: "a redirect",
        "non-2xx": "non-2xx responses",
        "cross-origin": "a cross-origin response",
        date: "no valid Date header",
      }
      const details = missing.map(origin => {
        const label = origin === GRAPH ? "Microsoft Graph" : "Azure Storage"
        const reasons = [...(timeRejections.get(origin) ?? [])].map(reason => labels[reason])
        return reasons.length ? `${label} returned ${reasons.join(", ")}` : `${label} gave no usable response`
      })
      return `TenuVault could not verify the time with Microsoft (${details.join("; ")}). Old backups were kept.`
    }
    const trustedTimeAt = (tick: number = performance.now()): { ok: true; time: number } | { ok: false; reason: string; untrustedSource?: boolean } => {
      if (!local && calledOrigins.has(GRAPH) && calledOrigins.has(storageOrigin)) {
        const graphTime = observations.get(GRAPH)
        const storageTime = observations.get(storageOrigin)
        const missing: string[] = []
        if (!graphTime) missing.push(GRAPH)
        if (!storageTime) missing.push(storageOrigin)
        if (missing.length) return { ok: false, reason: formatTimeRejections(missing), untrustedSource: true }
        const graphNow = graphTime!.time + (tick - graphTime!.tick)
        const storageNow = storageTime!.time + (tick - storageTime!.tick)
        if (Math.abs(graphNow - storageNow) > ORIGIN_SKEW_MS) return { ok: false, reason: ORIGIN_TIME_MISMATCH }
        return { ok: true, time: latestObservation!.time + (tick - latestObservation!.tick) }
      }
      if (!latestObservation) {
        const missing = [...timeOrigins].filter(origin => calledOrigins.has(origin) && !observations.has(origin))
        return { ok: false, reason: missing.length ? formatTimeRejections(missing) : NO_TRUSTED_TIME, untrustedSource: true }
      }
      return { ok: true, time: latestObservation.time + (tick - latestObservation.tick) }
    }
    const streaming = this.hasLargeTypes(request.tenantId, request.scope ?? EVERYTHING)
    let backupFolder = `${retry ? FAILED_ITEM_BACKUP_PREFIX : "backup-"}${folderTimestamp(started)}`
    job.backupFolder = backupFolder
    try {
      this.deps.onStarted?.(job, request, tokens)
    } catch {
      console.warn("[audit] Backup audit checkpoint could not be saved")
      this.write(job, "The audit checkpoint could not be saved. Terminal audit recording will still be attempted.", "warning")
    }
    this.write(job, `Backing up tenant ${request.tenantId} to ${local ? "this device (encrypted)" : `storage account ${request.storageAccountName}`}.`)
    if (!streaming) this.write(job, `Backup folder: ${backupFolder}`)
    if (tokens.mode === "app-only") this.write(job, "Reading as the tenant's Backup Reader (app-only, read-only).")

    let authorized: ServiceSelection | void = undefined
    const authorizeRun = this.deps.authorizeRun
    if (authorizeRun) {
      try { authorized = await withAbort(() => authorizeRun(request.tenantId, configured), signal) }
      catch (error) {
        signal.throwIfAborted()
        job.accessRefused = true
        throw error
      }
      signal.throwIfAborted()
    }
    const observeToken = (granted: ReturnType<typeof grantedPermissions>) => {
      try {
        this.deps.onToken?.(job.id, granted)
      } catch (error) {
        console.warn("[backup] Could not hand over token permissions:", error)
      }
    }
    let lastToken: string | undefined
    const graphToken = async (options?: { fresh: true }) => {
      const token = await tokenOrStop(() => (options ? tokens.graph(options) : tokens.graph()), outcome)
      tokens.auditUser ??= auditUserFromToken(token, request.tenantId)
      if (token !== lastToken) {
        lastToken = token
        observeToken(readGrant(token))
      }
      return token
    }
    const storageToken = local ? async () => "" : () => tokenOrStop(tokens.storage, outcome)

    const concurrency = this.deps.concurrency ?? CONCURRENCY
    const network = new NetworkCircuit(3 * concurrency, signal, deadline)
    const storage = new BlobWriter(fetchImpl, request.storageAccountName, storageToken, network)
    // The Backup Reader cannot create containers; New-TenuVaultStorage.ps1 creates the backup container for it.
    if (local || tokens.mode === "delegated") await storage.ensureContainer()

    const scope = normalizeScope(request.scope ?? EVERYTHING)
    // The answer needs the reader's token, so a reader Microsoft refuses stops the run here as it would at the first read.
    const readerExcluded = new Set(tokens.excludedTypes ? await tokenOrStop(tokens.excludedTypes, outcome) : [])
    const selection = authorized ?? this.deps.services?.(request.tenantId) ?? DEFAULT_SELECTION
    const moduleOff = new Set(disabledFolders(selection))
    if (retry && [...retry.items.keys()].some(folder => moduleOff.has(folder))) {
      throw new Error("Turn on the services for these items in Settings before retrying.")
    }
    const selectedTypes = includedTypes(scope).filter((type) => !moduleOff.has(type.folder))
    const notReadable = selectedTypes.filter((type) => readerExcluded.has(type.folder)).map((type) => type.folder)
    // Wizard connections can enroll with partial consent for Intune.
    const wizardDelegated = tokens.mode === "delegated" && this.deps.wizardConnection?.(request.tenantId)
    const checkIntune = (folder: string) => wizardDelegated && moduleForFolder(folder)?.module.id === "intune"
    const permissionChecked = (folder: string) => {
      const entry = moduleForFolder(folder)
      return entry?.module.precheck || entry?.part.backupPrecheck || checkIntune(folder)
    }
    const granted = await moduleGrants(tokens, selectedTypes.some((type) => permissionChecked(type.folder)), network.signal, readGrant)
    if (granted) observeToken(granted)
    const signIn: SignInMode = tokens.mode === "app-only" ? "application" : "delegated"
    // A type only a signed-in admin can read is left out of a Backup Reader run whatever its token says: no permission changes that.
    const adminOnly = (type: IntuneType) => tokens.mode === "app-only" && signedInOnly(type.folder)
    const applicationOnly = (type: IntuneType) => signIn === "delegated" && type.backupMode === "application"
    const unpermitted = selectedTypes.filter((type) => !readerExcluded.has(type.folder) && (adminOnly(type) || applicationOnly(type) || (permissionChecked(type.folder) && granted && !canBackUp(type.folder, granted))))
    const types = selectedTypes.filter((type) => !readerExcluded.has(type.folder) && !unpermitted.includes(type))
      .map(type => type.betaReadPath && readVersion(type) === "beta" ? { ...type, path: type.betaReadPath } : type)
    const largeTypes = types.filter(type => type.volume === "large")
    const mixed = largeTypes.length > 0 && types.some(type => type.volume !== "large")
    const ordinaryFolder = backupFolder
    const largeFolder = `backup-large-${folderTimestamp(started)}`
    if (largeTypes.length && !mixed) backupFolder = largeFolder
    job.backupFolder = backupFolder
    // Large storage has its own circuit: a refusal there cannot poison ordinary writes.
    const largeNetwork = new NetworkCircuit(3 * concurrency, signal, deadline)
    const largeStorage = new BlobWriter(fetchImpl, request.storageAccountName, storageToken, largeNetwork)
    if (streaming) this.write(job, `Backup folder: ${backupFolder}`)
    // Results list every type this run covers or leaves out for a permission, in registry order.
    const results: BackupResults = {
      types: selectedTypes
        .map((type): BackupTypeResult => ({ folder: type.folder, label: type.label, area: type.area, ...(type.inventory ? { inventory: true } : {}), state: "reading", saved: 0, failed: 0 })),
      notices: [],
    }
    job.results = results
    const result = (folder: string) => results.types.find((entry) => entry.folder === folder)!
    // A failure takes precedence over a refusal, including one recorded after an optional sub-read.
    const settled = new Map<string, TypeOutcome>()
    const settle = (folder: string, ending: { outcome: "notConfigured" } | { outcome: "skipped"; cause: SkipCause; reason: string; reader?: true; status?: number; code?: string } | { outcome: "failed"; error: string; status?: number; code?: string }) => {
      if (!settled.has(folder) || (ending.outcome === "failed" && settled.get(folder)?.outcome !== "failed")) settled.set(folder, { folder, service: moduleForFolder(folder)?.module.id ?? null, ...ending, ...(ending.outcome === "failed" ? { saved: 0 } : {}) } as TypeOutcome)
    }
    // Every selected type has an outcome at any moment: the settled one, or what its result says so far.
    const typesNow = (stopped: boolean) =>
      results.types.map((entry): TypeOutcome => {
        const known = settled.get(entry.folder)
        const base = { folder: entry.folder, service: moduleForFolder(entry.folder)?.module.id ?? null }
        // A failed object takes precedence over an optional sub-read refusal on another object.
        if (entry.failed > 0) return { ...base, outcome: "failed",
          ...(known?.outcome === "failed" ? { status: known.status, code: known.code } : {}), error: `${entry.failed} of ${entry.found ?? entry.saved + entry.failed} could not be saved. ${entry.errors?.[0] ?? ""}`.trim(), saved: entry.saved }
        // Objects saved before the type ended stay in the backup, so the outcome names how many.
        if (known?.outcome === "failed") return { ...known, saved: entry.saved }
        if (known?.outcome === "skipped") return entry.saved ? { ...known, saved: entry.saved } : known
        if (known) return known
        if (entry.state === "reading" && stopped) return { ...base, outcome: "failed", error: "The backup stopped before this type was read in full.", saved: entry.saved }
        return { ...base, outcome: "saved", saved: entry.saved }
      })
    const maskedItems: Array<{ Folder: string; Id: string; Name: string; NeedsRestoreAccess?: true }> = []
    const needsRestoreAccess = (error: GraphError) =>
      !error.grant?.permissions.has(OMA_SECRET_RESTORE_SCOPE)
      && [error.answer.message, ...(error.answer.detailMessages ?? [])].some(message =>
        message?.match(/[a-z]+(?:\.[a-z]+)+/gi)?.some(scope => scope.toLowerCase() === OMA_SECRET_RESTORE_SCOPE.toLowerCase()))
    const outcomesNow = (status: string, ended: Date, stopped: boolean): RunOutcomes => {
      const typeOutcomes = typesNow(stopped)
      return {
        runId: job.id,
        tenantId: request.tenantId.toLowerCase(),
        authMode: tokens.mode,
        trigger: request.trigger ?? "manual",
        startedAt: started.toISOString(),
        endedAt: ended.toISOString(),
        status,
        coverage: maskedItems.some(item => item.NeedsRestoreAccess) ? "incomplete" : coverageOf(typeOutcomes),
        types: typeOutcomes,
      }
    }
    stopped.outcomes = (status) => outcomesNow(status, this.now(), true)
    const missingReadPermission = (needed: Requirement, service: string) =>
      `The ${tokens.mode === "app-only" ? "Backup Reader" : "TenuVault app registration"} has no ${describeRequirement(needed, granted?.permissions)} permission for ${service}. ${SERVICES_PAGE} in Settings shows how to add it.`
    const optionalReadNotices = new Set<string>()
    const optionalReadNotice = (reason: string) => {
      if (optionalReadNotices.has(reason)) return
      optionalReadNotices.add(reason)
      this.write(job, reason, "info")
    }
    const optionalPermission = (type?: IntuneType) => type?.area === "Windows 365"
      ? "Windows 365 was not read. Add CloudPC.Read.All under Services and permissions in Settings."
      : type?.area === "Cloud PKI" ? "Cloud PKI was not read. Add DeviceManagementCloudCA.Read.All under Services and permissions in Settings." : undefined
    for (const type of unpermitted) {
      const entry = moduleForFolder(type.folder)!
      const needed = entry.part.backup[granted?.kind ?? signIn]
      const reason = applicationOnly(type) ? skipReason("appOnly", { service: entry.module.label, mode: tokens.mode, settingsPage: SERVICES_PAGE }) : needed === "unsupported"
        // No permission lets this sign-in read the type, so there is nothing to add.
        ? skipReason("signedIn", { service: entry.module.label, mode: tokens.mode, settingsPage: SERVICES_PAGE })
        : optionalPermission(type) ?? missingReadPermission(needed, entry.module.label)
      Object.assign(result(type.folder), { state: "skipped", reason })
      settle(type.folder, { outcome: "skipped", cause: applicationOnly(type) ? "appOnly" : needed === "unsupported" ? "signedIn" : "permission", reason })
      if (reason === optionalPermission(type)) optionalReadNotice(reason)
      else this.write(job, `Leaving out ${type.label}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`)
    }
    // A service that is normally on but was turned off for the tenant is named, so a smaller or empty backup explains itself.
    for (const module of MODULES) {
      if (!module.defaultOn || selection.services.includes(module.id) || !includedTypes(scope).some((type) => moduleForFolder(type.folder)?.module === module)) continue
      this.write(job, `${module.label} is turned off for this tenant, so its types are not backed up. ${SERVICES_PAGE} in Settings turns it on again.`, "warning")
    }
    if (retry) {
      this.write(job, "This backup contains only items retried from the earlier backup.", "info")
    } else if (scope.excluded.length) {
      this.write(job, `Leaving out ${scope.excluded.length} of ${INTUNE_TYPES.length} types: ${scope.excluded.join(", ")}.`)
      // The notice names the types as people read them; the log keeps the folder names.
      results.notices.push({ level: "info", message: `Left out by the backup scope: ${scope.excluded.map((folder) => typeForFolder(folder)?.label ?? folder).join(", ")}.` })
    }
    for (const folder of notReadable) {
      const type = typeForFolder(folder)
      const cause: SkipCause = signedInOnly(folder) ? "signedIn" : "permission"
      const checked = moduleForFolder(folder)
      const needed = checked?.part.backup.application
      const reason = cause === "signedIn" ? skipReason("signedIn", { service: "", mode: tokens.mode, settingsPage: SERVICES_PAGE })
        : optionalPermission(type) ?? (checked?.part.backupPrecheck && needed && needed !== "unsupported" ? missingReadPermission(needed, checked.module.label)
          : "The Backup Reader has no permission for this type. Manual backups include it.")
      Object.assign(result(folder), { state: "skipped", reason })
      settle(folder, { outcome: "skipped", cause, reason, reader: true })
      if (reason === optionalPermission(type)) optionalReadNotice(reason)
      else if (cause === "signedIn" && type?.area === "Windows 365") this.write(job, `Leaving out ${type.label}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`)
    }
    const otherReaderExcluded = notReadable.filter(folder => !optionalPermission(typeForFolder(folder)))
    if (otherReaderExcluded.length) this.write(job, `Leaving out ${otherReaderExcluded.length} type${otherReaderExcluded.length === 1 ? "" : "s"} the Backup Reader has no permission for: ${otherReaderExcluded.join(", ")}. Manual backups include them.`)
    const expiringCredentials: ExpiringCredential[] = []
    // Each service reads through its own session, so a pause or a refusal of one never holds up another.
    const sessions = new Map<string, GraphSession>()
    const throttles = new Map<string, number>()
    const serviceOf = (type: IntuneType) => {
      const module = moduleForFolder(type.folder)?.module
      const id = module?.id ?? "intune"
      let session = sessions.get(id)
      if (!session) sessions.set(id, (session = new GraphSession(fetchImpl, graphToken, network, {
        service: id, isolated: module?.isolated, grantForToken: readGrant,
        onThrottle: retryAt => {
          if (retryAt === undefined) throttles.delete(id)
          else throttles.set(id, retryAt)
          const active = [...throttles.values()].filter(at => at > Date.now())
          job.throttleRetryAt = active.length ? Math.min(...active) : undefined
        },
      })))
      return { id, module, isolated: module?.isolated === true, session }
    }
    const typeBudgets = new Map<string, ReturnType<typeof typeReadBudget>>()
    const readerOf = (type: IntuneType, control: ReadControl = {}): GraphReader => {
      const { session } = serviceOf(type)
      const version = readVersion(type)
      let budget = typeBudgets.get(type.folder)
      if (!budget && type.readBudget) {
        budget = typeReadBudget(network.signal, type.readBudget)
        typeBudgets.set(type.folder, budget)
      }
      const singletonPath = type.singleton?.collection ? detailPath(type, type.singleton.id) : undefined
      const read = <T>(operation: (control: ReadControl) => Promise<T>) => budget ? budget(operation) : operation(control)
      return organizationReader({
        detailVersion: version,
        get: (path: string) => read(async control => {
          const url = graphUrl(version, path, type.additionalReadVersions)
          if (path === singletonPath) return { value: await session.list(url, { ...control, headers: type.headers, singlePage: true }) }
          return session.get<Item>(url, type.headers, control)
        }),
        list: (path: string, idKey?: string) => read(control => session.list(graphUrl(version, path, type.additionalReadVersions), { ...control, headers: type.headers, idKey, ...(path === listPath(type) ? { filter: type.filter } : {}) })),
        completeList: (path, expandedPage) => read(control => session.list(
          expandedPage === undefined ? graphUrl("beta", path) : graphUrl(version, path, type.additionalReadVersions),
          { ...control, headers: type.headers, ...(expandedPage !== undefined && { expandedPage }) },
        )),
      })
    }

    // List everything first so progress reflects the real amount of work.
    job.progressMessage = "Reading configuration..."
    const counts: Record<string, number> = Object.fromEntries(types.map((type) => [type.folder, 0]))
    const lists: Array<{ type: IntuneType; items: GraphItem[] } | null> = Array.from({ length: types.length }, () => null)
    // Types left out for a missing permission count as skipped, like a type whose read was denied.
    const skippedTypes: string[] = unpermitted.map((type) => type.folder)
    const failedTypes: string[] = []
    let failures = 0
    // A type the app registration has no permission for is skipped below and does not count:
    // only failures that point at a removed role across the work list stop the backup.
    const countAuthFailure = (error: unknown, service: string) => {
      if (error instanceof GraphError && (error.status === 401 || error.status === 403)) network.authFailed("Microsoft Graph", error.status, error.message, service)
    }
    // Types of a service that isolates its failures which ended before every object was read; their remaining objects are not read.
    const endedTypes = new Set<string>()
    // Microsoft no longer accepts the sign-in. No type is at fault: every read after it fails the same way, for every service.
    const signInEnded = (error: unknown) => error instanceof TokenError || (error instanceof GraphError && signInRefused({ status: error.status, ...error.answer }))
    /**
     * Whether a type's own read was answered the way the type declares for a tenant that never set it
     * up. Only the read of the type itself can say so: an object that answers the same way after
     * others were saved is a failed read.
     */
    const grantForRead = (error: GraphError) => error.grant ?? granted
    // A declared 401 means not set up only while the token is not known to lack the permission: a missing permission must still be reported.
    const permissionKnownMissing = (type: IntuneType, error: GraphError) => {
      const grant = error.status === 401 ? grantForRead(error) : undefined
      return !!grant && !canBackUp(type.folder, grant)
    }
    const notSetUp = (type: IntuneType, error: unknown) =>
      error instanceof GraphError && !error.continuationPage && !!type.notConfigured && !permissionKnownMissing(type, error) &&
      classifyAnswer({ status: error.status, ...error.answer }, { notConfigured: type.notConfigured, mode: tokens.mode }).outcome === "notConfigured"
    const grantedReadDenied = (type: IntuneType, error: unknown) => {
      if (!(error instanceof GraphError) || error.status !== 403) return false
      const grant = grantForRead(error)
      return !!grant && canBackUp(type.folder, grant)
    }
    const checkedReadDenied = (type: IntuneType, error: unknown) =>
      error instanceof GraphError && error.status === 403 && (grantedReadDenied(type, error) || moduleForFolder(type.folder)?.part.backupPrecheck === true)
    const scopeEvidence = () => ({ mode: tokens.mode, grantUnknown: false })
    // An access refusal can explain why a type was left out. Once its read has started,
    // or the request used a known grant, an incomplete capture must count as a failure.
    // A tenant without the product or onboarding stays a skip even when the grant covers the type.
    const maySkipRead = (type: IntuneType, error: unknown, beforeCapture: boolean, cause?: string) =>
      beforeCapture && !(error instanceof GraphError && error.continuationPage) && (cause === "license" || !grantedReadDenied(type, error))
    const endType = (type: IntuneType, error: unknown, beforeCapture = false, ownList = beforeCapture, optionalLicense = false): void => {
      if (endedTypes.has(type.folder)) return
      endedTypes.add(type.folder)
      const { module } = serviceOf(type)
      const answer = error instanceof GraphError ? { status: error.status, ...error.answer } : null
      const refusedGrant = error instanceof GraphError ? grantForRead(error) : granted
      const unavailable = ownList && (!type.optionalAvailabilityReason || optionalLicense) ? type.unavailable : undefined
      const verdict = answer ? classifyAnswer(answer, { ...scopeEvidence(), held: refusedGrant ? canBackUp(type.folder, refusedGrant) : undefined, ...(type.unavailable !== undefined ? { unavailable: unavailable ?? [] } : {}) }) : { outcome: "failed" as const }
      const code = providerErrorCode(answer?.code)
      const evidence = answer ? { status: answer.status, ...(code ? { code } : {}) } : {}
      const entry = result(type.folder)
      const optionalListRefused = type.optionalAvailabilityReason && ownList && error instanceof GraphError && error.status === 403 && !error.continuationPage
      if (verdict.outcome === "skipped" && (optionalListRefused || maySkipRead(type, error, beforeCapture, verdict.cause))) {
        const needed = type.folder === "PolicySets" && !refusedGrant ? backupNeed(type.folder, signIn) : undefined
        const permission = needed && needed !== "unsupported" ? describeRequirement(needed) : undefined
        const reason = (verdict.cause === "license" && type.optionalAvailabilityReason)
          || skipReason(verdict.cause, { service: module?.label ?? "this service", roles: module?.roles, mode: tokens.mode, settingsPage: SERVICES_PAGE, permission })
        skippedTypes.push(type.folder)
        Object.assign(entry, { state: "skipped", reason })
        settle(type.folder, { outcome: "skipped", cause: verdict.cause, reason, ...evidence })
        const detail = answer ? ` (${providerStatus(answer.status, code)})` : ""
        if (verdict.cause === "license" && type.optionalAvailabilityReason) optionalReadNotice(reason)
        else this.write(job, `Skipped ${type.label}${detail}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`)
        return
      }
      recordFailure(outcome, error)
      failures++
      failedTypes.push(type.folder)
      const reason = verdict.outcome === "skipped" && verdict.cause === "role"
        ? `${error instanceof Error ? error.message : String(error)} ${skipReason("role", { service: module?.label ?? "this service", roles: module?.roles, mode: tokens.mode, settingsPage: SERVICES_PAGE })}`
        : error instanceof Error ? error.message : String(error)
      Object.assign(entry, { state: "unreadable", reason })
      settle(type.folder, { outcome: "failed", error: reason, ...evidence })
      this.write(job, `Could not read ${type.label}${answer ? ` (${providerStatus(answer.status, code)})` : ""}: ${reason}`)
    }
    const discoveries = new Map<string, Promise<Item[]>>()
    // Resolve ambiguous first-page refusals after all Windows 365 lists finish, regardless of read order.
    const windows365Refusals = new Map<string, GraphError>()
    await pool(types.map((type, index) => ({ type, index })).filter(({ type }) => type.volume !== "large"), concurrency, async ({ type, index }) => {
      if (retry) {
        const items = [...retry.items.get(type.folder)!.keys()].map(id => ({ id }))
        result(type.folder).found = items.length
        lists[index] = { type, items }
        return
      }
      const service = serviceOf(type)
      try {
        // A tenant-wide object has no list; reading it here skips the type on a denied read, like a denied list.
        const reader = readerOf(type)
        const source = type.listSource
        const budget = source?.budget
        const discover = source ? (path: string) => {
          // One discovery per run, with its own lifetime so ending one type cannot cancel another.
          const key = `${readVersion(type)}/${path}`
          let scopes = discoveries.get(key)
          if (!scopes) {
            scopes = budget ? withReadBudget(network.signal, budget.durationMs, Infinity, control => readerOf(type, control).list(path)) : reader.list(path)
            discoveries.set(key, scopes)
          }
          return scopes
        } : undefined
        const all = (budget
          ? await withReadBudget(network.signal, budget.durationMs, budget.maxRequests, control => readEntries(type, readerOf(type, control), discover))
          : await readEntries(type, reader, discover)) as GraphItem[]
        const filtered = all.filter((item) => !type.skip?.(item as never))
        // A list that repeats an ID (an item seen on two pages) keeps only its first copy:
        // saving both would inflate the counts past the per-ID manifest inventory.
        const seen = new Set<string>()
        const items = filtered.filter((item) => {
          const key = item.id.toLowerCase()
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        const duplicates = filtered.length - items.length
        if (duplicates) this.write(job, `Ignored ${duplicates} repeated ${type.label} entr${duplicates === 1 ? "y" : "ies"} in the listing.`)
        const skipped = all.length - filtered.length
        this.write(job, `Found ${items.length} ${type.label}${skipped ? ` (${skipped} built-in skipped)` : ""}.`)
        Object.assign(result(type.folder), { found: items.length, ...(skipped ? { builtInSkipped: skipped } : {}), ...(items.length === 0 ? { state: "empty" } : {}) })
        lists[index] = { type, items }
      } catch (caught) {
        const resolverFailed = caught instanceof OrganizationResolutionError || caught instanceof ScopeDiscoveryError
        const error = caught instanceof OrganizationResolutionError || caught instanceof ScopeDiscoveryError ? caught.cause : caught
        // The answer the type declares for a tenant that never set it up: nothing to save, and nothing missing.
        // A sign-in Microsoft no longer accepts is never that answer, whatever status the type declares.
        if (!network.signal.aborted && !signInEnded(error) && !resolverFailed && notSetUp(type, error)) {
          result(type.folder).state = "notConfigured"
          settle(type.folder, { outcome: "notConfigured" })
          this.write(job, `${type.label.charAt(0).toUpperCase()}${type.label.slice(1)} is not set up in this tenant.`)
          return
        }
        if (!network.signal.aborted && !resolverFailed && type.optionalAvailabilityReason && error instanceof GraphError && !error.continuationPage) {
          const verdict = classifyAnswer({ status: error.status, ...error.answer }, { mode: tokens.mode, unavailable: type.unavailable ?? [] })
          if (verdict.outcome === "skipped" && verdict.cause === "license") {
            if (type.area === "Windows 365") windows365Refusals.set(type.folder, error)
            else endType(type, error, true, true, true)
            return
          }
        }
        // A sign-in that failed fails every read of the run, and a run that was stopped is over: both still end the backup.
        if ((service.isolated || checkedReadDenied(type, error)) && !signInEnded(error) && !network.signal.aborted) {
          endType(type, error, true, !resolverFailed)
          return
        }
        if (service.isolated) {
          // Counted before the rethrow, so the job sees this cause whichever failure ends it.
          recordFailure(outcome, error)
          network.signal.throwIfAborted()
          throw error
        }
        // Access denied: the app registration lacks the permission or its admin consent (for example
        // one created before the type was supported), or the admin's Intune role does not cover the
        // type. It is left out and reported, without marking the backup incomplete for the rest.
        const denied = error instanceof GraphError && error.status === 403 && !ORIGINAL_FOLDERS.has(type.folder) && !error.continuationPage && !grantedReadDenied(type, error)
        // Counted before any rethrow, so the job sees this cause whichever failure ends it.
        if (!denied) recordFailure(outcome, error)
        network.signal.throwIfAborted()
        if (error instanceof RequestTimeoutError) throw error
        if (error instanceof TokenError || (error instanceof GraphError && error.status === 401)) throw error
        if (denied) {
          skippedTypes.push(type.folder)
          const module = moduleForFolder(type.folder)?.module
          const reason = module?.precheck
            ? `Access was denied. The app registration may lack the permission or admin consent, or your account may not have a role that can read ${module.label}${module.roles ? ` (${module.roles.split(";")[0]})` : ""}.`
            : `Access was denied. The app registration may lack the permission or admin consent, or your ${module?.label ?? "Intune"} role may not allow it.`
          Object.assign(result(type.folder), { state: "skipped", reason })
          const code = providerErrorCode(error.answer.code)
          const detail = providerStatus(error.status, code)
          settle(type.folder, { outcome: "skipped", cause: "permission", reason: `(${detail}) ${reason}`, status: error.status, ...(code ? { code } : {}) })
          this.write(job, `Skipped ${type.label} (${detail}): ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`)
          return
        }
        countAuthFailure(error, service.id)
        failures++
        failedTypes.push(type.folder)
        const reason = error instanceof Error ? error.message : String(error)
        Object.assign(result(type.folder), { state: "unreadable", reason })
        const code = error instanceof GraphError ? providerErrorCode(error.answer.code) : undefined
        settle(type.folder, { outcome: "failed", error: reason, ...(error instanceof GraphError ? { status: error.status, ...(code ? { code } : {}) } : {}) })
        this.write(job, `Could not read ${type.label}: ${reason}`)
      }
    }, network.signal)

    const windows365Types = types.filter(type => type.area === "Windows 365")
    const allWindows365Refused = windows365Refusals.size === windows365Types.length
    for (const type of windows365Types) {
      const error = windows365Refusals.get(type.folder)
      if (!error) continue
      // Refused everywhere, the tenant has no license or the role leaves Windows 365 out: the one notice names both.
      endType(type, error, true, true, allWindows365Refused)
    }

    const archivesAudit = !retry && !isLargeBackup(backupFolder) && types.some(type => moduleForFolder(type.folder)?.module.id === "intune") && !!this.deps.archiveIntuneAudit?.(request.tenantId)
    // Claim the folder before writing any policy, even when retention currently keeps everything.
    // The create-only write is atomic, so two writers that start in the same second cannot share
    // one folder: the loser fails here and writes nothing else.
    // The marker names this run, so the Dashboard can match a failed run to whatever folder storage holds for it.
    try {
      if (!isLargeBackup(backupFolder)) await storage.put(`${backupFolder}/${BACKUP_OWNER_FILE}`, JSON.stringify({ Source: "TenuVault Desktop", TenantId: request.tenantId.toLowerCase(), RunId: job.id, ...(mixed ? { CompanionBackup: largeFolder } : {}), ...(archivesAudit ? { ArchivesIntuneAudit: true } : {}) }), undefined, true)
    } catch (error) {
      if (error instanceof BlobClaimError) throw new BackupFolderTakenError(backupFolder)
      throw error
    }

    // File names are chosen in list order, before the parallel reads, so they do not depend on timing.
    const work: Array<{ type: IntuneType; item: GraphItem; displayName: string; fileName: string }> = []
    for (const list of lists) {
      if (!list) continue
      const usedNames = new Set<string>()
      for (const item of list.items) {
        const displayName = retry?.items.get(list.type.folder)?.get(item.id) ?? itemName(list.type, item as never)
        work.push({ type: list.type, item, displayName, fileName: uniqueName(safeFileName(displayName), item.id, usedNames) })
      }
    }
    const remaining = new Map(lists.filter((list) => list !== null).map((list) => [list.type.folder, list.items.length]))
    const items: BackupItems = {}
    const referencedGroupIds = new Set<string>()
    let auditEntry: AuditArchiveEntry | undefined
    /** Where the audit archive should end: the start of this run, by Microsoft's time when this computer's clock is ahead. */
    let archiveEnd = started
    let archiveWarning: string | undefined
    let archiveSent = false
    let assignedGroupsManifest: { file: typeof BACKUP_ASSIGNED_GROUPS_FILE; count: number; sha256: string } | undefined
    const largeItems: LargeIndexes = {}
    const largeSizes: Record<string, number> = {}
    const largeIndexHashes: Record<string, string> = {}
    let done = 0
    const itemTimeoutWarnings: string[] = []
    const failedItem = (type: IntuneType, id: string, name: string) => {
      let items = failedItems.get(type.folder)
      if (!items) failedItems.set(type.folder, items = new Map())
      items.set(id, name)
    }
    // Same shape as the runbook's metadata.json, describing what this run saved so far.
    const manifest = (status: string, ended: Date, outcomes: RunOutcomes, extra: Record<string, unknown> = {}, folder = backupFolder) => {
      const seconds = Math.round((ended.getTime() - started.getTime()) / 1000)
      const large = isLargeBackup(folder)
      const inFolder = (folder: string) => !mixed || (typeForFolder(folder)?.volume === "large") === large
      const folderCounts = Object.fromEntries(Object.entries(counts).filter(([folder]) => inFolder(folder)))
      const folderOutcomes = mixed ? outcomes.types.filter(type => inFolder(type.folder)) : outcomes.types
      const folderFailures = mixed ? results.types.filter(type => inFolder(type.folder)).reduce((sum, type) => sum + type.failed + (type.failed === 0 && failedTypes.includes(type.folder) ? 1 : 0), 0) : failures
      const folderSaved = Object.values(folderCounts).reduce((sum, count) => sum + count, 0)
      const folderStatus = mixed ? (folderFailures ? (folderSaved ? "CompletedWithWarnings" : "Failed") : nothingRead(folderOutcomes) ? "Failed" : "Success") : status
      const folderMasks = maskedItems.filter(item => inFolder(item.Folder))
      return {
        BackupDate: folderTimestamp(started),
        BackupFolder: folder,
        StartTime: displayTime(started),
        EndTime: displayTime(ended),
        CompletedAt: ended.toISOString(),
        Duration: seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`,
        DurationSeconds: seconds,
        // Inventory such as Autopilot devices is counted under its own folder, not as policies.
        ItemCounts: { ...folderCounts, TotalPolicies: policyCount(folderCounts) },
        Status: retry && folderStatus === "Success" ? "CompletedWithWarnings" : folderStatus,
        RunbookVersion: "desktop",
        BackupFormat: "Individual policy files with Intune-compatible JSON",
        FormatVersion: BACKUP_FORMAT_VERSION,
        Source: "TenuVault Desktop",
        // Retention only ever removes backups recorded as this tenant's.
        TenantId: request.tenantId.toLowerCase(),
        Trigger: request.trigger ?? "manual",
        RunId: job.id,
        ...(retry && { RetryOf: retry.source.id }),
        // Included records the types this run attempted, so later app versions do not count types added since as covered.
        Scope: { Excluded: scope.excluded, Included: types.filter(type => inFolder(type.folder)).map((type) => type.folder) },
        Failures: folderFailures,
        SkippedTypes: skippedTypes.filter(inFolder),
        FailedTypes: failedTypes.filter(inFolder),
        AuthMode: tokens.mode,
        ...(notReadable.length ? { AppOnlyExcludedTypes: notReadable } : {}),
        ...(folderMasks.length ? { MaskedSecretItems: folderMasks } : {}),
        // Whether every selected type was read, and how each ended. Status, Failures and the type lists above keep their meaning.
        Coverage: !retry && !folderMasks.some(item => item.NeedsRestoreAccess) && coverageOf(folderOutcomes) === "complete" ? "Complete" : "Incomplete",
        Outcomes: manifestOutcomes(folderOutcomes),
        ...(mixed ? { CompanionBackup: large ? ordinaryFolder : largeFolder, ...(!large ? { LargeBackupOutcomes: manifestOutcomes(outcomes.types.filter(type => !inFolder(type.folder))) } : {}) } : {}),
        // Per item fingerprints (by type folder and Intune ID), so backups can be compared without reading every file.
        Items: large ? {} : sortKeys(items),
        ...(!large && assignedGroupsManifest ? { AssignedGroups: assignedGroupsManifest } : {}),
        ...(!large && auditEntry ? { AuditArchive: auditEntry, ...(auditEntry.to !== archiveEnd.toISOString() ? { AuditArchivePartial: true } : {}), ...(archiveEnd !== started ? { AuditArchiveClockAhead: true } : {}) } : {}),
        // Also for a run stopped during the upload, whose file may have arrived: retention then knows what it is.
        ...(!large && !auditEntry && (archiveWarning || archiveSent) ? { AuditArchiveWarning: true } : {}),
        ...(large ? { LargeItems: largeItems, LargeSizes: largeSizes, LargeIndexHashes: sortKeys(largeIndexHashes) } : {}),
        ...(itemTimeoutWarnings.length || (!large && archiveWarning) ? { Warnings: [...itemTimeoutWarnings, ...(!large && archiveWarning ? [archiveWarning] : [])] } : {}),
        ...extra,
      }
    }
    const commitManifest = async (folder: string, metadata: Record<string, unknown>, trackCommit = true, file = "metadata.json", end = deadline) => {
      // The dispatched manifest may land despite cancellation. Give it the existing commit grace
      // and never follow an ambiguous commit with a failed manifest for the same folder.
      network.signal.throwIfAborted()
      const commitDeadline = end + MANIFEST_COMMIT_GRACE_MS
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(jobDeadlineError()), Math.max(0, commitDeadline - Date.now()))
      timer.unref?.()
      const commitNetwork = new NetworkCircuit(3 * concurrency, controller.signal, commitDeadline)
      const writer = new BlobWriter(fetchImpl, request.storageAccountName, storageToken, commitNetwork)
      let unconfirmed = false
      try {
        // The manifest is replaced in place; any other record of the run is created once.
        await writer.put(`${folder}/${file}`, serializeManifest(metadata), network, file !== "metadata.json", () => { if (trackCommit) stopped.committing = true }, undefined, () => { unconfirmed = true })
      } catch (error) {
        // Keep the job failure and let audit reconcile the possible storage commit separately.
        if (unconfirmed && trackCommit) job.commitUnconfirmed = true
        throw error
      } finally { clearTimeout(timer) }
    }
    // From here the folder is this run's, so a run that stops early records it as failed, or as cancelled when the user cancelled it.
    if (!isLargeBackup(backupFolder)) stopped.manifest = (status, error, outcomes) => manifest(status, this.now(), outcomes, { Status: status, Error: error })
    stopped.stoppedBy = () => network.stoppedBy

    await pool(work, concurrency, async ({ type, item, displayName, fileName }) => {
      const service = serviceOf(type)
      // The rest of a type that ended is not read: its first refusal answers for every object of it.
      if (endedTypes.has(type.folder)) {
        done++
        return
      }
      job.progressMessage = `Backing up ${type.label}`
      try {
        let masked = false
        let missingRestoreAccess = false
        const unreadExtras: Array<{ property: string; error: unknown }> = []
        // A list-only type's list entry already holds everything its snapshot keeps.
        const detail = type.listOnly && !retry ? listSnapshot(type, item as Item) : await readObject(type, item.id, readerOf(type), {
          keepMasked: error => {
            if (!(error instanceof GraphError) || error.status !== 403) return false
            if (tokens.mode === "delegated") {
              if (!needsRestoreAccess(error)) return false
              missingRestoreAccess = true
            }
            masked = true
            return true
          },
          onUnreadExtra: (property, error) => {
            if (signInEnded(error)) throw error
            unreadExtras.push({ property, error })
          },
        })
        for (const id of extractAssignmentGroupIds(detail)) referencedGroupIds.add(id)
        const body = JSON.stringify(detail, null, 2)
        await storage.put(`${backupFolder}/${type.folder}/${fileName}.json`, body)
        const maskedView = withMaskedSecrets(type, detail)
        const legacyRole = type.folder === "RoleDefinitions" ? roleAssignmentSnapshot(detail, "legacy") : detail
        items[`${type.folder}/${item.id}`] = {
          file: `${fileName}.json`,
          hash: snapshotHash(detail),
          ...(type.folder === "AppleAutomatedEnrollment" ? { hashWithoutTokenSync: snapshotHash(withoutTokenSync(detail) as Item) } : {}),
          sha256: createHash("sha256").update(body).digest("hex"),
          // What versions that could not read this type's assignments recorded, to compare with their backups.
          ...(type.assignmentsFormerlyExpanded ? { hashWithEmptyAssignments: snapshotHash({ ...detail, assignments: [] }) } : {}),
          ...(maskedView ? { hashWithMaskedSecrets: snapshotHash(maskedView) } : {}),
          ...(masked ? { secretsMasked: true as const } : {}),
          ...(legacyRole !== detail ? { hashWithLegacyRoleAssignments: snapshotHash(legacyRole) } : {}),
        }
        if (masked) maskedItems.push({ Folder: type.folder, Id: item.id, Name: displayName, ...(missingRestoreAccess ? { NeedsRestoreAccess: true } : {}) })
        const expiry = credentialExpiry(type.folder, detail, displayName)
        if (expiry) expiringCredentials.push(expiry)
        counts[type.folder]!++
        result(type.folder).saved++
        outcome.saved++
        if (unreadExtras.length) failedItem(type, item.id, displayName)
        else if (retry) {
          const outstanding = failedItems.get(type.folder)!
          outstanding.delete(item.id)
          if (!outstanding.size) failedItems.delete(type.folder)
        }
        // Only a committed snapshot can say that the parent configuration was kept.
        for (const { property, error } of unreadExtras) {
          const answer = error instanceof GraphError ? { status: error.status, ...error.answer } : null
          const code = providerErrorCode(answer?.code)
          const detail = answer ? ` (${providerStatus(answer.status, code)})` : ""
          const reason = `${type.label}${detail}: ${property} could not be read; the parent configuration was kept.`
          recordFailure(outcome, error)
          failures++
          const entry = result(type.folder)
          entry.failed++
          settle(type.folder, { outcome: "failed", error: reason, status: answer?.status, code })
          const errors = entry.errors ??= []
          if (errors.length < MAX_ITEM_ERRORS) errors.push(`${maskBackupAccountIdentifiers(displayName)}: ${reason}`)
          this.write(job, reason, "warning")
        }
      } catch (caught) {
        const recoveryFailed = caught instanceof ExpansionRecoveryError
        const error = recoveryFailed || caught instanceof OrganizationResolutionError || caught instanceof ScopeDiscoveryError ? caught.cause : caught
        // A delegated profile detail or sub-read can fail after listing and reading other profiles.
        // Keep trying their details when the token has the read scope, and report any missing item.
        const readDenied = grantedReadDenied(type, error)
        if (!readDenied && (service.isolated || checkedReadDenied(type, error)) && !signInEnded(error) && !network.signal.aborted) {
          // A refusal, a pause longer than the bound or a request without an answer holds for every object of the type: the type ends, the backup goes on.
          const refused = error instanceof GraphError && classifyAnswer({ status: error.status, ...error.answer }, scopeEvidence()).outcome === "skipped"
          if (refused || error instanceof ReadBudgetError || error instanceof RetryDelayError || error instanceof GraphUnansweredError || endedTypes.has(type.folder)) {
            endType(type, error)
            if (result(type.folder).state === "unreadable") failedItem(type, item.id, displayName)
            done++
            return
          }
        }
        // Counted before any rethrow, so the job sees this cause whichever failure ends it.
        recordFailure(outcome, error)
        network.signal.throwIfAborted()
        if (!service.isolated) countAuthFailure(error, service.id)
        // An expired sign-in fails every remaining item the same way, so it stops the backup once.
        if (signInEnded(error) || (!service.isolated && error instanceof GraphError && error.status === 401)) throw error
        failures++
        failedItem(type, item.id, displayName)
        const useTypeLabel = recoveryFailed || error instanceof GraphResponseValidationError || error instanceof SyntaxError || (error instanceof GraphError && error.continuationPage)
        const logName = useTypeLabel ? type.label : maskBackupAccountIdentifiers(displayName)
        const reason = error instanceof Error ? error.message : String(error)
        const warning = `Could not back up ${useTypeLabel ? logName : `"${logName}"`}: ${reason}`
        if (error instanceof RequestTimeoutError) itemTimeoutWarnings.push(warning)
        const entry = result(type.folder)
        entry.failed++
        const errors = entry.errors ??= []
        if (errors.length < MAX_ITEM_ERRORS) errors.push(`${useTypeLabel ? logName : `Item "${logName}"`}: ${reason}`)
        this.write(job, warning)
      }
      done++
      job.progress = Math.round(10 + (done / Math.max(work.length, 1)) * 85)
      const left = remaining.get(type.folder)! - 1
      remaining.set(type.folder, left)
      if (left === 0 && !endedTypes.has(type.folder) && !settled.has(type.folder)) {
        result(type.folder).state = "saved"
        this.write(job, `Backed up ${counts[type.folder]} ${type.label}.`)
      }
    }, network.signal)

    let groupWarning = false
    if (!isLargeBackup(backupFolder) && referencedGroupIds.size > 0) {
      const readWarning = "Referenced Entra groups were not backed up: add GroupMember.Read.All (or Group.Read.All) to capture assigned group snapshots. Policies and apps were backed up normally."
      if (hasGroupReadPermission(lastToken ? readGrant(lastToken) ?? granted : granted) === false) {
        groupWarning = true
        this.write(job, readWarning, "warning")
      } else {
        const session = new GraphSession(fetchImpl, graphToken, network, { isolated: true, grantForToken: readGrant })
        const groups: AssignedGroupsFile["groups"] = {}
        const warnings = new Set<string>()
        const warn = (message: string) => {
          if (warnings.has(message)) return
          warnings.add(message)
          this.write(job, message, "warning")
        }
        let refused = false
        const memberLimit = 10_000
        await pool([...referencedGroupIds].sort(), concurrency, async id => {
          if (refused) return
          const url = `https://graph.microsoft.com/v1.0/groups/${encodeURIComponent(id)}`
          try {
            const detail = await session.get(`${url}?$select=id,displayName,description,mailNickname,securityEnabled,mailEnabled,groupTypes,membershipRule,membershipRuleProcessingState,onPremisesSyncEnabled`)
            const group = parseAssignedGroupSnapshot({ ...detail, description: detail.description ?? null, mailNickname: detail.mailNickname ?? null })
            if (!group || group.id !== id) {
              warn(`Entra group ${id} returned invalid group data and was skipped.`)
              return
            }
            if (!isDynamicGroup(group)) {
              const members = new Map<string, AssignedGroupMember>()
              try {
                for await (const page of session.pages(`${url}/members?$select=id&$top=999`)) {
                  for (const member of page) {
                    if (!isGuid(member.id)) {
                      group.membersIncomplete = true
                      continue
                    }
                    const memberId = normalizeGuid(member.id)
                    if (members.size === memberLimit && !members.has(memberId)) {
                      group.membersIncomplete = true
                      break
                    }
                    members.set(memberId, { id: memberId, type: memberTypeFromOData(member["@odata.type"]) })
                  }
                  if (members.size === memberLimit && group.membersIncomplete) break
                }
              } catch (error) {
                network.signal.throwIfAborted()
                if (signInEnded(error)) throw error
                group.membersIncomplete = true
                if (error instanceof GraphError && error.status === 403) {
                  warn("Microsoft Graph refused access to members of referenced Entra groups. Add GroupMember.Read.All (or Group.Read.All) to capture group membership.")
                }
              }
              group.members = [...members.values()].sort((a, b) => a.id.localeCompare(b.id))
              if (group.membersIncomplete) warn(`Membership for Entra group ${id} was only partially captured.`)
            } else if (!hasCompleteMembership(group)) {
              warn(`The dynamic membership rule for Entra group ${id} could not be captured.`)
            }
            groups[id] = group
          } catch (error) {
            network.signal.throwIfAborted()
            if (signInEnded(error)) throw error
            if (error instanceof GraphError && error.status === 403) {
              refused = true
              warn("Microsoft Graph refused access to referenced Entra groups. Add GroupMember.Read.All (or Group.Read.All) to capture all assigned group snapshots.")
            } else if (error instanceof GraphError && error.status === 404) {
              warn(`Entra group ${id} no longer exists and was skipped.`)
            } else {
              warn(`Entra group ${id} could not be read and was skipped.`)
            }
          }
        }, network.signal)
        const count = Object.keys(groups).length
        groupWarning = count !== referencedGroupIds.size || Object.values(groups).some(group => !hasCompleteMembership(group))
        if (count) {
          const file: AssignedGroupsFile = {
            version: BACKUP_FORMAT_VERSION, capturedAt: this.now().toISOString(), groups: sortKeys(groups),
            ...(warnings.size ? { warnings: [...warnings].sort() } : {}),
          }
          const body = JSON.stringify(file, null, 2)
          if (Buffer.byteLength(body) > MAX_BACKUP_ARCHIVE_BYTES) {
            groupWarning = true
            warn("Referenced Entra group snapshots exceeded the size limit and were not saved. Policies and apps were backed up normally.")
          } else {
            await storage.put(`${backupFolder}/${BACKUP_ASSIGNED_GROUPS_FILE}`, body)
            assignedGroupsManifest = { file: BACKUP_ASSIGNED_GROUPS_FILE, count, sha256: createHash("sha256").update(body).digest("hex") }
          }
        }
      }
    }

    // Optional, and before the first manifest names it. It has its own circuit and time limit, so a slow
    // or refused audit log never costs the backup.
    if (archivesAudit && (failures === 0 || Object.values(counts).some(count => count > 0))) {
      // Leaves time for the last write and the manifest.
      const archiveDeadline = Math.min(ordinaryDeadline - 30_000, Date.now() + 120_000)
      // A window into hours that have not happened would hide their events from every later backup.
      const microsoftStart = Math.min(...[...observations.values()].map(({ time, tick }) => time + (startedTick - tick)))
      if (started.getTime() - microsoftStart > 60_000 && Number.isFinite(microsoftStart)) {
        archiveEnd = new Date(Math.floor(microsoftStart))
        this.write(job, `This computer's clock is ahead of Microsoft's time, so the Intune audit archive ends at ${archiveEnd.toISOString()}.`, "info")
      }
      try {
        const archiveSignal = AbortSignal.any([network.signal, AbortSignal.timeout(Math.max(0, archiveDeadline - Date.now()))])
        const archiveNetwork = new NetworkCircuit(3 * concurrency, archiveSignal)
        const reader = new BlobWriter(fetchImpl, request.storageAccountName, storageToken, archiveNetwork)
        auditEntry = await archiveIntuneAudit(
          {
            list: prefix => reader.list(prefix, "/"),
            readJson: name => reader.readJson(name),
            readHashed: name => reader.readForRetention(name),
            put: (name, body) => {
              archiveSent = true
              // As long as any upload may take, within what the ordinary half has left for it.
              const writeSignal = AbortSignal.any([network.signal, AbortSignal.timeout(Math.max(0, Math.min(REQUEST_TIMEOUT_MS, ordinaryDeadline - 10_000 - Date.now())))])
              return new BlobWriter(fetchImpl, request.storageAccountName, storageToken, new NetworkCircuit(3 * concurrency, writeSignal)).put(name, body)
            },
          },
          new GraphSession(fetchImpl, graphToken, archiveNetwork, { isolated: true, grantForToken: readGrant }),
          request.tenantId, backupFolder, archiveEnd,
          { signal: archiveSignal, note: message => this.write(job, message, "info") },
        )
        if (auditEntry && auditEntry.to !== archiveEnd.toISOString()) this.write(job, auditArchivePartialMessage(auditEntry.to), "info")
      } catch (error) {
        // Every policy is saved by now: only a stopped run ends here. An expired sign-in costs the archive alone.
        network.signal.throwIfAborted()
        archiveWarning = `${AUDIT_ARCHIVE_WARNING} ${auditArchiveFailure(error)}`
        this.write(job, archiveWarning, "warning")
      }
    }

    // Fairness: legacy work remains FIFO and serial. A large run releases its whole-job turn
    // before streaming, then yields to queued tenants before each Graph page. A throttle in
    // this run cannot hold the legacy queue for the large type's two-hour allowance.
    if (mixed) {
      // Everything ordinary is saved. The manifest has its own time from here, so a slow answer to it cannot end the large phase.
      network.signal.throwIfAborted()
      endOrdinary()
      // Publish ordinary coverage before the large phase, even if that phase crashes or is cancelled.
      await commitManifest(ordinaryFolder, manifest(failures ? "CompletedWithWarnings" : "Success", this.now(), outcomesNow("Success", this.now(), true)), false, "metadata.json", ordinaryDeadline)
    }
    let largeClaimed = false
    // Large types failed only because their inventory commit failed, while the ordinary half stands.
    let largeCommitFailures = 0
    if (largeTypes.length) {
      releaseTurn()
      try {
        if (local || tokens.mode === "delegated") await largeStorage.ensureContainer(LARGE_BACKUP_CONTAINER)
        await largeStorage.put(`${largeFolder}/${BACKUP_OWNER_FILE}`, JSON.stringify({ Source: "TenuVault Desktop", TenantId: request.tenantId.toLowerCase(), RunId: job.id, LargeInventory: { version: 1 }, ...(mixed ? { CompanionBackup: ordinaryFolder } : {}) }), undefined, true)
        largeClaimed = true
      } catch (error) {
        network.signal.throwIfAborted()
        if (error instanceof TokenError && causedBy(error, "SignInRequiredError")) throw error
        for (const type of largeTypes) endType(type, error instanceof LargeStorageError ? error : new LargeStorageError(undefined, { cause: error }))
      }
    }
    if (largeClaimed) stopped.manifest = (status, error, outcomes) => manifest(status, this.now(), outcomes, { Status: status, Error: error }, largeFolder)
    const waitForTenants = () => this.queueTail
    for (const type of largeTypes.filter(() => largeClaimed)) {
      const entry = result(type.folder)
      largeItems[type.folder] = { version: 1, count: 0, shards: 0, complete: false }
      const limits = type.readBudget ?? { durationMs: LARGE_TYPE_MS, maxRequests: LARGE_TYPE_REQUESTS }
      const typeController = new AbortController()
      const typeSignal = AbortSignal.any([network.signal, typeController.signal])
      // The type deadline covers uploads and external sorting as well as Graph reads.
      const typeTimer = setTimeout(() => typeController.abort(new ReadBudgetError("The large type time budget was reached. This type was not fully read.")), limits.durationMs)
      typeTimer.unref?.()
      const budget = typeReadBudget(typeSignal, limits)
      const { session } = serviceOf(type)
      const budgetedPages = async function* (createIterator: (controls: ReadControl) => AsyncGenerator<Item[]>) {
        // Every concurrent relationship iterator owns its request controls. The allowance and
        // type signal remain shared across all pages, retries and relationships.
        const pageControl: { current: ReadControl } = { current: {} }
        const controls = { get signal() { return pageControl.current.signal }, beforeRequest: () => pageControl.current.beforeRequest?.() }
        const iterator = createIterator(controls)
        try {
          for (;;) {
            const next = await budget(async control => {
              await withAbort(waitForTenants, control.signal!)
              control.signal?.throwIfAborted()
              pageControl.current = control
              return iterator.next()
            })
            if (next.done) break
            yield next.value
          }
        } finally { await iterator.return(undefined) }
      }
      const boundedPages = (path: string) => budgetedPages(controls =>
        session.pages(graphUrl(readVersion(type), path, type.additionalReadVersions), { get signal() { return controls.signal }, beforeRequest: controls.beforeRequest, headers: type.headers, ...(path === listPath(type) ? { filter: type.filter } : {}) }))
      try {
        // Hardware keys come from one read of the Intune managed devices. Without them the devices are still backed up.
        let deviceKeys: Awaited<ReturnType<typeof collectIntuneDeviceKeys>> | undefined
        if (type.folder === "EntraDevices" && expandedEntraScope) {
          try {
            const managedDevices = new GraphSession(fetchImpl, graphToken, network, { isolated: true, grantForToken: readGrant })
            deviceKeys = await collectIntuneDeviceKeys(budgetedPages(controls => managedDevices.pages(MANAGED_DEVICES_PATH, controls)))
          } catch (error) {
            network.signal.throwIfAborted()
            if (signInEnded(error)) throw error
            this.write(job, error instanceof GraphError && error.status === 403
              ? "Microsoft Graph refused access to Intune managed devices. Entra devices were backed up without hardware keys: add DeviceManagementManagedDevices.Read.All to capture them."
              : "Intune managed devices could not be read. Entra devices were backed up without hardware keys.", "warning")
          }
        }
        largeItems[type.folder] = await captureLarge({
          enrich: deviceKeys && (snapshot => attachIntuneKeys(snapshot, deviceKeys!)),
          type, reader: {
            get: path => budget(control => session.get<Item>(graphUrl(readVersion(type), path, type.additionalReadVersions), type.headers, control)),
            list: async () => { throw new Error("Large types must stream sub-collections") },
          },
          pages: boundedPages,
          put: async (path, body) => {
            try { await largeStorage.put(`${largeFolder}/${path}`, body, undefined, false, undefined, typeSignal) }
            catch (error) {
              typeSignal.throwIfAborted()
              if (error instanceof TokenError && causedBy(error, "SignInRequiredError")) throw error
              throw error instanceof LargeStorageError ? error : new LargeStorageError(undefined, { cause: error })
            }
            if (path.startsWith("_index/")) largeIndexHashes[path] = createHash("sha256").update(body).digest("hex")
            largeSizes[type.folder] = (largeSizes[type.folder] ?? 0) + Buffer.byteLength(body)
          },
          signal: typeSignal,
          saved: () => { counts[type.folder]!++; entry.saved++; outcome.saved++ },
          unread: () => { entry.failed++; failures++; entry.errors = ["Directory relationships were not read in full."] },
        })
        if (!largeItems[type.folder]!.complete) {
          failedTypes.push(type.folder)
          settle(type.folder, { outcome: "failed", error: "Some directory relationships could not be read in full." })
        }
        Object.assign(entry, { found: entry.saved, state: entry.failed ? "unreadable" : entry.saved ? "saved" : "empty" })
        this.write(job, `Backed up ${entry.saved} ${type.label}.`)
      } catch (error) {
        network.signal.throwIfAborted()
        if (error instanceof TokenError && causedBy(error, "SignInRequiredError")) throw error
        // Directory Graph errors can echo profile values. Keep status for classification, but never
        // publish the response text or error code into job logs, outcomes or diagnostics.
        if (signInEnded(error)) throw new TokenError("Microsoft Graph sign-in ended during the directory read.")
        const safeError = error instanceof LargeStorageError || error instanceof ReadBudgetError ? error
          : error instanceof GraphError ? new GraphError("The directory collection could not be read in full.", error.status, {}, error.grant)
          : new Error("The directory collection could not be read in full.")
        // Even a refused continuation is incomplete, never a saved prefix of the collection.
        endType(type, safeError, entry.saved === 0 && error instanceof GraphError && !error.continuationPage)
      } finally { clearTimeout(typeTimer) }
    }

    const prepareCopy = async (primary: Record<string, unknown>, companion?: Record<string, unknown>) => {
      if (retry || !copyableHalf(primary) || (mixed && !copyableHalf(companion))) return
      if (primary.Coverage === "Incomplete" || companion?.Coverage === "Incomplete") job.readerExclusionsOnly = true
      if (!this.deps.prepareCopy) return
      try {
        const configured = await this.deps.copyConfigured?.(job)
        if (configured === false) return
        if (configured === "role-denied") {
          this.write(job, "Secondary copy not made: an Administrator assignment is required.", "warning")
          return
        }
        const intent: CopyIntent = { jobId: job.id, tenantId: request.tenantId.toLowerCase(), auth: tokens.mode,
          storageAccountName: request.storageAccountName, backupId: backupFolder, manifest: serializeManifest(primary),
          companion: companion ? serializeManifest(companion) : undefined }
        if (!local) {
          await writeStagingRecord(storage, stagingHold(intent), COPY_HOLD)
          intent.sharedHold = true
        }
        this.deps.prepareCopy(intent)
      } catch {
        this.write(job, "The secondary copy could not be queued. Check Storage and recovery.", "warning")
      }
    }
    let committedLargeManifest: Record<string, unknown> | null = null
    if (largeClaimed) {
      try {
        const ending = typesNow(false)
        const saved = Object.values(counts).reduce((sum, count) => sum + count, 0)
        const status = failures ? (saved ? "CompletedWithWarnings" : "Failed") : nothingRead(ending) ? "Failed" : "Success"
        // In a split run the final ordinary manifest is the run's record, so only its commit can leave the
        // run unconfirmed; an ambiguous large commit is a failure of the large types below.
        const largeManifest = manifest(status, this.now(), outcomesNow(status, this.now(), false), {}, largeFolder)
        if (!mixed && status === "Success") await prepareCopy(largeManifest)
        await commitManifest(largeFolder, largeManifest, !mixed)
        committedLargeManifest = largeManifest
      } catch (error) {
        network.signal.throwIfAborted()
        // Without their inventory the uploaded snapshots cannot be opened, so none of them counts as saved,
        // in the run's totals or in each type's own result.
        for (const type of largeTypes) { counts[type.folder] = 0; result(type.folder).saved = 0 }
        // The snapshots are unusable without their committed inventory, including when
        // storage refuses the write or the large container is missing.
        const signInRequired = error instanceof TokenError && causedBy(error, "SignInRequiredError")
        const storageRefused = error instanceof LargeStorageError && (error.status === 403 || error.status === 404)
        const reason = signInRequired || storageRefused ? error.message : "The directory inventory could not be saved to large backup storage."
        for (const type of largeTypes) {
          if (endedTypes.has(type.folder) || settled.get(type.folder)?.outcome === "failed") continue
          endedTypes.add(type.folder)
          failures++
          largeCommitFailures++
          failedTypes.push(type.folder)
          Object.assign(result(type.folder), { state: "unreadable", reason, errors: [reason] })
          settle(type.folder, { outcome: "failed", error: reason })
          if (!signInRequired) this.write(job, `Could not save ${type.label}: ${reason}`, "warning")
        }
        if (signInRequired) throw error
        // A large-only run has no other record: without its manifest there is no backup, so the run fails.
        // Only a 403 or 404 carries the provisioning guidance; another failure is reported as what it was.
        // An ended sign-in keeps its own handling; anything else, including a commit that got no answer,
        // is reported with the inventory-save reason.
        if (!mixed) {
          if (error instanceof TokenError || (error instanceof LargeStorageError && (error.status === 403 || error.status === 404))) throw error
          const status = error instanceof LargeStorageError ? error.status : undefined
          throw new StorageError(`${reason}${status ? ` Storage returned ${status}.` : ""}`, { cause: error })
        }
      }
    }
    const ended = this.now()
    const totalPolicies = policyCount(counts)
    const saved = Object.values(counts).reduce((sum, count) => sum + count, 0)
    const inventory = Object.entries(counts).filter(([folder, count]) => count > 0 && typeForFolder(folder)?.inventory)
    // Every selected type was left out, so the backup holds nothing: that is a failure, although no single read failed.
    // A run with failures keeps its status and its message as they were.
    const ending = typesNow(false)
    const unread = failures === 0 && nothingRead(ending) ? nothingReadReason(ending, { mode: tokens.mode, settingsPage: SERVICES_PAGE }) : null
    // A split run whose only failures come from its large inventory commit keeps its ordinary half, even
    // an empty one, so it reports warnings; any other run that saved nothing failed.
    // The ordinary half stands only when it read something: a type saved or confirmed not configured. A
    // refused ordinary list is a skip, so a run with only that and a failed large commit saved nothing.
    const ordinaryRead = ending.some(type => typeForFolder(type.folder)?.volume !== "large" && (type.outcome === "saved" || type.outcome === "notConfigured"))
    const ordinaryStands = mixed && largeCommitFailures > 0 && failures === largeCommitFailures && ordinaryRead
    const status = failures > 0 ? (saved === 0 && !ordinaryStands ? "Failed" : "CompletedWithWarnings") : unread ? "Failed" : "Success"
    const outcomes = outcomesNow(status, ended, false)
    // A split run's last manifest also names the run's own status. It is written only once the large
    // phase ended, committed or not, so audit recovery can confirm the run from it.
    const metadata = manifest(status, ended, outcomes, { ...(unread ? { Error: unread } : {}), ...(mixed ? { RunStatus: status, RunCounts: { saved: totalPolicies, failures } } : {}) })

    if (!isLargeBackup(backupFolder)) {
      try {
        if (status === "Success") await prepareCopy(metadata, committedLargeManifest ?? undefined)
        await commitManifest(backupFolder, metadata)
      } catch (error) {
        // A split run replaces its early ordinary manifest. Storage with an immutability policy or legal
        // hold refuses that overwrite, so the run's own record is created once beside it instead, and
        // audit recovery confirms the run from it. An unanswered commit stays unconfirmed as before.
        if (!mixed || job.commitUnconfirmed || !(error instanceof ImmutableBlobError)) throw error
        try {
          await commitManifest(backupFolder, { BackupFolder: backupFolder, TenantId: metadata.TenantId, RunId: metadata.RunId, AuthMode: metadata.AuthMode, CompletedAt: metadata.CompletedAt, EndTime: metadata.EndTime, Duration: metadata.Duration, DurationSeconds: metadata.DurationSeconds, RunStatus: status, RunCounts: { saved: totalPolicies, failures }, LargeBackupOutcomes: metadata.LargeBackupOutcomes }, true, BACKUP_RUN_RECORD_FILE)
        } catch { throw error }
        this.write(job, "Storage refused replacing the backup manifest, so this run's result was saved in its own record.", "warning")
      }
    }
    stopped.committed = true
    this.conclude(job, outcomes)

    // Only a complete backup may replace older ones: if policies could not be read (for
    // example after a permission change), keep every existing backup.
    let retentionWarnings = 0
    const trustedStart = trustedTimeAt(startedTick)
    if (trustedStart.ok && started.getTime() > trustedStart.time + HOUR_MS) {
      // Mark the committed halves separately so either can be discovered on its own.
      for (const folder of [backupFolder, ...(mixed && committedLargeManifest ? [largeFolder] : [])]) {
        if (!await this.markUntrustedTime(job, isLargeBackup(folder) ? largeStorage : storage, folder)) retentionWarnings++
      }
    }
    // The Backup Reader cannot delete from Azure Storage. The next backup with an admin's sign-in applies
    // retention to every backup of the tenant, Backup Reader backups included, with the same protections.
    const deletesAllowed = local || tokens.mode === "delegated"
    const complete = !retry && (mixed ? coverageOf(outcomes.types.filter(type => typeForFolder(type.folder)?.volume !== "large")) === "complete" : failures === 0 && !unread && Object.values(largeItems).every(index => index.complete))
    let held: boolean | "follower" | "unconfirmed" | "unknown" | undefined
    try { held = this.deps.holdRetention?.(job.tenantId, job.id) } catch { held = "unknown" }
    // Taken before anything waits: a change of the settings from here on stops the cleanup.
    const retentionRule = () => JSON.stringify([this.deps.retentionDays?.(job.tenantId) ?? 0, this.deps.retentionTiers?.(job.tenantId)])
    const plannedRule = retentionRule()
    const tierPolicy = this.deps.retentionTiers?.(job.tenantId)
    let days = this.deps.retentionDays?.(job.tenantId) ?? 0
    const governed = deletesAllowed && complete && !held && this.deps.governedRetention
      ? await this.deps.governedRetention(job.tenantId, job.storageAccountName).catch(() => 0) : undefined
    if (governed !== undefined) days = Number.isSafeInteger(governed) && governed > 0 ? governed : 0
    else if (!local && deletesAllowed && complete && !held && days > 0 && this.deps.sharedRetention) {
      try {
        const shared = await this.deps.sharedRetention(job.tenantId, job.storageAccountName, days)
        // A shared policy may only extend this profile's retention, never shorten it.
        days = Number.isSafeInteger(shared) && shared >= days ? shared : 0
      } catch { days = 0 }
      if (!days) this.write(job, "Kept older backups. Check the Windows service policy and its pending copies.", "info")
    }
    if (!deletesAllowed && complete && days > 0) {
      this.write(job, "Older backups were kept: the Backup Reader cannot delete from Azure Storage. The next backup made with an admin's sign-in removes expired ones.", "info")
    } else if (held === "follower" && complete && tokens.mode === "delegated") {
      this.write(job, "Older backups were kept because this profile does not manage Azure cleanup. Check Azure settings sync.", "info")
    } else if (held && complete && days > 0) {
      if (held === "unconfirmed") this.write(job, "Older backups were kept because the Azure settings publisher could not be confirmed. Open TenuVault and check Azure settings sync.", "info")
      else if (held === "unknown") this.write(job, "Kept older backups. Check the Windows service policy and its pending copies.", "info")
      else this.write(job, "Older backups were kept while secondary copies await staging.", "info")
    } else if (deletesAllowed && complete && days > 0) {
      const retentionNetwork = new NetworkCircuit(3 * concurrency, signal, deadline)
      const limits = local ? undefined : this.deps.retentionLimits ?? RETENTION_LIMITS
      const retentionStorage = new BlobWriter(fetchImpl, request.storageAccountName, storageToken, retentionNetwork)
      const timeProgressKey = `${job.tenantId}/${job.storageAccountName}/${isLargeBackup(backupFolder)}`
      try {
        signal.throwIfAborted()
        if (Date.now() >= deadline) throw new Error("Backup job deadline reached")
        const startClock = trustedTimeAt(startedTick)
        if (!startClock.ok) throw new RetentionClockError(startClock.reason, startClock.untrustedSource)
        checkRetentionClock(started.getTime(), startClock.time)
        const checkClock = () => {
          const currentClock = trustedTimeAt()
          if (!currentClock.ok) throw new RetentionClockError(currentClock.reason, currentClock.untrustedSource)
          checkRetentionClock(this.now().getTime(), currentClock.time)
          return currentClock.time
        }
        const now = checkClock()
        this.updateTimeDeferral(timeProgressKey, false)
        const keyFingerprint = limits ? this.deps.recoveryKeyFingerprint?.() : undefined
        const pending: PendingCleanup[] = []
        const current = isLargeBackup(backupFolder) ? committedLargeManifest : metadata
        const written = new Map<string, Record<string, unknown>>()
        if (current) written.set(backupFolder, current)
        if (mixed && committedLargeManifest) written.set(largeFolder, committedLargeManifest)
        const tiers = await this.tierCopies(job, retentionStorage, governed === undefined ? tierPolicy : undefined, written, retentionNetwork.signal, now, limits, days)
        const unreadableOlder = await this.applyRetention(job, retentionStorage, backupFolder, current, pending, retentionNetwork.signal, now, keyFingerprint, limits, mixed, committedLargeManifest, days, tiers)
        let unreadableLarge = 0
        if (mixed && committedLargeManifest) {
          unreadableLarge = await this.applyRetention(job, retentionStorage, largeFolder, committedLargeManifest, pending, retentionNetwork.signal, now, keyFingerprint, limits, mixed, undefined, days, tiers)
        }
        const checkRule = () => { if (this.deps.retentionRevoked?.(job.id) || retentionRule() !== plannedRule) throw new RetentionSettingsError() }
        const beforeDelete = () => {
          checkClock()
          checkRule()
          if (limits && keyFingerprint !== this.deps.recoveryKeyFingerprint?.()) throw new Error("The recovery key changed during retention")
        }
        if (pending.length && this.deps.governedRetention &&
          await this.deps.governedRetention(job.tenantId, job.storageAccountName) !== governed) throw new RetentionSettingsError()
        beforeDelete()
        let deletionWarnings = 0
        for (const apply of pending) deletionWarnings += await apply(beforeDelete, checkRule)
        if (tiers?.count) this.write(job, `Kept ${tiers.count} older backup${tiers.count === 1 ? "" : "s"} for monthly or yearly retention.`, "info")
        if (tiers?.unread) {
          retentionWarnings++
          this.write(job, `Could not read ${tiers.unread} backup${tiers.unread === 1 ? "" : "s"}. Every backup from the same month or year was kept.`, "warning")
        }
        const policyEnd = this.latestPolicyEnd.get(job)
        if (policyEnd) this.write(job, `The latest immutability policy of expired backups ends on ${new Date(policyEnd).toISOString().slice(0, 10)}.`, "info")
        if (unreadableOlder || unreadableLarge || deletionWarnings) retentionWarnings++
      } catch (error) {
        retentionWarnings++
        if (error instanceof RetentionClockError) {
          this.write(job, error.message, "warning")
          if (error.untrustedSource) {
            const attempts = this.updateTimeDeferral(timeProgressKey, true)
            if (attempts >= 3) {
              this.write(job, `Retention has repeatedly kept older backups because it could not verify Microsoft time for ${attempts} consecutive runs. Check any network proxy or storage configuration and the backup log.`, "warning")
            }
          }
        } else if (error instanceof RetentionBudgetError) {
          this.write(job, "Retention reached its storage budget. Older backups will be reconsidered on the next run.", "warning")
        } else if (signal.aborted || Date.now() >= deadline) {
          this.write(job, "Retention was interrupted; older backups are cleaned up on the next run", "warning")
        } else if (retentionNetwork.signal.aborted) {
          this.write(job, "Old backups were not removed because the network stopped responding. They will be reconsidered on the next run.", "warning")
        } else if (error instanceof InventoryDamagedError && error.inventoryIncomplete) {
          const count = error.unreadableFiles
          const files = count === undefined ? "some files" : `${count} ${count === 1 ? "file" : "files"}`
          this.write(job, `Retention cleanup is paused because ${files} in the backup folder cannot be read. New backups can continue. Older backups are kept to protect the last readable copy. Review the affected files in Backup & Restore.`, "warning")
        } else if (error instanceof InventoryDamagedError) {
          this.write(job, `Retention is paused. ${error.message}`, "warning")
        } else {
          this.write(job, `Could not remove old backups: ${(error instanceof Error ? error.message : String(error)).replace(/\.$/, "")}. They will be reconsidered on the next run.`, "warning")
        }
      }
    } else if (!complete && !retry) {
      this.write(job, "Older backups were kept because this backup is incomplete.", "info")
      if (!latestObservation && (this.deps.retentionDays?.(job.tenantId) ?? 0) > 0) {
        this.write(job, NO_TRUSTED_TIME, "warning")
        retentionWarnings++
      }
    }

    job.failures = failures
    job.totalPolicies = totalPolicies
    results.totalPolicies = totalPolicies
    job.failedTypes = [...failedTypes]
    if (expiringCredentials.length) job.expiringCredentials = expiringCredentials
    job.status = status === "Failed" ? "Failed" : "Completed"
    // Types that were left out are an answer, or were left out before any request: only failed reads can mean that Microsoft was out of reach.
    if (job.status === "Failed" && failures > 0 && !outcome.answered && !outcome.otherFailures) job.unreachable = true
    const maskedForReader = maskedItems.filter(item => !item.NeedsRestoreAccess)
    if (maskedItems.some(item => item.NeedsRestoreAccess)) {
      const message = "Encrypted value not saved: needs restore access."
      results.notices.push({ level: "info", message })
      this.write(job, message, "info")
    }
    if (maskedForReader.length) {
      this.write(job, `Saved ${maskedForReader.length} object${maskedForReader.length === 1 ? "" : "s"} with encrypted OMA-URI values masked (****): Microsoft refused the plain-text read, so these copies cannot be restored. A manual backup with your sign-in captures them when Microsoft returns the values.`, "warning")
    }
    const warnings = failures + retentionWarnings + (groupWarning ? 1 : 0) + (archiveWarning ? 1 : 0) + (maskedForReader.length ? 1 : 0)
    results.warnings = warnings
    if (groupWarning) results.assignedGroupsIncomplete = true
    if (unread) {
      // The reason is the job's error, so the result, the schedule and the notification show it like any other failure's.
      job.progressMessage = "Backup failed: nothing could be read"
      job.exception = unread
      this.write(job, `Backup failed: ${unread.charAt(0).toLowerCase()}${unread.slice(1)}`)
      return
    }
    const label = retry ? "Retry" : "Backup"
    job.progressMessage =
      job.status === "Failed" ? `${label} failed: no policies could be saved` : warnings > 0 ? `${label} completed with ${warnings} warning${warnings === 1 ? "" : "s"}` : `${label} completed successfully`
    const extra = inventory.map(([folder, count]) => ` and ${count} ${typeForFolder(folder)!.label}`).join("")
    this.write(job, `Backup completed: ${totalPolicies} policies${extra} in ${metadata.Duration}.`)
  }

  /**
   * Writes the manifest of a run that stopped after claiming its folder, with status Failed, or
   * Cancelled when the user cancelled it, so every list names the backup and its trigger and
   * retention can remove it like any other backup of this tenant. Readers never treat a failed or
   * cancelled backup as complete. The write only creates: it
   * never replaces a manifest that is already there. It goes around the run's fetch, so it cannot
   * change how the failure was classified, and it gives up after FAILED_MANIFEST_GRACE_MS.
   */
  private async recordStopped(job: BackupJob, request: BackupRequest, tokens: RunTokens, metadata: Record<string, unknown>): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new RequestTimeoutError("The storage did not answer in time.")), FAILED_MANIFEST_GRACE_MS)
    timer.unref?.()
    const deadline = Date.now() + FAILED_MANIFEST_GRACE_MS
    const network = new NetworkCircuit(3, controller.signal, deadline)
    const token = isLocalAccount(request.storageAccountName) ? async () => "" : () => tokenOrStop(tokens.storage)
    const storage = new BlobWriter(this.deps.fetch, request.storageAccountName, token, network)
    const recorded = metadata.Status === "Cancelled" ? "cancelled" : "failed"
    try {
      await storage.put(`${metadata.BackupFolder ?? job.backupFolder}/metadata.json`, serializeManifest(metadata), undefined, true)
      this.write(job, `Recorded this backup as ${recorded}. The policies it saved stay in storage but are never offered as a complete backup.`)
    } catch (error) {
      if (error instanceof BlobClaimError) this.write(job, "This backup already has a manifest, so it was left as it is.")
      else {
        // The circuit's own deadline error names the job deadline; this write has its own, shorter one.
        const reason = controller.signal.aborted || Date.now() >= deadline ? "The storage did not answer in time" : (error instanceof Error ? error.message : String(error)).replace(/\.$/, "")
        this.write(job, `Could not record this backup as ${recorded}: ${reason}. It is listed as incomplete.`)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** The monthly and yearly copies of this run, or undefined when both tiers are off. Only reads. */
  private async tierCopies(job: BackupJob, storage: BlobWriter, policy: RetentionPolicy | undefined, written: Map<string, Record<string, unknown>>, signal: AbortSignal, now: number, limits: RetentionLimits | undefined, days: number): Promise<TierCopies | undefined> {
    if (days <= 0 || !(policy?.retentionMonths || policy?.retentionYears)) return undefined
    const metered = () => limits ? storage.withBudget(new RetentionBudget(limits)) : storage
    // Folders of older runbooks are never copies, but show whether another tenant uses the storage.
    const ordinary = await metered().list("", "/")
    // Only a run with large types cleans up large backups, so unavailable large storage never stops the others.
    const large = [...written.keys()].some(isLargeBackup) ? await metered().list("backup-large-", "/", LARGE_BACKUP_CONTAINER, true) : { blobs: [], prefixes: [] }
    const marked = new Set([...ordinary.blobs, ...large.blobs].map(untrustedTimeFolder))
    const names = [...ordinary.prefixes.map(prefix => prefix.slice(0, -1)), ...[...large.prefixes, ...large.blobs].map(name => name.split("/")[0]!).filter(isLargeBackup)]
    const folders: string[] = []
    const undated: string[] = []
    for (const folder of new Set(names)) {
      const parsed = parseBackupName(folder)
      if (!parsed || written.has(folder)) continue
      const time = Date.parse(parsed.timestamp)
      if (datedInFuture(time, now, marked.has(folder)) || retentionBackupTime(folder) === null) undated.push(folder)
      else folders.push(folder)
    }
    const started = new Set<string>()
    const uncertain = new Set<string>()
    for (const large of new Set([...written.keys()].map(isLargeBackup))) {
      const key = `${job.tenantId}/${job.storageAccountName}/${large}`
      const { deletions } = readRetentionProgress(this.deps.retentionProgress?.get(key) ?? this.retentionProgress.get(key))
      for (const journal of Object.values(deletions ?? {})) {
        let incomplete = journal.deleted.length > 0 || Boolean(journal.absent?.length)
        // A run that ended abruptly did not record its last deletes.
        if (!incomplete) {
          try {
            const listed = new Set<string>()
            for (const prefix of journal.prefixes) for (const name of (await metered().listFolder(prefix)).blobs) listed.add(name)
            incomplete = Object.keys(journal.remaining).some(name => !listed.has(name))
          } catch (error) {
            if (!unreadableForRetention(error, signal)) throw error
            for (const prefix of journal.prefixes) uncertain.add(prefix.slice(0, -1))
          }
        }
        if (incomplete) for (const prefix of journal.prefixes) started.add(prefix.slice(0, -1))
      }
    }
    return selectTierCopies({
      policy, days, now, folders, undated, written, started, uncertain,
      tenant: job.tenantId.toLowerCase(),
      read: (folder, file) => readForRetention(metered(), `${folder}/${file}`, signal),
      each: (entries, task) => pool(entries, CONCURRENCY, task, signal),
    })
  }

  /**
   * Deletes backup folders older than the retention period, never the one just written, and never the
   * newest backup that holds a type the current backup left out: a backup of fewer types must not
   * age out the only copy of the others. Another tenant's backups are never deleted.
   * Owned remnants expire after seven extra recovery days. Unverifiable remnants stay for manual
   * review. Ordinary backups with no companion keep their existing retention rules. A manifest that
   * names no tenant is placed by the folder's ownership marker. Backups that record no tenant in
   * either count as this tenant's unless the container also holds a backup recorded as another
   * tenant's, or one whose metadata or marker cannot be read.
   */
  private async applyRetention(job: BackupJob, storage: BlobWriter, current: string, written: Record<string, unknown> | null, pending: PendingCleanup[], signal: AbortSignal, now: number, keyFingerprint?: string, limits?: RetentionLimits, mixed = false, writtenCompanion?: Record<string, unknown> | null, days = this.deps.retentionDays?.(job.tenantId) ?? 0, tiers?: TierCopies): Promise<number> {
    if (days <= 0) return 0
    const cutoff = now - days * DAY_MS
    const metered = () => limits ? storage.withBudget(new RetentionBudget(limits)) : storage
    const discovery = metered()
    // Large discovery lists only root records, not the flat inventory of policy and relationship blobs.
    const ordinary = isLargeBackup(current) ? { blobs: [], prefixes: [] } : await discovery.list("backup-", "/")
    const large = isLargeBackup(current) ? await discovery.list("backup-large-", "/", LARGE_BACKUP_CONTAINER, true) : { blobs: [], prefixes: [] }
    const marked = new Set([...ordinary.blobs, ...large.blobs].map(untrustedTimeFolder).filter(isBackupName))
    let markerWarnings = 0
    const clearMarker = async (folder: string, writer: BlobWriter): Promise<boolean> => {
      const result = await this.clearUntrustedTime(job, writer, folder, signal)
      if (result !== "cleared") markerWarnings++
      return result === "cleared"
    }
    for (const folder of marked) {
      const parsed = parseBackupName(folder)
      if (!parsed || Date.parse(parsed.timestamp) > now) continue
      if (await clearMarker(folder, metered())) marked.delete(folder)
    }
    const largePrefixes = [...new Set([...large.prefixes, ...large.blobs.map(name => `${name.split("/")[0]}/`)])].filter(isLargeBackup)
    const prefixes = [...ordinary.prefixes, ...largePrefixes]
    const allBackups = [...new Set(prefixes)]
      .flatMap(prefix => {
        const folder = parseBackupName(prefix.slice(0, -1))
        return !folder || !folder.name.startsWith("backup-") || folder.name === current ? [] : [{ prefix, time: Date.parse(folder.timestamp) }]
      })
    const protectedTime = async (folder: string, writer: BlobWriter): Promise<boolean> => {
      const folderTime = Date.parse(parseBackupName(folder)!.timestamp)
      if (marked.has(folder)) {
        if (folderTime > now) return true
        if (!await clearMarker(folder, writer)) return true
        marked.delete(folder)
        return false
      }
      if (await writer.readJson(untrustedTimeMarker(folder))) {
        if (folderTime > now) {
          marked.add(folder)
          return true
        }
        if (!await clearMarker(folder, writer)) {
          marked.add(folder)
          return true
        }
        return false
      }
      if (folderTime <= now + HOUR_MS) return false
      if (!await this.markUntrustedTime(job, writer, folder)) markerWarnings++
      marked.add(folder)
      return true
    }
    const ordered: typeof allBackups = []
    const ignored: typeof allBackups = []
    for (const backup of allBackups) {
      const folder = backup.prefix.slice(0, -1)
      if (marked.has(folder) || backup.time > now + HOUR_MS) {
        ignored.push(backup)
        if (!marked.has(folder)) {
          if (await this.markUntrustedTime(job, metered(), folder)) marked.add(folder)
          else markerWarnings++
        }
      } else {
        ordered.push(backup)
      }
    }
    ordered.sort((a, b) => b.time - a.time || b.prefix.localeCompare(a.prefix))

    const latestPrefix = `${current}/`
    const existingPrefixes = new Set([latestPrefix, ...ordered.map(backup => backup.prefix), ...ignored.map(backup => backup.prefix)])
    const currentIsLarge = isLargeBackup(current)
    const cursorKey = `${job.tenantId}/${job.storageAccountName}/${currentIsLarge}`
    const persisted = this.deps.retentionProgress
    let savedProgress = persisted?.get(cursorKey) ?? this.retentionProgress.get(cursorKey)
    const state = readRetentionProgress(savedProgress)
    const saveProgress = () => {
      if (state.deletions && Object.keys(state.deletions).length === 0) delete state.deletions
      for (const prefix of Object.keys(state.reviews)) {
        if (isLargeBackup(prefix) === currentIsLarge && !existingPrefixes.has(prefix)) delete state.reviews[prefix]
      }
      if (state.latest && !existingPrefixes.has(state.latest)) delete state.latest
      if (state.newest && !existingPrefixes.has(state.newest)) {
        if (state.newestCompanion) {
          delete state.reviews[state.newestCompanion]
          delete state.newestCompanion
        }
        delete state.newest
      }
      const hasDeletions = Boolean(state.deletions && Object.keys(state.deletions).length > 0)
      if (!limits && !hasDeletions && !state.timeAttempts && !state.leaseFailures) {
        if (savedProgress) {
          this.retentionProgress.delete(cursorKey)
          persisted?.delete(cursorKey)
          savedProgress = undefined
        }
        return
      }
      const empty = !state.cursor && !state.latest && !state.newest && !state.newestCompanion && !state.latestAttempts && !state.timeAttempts && !state.leaseFailures
        && Object.keys(state.reviews).length === 0 && !hasDeletions
      const value = JSON.stringify(state)
      if (value === savedProgress) return
      if (empty) {
        this.retentionProgress.delete(cursorKey)
        if (savedProgress) persisted?.delete(cursorKey)
        savedProgress = undefined
      } else {
        this.retentionProgress.set(cursorKey, value)
        persisted?.set(cursorKey, value)
        savedProgress = value
      }
    }
    let latestCompanionPrefix: string | undefined
    const advance = () => {
      if (start + limit < ordered.length) state.cursor = backups.at(-1)?.prefix
      else {
        delete state.cursor
        const hasPendingFresh = Object.values(state.deletions ?? {}).some(entry => Boolean(entry.fresh && Object.keys(entry.fresh).length > 0))
        if (!hasPendingFresh) {
          if (state.latest) {
            delete state.reviews[state.latest]
            delete state.latest
          }
          if (latestCompanionPrefix) delete state.reviews[latestCompanionPrefix]
          if (state.newest) {
            delete state.reviews[state.newest]
            delete state.newest
          }
          if (state.newestCompanion) {
            delete state.reviews[state.newestCompanion]
            delete state.newestCompanion
          }
        }
      }
      if (state.cursor) this.write(job, "Retention will continue reviewing older backups on the next run.", "info")
      saveProgress()
    }
    // Retry folders have a separate prefix, so chronological order can differ from name order.
    const cursor = state.cursor
    const cursorDate = cursor ? parseBackupName(cursor.replace(/\/$/, "")) : null
    const cursorTime = cursorDate ? Date.parse(cursorDate.timestamp) : undefined
    const after = cursor ? ordered.findIndex(backup => cursorTime === undefined || backup.time === cursorTime
      ? backup.prefix < cursor
      : backup.time < cursorTime) : 0
    const start = after < 0 ? 0 : after
    const limit = !limits ? ordered.length : !mixed ? limits.candidates : isLargeBackup(current) ? Math.floor(limits.candidates / 2) : Math.ceil(limits.candidates / 2)
    const backups = ordered.slice(start, start + limit)

    if (!backups.length && !Object.keys(state.deletions ?? {}).length) return markerWarnings
    // Who each backup belongs to. Every metadata file is read first, because backups from versions
    // that did not record the tenant count as this tenant's only while no backup names another one.
    const tenant = job.tenantId.toLowerCase()
    const owners: Array<{ metadata: Record<string, unknown> | null; owner: "this" | "other" | "untagged"; claim?: OwnershipFile } | null> = Array.from({ length: backups.length }, () => null)
    const review = (prefix: string) => state.reviews[prefix] ??= { files: {}, attempts: 0 }
    const noteRepeatedFailure = (prefix: string) => {
      const progress = review(prefix)
      progress.attempts++
      if (progress.attempts >= 3) this.write(job, `Retention has repeatedly kept backup ${prefix} because it could not finish its retention review. Review its storage and the backup log.`, "warning")
    }
    const unreadable = new Set<number>()
    let unreadableReason = ""
    // Unknown ownership makes the container shared. Only explicitly owned candidates can still be removed.
    const readFile = (writer: BlobWriter, name: string) => readForRetention(writer, name, signal)
    const candidateWriters = backups.map(metered)
    let hasNonConflictUnreadable = false
    await pool(backups.map((backup, index) => ({ backup, index })), CONCURRENCY, async ({ backup, index }) => {
      let claim: OwnershipFile | undefined
      let timedOut: OwnershipFile | undefined
      const { manifest, owner } = await resolveBackupOwnership(async (file) => {
        // Another read of this candidate cannot make a timed-out manifest safe to use.
        const read = timedOut ?? await readFile(candidateWriters[index]!, `${backup.prefix}${file}`)
        if (read.kind === "unreadable" && read.error instanceof RequestTimeoutError) timedOut = read
        if (file === BACKUP_OWNER_FILE) claim = read
        return read
      }, tenant)
      const failure = manifest.kind === "unreadable" ? manifest.error : owner.kind === "unreadable" ? owner.error : null
      if (failure !== null) {
        unreadable.add(index)
        if (!(failure instanceof InventoryDamagedError && failure.recoveryConflict)) hasNonConflictUnreadable = true
        noteRepeatedFailure(backup.prefix)
        unreadableReason ||= failure instanceof Error ? failure.message : String(failure)
        return
      }
      // The marker places unfinished folders too. Remnant cleanup requires a separate app claim check.
      owners[index] = {
        metadata: manifest.kind === "found" ? manifest.metadata : null,
        claim,
        owner: owner.kind === "owned" ? "this" : owner.kind === "other" ? "other" : "untagged",
      }
    }, signal)
    if (unreadable.size > 0) {
      this.write(job, `Could not read the metadata of ${unreadable.size} older backup${unreadable.size === 1 ? "" : "s"}: ${unreadableReason.replace(/\.$/, "")}. Older backups were left in place.`, "warning")
      // An unreadable local inventory can hide the only surviving encrypted copy.
      if (!limits && hasNonConflictUnreadable) return unreadable.size + markerWarnings
      saveProgress()
    }
    if (backups.length > 0 && unreadable.size === backups.length) {
      advance()
      return unreadable.size + markerWarnings
    }
    let shared = unreadable.size > 0 || backups.length !== ordered.length || owners.some(entry => entry?.owner === "other")
    // Untagged backups can only be removed if the visible history gives no sign of a shared container.
    // A future date disqualifies a backup's contents as a replacement, but its tenant still matters.
    if (!shared && (owners.some(entry => entry?.owner === "untagged") || Object.values(state.deletions ?? {}).some(entry => entry.untagged !== false))) {
      for (const { prefix } of ignored) {
        const writer = metered()
        const { owner } = await resolveBackupOwnership(file => readFile(writer, prefix + file), tenant)
        if (owner.kind === "other" || owner.kind === "unreadable") { shared = true; break }
      }
    }

    // The latest backup is the reference for all candidates and resumes across runs using receipts
    // bound to its exact folder and file identities. A different newest backup starts fresh unless
    // an earlier selected replacement is still in progress.
    const isAnchorUnreadable = (error: unknown): boolean =>
      !signal.aborted
      && !(error instanceof RetentionBudgetError)
      && !(error instanceof InventoryDamagedError && !error.recoveryConflict)
      && !(error instanceof TokenError)
      && !(error instanceof RetentionClockError)
      && !(error instanceof RequestTimeoutError)
    const hasSavedReview = (prefix: string | undefined) => Boolean(
      prefix && (Object.keys(state.reviews[prefix]?.files ?? {}).length > 0 || state.reviews[prefix]?.complete !== undefined),
    )
    const resumedLatest = limits && state.latest && state.latest !== latestPrefix && !isFailedItemBackup(state.latest)
      ? ordered.find(backup => backup.prefix === state.latest && backup.time >= cutoff)
      : undefined
    const resumedProgress = resumedLatest ? state.reviews[resumedLatest.prefix] : undefined
    let anchorPrefix = resumedLatest && (Object.keys(resumedProgress?.files ?? {}).length > 0 || resumedProgress?.complete !== undefined)
      ? resumedLatest.prefix
      : latestPrefix
    const resumedNewest = limits && state.newest && state.newest !== latestPrefix && state.newest !== anchorPrefix && !isFailedItemBackup(state.newest)
      && (hasSavedReview(state.newest) || hasSavedReview(state.newestCompanion))
      ? ordered.find(backup => backup.prefix === state.newest && backup.time >= cutoff)
      : undefined
    if (state.newest && state.newest !== latestPrefix && !resumedNewest) {
      if (state.newest !== state.latest) delete state.reviews[state.newest]
      delete state.newest
      if (state.newestCompanion) {
        delete state.reviews[state.newestCompanion]
        delete state.newestCompanion
      }
    }
    let anchorManifest: Record<string, unknown> | null = null
    let anchorClaim: OwnershipFile | undefined
    let anchorCompanionManifest: Record<string, unknown> | null | undefined
    let newestTarget: string | undefined
    let newestTargetCompanion: string | undefined
    let unreadableAnchor: { prefix: string; error: unknown } | undefined
    if (anchorPrefix !== latestPrefix) {
      let claim: OwnershipFile | undefined
      const resolved = await resolveBackupOwnership(async file => {
        const read = await readFile(metered(), `${anchorPrefix}${file}`)
        if (file === BACKUP_OWNER_FILE) claim = read
        return read
      }, tenant)
      if (resolved.manifest.kind === "found" && resolved.owner.kind === "owned" && !isFailedItemBackup(anchorPrefix, resolved.manifest.metadata)) {
        anchorManifest = resolved.manifest.metadata
        anchorClaim = claim
        const companionId = anchorManifest.CompanionBackup
        if (typeof companionId === "string" && isLargeBackup(companionId)) {
          const companionRead = await readFile(metered(), `${companionId}/metadata.json`)
          if (companionRead.kind === "found" && companionRead.value && typeof companionRead.value === "object" && !Array.isArray(companionRead.value)) {
            anchorCompanionManifest = companionRead.value as Record<string, unknown>
          } else {
            const error = companionRead.kind === "unreadable"
              ? companionRead.error
              : new Error(companionRead.kind === "missing"
                ? `large companion manifest ${companionId}/metadata.json is missing`
                : `large companion manifest ${companionId}/metadata.json is invalid`)
            unreadableAnchor = { prefix: anchorPrefix, error }
            shared = true
            delete state.reviews[anchorPrefix]
            delete state.reviews[`${companionId}/`]
            delete state.latest
            delete state.latestAttempts
            saveProgress()
            anchorPrefix = latestPrefix
            anchorManifest = null
            anchorClaim = undefined
          }
        }
      } else {
        if (resolved.manifest.kind === "unreadable" || resolved.owner.kind === "unreadable") {
          const error = resolved.manifest.kind === "unreadable" ? resolved.manifest.error : (resolved.owner as { error: unknown }).error
          unreadableAnchor = { prefix: anchorPrefix, error }
          shared = true
        }
        delete state.reviews[anchorPrefix]
        delete state.latest
        delete state.latestAttempts
        saveProgress()
        anchorPrefix = latestPrefix
      }
    }
    if (anchorPrefix === latestPrefix) {
      if (state.latest && state.latest !== latestPrefix) {
        delete state.reviews[state.latest]
        delete state.latest
        delete state.latestAttempts
      }
      anchorManifest = written ?? await metered().readJson(`${current}/metadata.json`)
      anchorCompanionManifest = writtenCompanion
    }
    if (!anchorManifest) throw new Error("The latest backup has no readable manifest")
    let covered = new Set<string>()
    let latestProgress: ReturnType<typeof review> | undefined
    let beforeLatestFiles = 0
    let companionPrefix: string | undefined
    let companionProgress: ReturnType<typeof review> | undefined
    let beforeCompanionFiles = 0
    const replacements: Array<{ prefix: string; blobs: Map<string, string> }> = []
    // A verified policy folder says nothing about group membership. Walk newest
    // first and protect each complete group's provider just like a type provider.
    const groupProviders = new Map<string, { prefix: string; time: number }>()
    const newerGroupProvider = (id: string, time: number) => {
      const provider = groupProviders.get(id)
      return provider && provider.time > time ? provider.prefix : undefined
    }
    const addGroupCoverage = (prefix: string, half: VerifiedHalf) => {
      if (!half.completeGroups?.length) return false
      // A budget-limited review may start with a resumed anchor older than a candidate.
      const time = Date.parse(parseBackupName(prefix.slice(0, -1))!.timestamp)
      let needed = false
      for (const id of half.completeGroups) {
        if (newerGroupProvider(id, time)) continue
        groupProviders.set(id, { prefix, time })
        needed = true
      }
      return needed
    }
    const verifyCurrentAnchor = async (): Promise<Set<string>> => {
      const manifest = anchorManifest!
      const nextCovered = completeFolders(manifest)
      const anchorFolder = anchorPrefix.slice(0, -1)
      const currentCompanion = manifest.CompanionBackup
      latestProgress = limits ? review(anchorPrefix) : undefined
      beforeLatestFiles = Object.keys(latestProgress?.files ?? {}).length
      companionPrefix = typeof currentCompanion === "string" && isLargeBackup(currentCompanion) && anchorCompanionManifest && completeHalf(anchorCompanionManifest)
        ? `${currentCompanion}/` : undefined
      latestCompanionPrefix = companionPrefix
      companionProgress = limits && companionPrefix ? review(companionPrefix) : undefined
      beforeCompanionFiles = Object.keys(companionProgress?.files ?? {}).length
      replacements.length = 0
      groupProviders.clear()
      const verifiedAnchor = await verifyHalf(metered(), anchorPrefix, manifest, undefined, anchorClaim, latestProgress, keyFingerprint)
      replacements.push({ prefix: anchorPrefix, blobs: verifiedAnchor.blobs })
      addGroupCoverage(anchorPrefix, verifiedAnchor)
      if (companionPrefix && anchorCompanionManifest) {
        if (!matchingCompanions(anchorFolder, manifest, currentCompanion as string, anchorCompanionManifest)) throw new Error("The latest backup's companion does not match")
        const verifiedCompanion = await verifyHalf(metered(), companionPrefix, anchorCompanionManifest, undefined, undefined, companionProgress, keyFingerprint)
        replacements.push({ prefix: companionPrefix, blobs: verifiedCompanion.blobs })
        for (const folder of completeFolders(anchorCompanionManifest)) nextCovered.add(folder)
      }
      return nextCovered
    }
    let newestCompanionWarnings = 0
    try {
      try {
        covered = await verifyCurrentAnchor()
      } catch (error) {
        if (anchorPrefix !== latestPrefix && isAnchorUnreadable(error)) {
          const failedAnchor = anchorPrefix
          const failedCompanion = companionPrefix
          unreadableAnchor = { prefix: failedAnchor, error }
          shared = true
          delete state.reviews[failedAnchor]
          if (failedCompanion) delete state.reviews[failedCompanion]
          delete state.latest
          delete state.latestAttempts
          saveProgress()
          anchorPrefix = latestPrefix
          anchorClaim = undefined
          anchorManifest = written ?? await metered().readJson(`${current}/metadata.json`)
          anchorCompanionManifest = writtenCompanion
          if (!anchorManifest) throw new Error("The latest backup has no readable manifest")
          if (limits) {
            if (state.newest && state.newest !== latestPrefix) {
              delete state.reviews[state.newest]
              if (state.newestCompanion) delete state.reviews[state.newestCompanion]
            } else if (state.newest !== latestPrefix) {
              delete state.reviews[latestPrefix]
            }
            delete state.newest
            const fallbackCompanion = anchorManifest.CompanionBackup
            if (typeof fallbackCompanion === "string" && isLargeBackup(fallbackCompanion)) {
              const fallbackCompanionPrefix = `${fallbackCompanion}/`
              if (state.newestCompanion !== fallbackCompanionPrefix) delete state.reviews[fallbackCompanionPrefix]
            }
            delete state.newestCompanion
          }
          covered = await verifyCurrentAnchor()
        } else {
          throw error
        }
      }
      if (anchorPrefix !== latestPrefix) {
        // The anchor is a resumed older backup, so verify a newer committed backup in full before
        // any DELETE. Continue an in-progress committed newest backup across scheduled runs so
        // bounded verification finishes instead of restarting on every newly written folder.
        const verifyNewestTarget = async (
          targetPrefix: string,
          targetManifest: Record<string, unknown>,
          targetClaim: OwnershipFile | undefined,
          targetCompanionManifest: Record<string, unknown> | null | undefined,
        ) => {
          const newestProgress = limits ? review(targetPrefix) : undefined
          const companionId = targetManifest.CompanionBackup
          const targetCompanionPrefix = typeof companionId === "string" && isLargeBackup(companionId) && targetCompanionManifest ? `${companionId}/` : undefined
          const targetCompanionProgress = limits && targetCompanionPrefix ? review(targetCompanionPrefix) : undefined
          const persistNewest = () => {
            const hasNewest = Boolean(newestProgress && (Object.keys(newestProgress.files).length > 0 || newestProgress.complete !== undefined))
            if (hasNewest) state.newest = targetPrefix
            else {
              if (newestProgress) delete state.reviews[targetPrefix]
              if (state.newest === targetPrefix) delete state.newest
            }
            const hasCompanion = Boolean(targetCompanionProgress && (Object.keys(targetCompanionProgress.files).length > 0 || targetCompanionProgress.complete !== undefined))
            if (hasCompanion && targetCompanionPrefix) state.newestCompanion = targetCompanionPrefix
            else {
              if (targetCompanionPrefix && targetCompanionProgress) delete state.reviews[targetCompanionPrefix]
              if (state.newestCompanion === targetCompanionPrefix) delete state.newestCompanion
            }
          }
          try {
            const newest = await verifyHalf(metered(), targetPrefix, targetManifest, undefined, targetClaim, newestProgress, keyFingerprint)
            if (targetCompanionPrefix && targetCompanionManifest) {
              if (!matchingCompanions(targetPrefix.slice(0, -1), targetManifest, companionId as string, targetCompanionManifest)) {
                throw new Error("The newest backup's companion does not match")
              }
              await verifyHalf(metered(), targetCompanionPrefix, targetCompanionManifest, undefined, undefined, targetCompanionProgress, keyFingerprint)
            }
            if (addGroupCoverage(targetPrefix, newest)) replacements.push({ prefix: targetPrefix, blobs: newest.blobs })
            newestTarget = targetPrefix
            newestTargetCompanion = targetCompanionPrefix
            persistNewest()
          } catch (error) {
            persistNewest()
            saveProgress()
            throw error
          }
        }
        const verifyLatestNow = async () => {
          const newestManifest = written ?? await metered().readJson(`${current}/metadata.json`)
          if (!newestManifest) throw new Error("The latest backup has no readable manifest")
          await verifyNewestTarget(latestPrefix, newestManifest, undefined, writtenCompanion)
        }
        if (resumedNewest) {
          const clearResumedNewest = () => {
            delete state.reviews[resumedNewest.prefix]
            if (state.newest === resumedNewest.prefix) delete state.newest
            if (state.newestCompanion) {
              delete state.reviews[state.newestCompanion]
              delete state.newestCompanion
            }
            saveProgress()
          }
          let resumedClaim: OwnershipFile | undefined
          const resolved = await resolveBackupOwnership(async file => {
            const read = await readFile(metered(), `${resumedNewest.prefix}${file}`)
            if (file === BACKUP_OWNER_FILE) resumedClaim = read
            return read
          }, tenant)
          let resumedCompanionManifest: Record<string, unknown> | null | undefined
          let resumedManifest = resolved.manifest.kind === "found" && resolved.owner.kind === "owned" && !isFailedItemBackup(resumedNewest.prefix, resolved.manifest.metadata)
            ? resolved.manifest.metadata
            : null
          if (resumedManifest) {
            const companionId = resumedManifest.CompanionBackup
            if (typeof companionId === "string" && isLargeBackup(companionId)) {
              const companionRead = await readFile(metered(), `${companionId}/metadata.json`)
              if (companionRead.kind === "found" && companionRead.value && typeof companionRead.value === "object" && !Array.isArray(companionRead.value)) {
                resumedCompanionManifest = companionRead.value as Record<string, unknown>
              } else {
                const reason = companionRead.kind === "unreadable"
                  ? (companionRead.error instanceof Error ? companionRead.error.message : String(companionRead.error))
                  : companionRead.kind === "missing"
                    ? `large companion manifest ${companionId}/metadata.json is missing`
                    : `large companion manifest ${companionId}/metadata.json is invalid`
                shared = true
                noteRepeatedFailure(resumedNewest.prefix)
                this.write(job, `Kept backup ${resumedNewest.prefix} because its large companion ${companionId}/ could not be verified: ${reason}`, "warning")
                newestCompanionWarnings++
                resumedManifest = null
              }
            }
          }
          if (!resumedManifest) {
            clearResumedNewest()
            await verifyLatestNow()
          } else {
            try {
              await verifyNewestTarget(resumedNewest.prefix, resumedManifest, resumedClaim, resumedCompanionManifest)
            } catch (error) {
              if (isAnchorUnreadable(error)) {
                clearResumedNewest()
                await verifyLatestNow()
              } else {
                throw error
              }
            }
          }
        } else {
          await verifyLatestNow()
        }
      } else if (state.newest === latestPrefix) {
        delete state.newest
        delete state.newestCompanion
      }
      if (limits) state.latest = anchorPrefix
      delete state.latestAttempts
    } catch (error) {
      if (unreadableAnchor) {
        const reason = unreadableAnchor.error instanceof Error ? unreadableAnchor.error.message : String(unreadableAnchor.error)
        noteRepeatedFailure(unreadableAnchor.prefix)
        this.write(job, `Kept backup ${unreadableAnchor.prefix} because a file could not be verified: ${reason}`, "warning")
      }
      const madeLatestProgress = Boolean(
        (latestProgress && (Object.keys(latestProgress.files).length > beforeLatestFiles || latestProgress.complete !== undefined))
        || (companionProgress && (Object.keys(companionProgress.files).length > beforeCompanionFiles || companionProgress.complete !== undefined)),
      )
      const hasLatestProgress = Boolean(
        (latestProgress && (Object.keys(latestProgress.files).length > 0 || latestProgress.complete !== undefined))
        || (companionProgress && (Object.keys(companionProgress.files).length > 0 || companionProgress.complete !== undefined)),
      )
      if (limits && (madeLatestProgress || (error instanceof RetentionBudgetError && hasLatestProgress))) {
        state.latest = anchorPrefix
      } else if (limits && latestProgress && !Object.keys(latestProgress.files).length && !latestProgress.attempts && !latestProgress.complete) {
        delete state.reviews[anchorPrefix]
        if (state.latest === anchorPrefix) delete state.latest
      }
      if (limits && companionPrefix && companionProgress && !Object.keys(companionProgress.files).length && !companionProgress.attempts && !companionProgress.complete) {
        delete state.reviews[companionPrefix]
      }
      if (error instanceof RetentionBudgetError) {
        state.latestAttempts = (state.latestAttempts ?? 0) + 1
        saveProgress()
        if (state.latestAttempts >= 3) this.write(job, "Retention repeatedly reached its verification budget for the newest backup. Review storage size and the backup log. Older backups are kept.", "warning")
      } else if (madeLatestProgress || unreadableAnchor) {
        saveProgress()
      }
      throw error
    }

    // Types no newer backup holds yet, walking from the newest backup to the oldest.
    const uncovered = new Set(INTUNE_TYPES.map((type) => type.folder).filter((folder) => !covered.has(folder)))
    let removed = 0
    let kept = 0
    let keptForGroups = 0
    let keptForCopies = 0
    let unowned = 0
    let protectedKept = 0
    let protectedUntil = 0
    let unknownProtection = false
    let unknownContainerPolicy = false
    let keptForSnapshots = false
    let unverified = unreadable.size + newestCompanionWarnings
    let replacementChangedDuringRun: string | undefined
    const plan: Array<{
      halves: VerifiedHalf[]
      prefixes: string[]
      remnant: boolean
      /** The other half of a mixed run whose halves are cleaned up on their own. */
      companion?: string
      folders: string[]
      untagged: boolean
      replacements: Array<{ prefix: string; blobs: Map<string, string> }>
      /** Newer monthly or yearly copies that leave no room for this backup. Checked, but not leased. */
      displacing?: Array<{ prefix: string; blobs: Map<string, string> }>
      writer: BlobWriter
      resumed?: boolean
    }> = []
    const failedReviews = new Set<string>()
    const failedCopies = new Set<string>()
    const keptForReview = (prefix: string, error: unknown) => {
      signal.throwIfAborted()
      if ((error instanceof InventoryDamagedError && !error.recoveryConflict) || error instanceof TokenError || error instanceof RetentionClockError || (!limits && error instanceof RetentionManifestMismatch)) throw error
      failedReviews.add(prefix)
      if (failedCopies.has(prefix)) return
      unverified++
      noteRepeatedFailure(prefix)
      const reason = error instanceof Error ? error.message : String(error)
      const budgetReached = error instanceof RetentionBudgetError
      this.write(job, budgetReached ? `Kept backup ${prefix} because retention reached its storage budget while reviewing it.`
        : `Kept backup ${prefix} because a file could not be verified: ${reason}`, "warning")
    }
    const verify = (writer: BlobWriter, prefix: string, manifest: Record<string, unknown> | null, listing?: VerifiedHalf["listing"], expectedOwner?: OwnershipFile) =>
      verifyHalf(writer, prefix, manifest, listing, expectedOwner, limits ? review(prefix) : undefined, keyFingerprint)
    const deletionWriter = (count: number) => {
      if (!limits) return storage
      const budget = new RetentionBudget(limits)
      budget.reserveDeletes(count)
      return storage.withBudget(budget)
    }
    const remnants = { deleted: 0, deletedBytes: 0, kept: 0, keptBytes: 0, unowned: 0, unownedBytes: 0 }
    const reportRemnants = () => {
      if (remnants.deleted || remnants.kept || remnants.unowned) this.write(job, `Remnant cleanup: deleted ${remnants.deleted} halves (${remnants.deletedBytes} bytes); kept ${remnants.kept} owned halves (${remnants.keptBytes} bytes) for recovery or storage protection; kept ${remnants.unowned} unverified halves (${remnants.unownedBytes} bytes) for manual review. Recovery grace is ${REMNANT_RECOVERY_DAYS} days after the ${days}-day retention period.`, remnants.unowned ? "warning" : "info")
    }
    const protectedPrefixes = new Set<string>([latestPrefix, anchorPrefix])
    if (newestTarget) protectedPrefixes.add(newestTarget)
    if (newestTargetCompanion) protectedPrefixes.add(newestTargetCompanion)
    if (latestCompanionPrefix) protectedPrefixes.add(latestCompanionPrefix)
    if (typeof written?.CompanionBackup === "string" && isBackupName(written.CompanionBackup)) {
      protectedPrefixes.add(`${written.CompanionBackup}/`)
    }
    if (typeof anchorManifest.CompanionBackup === "string" && isBackupName(anchorManifest.CompanionBackup)) {
      protectedPrefixes.add(`${anchorManifest.CompanionBackup}/`)
    }
    // An expired backup goes only while the copy that stays for its month or year is whole.
    type Copy = { prefix: string; blobs: Map<string, string> }
    const wholeCopies = new Map<string, Copy | null>()
    const checkCopy = async (folder: string): Promise<Copy | null> => {
      const prefix = `${folder}/`
      if (failedReviews.has(prefix)) return null
      try {
        let claim: OwnershipFile | undefined
        const { manifest, owner } = await resolveBackupOwnership(async file => {
          const read = await readFile(metered(), prefix + file)
          if (file === BACKUP_OWNER_FILE) claim = read
          return read
        }, tenant)
        if (manifest.kind === "unreadable") throw manifest.error
        if (owner.kind === "unreadable") throw owner.error
        if (manifest.kind !== "found" || owner.kind === "other" || !tiers!.sameOwner(folder, owner.kind === "owned" ? "this" : owner.kind) || !tiers!.unchanged(folder, manifest.metadata)) throw new Error("its manifest changed during retention")
        return { prefix, blobs: (await verify(metered(), prefix, manifest.metadata, undefined, claim)).blobs }
      } catch (error) {
        keptForReview(prefix, error)
        failedCopies.add(prefix)
        return null
      }
    }
    /** What a deletion depends on: its replacements and the verified copies. Null when the backup has to stay. */
    const dependencies = async (prefix: string, manifest: Record<string, unknown> | null): Promise<{ replacements: Copy[]; displacing?: Copy[] } | null> => {
      const folder = prefix.slice(0, -1)
      if (!tiers) return { replacements: [...replacements] }
      if (tiers.keeps(folder, manifest)) return null
      const whole = async (folders: string[]): Promise<Copy[] | null> => {
        const copies: Copy[] = []
        for (const copy of folders) {
          if (!wholeCopies.has(copy)) wholeCopies.set(copy, await checkCopy(copy))
          const checked = wholeCopies.get(copy)
          if (!checked) return null
          copies.push(checked)
        }
        return copies
      }
      const copies = await whole(tiers.copiesFor(folder))
      const displacing = copies && await whole(tiers.displacing(folder))
      if (!copies || !displacing) {
        keptForCopies++
        return null
      }
      const add = (known: Copy[], more: Copy[]) => more.filter(copy => !known.some(({ prefix: other }) => other === copy.prefix))
      const needed = [...replacements, ...add(replacements, copies)]
      return { replacements: needed, displacing: add(needed, displacing) }
    }
    const discardJournal = (primaryPrefix: string, reason: string) => {
      if (state.deletions) delete state.deletions[primaryPrefix]
      saveProgress()
      unverified++
      this.write(job, `Discarded deletion journal for ${primaryPrefix}: ${reason}. No files were deleted through it.`, "warning")
    }
    if (state.deletions) {
      for (const prefix of Object.keys(state.deletions)) {
        if (protectedPrefixes.has(prefix)) {
          discardJournal(prefix, "journal key referenced the latest or anchor backup")
        }
      }
    }
    const blobPayloadFolder = (prefix: string, name: string): { kind: "root" } | { kind: "folder"; folder: string } | { kind: "invalid" } => {
      if (!name.startsWith(prefix)) return { kind: "invalid" }
      const rel = name.slice(prefix.length)
      if (!rel || !isSafeArchivePath(rel)) return { kind: "invalid" }
      if (rel === "metadata.json" || rel === BACKUP_OWNER_FILE || rel === BACKUP_RUN_RECORD_FILE || rel === BACKUP_ASSIGNED_GROUPS_FILE || rel === AUDIT_ARCHIVE_FILE || rel === COPY_HOLD || rel === COPY_READY) return { kind: "root" }
      const parts = rel.split("/")
      if ((parts[0] === "_index" || parts[0] === "_relations") && parts.length >= 3 && parts[1]) return { kind: "folder", folder: parts[1] }
      if (parts.length === 2 && parts[0] && parts[1] && parts[0] !== "_index" && parts[0] !== "_relations") return { kind: "folder", folder: parts[0] }
      return { kind: "invalid" }
    }
    const metadataHasItems = (metadata: Record<string, unknown>): boolean => {
      if (metadata.Items !== undefined) {
        if (!metadata.Items || typeof metadata.Items !== "object" || Array.isArray(metadata.Items)) return true
        if (Object.keys(metadata.Items).length > 0) return true
      }
      try {
        if (Object.values(largeIndexes(metadata)).some(index => index.count > 0)) return true
      } catch {
        return true
      }
      if (metadata.ItemCounts && typeof metadata.ItemCounts === "object" && !Array.isArray(metadata.ItemCounts)) {
        if (Object.values(metadata.ItemCounts as Record<string, unknown>).some(value => typeof value === "number" && value > 0)) return true
      }
      if (Array.isArray(metadata.Outcomes)) {
        if (metadata.Outcomes.some((entry: any) => typeof entry?.Saved === "number" && entry.Saved > 0)) return true
      }
      return false
    }
    const validCompanionHalf = (id: string, otherId: string, meta: Record<string, unknown> | null, claim: Record<string, unknown> | null): string | null => {
      let metaRunId: string | null = null
      if (meta) {
        if (meta.BackupFolder !== id || meta.CompanionBackup !== otherId
          || typeof meta.RunId !== "string" || !meta.RunId.trim()
          || typeof meta.TenantId !== "string" || meta.TenantId.toLowerCase() !== tenant) return null
        metaRunId = meta.RunId
      }
      let claimRunId: string | null = null
      if (claim) {
        if (claim.Source !== "TenuVault Desktop" || claim.CompanionBackup !== otherId
          || typeof claim.RunId !== "string" || !claim.RunId.trim()
          || typeof claim.TenantId !== "string" || claim.TenantId.toLowerCase() !== tenant
          || (claim.BackupFolder !== undefined && claim.BackupFolder !== id)
          || (isLargeBackup(id) && (claim.LargeInventory as { version?: unknown } | undefined)?.version !== 1)) return null
        claimRunId = claim.RunId
      }
      if (metaRunId && claimRunId && metaRunId !== claimRunId) return null
      return metaRunId ?? claimRunId
    }
    const planJournaledDeletion = async (
      primaryPrefix: string,
      backupTime: number,
      journal: DeletionJournalEntry,
      writer: BlobWriter,
      discoveredOwner?: { metadata: Record<string, unknown> | null; owner: "this" | "other" | "untagged"; claim?: OwnershipFile } | null,
    ): Promise<void> => {
      const primaryId = primaryPrefix.slice(0, -1)
      if (!primaryPrefix.endsWith("/") || !isBackupName(primaryId) || isLargeBackup(primaryPrefix) !== currentIsLarge) {
        discardJournal(primaryPrefix, "journal key is not a valid backup prefix for this pass")
        return
      }
      if ((journal.prefixes.length !== 1 && journal.prefixes.length !== 2) || journal.prefixes[0] !== primaryPrefix) {
        discardJournal(primaryPrefix, "journal prefixes do not match its key")
        return
      }
      const companionPrefix = journal.prefixes[1]
      let remnantCompanion: string | undefined
      let companionTime: number | undefined
      if (companionPrefix !== undefined) {
        const companionId = companionPrefix.slice(0, -1)
        const parsedCompanion = parseBackupName(companionId)
        companionTime = parsedCompanion ? Date.parse(parsedCompanion.timestamp) : NaN
        if (journal.remnant || isLargeBackup(primaryPrefix) || !isLargeBackup(companionPrefix)
          || !isBackupName(companionId) || companionPrefix === primaryPrefix || !Number.isFinite(companionTime)) {
          discardJournal(primaryPrefix, "journal companion prefix is not a valid large companion")
          return
        }
      }
      if (journal.prefixes.some(prefix => protectedPrefixes.has(prefix))) {
        discardJournal(primaryPrefix, "journal referenced the latest or anchor backup")
        return
      }
      if (journal.prefixes.some(prefix => ignored.some(b => b.prefix === prefix) || marked.has(prefix.slice(0, -1)))) {
        discardJournal(primaryPrefix, "journal referenced a future-dated or time-protected backup")
        return
      }
      if (journal.folders.length === 0) {
        if (journal.emptyFolders !== true) {
          discardJournal(primaryPrefix, "journal has empty folders without verified empty-candidate marker")
          return
        }
      } else if (journal.emptyFolders === true || journal.folders.some(folder => !typeForFolder(folder))) {
        discardJournal(primaryPrefix, "journal folders are inconsistent")
        return
      }
      const journalFolders = new Set(journal.folders)
      for (const path of [...Object.keys(journal.remaining), ...journal.deleted, ...(journal.absent ?? [])]) {
        const matchedPrefix = journal.prefixes.find(prefix => path.startsWith(prefix))
        if (!matchedPrefix) {
          discardJournal(primaryPrefix, `journal path ${path} is outside its prefixes`)
          return
        }
        const parsedPath = blobPayloadFolder(matchedPrefix, path)
        if (parsedPath.kind === "invalid" || (parsedPath.kind === "folder" && !journalFolders.has(parsedPath.folder))) {
          discardJournal(primaryPrefix, `journal path ${path} does not match recorded folders`)
          return
        }
      }

      // A deletion that already removed files goes on. A planned one ends if the backup became a monthly or yearly copy.
      const planned = tiers !== undefined && !journal.prefixes.some(prefix => tiers.started.has(prefix.slice(0, -1)))
      if (planned && journal.prefixes.some(prefix => tiers.selected(prefix.slice(0, -1)))) {
        delete state.deletions![primaryPrefix]
        saveProgress()
        return
      }
      const listings = new Map<string, VerifiedHalf["listing"]>()
      let listedCount = 0
      for (const prefix of journal.prefixes) {
        const listing = await writer.listFolder(prefix)
        if (new Set(listing.blobs).size !== listing.blobs.length) {
          throw new Error(`Storage listed duplicate files for ${prefix}`)
        }
        listings.set(prefix, listing)
        listedCount += listing.blobs.length
      }
      if (listedCount === 0) {
        delete state.deletions![primaryPrefix]
        saveProgress()
        return
      }

      const halfRecords = new Map<string, {
        metadata: Record<string, unknown> | null
        owner: "this" | "other" | "untagged"
        claimFile?: OwnershipFile
      }>()
      for (const prefix of journal.prefixes) {
        const listing = listings.get(prefix)!
        if (listing.blobs.length === 0) continue
        if (prefix === primaryPrefix && discoveredOwner) {
          halfRecords.set(prefix, {
            metadata: discoveredOwner.metadata,
            owner: discoveredOwner.owner,
            claimFile: discoveredOwner.claim,
          })
        } else {
          let claimFile: OwnershipFile | undefined
          const resolved = await resolveBackupOwnership(async file => {
            const read = await readFile(writer, `${prefix}${file}`)
            if (file === BACKUP_OWNER_FILE) claimFile = read
            return read
          }, tenant)
          const failure = resolved.manifest.kind === "unreadable" ? resolved.manifest.error
            : resolved.owner.kind === "unreadable" ? resolved.owner.error : null
          if (failure !== null) throw failure
          halfRecords.set(prefix, {
            metadata: resolved.manifest.kind === "found" ? resolved.manifest.metadata : null,
            owner: resolved.owner.kind === "owned" ? "this" : resolved.owner.kind === "other" ? "other" : "untagged",
            claimFile,
          })
        }
      }

      for (const [prefix, record] of halfRecords) {
        if (record.owner === "other") {
          discardJournal(primaryPrefix, `${prefix} belongs to another tenant`)
          return
        }
      }

      const readClaimRecord = async (prefix: string): Promise<Record<string, unknown> | null> => {
        const record = halfRecords.get(prefix)
        if (!record) return null
        const listing = listings.get(prefix)!
        let claimFile = record.claimFile
        if (!claimFile && listing.blobs.includes(`${prefix}${BACKUP_OWNER_FILE}`)) {
          claimFile = await readFile(writer, `${prefix}${BACKUP_OWNER_FILE}`)
        }
        if (claimFile?.kind === "unreadable") throw claimFile.error
        return claimFile?.kind === "found" && claimFile.value && typeof claimFile.value === "object" && !Array.isArray(claimFile.value)
          ? claimFile.value as Record<string, unknown>
          : null
      }

      let effectiveUntagged = false
      if (journal.remnant) {
        if (journal.untagged === true) {
          discardJournal(primaryPrefix, "remnant journal cannot be untagged")
          return
        }
        const record = halfRecords.get(primaryPrefix)
        if (record) {
          const claim = await readClaimRecord(primaryPrefix)
          if (!ownedRemnant(primaryId, tenant, claim, record.metadata)) {
            discardJournal(primaryPrefix, `${primaryPrefix} failed remnant ownership check`)
            return
          }
          const linked = claim?.CompanionBackup ?? record.metadata?.CompanionBackup
          if (isBackupName(linked) && await protectedTime(linked, writer)) {
            remnants.kept++
            return
          }
          if (isBackupName(linked)) remnantCompanion = `${linked}/`
        }
      } else if (companionPrefix !== undefined) {
        if (journal.untagged === true) {
          discardJournal(primaryPrefix, "untagged journal cannot span multiple prefixes")
          return
        }
        const companionId = companionPrefix.slice(0, -1)
        for (const [prefix, record] of halfRecords) {
          if (record.owner !== "this") {
            discardJournal(primaryPrefix, `paired backup ${prefix} is not owned by this tenant`)
            return
          }
        }
        let primaryRunId: string | null = null
        let companionRunId: string | null = null
        const primaryRecord = halfRecords.get(primaryPrefix)
        const companionRecord = halfRecords.get(companionPrefix)
        if (primaryRecord) {
          primaryRunId = validCompanionHalf(primaryId, companionId, primaryRecord.metadata, await readClaimRecord(primaryPrefix))
          if (!primaryRunId) {
            discardJournal(primaryPrefix, `${primaryPrefix} does not match recorded companion ${companionPrefix}`)
            return
          }
        }
        if (companionRecord) {
          companionRunId = validCompanionHalf(companionId, primaryId, companionRecord.metadata, await readClaimRecord(companionPrefix))
          if (!companionRunId) {
            discardJournal(primaryPrefix, `${companionPrefix} does not match recorded primary ${primaryPrefix}`)
            return
          }
        }
        if (primaryRunId && companionRunId && primaryRunId !== companionRunId) {
          discardJournal(primaryPrefix, `${companionPrefix} belongs to a different run than ${primaryPrefix}`)
          return
        }
        if (primaryRecord?.metadata && companionRecord?.metadata
          && !matchingCompanions(primaryId, primaryRecord.metadata, companionId, companionRecord.metadata)) {
          discardJournal(primaryPrefix, `${companionPrefix} is not a reciprocal companion of ${primaryPrefix}`)
          return
        }
        if (await protectedTime(companionId, writer)) {
          kept++
          return
        }
      } else {
        const primaryRecord = halfRecords.get(primaryPrefix)
        if (journal.untagged === false && primaryRecord && primaryRecord.owner !== "this") {
          discardJournal(primaryPrefix, `${primaryPrefix} has no ownership record matching owned journal`)
          return
        }
        effectiveUntagged = journal.untagged === true || primaryRecord?.owner === "untagged"
        if (effectiveUntagged && shared) {
          if (backupTime < cutoff) unowned++
          return
        }
      }

      if (journal.folders.length === 0) {
        for (const [prefix, record] of halfRecords) {
          if (record.metadata && metadataHasItems(record.metadata)) {
            discardJournal(primaryPrefix, `${prefix} metadata records items despite empty journal folders`)
            return
          }
        }
      }

      const listedAll = new Set(journal.prefixes.flatMap(prefix => listings.get(prefix)!.blobs))
      const missing = Object.keys(journal.remaining).filter(name => !listedAll.has(name))
      const missingRel = missing.map(name => (name.startsWith(primaryPrefix) ? name.slice(primaryPrefix.length) : name))
      if (missing.length > 0) {
        journal.absent = [...new Set([...(journal.absent ?? []), ...missing])]
        saveProgress()
        this.write(job, `Journaled files in backup ${primaryPrefix} were already absent (${missingRel.join(", ")}). Re-verifying replacement coverage before continuing.`, "warning")
      }

      const expired = journal.remnant
        ? backupTime < cutoff - REMNANT_RECOVERY_DAYS * DAY_MS
        : backupTime < cutoff && (companionTime === undefined || companionTime < cutoff)
      // A deletion interrupted before the group file was removed must meet the
      // same protection on resume, including journals created before 0.6.6.
      const groupPath = primaryPrefix + BACKUP_ASSIGNED_GROUPS_FILE
      const neededProviders = new Set<string>()
      if (expired && listedAll.has(groupPath)) {
        const saved = await writer.readForRetention(groupPath)
        const file = parseAssignedGroupsFile(saved.value)
        if (!file || saved.etag !== journal.remaining[groupPath]) throw new Error("The assigned groups file changed during retention.")
        for (const group of Object.values(file.groups)) {
          if (!hasCompleteMembership(group)) continue
          const provider = newerGroupProvider(group.id, backupTime)
          if (!provider) {
            keptForGroups++
            return
          }
          neededProviders.add(provider)
        }
      }
      const coveredNow = journal.folders.every(folder => !uncovered.has(folder) && Boolean(typeForFolder(folder)))
      if (!expired || !coveredNow) {
        if (missing.length > 0) {
          this.write(job, `Kept the remaining files in backup ${primaryPrefix} because replacement coverage is not verified after missing files (${missingRel.join(", ")}).`, "warning")
        }
        if (journal.remnant) remnants.kept++
        else kept++
        return
      }
      if (missing.length > 0) {
        const freshCovered = new Set<string>()
        let freshAnchorOk = false
        for (const replacement of replacements) {
          const clearFreshEntry = () => {
            if (journal.fresh && Object.hasOwn(journal.fresh, replacement.prefix)) {
              delete journal.fresh[replacement.prefix]
              if (Object.keys(journal.fresh).length === 0) delete journal.fresh
              saveProgress()
            }
          }
          try {
            let freshClaim: OwnershipFile | undefined
            const resolved = await resolveBackupOwnership(async file => {
              const read = await readFile(metered(), `${replacement.prefix}${file}`)
              if (file === BACKUP_OWNER_FILE) freshClaim = read
              return read
            }, tenant)
            if (resolved.manifest.kind !== "found" || resolved.owner.kind === "unreadable" || resolved.owner.kind === "other") {
              clearFreshEntry()
              continue
            }
            if (resolved.owner.kind === "untagged" && shared) {
              clearFreshEntry()
              continue
            }
            if (replacement.prefix === latestPrefix && written && JSON.stringify(resolved.manifest.metadata) !== JSON.stringify(written)) {
              clearFreshEntry()
              continue
            }
            if (replacement.prefix === latestCompanionPrefix && writtenCompanion && JSON.stringify(resolved.manifest.metadata) !== JSON.stringify(writtenCompanion)) {
              clearFreshEntry()
              continue
            }
            const freshWriter = metered()
            const freshListing = await freshWriter.listFolder(replacement.prefix)
            const sortedExpected = [...replacement.blobs.entries()].sort(([a], [b]) => a.localeCompare(b))
            const sortedListed = [...freshListing.blobs].sort().map(name => [name, freshListing.etags.get(name) ?? null])
            const binding = retentionIdentity([
              "fresh-journal",
              replacement.prefix,
              sortedExpected,
              sortedListed,
              resolved.manifest.metadata,
              freshClaim ?? null,
              keyFingerprint ?? null,
              [...(journal.absent ?? [])].sort(),
            ])
            const existingFresh = journal.fresh?.[replacement.prefix]
            let resetFresh = false
            let freshEntry: FreshVerificationProgress
            if (existingFresh && existingFresh.binding === binding) {
              freshEntry = existingFresh
            } else {
              freshEntry = { binding, files: {} }
              if (existingFresh) {
                journal.fresh![replacement.prefix] = freshEntry
                resetFresh = true
              }
            }
            const uniqueListed = new Set(freshListing.blobs)
            const hasAllListedEtags = uniqueListed.size === freshListing.blobs.length
              && freshListing.blobs.every(name => Boolean(freshListing.etags.get(name)))
            let verifiedBlobs: Map<string, string>
            if (freshEntry.done && hasAllListedEtags
              && sameIdentities(replacement.blobs, new Map(freshListing.blobs.map(name => [name, freshListing.etags.get(name)!])))) {
              verifiedBlobs = new Map(freshListing.blobs.map(name => [name, freshListing.etags.get(name)!]))
            } else {
              // Persist fresh verification progress separately from ordinary provider receipts in state.reviews.
              const freshProgress = { files: { ...freshEntry.files }, attempts: 0 }
              const beforeFresh = Object.keys(freshProgress.files).length
              try {
                const verifiedFresh = await verifyHalf(freshWriter, replacement.prefix, resolved.manifest.metadata, freshListing, freshClaim, freshProgress, keyFingerprint)
                verifiedBlobs = verifiedFresh.blobs
              } catch (verifyError) {
                if (Object.keys(freshProgress.files).length > beforeFresh) {
                  freshEntry.files = freshProgress.files
                  journal.fresh ??= {}
                  journal.fresh[replacement.prefix] = freshEntry
                  saveProgress()
                } else if (resetFresh) {
                  saveProgress()
                }
                throw verifyError
              }
              if (!sameIdentities(replacement.blobs, verifiedBlobs)) {
                clearFreshEntry()
                replacementChangedDuringRun = replacement.prefix
                plan.length = 0
                this.write(job, `Kept remaining backups because replacement backup ${replacement.prefix} changed during retention.`, "warning")
                return
              }
              freshEntry.done = true
              freshEntry.files = {}
              journal.fresh ??= {}
              journal.fresh[replacement.prefix] = freshEntry
              saveProgress()
            }
            if (!sameIdentities(replacement.blobs, verifiedBlobs)) {
              clearFreshEntry()
              replacementChangedDuringRun = replacement.prefix
              plan.length = 0
              this.write(job, `Kept remaining backups because replacement backup ${replacement.prefix} changed during retention.`, "warning")
              return
            }
            neededProviders.delete(replacement.prefix)
            if (replacement.prefix === anchorPrefix) freshAnchorOk = true
            for (const folder of completeFolders(resolved.manifest.metadata)) freshCovered.add(folder)
          } catch (error) {
            signal.throwIfAborted()
            if ((error instanceof InventoryDamagedError && !error.recoveryConflict) || error instanceof TokenError || error instanceof RetentionClockError || error instanceof RetentionBudgetError) throw error
            clearFreshEntry()
          }
        }
        const coveredFresh = freshAnchorOk && neededProviders.size === 0 && journal.folders.every(folder => freshCovered.has(folder) && Boolean(typeForFolder(folder)))
        if (!coveredFresh) {
          unverified++
          if (journal.remnant) remnants.kept++
          else kept++
          this.write(job, `Kept the remaining files in backup ${primaryPrefix} because replacement coverage could not be freshly verified after missing files (${missingRel.join(", ")}).`, "warning")
          return
        }
      }
      const halves: VerifiedHalf[] = []
      let totalBlobs = 0
      for (const prefix of journal.prefixes) {
        const listing = listings.get(prefix)!
        const blobs = new Map<string, string>()
        for (const name of listing.blobs) {
          if (!Object.hasOwn(journal.remaining, name)) {
            throw new Error(`${name} was not part of the recorded deletion plan for ${primaryPrefix}`)
          }
          const expectedEtag = journal.remaining[name]!
          const actualEtag = listing.etags.get(name) ?? await writer.headETag(name)
          if (actualEtag !== expectedEtag) throw new Error(`${name} changed since deletion of ${primaryPrefix} started`)
          blobs.set(name, expectedEtag)
        }
        if (blobs.size > 0) {
          halves.push({ blobs, listing, counts: new Map() })
          totalBlobs += blobs.size
        }
      }
      if (totalBlobs === 0) {
        delete state.deletions![primaryPrefix]
        saveProgress()
        return
      }
      const needed = planned ? await dependencies(primaryPrefix, halfRecords.get(primaryPrefix)?.metadata ?? null) : { replacements: [...replacements] }
      if (!needed) return
      const deletion = deletionWriter(totalBlobs)
      if (limits) review(primaryPrefix).attempts = 0
      plan.push({
        halves,
        prefixes: journal.prefixes,
        remnant: journal.remnant,
        ...(remnantCompanion ? { companion: remnantCompanion } : {}),
        folders: journal.folders,
        untagged: effectiveUntagged,
        ...needed,
        writer: deletion,
        resumed: true,
      })
    }
    if (unreadableAnchor && !backups.some(backup => backup.prefix === unreadableAnchor!.prefix)) {
      keptForReview(unreadableAnchor.prefix, unreadableAnchor.error)
    }
    for (const [index, backup] of backups.entries()) {
      if (replacementChangedDuringRun) break
      if (unreadable.has(index) || backup.prefix === anchorPrefix || backup.prefix === newestTarget) continue
      if (unreadableAnchor && backup.prefix === unreadableAnchor.prefix) {
        keptForReview(backup.prefix, unreadableAnchor.error)
        continue
      }
      const writer = candidateWriters[index]!
      try {
        const journal = state.deletions?.[backup.prefix]
        if (journal) {
          await planJournaledDeletion(backup.prefix, backup.time, journal, writer, owners[index])
          continue
        }
        const entry = owners[index]
        const metadata = entry?.metadata
        let companion: Record<string, unknown> | null = null
        const companionId = metadata?.CompanionBackup
        const paired = companionId !== undefined || metadata?.LargeBackupOutcomes !== undefined
        let validPair = false
        if (paired && typeof companionId === "string" && isBackupName(companionId) && isLargeBackup(companionId) !== isLargeBackup(backup.prefix)) {
          companion = await writer.readJson(`${companionId}/metadata.json`)
          validPair = matchingCompanions(backup.prefix.slice(0, -1), metadata!, companionId, companion) && completeHalf(metadata) && completeHalf(companion)
        }
        // Older standalone manifests did not record Coverage, but successful complete indexes
        // still follow their original retention rule. Reciprocal pairs require the stricter check.
        const standaloneComplete = metadata && ["success", "succeeded"].includes(String(metadata.Status).toLowerCase())
          && (metadata.Failures === undefined || metadata.Failures === 0) && recordedCoverage(metadata) !== "Incomplete"
          && Object.values(metadata.LargeItems ?? {}).every((index: any) => index.complete === true)
        const remnant = !metadata || (paired && !validPair) || (isLargeBackup(backup.prefix) && !standaloneComplete)
        if (remnant) {
          const marker = entry?.claim ?? await readFile(writer, `${backup.prefix}${BACKUP_OWNER_FILE}`)
          const claim = marker.kind === "found" ? marker.value as Record<string, unknown> : null
          const owned = ownedRemnant(backup.prefix.slice(0, -1), tenant, claim, metadata)
          const listing = await writer.listFolder(backup.prefix)
          const bytes = [...listing.sizes.values()].reduce((sum, size) => sum + size, 0)
          const id = backup.prefix.slice(0, -1)
          const linked = claim?.CompanionBackup ?? metadata?.CompanionBackup
          if (owned && isBackupName(linked) && await protectedTime(linked, writer)) continue
          let modern = isLargeBackup(id) || (typeof linked === "string" && isLargeBackup(linked) && isBackupName(linked))
          if (owned && !modern && listing.blobs.includes(`${backup.prefix}${BACKUP_RUN_RECORD_FILE}`)) {
            const record = await readFile(writer, `${backup.prefix}${BACKUP_RUN_RECORD_FILE}`)
            if (record.kind === "found") {
              const value = record.value as Record<string, unknown>
              modern = value.BackupFolder === id && value.RunId === claim?.RunId
                && typeof value.RunStatus === "string" && typeof value.TenantId === "string" && value.TenantId.toLowerCase() === tenant
            }
          }
          if (!owned || !modern) { remnants.unowned++; remnants.unownedBytes += bytes; if (backup.time < cutoff) unowned++; continue }
          if (tiers?.keeps(id, metadata ?? null)) continue
          // A remnant keeps every type it read completely, even when the half as a whole is incomplete
          // or its companion is missing, so it is never removed while it holds a type's newest copy.
          const providesCoverage = [...completeFolders(metadata)].filter(folder => uncovered.has(folder))
          const inGrace = backup.time >= cutoff - REMNANT_RECOVERY_DAYS * 86400_000
          // An unfinished half cannot replace a complete backup.
          const verified = !inGrace && !providesCoverage.length ? await verify(writer, backup.prefix, metadata ?? null, listing, marker) : null
          if (!verified || verified.staging || verified.completeGroups?.some(id => !newerGroupProvider(id, backup.time)) ||
            [...verified.counts.keys()].some(folder => uncovered.has(folder) || !typeForFolder(folder))) {
            remnants.kept++; remnants.keptBytes += bytes; continue
          }
          const needed = await dependencies(backup.prefix, metadata ?? null)
          if (!needed) continue
          const deletion = deletionWriter(verified.blobs.size)
          if (limits) review(backup.prefix).attempts = 0
          plan.push({
            halves: [verified],
            prefixes: [backup.prefix],
            remnant: true,
            ...(isBackupName(linked) ? { companion: `${linked}/` } : {}),
            folders: [...verified.counts.keys()],
            untagged: false,
            ...needed,
            writer: deletion,
          })
          continue
        }
        if (!metadata || !entry || entry.owner === "other" || (entry.owner === "untagged" && shared)) {
          if (backup.time < cutoff) unowned++
          continue
        }
        // The ordinary half alone coordinates complete pairs and records both halves' coverage.
        if (paired && (!validPair || isLargeBackup(backup.prefix))) continue
        if (validPair && typeof companionId === "string" && await protectedTime(companionId, writer)) continue
        // A backup with per-type outcomes satisfies coverage for each type it read completely, so one
        // that finished with warnings is kept while it holds a type's newest complete copy. One recorded
        // before outcomes may miss items in any folder it appears to hold, so it counts only when it read
        // everything; those recorded before failures were counted carry no Failures value and count by
        // their status alone.
        const status = String(metadata.Status ?? "").toLowerCase()
        // Coverage that says it is incomplete never counts; manifests recorded before Coverage existed count by status.
        const manifestCoverage = recordedCoverage(metadata)
        const complete = (status === "success" || status === "succeeded") && (metadata.Failures === undefined || metadata.Failures === 0) && (manifestCoverage === undefined || manifestCoverage === "Complete")
        const holds = Array.isArray(metadata.Outcomes) ? completeFolders(metadata) : complete ? indexedFolders(metadata, restorableFolders(metadata)) : new Set<string>()
        // Authenticate the files before counting any older backup as the only remaining copy.
        const providesCoverage = [...holds, ...(paired && companion ? indexedFolders(companion, restorableFolders(companion)) : [])].filter(folder => uncovered.has(folder))
        const expired = backup.time < cutoff && !tiers?.keeps(backup.prefix.slice(0, -1), metadata) && (!companion || !tiers?.keeps(String(companionId), companion)) && (!paired || (
          Date.parse(parseBackupName(String(companionId))!.timestamp) < cutoff
          && [...restorableFolders(companion!)].every(folder => covered.has(folder))
        ))
        const verified = await verify(writer, backup.prefix, metadata, undefined, entry.claim)
        const other = companion && await verify(metered(), `${companionId}/`, companion)
        if (tiers?.unchanged(backup.prefix.slice(0, -1), metadata) && tiers.sameOwner(backup.prefix.slice(0, -1), entry.owner)) wholeCopies.set(backup.prefix.slice(0, -1), { prefix: backup.prefix, blobs: verified.blobs })
        if (other && tiers?.unchanged(String(companionId), companion)) wholeCopies.set(String(companionId), { prefix: `${companionId}/`, blobs: other.blobs })
        const coverage = providesCoverage.filter(folder => {
          const inventory = other && companion && restorableFolders(companion).has(folder) ? companion : metadata
          return inventory.Items !== undefined || inventory.ItemCounts !== undefined || inventory.LargeItems !== undefined || Array.isArray(inventory.Outcomes)
        })
        for (const folder of coverage) uncovered.delete(folder)
        const holdsNewestGroups = addGroupCoverage(backup.prefix, verified)
        if (coverage.length || holdsNewestGroups) {
          replacements.push({ prefix: backup.prefix, blobs: verified.blobs })
          if (other && typeof companionId === "string") replacements.push({ prefix: `${companionId}/`, blobs: other.blobs })
        }
        if (expired) {
          if (verified.staging || other?.staging) {
            kept++
            this.write(job, "Older backups were kept while secondary copies await staging.", "info")
            continue
          }
          const payloadFolders = [...verified.counts.keys(), ...(other ? other.counts.keys() : [])]
          if (holdsNewestGroups) keptForGroups++
          else if (providesCoverage.length || payloadFolders.some(folder => uncovered.has(folder) || !typeForFolder(folder))) kept++
          else {
            const needed = await dependencies(backup.prefix, metadata)
            if (!needed) continue
            const deletion = deletionWriter(verified.blobs.size + (other ? other.blobs.size : 0))
            plan.push({
              halves: other ? [verified, other] : [verified],
              prefixes: other ? [backup.prefix, `${companionId}/`] : [backup.prefix],
              remnant: false,
              folders: payloadFolders,
              untagged: entry.owner === "untagged",
              ...needed,
              writer: deletion,
            })
          }
        }
        if (limits) review(backup.prefix).attempts = 0
      } catch (error) {
        keptForReview(backup.prefix, error)
      }
    }
    if (state.deletions && !replacementChangedDuringRun) {
      for (const [primaryPrefix, journal] of Object.entries(state.deletions)) {
        if (replacementChangedDuringRun) break
        if (ordered.some(backup => backup.prefix === primaryPrefix)) continue
        const parsed = parseBackupName(primaryPrefix.slice(0, -1))
        const time = parsed ? Date.parse(parsed.timestamp) : NaN
        if (!Number.isFinite(time)) {
          delete state.deletions[primaryPrefix]
          continue
        }
        try {
          await planJournaledDeletion(primaryPrefix, time, journal, metered())
        } catch (error) {
          keptForReview(primaryPrefix, error)
        }
      }
    }

    const verifyReplacements = async (required: Array<{ prefix: string; blobs: Map<string, string> }>) => {
      const checker = metered()
      for (const replacement of required) {
        const listing = await checker.listFolder(replacement.prefix)
        const listed = new Set(listing.blobs)
        if (listed.size !== replacement.blobs.size || listing.blobs.length !== replacement.blobs.size) {
          throw new ReplacementChangedError(`Replacement backup ${replacement.prefix} changed before cleanup completed`)
        }
        for (const [name, expectedEtag] of replacement.blobs) {
          if (!listed.has(name)) {
            throw new ReplacementChangedError(`Replacement backup ${replacement.prefix} changed before cleanup completed`)
          }
          const actualEtag = listing.etags.get(name) ?? await checker.headETag(name)
          if (actualEtag !== expectedEtag) {
            throw new ReplacementChangedError(`Replacement backup ${replacement.prefix} changed before cleanup completed`)
          }
        }
      }
    }

    // A lookup that is refused or gets no answer says nothing about other backups, so only this one is kept. A
    // refused sign-in or network rule, a cancelled run and storage that stopped answering end the cleanup.
    const answerOrUnknown = async <T>(lookup: Promise<T>): Promise<T | undefined> => {
      try {
        return await lookup
      } catch (error) {
        signal.throwIfAborted()
        const cause = error instanceof LargeStorageError ? error.cause : error
        // Every lookup has its own budget, so an exhausted one concerns this backup only.
        const unanswered = cause instanceof RetryableStorageError || cause instanceof RetentionBudgetError || requestFailure(cause) === "network"
        const refused = cause instanceof StorageResponseError && cause.code !== "AuthenticationFailed" && cause.code !== "AuthorizationFailure"
        if (!unanswered && !refused) throw error
        return undefined
      }
    }
    const protectionOf = (writer: BlobWriter, prefix: string) => answerOrUnknown(writer.folderProtection(prefix))
    /** Read answers only, so the next backup asks again after a failed one. */
    const containerRules = new Map<string, ContainerProtection>()
    const policyDays = new Map<string, number>()
    const readPolicyDays = async (container: string): Promise<number | undefined> => {
      const lookup = this.deps.containerPolicyDays
      // The whole lookup is bounded, sign-in and search included, so it cannot hold a finished backup open.
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(POLICY_LOOKUP_TIMEOUT_MS)])
      const days = await withAbort(async () => lookup?.(job.tenantId, job.storageAccountName, container, bounded), bounded).catch(() => undefined)
      signal.throwIfAborted()
      if (days === undefined) policyDays.delete(container)
      else policyDays.set(container, days)
      return days
    }
    const readRules = async (writer: BlobWriter, container: string): Promise<ContainerProtection | undefined> => {
      const rules = await answerOrUnknown(writer.containerProtection(container))
      if (rules) containerRules.set(container, rules)
      else containerRules.delete(container)
      return rules
    }
    /** Whether a backup must stay because Azure protects one of its files or did not say. One protected file keeps all of it. */
    const keepProtected = async (unit: typeof plan[number], beforeDeleting = false): Promise<boolean> => {
      const checker = metered()
      const protections: BlobProtection[] = []
      let refused = false
      let unknownPolicyLength = false
      // Policy lengths and containers first, so that the listings are the last look before the first delete. A policy
      // that is new since the plan was made needs its length, and then one more look at the container.
      const rulesOf = beforeDeleting ? new Map<string, ContainerProtection | undefined>() : undefined
      if (rulesOf) for (const container of new Set([...unit.prefixes, ...(unit.companion ? [unit.companion] : [])].map(backupContainer))) {
        if (policyDays.has(container)) await readPolicyDays(container)
        let rules = await readRules(checker, container)
        if (rules?.timePolicy && !policyDays.has(container)) {
          await readPolicyDays(container)
          rules = await readRules(checker, container)
        }
        rulesOf.set(container, rules)
      }
      const look = async (prefix: string, optional = false) => {
        const protection = await protectionOf(checker, prefix)
        if (!protection) refused = true
        // Without its container the other half is gone and has nothing left to protect.
        else if (!optional || !protection.absent) {
          protections.push(protection)
          // Nothing of this half is left, so the rules of its container protect other backups only.
          if (protection.answered && protection.files?.size === 0) return
          const container = backupContainer(prefix)
          const rules = rulesOf ? rulesOf.get(container) : containerRules.get(container) ?? await readRules(checker, container)
          if (!rules) {
            refused = true
            return
          }
          if (!rules.legalHold && !rules.timePolicy) return
          const dates = protection.files ? { count: protection.files.size, newest: protection.newestFile } : await answerOrUnknown(checker.fileDates(prefix))
          if (dates?.count === 0) return
          if (rules.legalHold) protection.legalHold = true
          if (rules.timePolicy) {
            // Files expire one after the other, and the manifest is the last one written.
            const days = policyDays.get(container) ?? (rulesOf ? undefined : await readPolicyDays(container))
            if (days === undefined) unknownPolicyLength = true
            else if (dates && Number.isFinite(dates.newest)) protection.immutableUntil = Math.max(protection.immutableUntil, dates.newest + days * 86_400_000)
            else protection.unknownExpiry = true
          }
        }
      }
      // Leftover halves are removed one by one, but one half is of little use without the other.
      for (const prefix of unit.prefixes) await look(prefix)
      if (unit.companion) await look(unit.companion, true)
      if (protections.some(protection => protection.answered)) this.reportsProtection.add(job.storageAccountName)
      // Only an account that refused the options every time has no version-level protection. Otherwise a
      // file that no answer names is not known to be unprotected.
      const unsupported = !refused && !this.reportsProtection.has(job.storageAccountName) && protections.every(protection => !protection.files)
      const missing = refused || !unsupported && (protections.some(protection => !protection.files) || unit.halves.some(half => [...half.blobs.keys()].some(name => !protections.some(protection => protection.files?.has(name)))))
      const snapshots = protections.some(protection => protection.snapshots)
      const held = unknownPolicyLength || snapshots || protections.some(protection => protection.legalHold || protection.unknownExpiry || protection.immutableUntil > now)
      if (!missing && !held) return false
      if (unknownPolicyLength) unknownContainerPolicy = true
      if (snapshots) keptForSnapshots = true
      for (const protection of protections) {
        if (protection.immutableUntil > now) protectedUntil = Math.max(protectedUntil, protection.immutableUntil)
      }
      if (missing || protections.some(protection => protection.unknownExpiry)) unknownProtection = true
      if (unit.remnant) {
        remnants.kept++
        remnants.keptBytes += unit.halves.reduce((sum, half) => sum + [...half.blobs.keys()].reduce((total, name) => total + (half.listing.sizes.get(name) ?? 0), 0), 0)
      } else if (held) protectedKept++
      return true
    }

    // Another half may still detect a manifest mismatch and veto this run's removals.
    saveProgress()
    // Learn whether the account knows immutability options before the first delete of any pass. One answer is
    // enough; an account that refuses them for every backup has no version-level protection.
    if (!isLocalAccount(job.storageAccountName)) {
      for (const prefix of plan.flatMap(unit => unit.prefixes)) {
        if (this.reportsProtection.has(job.storageAccountName)) break
        if ((await protectionOf(metered(), prefix))?.answered) this.reportsProtection.add(job.storageAccountName)
      }
    }
    pending.push(async (beforeDelete, checkRule) => {
      let warnings = replacementChangedDuringRun ? 1 : 0
      let completedPlan = !replacementChangedDuringRun
      let leaseAcquiredThisRun = false
      let leaseFailureKeyThisRun: string | undefined
      let leaseFailureErrorThisRun: BlobLeaseError | undefined
      let hadLeaseAcquireFailure = false
      const localStorage = isLocalAccount(job.storageAccountName)
      const lockContainer = isLargeBackup(current) ? LARGE_BACKUP_CONTAINER : BACKUP_CONTAINER
      for (const unit of plan) {
        beforeDelete()
        const primaryPrefix = unit.prefixes[0]!
        if (!localStorage && await keepProtected(unit)) continue
        const leaseManager = localStorage ? undefined : createRetentionLeaseManager()
        const localLocks = new Map<string, string>()
        let stopCleanup = false
        try {
          if (localStorage) {
            const lockContainers = [...new Set([lockContainer, ...unit.prefixes.map(prefix => backupContainer(prefix))])].sort()
            const replacementPrefixes = [...unit.replacements, ...unit.displacing ?? []].map(rep => rep.prefix)
            try {
              // Acquiring the local lock also registers the in-process write guard on `replacementPrefixes`
              // before the final identity check below; release happens in `finally`.
              for (const [index, container] of lockContainers.entries()) {
                const lockId = await metered().acquireContainerLease(container, index === 0 ? replacementPrefixes : undefined)
                localLocks.set(container, lockId)
              }
              leaseAcquiredThisRun = true
            } catch (error) {
              if (!(error instanceof BlobLeaseError)) throw error
              hadLeaseAcquireFailure = true
              const failureKey = leaseFailureKey(true, error)
              if (!leaseFailureKeyThisRun && failureKey) {
                leaseFailureKeyThisRun = failureKey
                leaseFailureErrorThisRun = error
              }
              warnings++
              if (error.code !== "RetentionHardLinksUnsupported") {
                this.write(job, `Kept backup ${primaryPrefix} because the local retention lock could not be acquired: ${error.message.replace(/\.$/, "")}.`, "warning")
              }
              completedPlan = false
              break
            }
          } else {
            const replacementBlobs = [...new Set(unit.replacements.flatMap(rep => [...rep.blobs.keys()]))].sort()
            try {
              const leaseWriter = metered()
              for (const name of replacementBlobs) {
                const startedAt = Date.now()
                const leaseId = await leaseWriter.acquireLease(name, LEASE_DURATION_SECONDS)
                leaseManager!.track({
                  leaseId,
                  expiresAt: startedAt + LEASE_DURATION_MS,
                  renew: leaseSignal => storage.renewLease(name, leaseId, leaseSignal),
                  release: leaseSignal => storage.releaseLease(name, leaseId, leaseSignal),
                })
              }
              leaseAcquiredThisRun = true
            } catch (error) {
              if (!(error instanceof BlobLeaseError)) throw error
              hadLeaseAcquireFailure = true
              const failureKey = leaseFailureKey(false, error)
              if (!leaseFailureKeyThisRun && failureKey) {
                leaseFailureKeyThisRun = failureKey
                leaseFailureErrorThisRun = error
              }
              warnings++
              this.write(job, `Kept backup ${primaryPrefix} because replacement backups could not be leased before deletion: ${error.message.replace(/\.$/, "")}.`, "warning")
              completedPlan = false
              continue
            }
          }
          if (leaseManager) {
            try {
              await leaseManager.ensureFresh()
            } catch (error) {
              if (!(error instanceof BlobLeaseError)) throw error
              warnings++
              this.write(job, `Kept ${unit.prefixes.join(", ")} because replacement protection could not be renewed: ${error.message.replace(/\.$/, "")}.`, "warning")
              completedPlan = false
              stopCleanup = true
              break
            }
          }
          try {
            await verifyReplacements([...unit.replacements, ...unit.displacing ?? []])
          } catch (error) {
            if (!(error instanceof ReplacementChangedError)) throw error
            warnings++
            this.write(job, `Kept remaining backups: ${error.message}.`, "warning")
            completedPlan = false
            stopCleanup = true
            break
          }
          // Leasing and checking the replacements takes time, so a hold placed meanwhile is looked for once more
          // right before the first delete. Azure cannot tie a delete to the absence of a hold.
          if (!localStorage && await keepProtected(unit, true)) continue
          // Without a lease, the copies that take this backup's place are looked at last.
          if (!localStorage && unit.displacing?.length) {
            try {
              await verifyReplacements(unit.displacing)
            } catch (error) {
              if (!(error instanceof ReplacementChangedError)) throw error
              warnings++
              this.write(job, `Kept remaining backups: ${error.message}.`, "warning")
              completedPlan = false
              stopCleanup = true
              break
            }
          }
          // The checks above take time as well, and an admin may have changed how long backups are kept.
          beforeDelete()
          const verified = new Map(unit.halves.flatMap(half => [...half.blobs]))
          const size = (name: string) => unit.halves.reduce((sum, half) => sum + (half.listing.sizes.get(name) ?? 0), 0)
          const manifests = new Set(unit.prefixes.map(prefix => `${prefix}metadata.json`))
          const markers = new Set(unit.prefixes.map(prefix => `${prefix}${BACKUP_OWNER_FILE}`))
          const names = [...verified.keys()]
          const existingJournal = state.deletions?.[primaryPrefix]
          const { fresh: _consumedFresh, ...keptJournal } = existingJournal ?? {}
          const journal: DeletionJournalEntry = existingJournal
            ? { ...keptJournal as DeletionJournalEntry, remaining: Object.fromEntries(verified) }
            : {
                prefixes: unit.prefixes,
                remnant: unit.remnant,
                folders: unit.folders,
                ...(unit.folders.length === 0 ? { emptyFolders: true } : {}),
                untagged: unit.untagged,
                remaining: Object.fromEntries(verified),
                deleted: [],
              }
          state.deletions ??= {}
          state.deletions[primaryPrefix] = journal
          saveProgress()
          let deleted = 0
          // A retry can wait for a while. Until the first file is gone, the backup can still be kept.
          const begun = journal.deleted.length > 0 || Boolean(journal.absent?.length)
          let remaining = names.reduce((sum, name) => sum + size(name), 0)
          const expectedReplacements: ExpectedReplacement[] | undefined = localStorage
            ? unit.replacements.map(rep => ({ prefix: rep.prefix, blobs: Object.fromEntries(rep.blobs) }))
            : undefined
          const remove = async (name: string) => {
            if (leaseManager) await leaseManager.ensureFresh()
            if (localStorage) await verifyReplacements(unit.replacements)
            let attempts = 0
            const beforeAttempt = () => {
              if (this.deps.retentionRevoked?.(job.id)) throw new RetentionSettingsError()
              if (begun || deleted > 0) return
              checkRule()
              if (attempts++ && unit.displacing?.length) throw new DeleteDeferredError()
            }
            try {
              await unit.writer.delete(name, verified.get(name)!, localLocks.get(backupContainer(name)), expectedReplacements, beforeAttempt)
            } catch (error) {
              if (error instanceof ReplacementChangedError && error.restoredEtag && Object.hasOwn(journal.remaining, name)) {
                journal.remaining[name] = error.restoredEtag
              }
              throw error
            }
            deleted++
            delete journal.remaining[name]
            journal.deleted.push(name)
            if (unit.remnant) { remaining -= size(name); remnants.deletedBytes += size(name) }
          }
          try {
            // The local store treats a missing manifest entry as damage and refuses further deletes.
            // In Azure, keep the manifests through the payload phase for recovery after a refusal.
            const manifestNames = names.filter(name => manifests.has(name))
            if (localStorage && manifestNames.length) {
              for (const name of manifestNames) await remove(name)
              saveProgress()
            }
            for (const half of unit.halves) {
              await pool([...half.blobs.keys()].filter(name => !manifests.has(name) && !markers.has(name)), localStorage ? 1 : 4, remove, signal)
            }
            if (!localStorage) for (const name of manifestNames) await remove(name)
            for (const name of names.filter(name => markers.has(name))) await remove(name)
            delete state.deletions[primaryPrefix]
            for (const prefix of unit.prefixes) delete state.reviews[prefix]
            saveProgress()
            if (unit.remnant) remnants.deleted++
            else removed++
          } catch (error) {
            if (deleted === 0 && !unit.resumed && (wasDeleteConfirmedUnchanged(error) || error instanceof ReplacementChangedError || error instanceof BlobLeaseError)) {
              delete state.deletions[primaryPrefix]
            }
            saveProgress()
            if (deleted) {
              warnings++
              this.write(job, `Retention partly removed ${unit.prefixes.join(", ")}. Remaining files were kept for recovery.`, "warning")
            }
            if (error instanceof DeleteDeferredError) {
              warnings++
              this.write(job, `Kept ${unit.prefixes.join(", ")} for now because storage did not confirm the first deletion. The next backup checks the copies that take its place again.`, "warning")
              completedPlan = false
              continue
            }
            if (error instanceof ReplacementChangedError) {
              warnings++
              this.write(job, `Kept ${deleted || unit.resumed ? "the remaining files in " : ""}${unit.prefixes.join(", ")}: ${error.message}.`, "warning")
              completedPlan = false
              stopCleanup = true
              break
            }
            if (error instanceof BlobLeaseError) {
              warnings++
              if (localStorage && error.code === "RetentionHardLinksUnsupported") {
                const failureKey = leaseFailureKey(true, error)
                if (failureKey) {
                  leaseAcquiredThisRun = false
                  hadLeaseAcquireFailure = true
                  leaseFailureKeyThisRun = failureKey
                  leaseFailureErrorThisRun = error
                }
              } else {
                const detail = localStorage
                  ? `the local retention lock was lost: ${error.message.replace(/\.$/, "")}`
                  : `replacement protection could not be renewed: ${error.message.replace(/\.$/, "")}`
                this.write(job, `Kept ${deleted || unit.resumed ? "the remaining files in " : ""}${unit.prefixes.join(", ")} because ${detail}.`, "warning")
              }
              completedPlan = false
              stopCleanup = true
              break
            }
            if (!(error instanceof ProtectedBlobError) && !(error instanceof DeleteConditionError)) throw error
            if (error instanceof DeleteConditionError) {
              warnings++
              this.write(job, `Kept the remaining files in ${unit.prefixes.join(", ")} because a file changed during retention: ${error.message}`, "warning")
            }
            if (unit.remnant) { remnants.kept++; remnants.keptBytes += remaining }
            else if (error instanceof ProtectedBlobError) protectedKept++
          }
        } finally {
          for (const [container, lockId] of localLocks) {
            try {
              const releaseWarning = await storage.releaseContainerLease(lockId, container).catch(() => {
                warnings++
                this.write(job, "The local retention lock could not be released. It stays on disk until TenuVault exits.", "warning")
                return undefined
              })
              if (releaseWarning) {
                warnings++
                this.write(job, releaseWarning, "warning")
              }
            } finally {
              releaseLocalRetentionGuard(lockId)
            }
          }
          if (leaseManager) await leaseManager.cleanup()
        }
        if (stopCleanup) break
      }
      if (leaseAcquiredThisRun) {
        if (state.leaseFailures) {
          delete state.leaseFailures
          saveProgress()
        }
      } else if (leaseFailureKeyThisRun) {
        const count = state.leaseFailures?.key === leaseFailureKeyThisRun ? state.leaseFailures.count + 1 : 1
        state.leaseFailures = { key: leaseFailureKeyThisRun, count }
        saveProgress()
        if (count >= PERMANENT_LEASE_FAILURE_RUNS) {
          warnings++
          this.write(job, permanentLeaseFailureWarning(localStorage, count, leaseFailureErrorThisRun), "warning")
        } else if (localStorage && leaseFailureErrorThisRun?.code === "RetentionHardLinksUnsupported") {
          warnings++
          this.write(job, hardLinksUnsupportedWarning(leaseFailureErrorThisRun.lockPath), "warning")
        }
      } else if (hadLeaseAcquireFailure && state.leaseFailures) {
        delete state.leaseFailures
        saveProgress()
      }
      if (completedPlan) advance()
      reportRemnants()
      if (removed > 0) this.write(job, `Removed ${removed} backup${removed === 1 ? "" : "s"} older than ${days} days.`, "info")
      if (kept > 0) this.write(job, `Kept ${kept} older backup${kept === 1 ? "" : "s"} because ${kept === 1 ? "it holds" : "they hold"} the newest copy of types this backup leaves out.`, "info")
      if (keptForCopies > 0) this.write(job, `Kept ${keptForCopies} older backup${keptForCopies === 1 ? "" : "s"} because the copy that stays for the same month or year could not be verified.`, "warning")
      if (keptForGroups > 0) this.write(job, `Kept ${keptForGroups} older backup${keptForGroups === 1 ? "" : "s"} with the newest complete membership for one or more assigned Entra groups.`, "info")
      if (protectedKept > 0) {
        this.write(job, `Kept ${protectedKept} older backup${protectedKept === 1 ? "" : "s"} protected by the storage account's immutability policy or legal hold.`, "info")
      }
      // Both halves of a mixed run report here, and a leftover pair concerns both.
      const writeOnce = (text: string) => { if (!job.log.some(line => line.endsWith(text))) this.write(job, text, "info") }
      if (protectedUntil > 0) this.latestPolicyEnd.set(job, Math.max(this.latestPolicyEnd.get(job) ?? 0, protectedUntil))
      if (unknownProtection) {
        writeOnce("TenuVault kept backups because Azure did not report the protection of every file in a readable form.")
      }
      if (keptForSnapshots) {
        writeOnce("TenuVault kept backups because Azure snapshots of their files exist, and TenuVault never deletes snapshots. Delete them in Azure if nobody needs them.")
      }
      if (unknownContainerPolicy) {
        writeOnce("TenuVault kept backups because a backup container has a time-based retention policy whose length could not be read. Check that the admin group has the Reader role on the storage account, then run another backup.")
      }
      if (unowned > 0) this.write(job, `Kept ${unowned} older backup${unowned === 1 ? "" : "s"} not recorded as this tenant's (another tenant's, without readable metadata, or from an earlier version in a container another tenant also uses).`, "info")
      return warnings
    })
    return unverified + markerWarnings
  }

  /** Adds a line to the log, in local time; a level also lists it among the run's notices. */
  private write(job: BackupJob, line: string, level?: BackupNotice["level"]): void {
    job.log.push(`[${this.now().toTimeString().slice(0, 8)}] ${line}`)
    if (level) job.results?.notices.push({ level, message: line })
  }

  private async markUntrustedTime(job: BackupJob, storage: BlobWriter, folder: string): Promise<boolean> {
    try {
      await storage.put(untrustedTimeMarker(folder), JSON.stringify({ BackupFolder: folder, RunId: job.id }), undefined, true)
      return true
    } catch (error) {
      if (error instanceof BlobClaimError) return true
      this.write(job, `Kept backup ${folder} because its date is in the future. TenuVault could not save its untrusted date marker.`, "warning")
      return false
    }
  }

  private updateTimeDeferral(key: string, failed: boolean): number {
    const persisted = this.deps.retentionProgress
    const saved = persisted?.get(key) ?? this.retentionProgress.get(key)
    const state = readRetentionProgress(saved)
    if (failed) {
      state.timeAttempts = (state.timeAttempts ?? 0) + 1
    } else {
      if (!state.timeAttempts) return 0
      delete state.timeAttempts
    }
    const hasDeletions = Boolean(state.deletions && Object.keys(state.deletions).length > 0)
    const empty = !state.cursor && !state.latest && !state.newest && !state.newestCompanion && !state.latestAttempts && !state.timeAttempts && !state.leaseFailures
      && Object.keys(state.reviews).length === 0 && !hasDeletions
    if (empty) {
      this.retentionProgress.delete(key)
      if (saved) persisted?.delete(key)
    } else {
      const value = JSON.stringify(state)
      this.retentionProgress.set(key, value)
      persisted?.set(key, value)
    }
    return state.timeAttempts ?? 0
  }

  private async clearUntrustedTime(job: BackupJob, storage: BlobWriter, folder: string, signal: AbortSignal): Promise<"cleared" | "protected" | "failed"> {
    try {
      await storage.delete(untrustedTimeMarker(folder), undefined, undefined, undefined, () => {
        if (this.deps.retentionRevoked?.(job.id)) throw new RetentionSettingsError()
      })
      return "cleared"
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof InventoryDamagedError || error instanceof RetentionBudgetError) throw error
      if (error instanceof ProtectedBlobError) {
        this.write(job, `Kept backup ${folder} outside automatic retention because its untrusted date marker is protected by storage immutability or a legal hold and could not be removed.`, "warning")
        return "protected"
      }
      this.write(job, `Kept backup ${folder} outside automatic retention because its untrusted date marker could not be removed.`, "warning")
      return "failed"
    }
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  private prune(): void {
    while (this.jobs.size > MAX_JOBS) {
      const oldest = [...this.jobs.values()].find((job) => job.status !== "Running" && job.status !== "Queued" && job.endTime !== undefined)
      if (!oldest) break
      this.jobs.delete(oldest.id)
    }
  }
}

/** Reads a backup's manifest or marker for retention. A file that cannot be read is an answer, a lost connection is not. */
async function readForRetention(writer: BlobWriter, name: string, signal: AbortSignal): Promise<OwnershipFile> {
  try {
    const value = await writer.readJson(name)
    return value === null ? { kind: "missing" } : { kind: "found", value }
  } catch (error) {
    if (!unreadableForRetention(error, signal)) throw error
    return { kind: "unreadable", error }
  }
}

/** Whether a failed read concerns the file or folder only. Everything else ends the cleanup. */
function unreadableForRetention(error: unknown, signal: AbortSignal): boolean {
  signal.throwIfAborted()
  return !(error instanceof InventoryDamagedError && !error.recoveryConflict) && (error instanceof RequestTimeoutError || error instanceof FetchApplicationError || error instanceof StorageError)
}

/**
 * Runs `task` for every entry with at most `limit` running at once. The first error stops new
 * tasks from starting and is thrown once the running ones have settled.
 */
async function pool<T>(entries: T[], limit: number, task: (entry: T) => Promise<void>, signal?: AbortSignal): Promise<void> {
  let next = 0
  let failure: { error: unknown } | null = null
  const worker = async () => {
    while (!failure && !signal?.aborted && next < entries.length) {
      const entry = entries[next++]!
      try {
        await task(entry)
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, entries.length) }, worker))
  signal?.throwIfAborted()
  if (failure) throw (failure as { error: unknown }).error
}

/** Whether `error` or one of its causes has the given name. */
function causedBy(error: unknown, name: string): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; current = current.cause, depth++) {
    if (current.name === name) return true
  }
  return false
}

/** Fingerprint of a snapshot without the fields Intune changes on every read or write. */
function snapshotHash(detail: Item): string {
  return createHash("sha256").update(JSON.stringify(comparableSnapshot(detail))).digest("base64").slice(0, 22)
}

function sortKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
}

/**
 * Checks that the signed-in admin can write backups to an Azure storage account:
 * creates the backup container if needed, then writes and deletes a test blob.
 * Throws with an actionable message (for example the missing role) when not.
 */
export async function verifyStorageAccess(
  fetchImpl: typeof fetch,
  storageAccountName: string,
  token: () => Promise<string>,
): Promise<void> {
  const writer = new BlobWriter(fetchImpl, storageAccountName, token)
  await writer.ensureContainer()
  const probe = `.tenuvault-write-test-${randomUUID()}`
  await writer.put(probe, "{}")
  // An immutable container accepts new blobs but keeps them; write access is still proven.
  await writer.delete(probe).catch((error: unknown) => {
    if (!(error instanceof ProtectedBlobError)) throw error
  })
}

function jobDeadlineError(duration = JOB_DEADLINE_MS): Error {
  return new Error(`Backup timed out after the ${duration === LARGE_JOB_MS ? "8 hour" : "30 minute"} job deadline. Retry the backup.`)
}

/** backup-yyyy-MM-dd-HHmmss in UTC, the runbook's folder format. */
function folderTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
}

function displayTime(date: Date): string {
  return date.toISOString().replace("T", " ").slice(0, 19)
}

/** Same rules as Get-SafeFileName in the runbook. */
export function safeFileName(name: string): string {
  const cleaned = name
    // Control characters are intentionally replaced in safe filenames.
    // oxlint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
  // Truncate without splitting a surrogate pair: a lone surrogate makes
  // encodeURIComponent throw when the file name is written to storage.
  const truncated = cleaned.slice(0, 200).replace(/[\ud800-\udbff]$/, "").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "_")
  return truncated || "unnamed"
}

/** Policies can share a display name; keep both instead of overwriting one. */
function uniqueName(name: string, id: string, used: Set<string>): string {
  const key = name.toLowerCase()
  if (!used.has(key)) {
    used.add(key)
    return name
  }
  // Ids can share their first characters (enrollment defaults all start with the same GUID),
  // so fall back to the whole id, then a counter, until the name is free.
  const candidates = [`${name} (${id.slice(0, 8)})`, `${name} (${safeFileName(id)})`]
  let unique = candidates.find((candidate) => !used.has(candidate.toLowerCase()))
  for (let n = 2; !unique; n++) {
    if (!used.has(`${name} (${n})`.toLowerCase())) unique = `${name} (${n})`
  }
  used.add(unique.toLowerCase())
  return unique
}


/**
 * The type folders a backup half holds a complete, restorable copy of. Per-type outcomes decide:
 * saved or not configured, no masked values, and a complete inventory for a large type. A manifest
 * without outcomes counts only when the whole half is complete.
 */
export function completeFolders(metadata: Record<string, unknown> | null | undefined): Set<string> {
  if (!metadata) return new Set()
  const restorable = restorableFolders(metadata)
  const outcomes = Array.isArray(metadata.Outcomes) ? metadata.Outcomes as Array<{ Folder?: unknown; Outcome?: unknown }> : null
  if (!outcomes) return completeHalf(metadata) ? indexedFolders(metadata, restorable) : new Set()
  const held = new Set(outcomes.filter(entry => typeof entry.Folder === "string" && (entry.Outcome === "saved" || entry.Outcome === "notConfigured")
    && restorable.has(entry.Folder)).map(entry => entry.Folder as string))
  return indexedFolders(metadata, held)
}

/**
 * The folders of a backup half that can be opened: a large type only with its complete inventory, and
 * any other type unless it carries an incomplete one. A manifest that names a large type without its
 * index, for example in an inconsistent imported archive, holds nothing of that type.
 */
export function indexedFolders(metadata: Record<string, unknown>, folders: Iterable<string>): Set<string> {
  const large = (metadata.LargeItems ?? {}) as Record<string, { complete?: unknown } | undefined>
  return new Set([...folders].filter(folder => typeForFolder(folder)?.volume === "large" ? large[folder]?.complete === true : large[folder] === undefined || large[folder]!.complete === true))
}

/** The permissions in the run's Graph token, read only when a selected type needs checking. */
async function moduleGrants(tokens: RunTokens, needed: boolean, signal: AbortSignal, readGrant: (token: string) => ReturnType<typeof grantedPermissions>) {
  if (!needed) return undefined
  try {
    return readGrant(await withRequestTimeout(() => tokens.graph(), signal))
  } catch {
    signal.throwIfAborted()
    // A token that cannot be acquired fails the run on the first read with the usual sign-in handling.
    return undefined
  }
}

/** Saved objects that are configuration, leaving out tenant inventory such as Autopilot devices. */
function policyCount(counts: Record<string, number>): number {
  return Object.entries(counts).reduce((sum, [folder, count]) => (typeForFolder(folder) && !backupTypeUse(typeForFolder(folder)!).policyCount ? sum : sum + count), 0)
}
