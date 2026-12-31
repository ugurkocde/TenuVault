import { isLargeBackup } from "../backup-storage"
import { categoryBaselineSearch, MAX_CATEGORY_BASELINE_MANIFESTS } from "./category-baselines"
import { comparisonCoverage } from "./backup-read-coverage"
import { isFailedItemBackup } from "./backup-names"
/**
 * Drift detection: the result of comparing two backups of one tenant, shared by the
 * /api/detect-drifts route, the background scan in the main process and the drift page.
 */

/** The exact saved policy and, for replacement, live state reviewed in the Drift wizard.
 * A null live hash means Graph confirmed absence. A copy does not inspect a live target. */
export interface DriftRestoreReview {
  path: string
  sourceId: string
  sourceHash: string
  liveHash?: string | null
}

export interface DriftChange {
  /** Path of the changed property, such as settings[<definition ID>].settingInstance.choiceSettingValue.value. */
  field: string
  oldValue: any
  newValue: any
  /** The setting's own name, when the backup records one (OMA-URI settings). */
  displayName?: string
  /** True when the value is a secret the setting's own path does not show (an encrypted OMA-URI value). */
  secret?: true
}

export interface Drift {
  id: string
  tenant: string
  tenantId: string
  severity: "critical" | "warning" | "info"
  type: string
  configName: string
  /** The item's name in the baseline, when it was renamed. */
  previousName?: string
  configId: string
  changeType: "added" | "modified" | "deleted"
  detectedAt: string
  /** Backup folder of the baseline, such as backup-2026-10-01-020000. */
  fromBackup: string
  /** Backup folder of the comparison. */
  toBackup: string
  fromBackupTimestamp?: string
  toBackupTimestamp?: string
  description: string
  impact: string
  affectedPolicies: number
  affectedDevices: number
  comparisonIndex?: number
  revertHistory?: Array<{ timestamp: string; action: "revert" | "restore" }>
  lastRevertedAt?: string
  /** True when this drift is the result of a revert made between the two backups. */
  isRevertDrift?: boolean
  /** True for an added item whose name starts with the restored prefix, so it is likely a copy made by a restore. */
  likelyRestoredCopy?: boolean
  revertTimestamp?: string
  /**
   * The item's path inside a backup folder, such as DeviceConfigurations/Name.json: in the baseline
   * for modified and deleted items (what a revert restores), in the comparison for added items.
   */
  backupFile?: string
  /** The baseline has readable Intune assignments the restore wizard can review. */
  reviewAssignments?: true
  changes?: DriftChange[]
  /**
   * Why the backed-up version cannot be created again, which blocks Recreate and Restore as copy:
   * for example an app that needs its installer file, which a backup cannot hold. Missing in
   * results saved before this was recorded, and when the snapshot could not be read.
   */
  createBlocker?: string
  /** Why the live item cannot be put back to the backed-up version in place, which blocks Revert. */
  replaceBlocker?: string
}

/**
 * Why each restore action of a changed or deleted item cannot run, or undefined when it can.
 * Recreate (a deleted item) and Restore as copy both create the item again, so the create
 * blocker stops them; Revert of a changed item writes in place, so only the replace blocker
 * stops it. A changed app that needs its installer can therefore still be reverted, while a
 * deleted one offers neither action.
 */
export function driftActionBlockers(drift: Pick<Drift, "changeType" | "createBlocker" | "replaceBlocker">): { revert?: string; copy?: string } {
  if (drift.changeType === "added") return {}
  return {
    revert: drift.changeType === "deleted" ? drift.createBlocker : drift.replaceBlocker,
    copy: drift.createBlocker,
  }
}

export interface DriftSummary {
  total: number
  critical: number
  warning: number
  info: number
  added: number
  modified: number
  deleted: number
  affectedTenants: number
}

/** One of the two compared backups. */
export interface DriftBackupRef {
  id: string
  timestamp: string
  /** How the backup started; null for backups made before this was recorded. */
  trigger: string | null
  status: string
}

/** A policy file that could not be read; it is left out of the comparison. */
export interface DriftWarning {
  file: string
  backup: string
  message: string
}

/**
 * Display names of the Settings Catalog settings the changes mention, read from Graph's setting
 * definitions: setting definition ID to name, and choice option ID to its label. Names read from
 * the published Settings Catalog (src/main/settings-catalog) also carry descriptions, category
 * paths and the options of each choice setting; Graph lookups and saved results do not.
 */
