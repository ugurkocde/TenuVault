import { backupCompleteness } from "./drift"
import { COMMON_READ_ONLY, restoreCapability, typeForFolder, type Area, type IntuneType, type Item } from "./registry"

/**
 * Recovery drill: a rehearsal that restores chosen Intune items from a backup as unassigned
 * copies, times the restore, compares each copy with its backup and keeps the result as evidence.
 * Pure parts shared by the main process, the renderer and the PDF log.
 */

/** The name prefix every drill copy gets, so copies are easy to find and never taken for production objects. */
export const DRILL_PREFIX = "[Drill]"

/** Most items one drill restores. */
export const MAX_DRILL_ITEMS = 50

/** Intune configuration areas a drill may restore. Entra ID, Conditional Access and directory areas are left out. */
const DRILL_AREAS: ReadonlySet<Area> = new Set<Area>([
  "Device configuration",
  "Compliance",
  "Endpoint security",
  "Scripts and remediations",
  "Windows updates",
  "Apps",
  "App protection and configuration",
  "Enrollment",
  "Tenant administration",
])

/**
 * Types whose unassigned copy still acts on the tenant: a new Multi Admin Approval policy
 * requires approvals at once, and a device cleanup rule deletes stale devices on its own.
 */
const ACTIVE_WITHOUT_ASSIGNMENT: ReadonlySet<string> = new Set(["multiadminapprovalpolicies", "devicecleanuprules"])

/** The note a drill shows and logs for a backup that completed with warnings. Same wording as the restore wizard. */
export const BACKUP_WARNINGS_NOTE = "This backup completed with warnings. Some items may be missing."

/**
 * Whether a backup can be the source of a drill: a complete one, or one that completed with
 * warnings (items it lost are simply not offered). Cancelled, failed, running, incomplete and
 * unknown backups are refused. The main process and the renderer both decide with this.
 */
export function drillBackupState(status: unknown): "complete" | "warnings" | "refused" {
  const state = backupCompleteness(status)
  return state === "incomplete" ? "refused" : state
}

/** Why a backup cannot be the source of a drill, or null when it can. */
export function drillBackupBlocker(status: unknown): string | null {
  return drillBackupState(status) === "refused" ? "A drill needs a backup that finished. Choose a complete backup or one that completed with warnings." : null
}

/** Why a backup folder cannot be part of a drill, or null when it can. */
export function drillBlocker(folder: string): string | null {
  const type = typeForFolder(folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : folder)
  if (!type) return "This backup file is not an Intune type TenuVault can restore."
  if (!DRILL_AREAS.has(type.area)) return "Recovery drills cover Intune configuration only."
  if (type.restoreSafety === "identity" || type.inventory || type.volume === "large" || type.singleton) return "This type cannot be restored as a separate copy, so it is not part of a drill."
  if (type.folder === "BuiltInRoleAssignments") return "Built-in role assignments can only be restored in place."
  if (type.folder === "DerivedCredentials") return "Intune allows one derived credential setting per tenant, so drills leave it out."
  if (restoreCapability(type) !== "create") return "This type is kept for reference only and cannot be restored as a copy."
  if (ACTIVE_WITHOUT_ASSIGNMENT.has(type.folder.toLowerCase())) return "A copy of this type acts on the tenant even without assignments, so drills leave it out."
  return null
}

/** The Intune type of a drill item path (`<backup>/<folder>/<file>.json`), or undefined when the item cannot be drilled. */
export function drillType(path: string): IntuneType | undefined {
  const folder = path.split("/")[1] ?? ""
  if (drillBlocker(folder)) return undefined
  return typeForFolder(folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : folder)
}

/** The name a drill copy carries, as the restore writes it. */
export function drillCopyName(name: string): string {
  return `${DRILL_PREFIX} ${name}`
}

/** The name property of a live object of the type. */
export function liveName(type: IntuneType, live: Item): string | undefined {
  const value = live[type.nameKey] ?? live.displayName ?? live.name
  return typeof value === "string" ? value : undefined
}

/** Whether a live object still carries the drill prefix, the condition for deleting it as a drill copy. */
export function carriesDrillPrefix(type: IntuneType, live: Item): boolean {
  return liveName(type, live)?.startsWith(`${DRILL_PREFIX} `) === true
}

/**
 * The backup snapshot and the live copy in the shape the drill compares. Assignments are left
 * out (a drill restores none), properties Microsoft Graph sets itself are dropped, the copy's
 * name loses the drill prefix, and for a copy in another tenant the backup's scope tags read as
 * Default, as the restore writes them there.
 */
