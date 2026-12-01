/**
 * Backup folder names in the intune-backups container, shared by the backup list, drift detection
 * and the drift scan job:
 * - backup-large-2026-09-25-120000: a large run in intune-backups-large
 * - backup-2026-09-25-120000: an ordinary backup (UTC, to the second)
 * - backup-retry-2026-09-25-120000: an item-only follow-up in intune-backups
 * - 2026-09-25_12-00-00 or 2026-09-25_12-00-00_1727265600000: earlier runbook backups
 * - 2026-09-25: the oldest runbook backups, which record only the day
 */
export interface BackupName {
  name: string
  /** ISO time to the second, or only the date (YYYY-MM-DD) for day-only names. */
  timestamp: string
  precision: "second" | "day"
}

export const FAILED_ITEM_BACKUP_PREFIX = "backup-retry-"
const CURRENT = /^backup-(?:large-|retry-)?(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})$/
const UNDERSCORE = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})(?:_\d+)?$/
const DAY = /^(\d{4}-\d{2}-\d{2})$/

export function parseBackupName(name: string): BackupName | null {
  const timed = CURRENT.exec(name) ?? UNDERSCORE.exec(name)
  if (timed) {
    const timestamp = `${timed[1]}T${timed[2]}:${timed[3]}:${timed[4]}.000Z`
    return Number.isFinite(Date.parse(timestamp)) ? { name, timestamp, precision: "second" } : null
  }
  const day = DAY.exec(name)
  return day && Number.isFinite(Date.parse(day[1]!)) ? { name, timestamp: day[1]!, precision: "day" } : null
}

export function isBackupName(name: unknown): name is string {
  return typeof name === "string" && parseBackupName(name) !== null
}

/** An item-only capture can be opened from history but has no whole-type baseline. */
export function isFailedItemBackup(name: unknown, metadata?: { RetryOf?: unknown } | null): boolean {
  return typeof metadata?.RetryOf === "string" || (typeof name === "string" && name.startsWith(FAILED_ITEM_BACKUP_PREFIX))
}

/** The backup folders of a container listing made with delimiter=/, each once. */
export function backupFoldersIn(xmlText: string): BackupName[] {
  const seen = new Set<string>()
  const folders: BackupName[] = []
  for (const match of xmlText.matchAll(/<Name>([^<]+)<\/Name>/g)) {
    const parsed = parseBackupName(match[1]!.replace(/\/$/, ""))
    if (parsed && !seen.has(parsed.name)) {
      seen.add(parsed.name)
      folders.push(parsed)
    }
  }
  return folders
}