export interface SettingNames {
  settings: Record<string, string>
  options: Record<string, string>
  descriptions?: Record<string, string>
  /** Category path by setting definition ID, outermost first, such as "Microsoft Edge › Extensions". */
  categories?: Record<string, string>
  /** Option IDs of each choice setting, in the order Intune lists them. */
  choices?: Record<string, string[]>
}

/** What /api/detect-drifts answers, and what the background scan saves per tenant. */
export interface DriftResult {
  /** Inventory folders requiring bounded index comparison, including in generated reports. */
  largeFolders?: string[]
  /** Verified companion pair for the separate inventory comparison of a mixed run. */
  inventoryBackups?: { baseline: string; comparison: string; baselineByFolder?: Record<string, string> }
  profile?: string
  baselineByFolder?: Record<string, string>
  drifts: Drift[]
  summary: DriftSummary
  /** When the comparison ran. */
  lastScan: string
  backupsAnalyzed: number
  baseline: DriftBackupRef
  comparison: DriftBackupRef
  warnings: DriftWarning[]
  unknownTypes?: string[]
  legacyReadFailure?: boolean
  /** Items read and compared, and items skipped because their stored fingerprints match. */
  stats: { compared: number; unchanged: number }
  /** Missing in results saved before names were read, or when Graph could not be reached. */
  settingNames?: SettingNames
}

export type DriftScanPhase = "checking" | "listing" | "comparing" | "history"

export interface DriftScanProgress {
  phase: DriftScanPhase
  detail: string
  /**
   * Steps done so far and in total: steps taken while checking (total 0, not known in advance),
   * backups listed while listing, items compared while comparing.
   */
  done: number
  total: number
}

export function summarizeDrifts(drifts: Drift[]): DriftSummary {
  const count = (test: (drift: Drift) => boolean) => drifts.filter(test).length
  return {
    total: drifts.length,
    critical: count((d) => d.severity === "critical"),
    warning: count((d) => d.severity === "warning"),
    info: count((d) => d.severity === "info"),
    added: count((d) => d.changeType === "added"),
    modified: count((d) => d.changeType === "modified"),
    deleted: count((d) => d.changeType === "deleted"),
    affectedTenants: 1,
  }
}

export type BackupCompleteness = "complete" | "warnings" | "incomplete"

/**
 * Success and Completed backups hold every item of the types they cover. CompletedWithWarnings
 * backups lost some items, which would show up as deleted; they can be picked explicitly (and
 * are marked), but are never chosen by default.
 */
export function backupCompleteness(status: unknown): BackupCompleteness {
  const value = String(status ?? "").toLowerCase()
  if (value === "success" || value === "succeeded" || value === "completed") return "complete"
  if (value === "completedwithwarnings") return "warnings"
  return "incomplete"
}

export interface BackupMetadata {
  Status?: unknown
  status?: unknown
  TenantId?: unknown
  Trigger?: unknown
  RetryOf?: unknown
  [key: string]: unknown
}

export interface BackupFolder {
  name: string
  timestamp: string
}

export interface SelectedBackup extends BackupFolder {
  metadata: BackupMetadata
}

/** A pair that cannot be compared, with the status the route answers with. */
export class DriftPairError extends Error {
  constructor(
    message: string,
    readonly code: "INSUFFICIENT_BACKUPS" | "INVALID_PAIR" | "BACKUP_NOT_FOUND" | "BACKUP_INCOMPLETE" | "BACKUP_OTHER_TENANT" | "BACKUP_UNREADABLE",
    readonly status: number,
  ) {
    super(message)
    this.name = "DriftPairError"
  }
}

const statusOf = (metadata: BackupMetadata) => metadata.Status ?? metadata.status

/** Backups recorded as another tenant's are never compared; older ones that record no tenant are. */
export function belongsTo(metadata: BackupMetadata, tenantId: string): boolean {
  return typeof metadata.TenantId !== "string" || metadata.TenantId.toLowerCase() === tenantId.toLowerCase()
}

export function backupRef(backup: SelectedBackup): DriftBackupRef {
  const trigger = backup.metadata.Trigger ?? backup.metadata.trigger
  return { id: backup.name, timestamp: backup.timestamp, trigger: typeof trigger === "string" ? trigger : null, status: String(statusOf(backup.metadata) ?? "unknown") }
}

