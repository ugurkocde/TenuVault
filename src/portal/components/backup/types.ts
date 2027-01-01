import type { RetentionQuality } from "../../../shared/backup-retention"
import type { BackupCoverageIssue } from "../../../shared/tenant-connection"
import type { AuditArchiveWindow } from "../../../shared/intune/audit-archive"

/** A backup as /api/list-backups describes it. */
export interface BackupSummary {
  shared?: boolean
  ordinaryStoppedEarly?: boolean
  redacted?: boolean
  id: string
  timestamp: string
  profile?: string
  /** How the backup started; null for backups made before this was recorded. */
  type: "manual" | "scheduled" | "tray" | null
  status: string
  owned?: boolean
  failedItemsOnly?: true
  totalPolicies: number
  /** Items per registry folder. */
  counts?: Record<string, number>
  largeInventory?: boolean
  companionId?: string
  ordinaryOnlyExport?: boolean
  ordinaryOnlyAvailable?: boolean
  untrustedDate?: boolean
  warning?: string
  largeProblems?: Array<{ folder: string; reason: string }>
  /** Stored bytes per registry folder, from the same listing as `counts`. */
  sizes?: Record<string, number>
  scope: { excluded: string[]; included?: string[]; description: string } | null
  /** What the backup is worth as a monthly or yearly copy, or null when it cannot be one. */
  retentionQuality?: RetentionQuality | null
  failures?: number
  skippedTypes?: string[]
  failedTypes?: string[]
  /** Whether every type the backup was asked to cover was read; null for backups made before this was recorded. */
  coverage?: "complete" | "incomplete" | null
  /** Folders of the selected types that were not read in full. */
  maskedItems?: Array<{ Folder: string; Id: string; Name: string }>
  notRead?: string[]
  /** Folders only a signed-in admin can read, left out by the Backup Reader as documented. */
  signedInOnly?: string[]
  notReadReasons?: Record<string, string>
  notReadCauses?: Record<string, BackupCoverageIssue>
  readableTypes?: string[]
  emptyTypes?: string[]
  auditArchive?: AuditArchiveWindow
  auditArchivePartial?: boolean
  auditArchiveWarning?: boolean
  size: number
  /** Seconds, or a preformatted string from older backups; null when unknown. */
  duration: number | string | null
  /** Compared with the newest older comparable backup; null when there is none. */
  changes: { added: number; modified: number; removed: number } | null
  comparedWith: string | null
  baselineByFolder?: Record<string, string>
  unknownTypes?: string[]
  legacyReadFailure?: boolean
  /** Why the metadata could not be read, when it could not. */
  error?: string
}

/** The tenant fields backup and restore requests need. */
export interface BackupTenant {
  name: string
  credentials: { tenantId: string; appId: string; clientSecret: string }
  storageAccountName: string
}

export const TRIGGER_LABEL: Record<NonNullable<BackupSummary["type"]>, string> = {
  manual: "Manual",
  scheduled: "Scheduled",
  tray: "From tray", // i18n-ignore: shared with the main process, shown through uiKnown
}

export function formatDate(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return `${new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })} (time not recorded)`
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" })
}

export type StatusKind = "success" | "warning" | "failed" | "cancelled" | "running"

export function statusKind(status: string): StatusKind {
  const value = status.toLowerCase()
  if (value.includes("fail") || value === "incomplete" || value === "unavailable") return "failed"
  // A backup the user cancelled is neither complete nor a failure.
  if (value === "cancelled") return "cancelled"
  // "unknown": the metadata could not be read, so whether the backup finished is not known.
  if (value.includes("warn") || value.includes("partial") || value === "unknown") return "warning"
  if (value === "running") return "running"
  return "success"
}

export const STATUS_LABEL: Record<StatusKind, string> = {
  success: "Complete",
  warning: "Completed with warnings", // i18n-ignore: shared with the main process, shown through uiKnown
  failed: "Failed",
  cancelled: "Cancelled",
  running: "Running",
}

/** The status as shown: the kind's label, named more precisely for stopped and unreadable backups. */
export function statusLabel(status: string, coverage?: BackupSummary["coverage"]): string {
  const value = status.toLowerCase()
  if (value === "incomplete") return "Incomplete"
  if (value === "unavailable") return "Unavailable"
  if (value === "unknown") return "Status unknown" // i18n-ignore: shared with the main process, shown through uiKnown
  const kind = statusKind(status)
  if (kind === "success" && coverage == null) return "Finished"
  if (kind === "success" && coverage === "incomplete") return "Completed"
  return STATUS_LABEL[kind]
}

/** Shown when backup folders were left out of the list because their ownership could not be read. */
export function unresolvedNotice(count: number): string {
  return `${count} backup${count === 1 ? "" : "s"} could not be read. Select Refresh to try again.`
}