export function comparableCopy(type: IntuneType, snapshot: Item, live: Item, otherTenant: boolean): { backup: Item; copy: Item } {
  const strip = (value: Item): Item => {
    const copy = structuredClone(value)
    delete copy.assignments
    delete copy.roleAssignments
    for (const key of COMMON_READ_ONLY) delete copy[key]
    // Graph records when an admin paused an update ring. A new copy cannot inherit
    // those read-only dates. Still compare the pause flags and expiry times.
    if (type.folder === "DeviceConfigurations" && copy["@odata.type"] === "#microsoft.graph.windowsUpdateForBusinessConfiguration") {
      delete copy.qualityUpdatesPauseStartDate
      delete copy.featureUpdatesPauseStartDate
    }
    for (const key of Object.keys(copy)) if (key.endsWith("@odata.context") || key.endsWith("@odata.nextLink")) delete copy[key]
    return copy
  }
  const backup = strip(snapshot)
  const copy = strip(live)
  maskEncryptedSettings(backup, copy)
  if (otherTenant && Array.isArray(backup.roleScopeTagIds)) backup.roleScopeTagIds = ["0"]
  const key = type.nameKey in copy ? type.nameKey : "displayName"
  const name = copy[key]
  if (typeof name === "string" && name.startsWith(`${DRILL_PREFIX} `)) copy[key] = name.slice(DRILL_PREFIX.length + 1)
  return { backup, copy }
}

/**
 * Encrypted OMA-URI values are never compared: the restore sends the plain value and drops the
 * isEncrypted flag, so one side may read back without it. A setting either side marks encrypted
 * loses its value on both sides, and the flags Intune manages for encryption are left out.
 */
function maskEncryptedSettings(backup: Item, copy: Item): void {
  const settings = (item: Item): Item[] => (Array.isArray(item.omaSettings) ? (item.omaSettings as Item[]).filter((entry) => entry && typeof entry === "object") : [])
  const ours = settings(backup)
  const theirs = settings(copy)
  const key = (entry: Item, index: number) => (typeof entry.omaUri === "string" ? `uri:${entry.omaUri}` : `index:${index}`)
  const flagged = (list: Item[]) => list.flatMap((entry, index) => (entry.isEncrypted === true ? [key(entry, index)] : []))
  const encrypted = new Set([...flagged(ours), ...flagged(theirs)])
  for (const list of [ours, theirs]) {
    list.forEach((entry, index) => {
      if (entry.isEncrypted === true || encrypted.has(key(entry, index))) entry.value = "[encrypted value not compared]"
      delete entry.isEncrypted
      delete entry.secretReferenceValueId
    })
  }
}

/** created: the copy exists. partial: the copy exists but a later step failed. approval: Multi Admin Approval stopped the create, so a copy may appear later outside this drill. */
export type DrillRestoreOutcome = "created" | "partial" | "approval" | "failed" | "skipped"
/** match: the copy holds the backup's configuration. differs: some settings read back differently. missing: the copy could not be found. unreadable: the copy could not be read. notRestored: no copy was created. */
export type DrillVerifyOutcome = "match" | "differs" | "missing" | "unreadable" | "notRestored"
export type DrillDeleteOutcome = "deleted" | "gone" | "skipped" | "failed" | "approval"

export interface DrillDifference {
  field: string
  backup: string
  copy: string
}

export interface DrillItem {
  path: string
  folder: string
  typeLabel: string
  name: string
  sourceId: string | null
  newId: string | null
  copyName: string | null
  restoreOutcome: DrillRestoreOutcome
  restoreError: string | null
  /** When the restore of this item finished, as the drill observed it. */
  restoredAt: string | null
  verifyOutcome: DrillVerifyOutcome
  verifyError: string | null
  differences: DrillDifference[]
  /** Differences beyond the stored ones. */
  moreDifferences: number
  deleteOutcome: DrillDeleteOutcome | null
  deleteMessage: string | null
  deletedAt: string | null
}

export type DrillStatus = "running" | "completed" | "failed"