interface CategoryPair {
  groups: Array<{ baseline: SelectedBackup; folders: string[] }>
  baselineByFolder: Record<string, string>
  unknown: string[]
  legacyReadFailure: boolean
}

interface DriftPair {
  baseline: SelectedBackup
  comparison: SelectedBackup
  categories?: CategoryPair
}

/**
 * The baseline (older) and comparison (newer) backup. Without an explicit pair, the two newest
 * complete backups of the tenant (among the newest `limit` when given, otherwise among all of
 * them, as the drift page picks them); metadata is read newest first and only until two are found. An explicit pair must name two different existing backups of this
 * tenant that finished, the baseline older than the comparison.
 *
 * `folders` must be sorted newest first. `load` returns a backup's metadata.json, or null when it
 * has none (still running, or stopped).
 */
export async function selectBackupPair(options: {
  folders: BackupFolder[]
  tenantId: string
  baseline?: unknown
  comparison?: unknown
  limit?: number
  categoryBaselines?: boolean
  load: (name: string) => Promise<BackupMetadata | null>
  /**
   * Whether a load failure means this backup cannot be opened here (for example one an earlier
   * version encrypted with a key this device lacks). Automatic selection then skips the backup;
   * a backup the admin chose still fails with that error.
   */
  unopened?: (error: unknown) => boolean
  signal?: AbortSignal
}): Promise<DriftPair> {
  const { tenantId, load, signal } = options
  const folders = options.folders.filter(folder => !isFailedItemBackup(folder.name))
  const candidate = async (name: string): Promise<BackupMetadata | null> => {
    try {
      return await load(name)
    } catch (error) {
      if (options.unopened?.(error)) return null
      throw error
    }
  }
  const explicit = options.baseline !== undefined && options.baseline !== null && options.baseline !== ""
  const explicitComparison = options.comparison !== undefined && options.comparison !== null && options.comparison !== ""

  const scopedPair = async (comparison: SelectedBackup, baseline: SelectedBackup, older: Iterable<BackupFolder>, budget = MAX_CATEGORY_BASELINE_MANIFESTS): Promise<DriftPair> => {
    if (!options.categoryBaselines) return { baseline, comparison }
    const search = categoryBaselineSearch(comparison.metadata)
    const groups: CategoryPair["groups"] = []
    const add = (backup: SelectedBackup) => {
      const assigned = search.add({ id: backup.name, metadata: backup.metadata })
      if (assigned.length) groups.push({ baseline: backup, folders: assigned })
    }
    add(baseline)
    let checked = 0
    let manifests = 0
    for (const folder of older) {
      if (search.complete || checked >= budget || manifests >= MAX_CATEGORY_BASELINE_MANIFESTS) break
      if (isLargeBackup(folder.name) !== isLargeBackup(comparison.name) || Date.parse(folder.timestamp) >= Date.parse(comparison.timestamp)) continue
      signal?.throwIfAborted()
      manifests++
      const metadata = await candidate(folder.name)
      if (isFailedItemBackup(folder.name, metadata)) continue
      checked++
      if (metadata && backupCompleteness(statusOf(metadata)) === "complete" && belongsTo(metadata, tenantId)) add({ ...folder, metadata })
    }
    const legacy = !baseline.metadata.Profile && !comparison.metadata.Profile ? comparisonCoverage(baseline.metadata, comparison.metadata) : undefined
    return {
      comparison,
      baseline: groups[0]?.baseline ?? baseline,
      categories: {
        groups,
        baselineByFolder: Object.fromEntries(search.baselines),
        unknown: [...new Set([...search.unknownTypes, ...(legacy?.unknown.filter(folder => !search.baselines.has(folder)) ?? [])])],
        legacyReadFailure: search.legacyReadFailure || legacy?.legacyReadFailure === true,
      },
    }
  }

  if (!explicit && !explicitComparison) {
    const limit = Math.min(options.limit ?? folders.length, folders.length)
    let checked = 0
    const complete: SelectedBackup[] = []
    // With fewer than two backups there is nothing to compare, so no metadata is read.
    for (const [index, folder] of (limit < 2 ? [] : folders).entries()) {
      if (checked >= limit) break
      signal?.throwIfAborted()
      const metadata = await candidate(folder.name)
      if (isFailedItemBackup(folder.name, metadata)) continue
      checked++
      if (metadata && backupCompleteness(statusOf(metadata)) === "complete" && belongsTo(metadata, tenantId)) {
        const newer = complete.find(entry => isLargeBackup(entry.name) === isLargeBackup(folder.name))
        if (newer) return scopedPair(newer, { ...folder, metadata }, folders.slice(index + 1), limit - checked)
        complete.push({ ...folder, metadata })
      }
    }
    throw new DriftPairError(
      `Drift comparison needs two complete backups of the same storage class, and the latest ${limit} include fewer than two. Incomplete backups are skipped. Create a successful backup and try again.`,
      "INSUFFICIENT_BACKUPS",
      409,
    )
  }

  // Only the comparison: that backup, complete, and the newest complete backup of the tenant before
  // it. A change report after a scheduled backup uses this, so a backup that finished in the
  // meantime is never compared instead.
  if (!explicit && typeof options.comparison === "string") {
    const index = folders.findIndex((entry) => entry.name === options.comparison)
    if (index < 0) throw new DriftPairError(`Backup ${options.comparison} was not found. It may have been removed by retention.`, "BACKUP_NOT_FOUND", 404)
    const comparisonFolder = folders[index]!
    const metadata = await load(comparisonFolder.name)
    if (!metadata || isFailedItemBackup(comparisonFolder.name, metadata) || backupCompleteness(statusOf(metadata)) !== "complete" || !belongsTo(metadata, tenantId)) {
      throw new DriftPairError(`Backup ${comparisonFolder.name} did not complete without warnings, so it is not compared.`, "BACKUP_INCOMPLETE", 409)
    }
    const comparisonTime = Date.parse(comparisonFolder.timestamp)
    for (const [offset, folder] of folders.slice(index + 1).entries()) {
      if (isLargeBackup(folder.name) !== isLargeBackup(comparisonFolder.name)) continue
      signal?.throwIfAborted()
      if (Date.parse(folder.timestamp) >= comparisonTime) continue
      const previous = await candidate(folder.name)
      if (previous && !isFailedItemBackup(folder.name, previous) && backupCompleteness(statusOf(previous)) === "complete" && belongsTo(previous, tenantId)) {
        return scopedPair({ ...comparisonFolder, metadata }, { ...folder, metadata: previous }, folders.slice(index + offset + 2))
      }
    }
    throw new DriftPairError(`There is no complete backup before ${comparisonFolder.name} to compare it with.`, "INSUFFICIENT_BACKUPS", 409)
  }

  if (typeof options.baseline !== "string" || typeof options.comparison !== "string") {
    throw new DriftPairError("Choose both a baseline and a comparison backup.", "INVALID_PAIR", 400)
  }
  if (isLargeBackup(options.baseline) !== isLargeBackup(options.comparison)) throw new DriftPairError("Choose two ordinary backups or two large backups to compare.", "INVALID_PAIR", 400)
  if (options.baseline === options.comparison) throw new DriftPairError("Choose two different backups to compare.", "INVALID_PAIR", 400)

  const find = (name: string) => {
    const folder = folders.find((entry) => entry.name === name)
    if (!folder) throw new DriftPairError(`Backup ${name} was not found. It may have been removed by retention.`, "BACKUP_NOT_FOUND", 404)
    return folder
  }
  const baselineFolder = find(options.baseline)
  const comparisonFolder = find(options.comparison)

  const read = async (folder: BackupFolder): Promise<SelectedBackup> => {
    signal?.throwIfAborted()
    const metadata = await load(folder.name)
    if (!metadata || isFailedItemBackup(folder.name, metadata) || backupCompleteness(statusOf(metadata)) === "incomplete") {
      throw new DriftPairError(`Backup ${folder.name} did not complete, so it cannot be compared. Choose a complete backup.`, "BACKUP_INCOMPLETE", 409)
    }
    if (!belongsTo(metadata, tenantId)) throw new DriftPairError(`Backup ${folder.name} belongs to another tenant.`, "BACKUP_OTHER_TENANT", 403)
    return { ...folder, metadata }
  }
  const baseline = await read(baselineFolder)
  const comparison = await read(comparisonFolder)
  if (Date.parse(baseline.timestamp) >= Date.parse(comparison.timestamp)) {
    throw new DriftPairError("The baseline must be older than the comparison backup. Swap them and try again.", "INVALID_PAIR", 400)
  }
  return { baseline, comparison }
}
