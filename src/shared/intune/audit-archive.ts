export const AUDIT_ARCHIVE_FILE = "AuditEvents/auditEvents.json"
export const AUDIT_ARCHIVE_WARNING = "Intune audit log not archived. The next backup will retry from the last saved archive."
export const AUDIT_ARCHIVE_OVERLAP_MS = 30 * 60_000
/** First interval read after the checkpoint. Longer than the overlap, so one of them already gets past it. */
export const AUDIT_ARCHIVE_FIRST_SLICE_MS = 45 * 60_000
/**
 * Longest interval read at once. Graph refuses the audit log for about a minute after some 20 to 30 requests,
 * so whole days would need more requests for a quiet month than one backup gets.
 */
export const AUDIT_ARCHIVE_MAX_SLICE_MS = 30 * 24 * 60 * 60_000
export const AUDIT_ARCHIVE_HISTORY_MS = 365 * 24 * 60 * 60_000
/** Most one backup archives; the next one continues. Azure Automation builds it in 400 MB of memory, and it counts towards the export limit of the backup. */
export const AUDIT_ARCHIVE_MAX_BYTES = 16 * 1024 * 1024
/** Time for finding the last archive among the saved backups, so events are read even when many backups hold none. */
export const AUDIT_ARCHIVE_SEARCH_MS = 45_000

export function auditArchivePartialMessage(to: string): string {
  return `Intune audit log partial: archived up to ${to}.`
}

export interface AuditArchiveWindow {
  from: string
  to: string
  count: number
}

/** The archive as the backup manifest names it, so retention and copies can check the file like any other. */
export interface AuditArchiveEntry extends AuditArchiveWindow {
  sha256: string
  /** The search for the archive to continue from could not check every one, so a later one may reach further. */
  searchIncomplete?: true
}

export interface AuditArchive {
  window: AuditArchiveWindow
  value: Record<string, unknown>[]
}

export function auditArchiveWindow(value: unknown): AuditArchiveWindow | undefined {
  if (!value || typeof value !== "object") return undefined
  const { from, to, count } = value as Partial<AuditArchiveWindow>
  if (typeof from !== "string" || typeof to !== "string" || !(Date.parse(from) <= Date.parse(to))) return undefined
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return undefined
  return { from, to, count }
}

export function auditArchive(value: unknown, entry: unknown): AuditArchive {
  const file = value as { window?: unknown; value?: unknown } | null
  const expected = auditArchiveWindow(entry)
  const window = auditArchiveWindow(file?.window)
  const events = file?.value
  if (!window || !expected || window.from !== expected.from || window.to !== expected.to || window.count !== expected.count
    || !Array.isArray(events) || events.length !== window.count
    || events.some((event) => !event || typeof event.id !== "string" || !event.id)) {
    throw new Error("The saved Intune audit archive is missing or invalid.")
  }
  return { window, value: events }
}