export interface DrillRecord {
  status: DrillStatus
  error: string | null
  startedAt: string
  restoreStartedAt: string | null
  restoreFinishedAt: string | null
  verifyFinishedAt: string | null
  finishedAt: string | null
  /** Seconds the restore took as the drill measured it, and as the restore reported it. */
  restoreSeconds: number | null
  restoreReportedSeconds: number | null
  verifySeconds: number | null
  totalSeconds: number | null
  backupId: string
  backupTakenAt: string | null
  /** True when the source backup completed with warnings. Absent on drills recorded before this was kept. */
  backupHadWarnings?: boolean
  sourceTenantId: string
  targetTenantId: string
  appVersion: string | null
  plan: string
  operator: string | null
  prefix: string
  items: DrillItem[]
}

export interface DrillSummary {
  items: number
  created: number
  failed: number
  matched: number
  differs: number
  unverified: number
  deleted: number
  pendingCopies: number
  itemsPerMinute: number | null
  /** Age of the backup when the drill started, in hours: the recovery point the drill used. */
  backupAgeHours: number | null
}

/** Counts and rates of a drill for the result view and the PDF log. */
export function drillSummary(record: Pick<DrillRecord, "items" | "restoreSeconds" | "backupTakenAt" | "startedAt">): DrillSummary {
  const items = record.items
  const created = items.filter((item) => !!item.newId).length
  const deleted = items.filter((item) => item.deleteOutcome === "deleted" || item.deleteOutcome === "gone").length
  const taken = record.backupTakenAt ? Date.parse(record.backupTakenAt) : NaN
  const started = Date.parse(record.startedAt)
  return {
    items: items.length,
    created,
    failed: items.filter((item) => item.restoreOutcome !== "created").length,
    matched: items.filter((item) => item.verifyOutcome === "match").length,
    differs: items.filter((item) => item.verifyOutcome === "differs").length,
    unverified: items.filter((item) => item.verifyOutcome === "missing" || item.verifyOutcome === "unreadable").length,
    deleted,
    pendingCopies: pendingCopies(items).length,
    itemsPerMinute: record.restoreSeconds && created ? Math.round((created / (record.restoreSeconds / 60)) * 10) / 10 : null,
    backupAgeHours: Number.isFinite(taken) && Number.isFinite(started) ? Math.max(0, Math.round(((started - taken) / 3_600_000) * 10) / 10) : null,
  }
}

/** Copies the drill created that are still in the tenant as far as the drill knows. */
export function pendingCopies(items: DrillItem[]): DrillItem[] {
  return items.filter((item) => item.newId && item.deleteOutcome !== "deleted" && item.deleteOutcome !== "gone")
}

/** A duration for people: "42 s", "3 min 5 s". */
export function formatSeconds(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "Not measured"
  const rounded = Math.round(seconds)
  if (rounded < 60) return `${rounded} s`
  const minutes = Math.floor(rounded / 60)
  const rest = rounded % 60
  return rest ? `${minutes} min ${rest} s` : `${minutes} min`
}

/** The age of the backup a drill used: "25 min", "9.5 h" or "Unknown". */
export function formatAge(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return "Unknown"
  return hours < 1 ? `${Math.round(hours * 60)} min` : `${hours} h`
}

/** A timestamp to the second for evidence: "2026-11-29 15:08:12 UTC". */
export function formatStamp(value: string | null): string {
  if (!value) return "Not recorded"
  const time = Date.parse(value)
  return Number.isFinite(time) ? `${new Date(time).toISOString().slice(0, 19).replace("T", " ")} UTC` : value
}

export const VERIFY_LABELS: Record<DrillVerifyOutcome, string> = {
  match: "Matches backup",
  differs: "Differs",
  missing: "Copy not found",
  unreadable: "Not checked",
  notRestored: "Not restored",
}

export const RESTORE_LABELS: Record<DrillRestoreOutcome, string> = {
  created: "Copy created",
  partial: "Copy incomplete",
  approval: "Needs approval",
  failed: "Failed",
  skipped: "Skipped",
}

export const DELETE_LABELS: Record<DrillDeleteOutcome, string> = {
  deleted: "Deleted",
  gone: "Already gone",
  skipped: "Kept",
  failed: "Delete failed",
  approval: "Needs approval",
}

/** What a drill shows and what it cannot prove, for the result view and the PDF log. */
export const DRILL_LIMITS = [
  "Assignments: a drill restores no assignments, so it does not show that groups and filters would be targeted again.",
  "Entra ID dependencies: groups, users and Conditional Access are not part of a drill.",
  "External artifacts: certificates, app content, VPP and enrollment tokens and other secrets that live outside Intune are not tested.",
  "Decision and approval time: the measured time starts when the restore starts, not when an incident is declared.",
] as const
