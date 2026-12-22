import { normalizeBackupStatus } from "../../portal/lib/backup-health"
import { typeForFolder } from "../../shared/intune/registry"
import { coveredFolders, maskedFolders, type ScopeMetadata } from "../../shared/intune/scope"

/**
 * Whether a backup holds a complete copy of the types a change is about to write, from its
 * metadata.json. Shared by change sets and OpenIntuneBaseline deployments: a backup that completed
 * with warnings may miss exactly the objects about to change.
 */
export interface BackupGaps {
  /** The status as recorded, or "unknown". */
  status: string
  failures?: number
  /** The status reads as success (Success or an equivalent such as Succeeded) and no item failed. */
  succeeded: boolean
  /** The given folders the backup does not hold, by reason; reasons without folders are left out. */
  missing: Array<{ reason: GapReason; folders: string[] }>
}

export type GapReason = "excluded" | "skipped" | "failed" | "reader" | "masked" | "uncovered"

/** Written out per reason, so that each can be translated as a whole. */
function gapText(reason: GapReason, folders: string[]): string {
  const types = folders.map(folderLabel).join(", ")
  switch (reason) {
    case "excluded": return `${types} left out of the backup scope`
    case "skipped": return `${types} skipped for missing permissions`
    case "failed": return `${types} failed`
    case "reader": return `${types} not readable by the Backup Reader (covered by manual backups)`
    case "masked": return `${types} saved with encrypted values masked (a manual backup captures them)`
    case "uncovered": return `${types} not part of the backup (the service is turned off for this tenant under Services and permissions in Settings, or the backup is older than the type)`
  }
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [])

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {})

export const folderLabel = (folder: string) => typeForFolder(folder)?.label ?? folder

/** Null when the metadata cannot be read. */
export function backupGaps(metadataValue: unknown, folders: string[]): BackupGaps | null {
  if (!metadataValue || typeof metadataValue !== "object" || Array.isArray(metadataValue)) return null
  const metadata = metadataValue as Record<string, unknown>
  const status = typeof metadata.Status === "string" ? metadata.Status : "unknown"
  const failures = typeof metadata.Failures === "number" ? metadata.Failures : undefined
  const lists: Array<[GapReason, string[]]> = [
    ["excluded", strings(record(metadata.Scope).Excluded)],
    ["skipped", strings(metadata.SkippedTypes)],
    ["failed", strings(metadata.FailedTypes)],
    ["reader", strings(metadata.AppOnlyExcludedTypes)],
    ["masked", [...maskedFolders(metadata)]],
  ]
  // A folder the backup never attempted is in none of the lists above: its service was off for the
  // tenant, so the run left it out without recording a reason. It is missing all the same.
  const covered = coveredFolders(metadata as ScopeMetadata)
  const explained = new Set(lists.flatMap(([, list]) => list))
  lists.push(["uncovered", folders.filter((folder) => !covered.has(folder) && !explained.has(folder))])
  return {
    status, ...(failures !== undefined ? { failures } : {}),
    succeeded: normalizeBackupStatus({ status }) === "success" && failures === 0,
    missing: lists.map(([reason, list]) => ({ reason, folders: folders.filter((folder) => list.includes(folder)) })).filter((entry) => entry.folders.length),
  }
}

/** "status CompletedWithWarnings, 2 failure(s)" */
export function describeStatus(gaps: BackupGaps): string {
  const statusText = gaps.failures !== undefined ? `status ${gaps.status}, ${gaps.failures} failure(s)` : `status ${gaps.status}, an unknown number of failures`
  return statusText
}

/** "Settings Catalog, Compliance policies left out of the backup scope; Scripts failed" */
export function describeMissing(gaps: BackupGaps): string {
  return gaps.missing.map(({ reason, folders }) => gapText(reason, folders)).join("; ")
}
