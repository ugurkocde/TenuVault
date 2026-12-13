import type { BackupResults, BackupTypeResult } from "../../shared/backup-results"

export interface BackupJobDisplay {
  status: string
  progress: number
  progressMessage: string
  throttleRetryInSeconds?: number
  canRetryFailed?: boolean
  retryOf?: string
  startTime?: string
  endTime?: string
  exception?: string
  output?: string
  results?: BackupResults
  isComplete: boolean
  isSuccessful: boolean
  pollError?: string
}

/** Converts a tracked backup job to the status shape progress views display. */
export function toBackupJobDisplay(job: BackupJobDisplay): BackupJobDisplay {
  return {
    status: job.status,
    progress: job.progress,
    progressMessage: job.progressMessage,
    throttleRetryInSeconds: job.throttleRetryInSeconds,
    canRetryFailed: job.canRetryFailed,
    retryOf: job.retryOf,
    startTime: job.startTime,
    endTime: job.endTime,
    exception: job.exception,
    output: job.output,
    results: job.results,
    isComplete: job.isComplete,
    isSuccessful: job.isSuccessful,
    pollError: job.pollError,
  }
}

/**
 * Chooses what a progress view shows: the live tracked job while it exists, then the
 * finished snapshot taken when it completed, then any local placeholder. The snapshot
 * keeps a completed job completed after the store removes it.
 */
export function resolveBackupJobDisplay(
  tracked: BackupJobDisplay | null,
  snapshot: BackupJobDisplay | null,
  fallback: BackupJobDisplay | null,
): BackupJobDisplay | null {
  return tracked ?? snapshot ?? fallback
}

/**
 * What a tenant's disabled backup button says while its backup waits or runs. Queued jobs wait
 * for another tenant's backup; running jobs show their live progress. Without a tracked job
 * (for example a backup started elsewhere) the button only knows a backup is under way.
 */
export function backupButtonLabel(job: { status: string; progress: number } | undefined): string {
  if (!job) return "Backup running..."
  if (job.status === "Queued") return "Backup queued..."
  return `Backing up... ${job.progress}%`
}

export type BackupJobPhase = "running" | "queued" | "completed" | "failed" | "cancelled"

/**
 * The one phase a job counts as in the floating panel. A job that has not started
 * work yet is queued, whether the engine says so in its status or only in its
 * progress message ("Waiting for another backup to finish...").
 */
export function backupJobPhase(job: { status: string; progress: number; progressMessage: string; isComplete: boolean; isSuccessful: boolean }): BackupJobPhase {
  if (job.isComplete) {
    if (job.isSuccessful) return "completed"
    return /cancel/i.test(job.status) ? "cancelled" : "failed"
  }
  if (/queue/i.test(job.status)) return "queued"
  if (job.progress <= 0 && /waiting|queued/i.test(job.progressMessage)) return "queued"
  return "running"
}

/** Header summary for the floating panel, such as "1 running · 1 queued" or "Done". */
export function backupActivitySummary(jobs: readonly { status: string; progress: number; progressMessage: string; isComplete: boolean; isSuccessful: boolean }[]): string {
  const phases = jobs.map(backupJobPhase)
  const running = phases.filter((phase) => phase === "running").length
  const queued = phases.filter((phase) => phase === "queued").length
  const failed = phases.filter((phase) => phase === "failed").length
  const parts: string[] = []
  if (running > 0) parts.push(`${running} running`)
  if (queued > 0) parts.push(`${queued} queued`)
  if (failed > 0) parts.push(`${failed} failed`)
  return parts.length > 0 ? parts.join(" · ") : "Done"
}

/** A backup job is polled only while it is incomplete and has no recorded poll error. */
export function isBackupJobPollable(job: { isComplete: boolean; pollError?: string }): boolean {
  return !job.isComplete && !job.pollError
}

/** What a backup's results section shows, worked out from the engine's per type results. */
export interface BackupResultsSummary {
  /**
   * Types with a row, in registry order: saved policy types (some may have failed), and any type
   * being backed up or, once the job has ended, stopped part way. Saved inventory such as Autopilot
   * devices is listed in `inventory` instead.
   */
  rows: BackupTypeResult[]
  /** Policy types with at least one object saved. */
  typesBackedUp: number
  /** Types still being listed while the job runs. */
  pending: number
  /** Types a job that has ended never listed, because it stopped first. */
  notReached: BackupTypeResult[]
  empty: BackupTypeResult[]
  /** Types the tenant never set up: nothing to save, and nothing missing. */
  notConfigured: BackupTypeResult[]
  skipped: BackupTypeResult[]
  unreadable: BackupTypeResult[]
  /** Types with objects that could not be saved, other than types the job stopped part way. */
  partial: BackupTypeResult[]
  /** Types a job that has ended stopped part way, after listing them. */
  stopped: BackupTypeResult[]
  policies: number
  inventory: Array<{ label: string; count: number }>
  warnings: string[]
  info: string[]
  /**
   * Set once the job has ended with a selected type that was not read in full: how many of the
   * selected types that is. A backup can complete and still not hold everything it was asked to cover.
   */
  coverageGap?: { notRead: number; selected: number }
}

/** `finished` once the job has ended: a type it never finished then counts as stopped, not running. */
export function summarizeBackupResults(results: BackupResults, finished = false): BackupResultsSummary {
  const types = results.types
  const policyTypes = types.filter((type) => !type.inventory)
  const listed = (type: BackupTypeResult) => type.state === "reading" && (type.found ?? 0) > 0
  const stopped = finished ? types.filter(listed) : []
  const notRead = types.filter((type) => type.state === "skipped" || type.state === "unreadable" || type.state === "reading" || type.failed > 0).length
  return {
    rows: types.filter((type) => listed(type) || (!type.inventory && type.state === "saved" && (type.saved > 0 || type.failed > 0))),
    typesBackedUp: policyTypes.filter((type) => type.saved > 0).length,
    pending: finished ? 0 : types.filter((type) => type.state === "reading" && type.found === undefined).length,
    notReached: finished ? types.filter((type) => type.state === "reading" && type.found === undefined) : [],
    empty: types.filter((type) => type.state === "empty" || (type.state === "saved" && type.saved === 0 && type.failed === 0)),
    notConfigured: types.filter((type) => type.state === "notConfigured"),
    skipped: types.filter((type) => type.state === "skipped"),
    unreadable: types.filter((type) => type.state === "unreadable"),
    partial: types.filter((type) => type.failed > 0 && !stopped.includes(type)),
    stopped,
    policies: results.totalPolicies ?? policyTypes.reduce((sum, type) => sum + type.saved, 0),
    inventory: types.filter((type) => type.inventory && type.state === "saved" && type.saved > 0).map((type) => ({ label: type.label, count: type.saved })),
    warnings: results.notices.filter((notice) => notice.level === "warning").map((notice) => notice.message),
    info: results.notices.filter((notice) => notice.level === "info").map((notice) => notice.message),
    ...(finished && results.coverage === "incomplete" ? { coverageGap: { notRead, selected: types.length } } : {}),
  }
}

/** Keep inventory separate from policy counts, but don't show two zeroes for a successful inventory backup. */
export function backupDisplayTotals(summary: BackupResultsSummary) {
  const inventoryOnly = summary.policies === 0 && summary.inventory.length > 0
  const single = inventoryOnly && summary.inventory.length === 1 ? summary.inventory[0] : undefined
  const saved = inventoryOnly ? summary.inventory.reduce((sum, entry) => sum + entry.count, 0) : summary.policies
  return {
    label: single ? `${typeHeading(single.label)} saved` : inventoryOnly ? "Items saved" : "Policies saved",
    saved,
    unit: inventoryOnly ? (saved === 1 ? "item" : "items") : (saved === 1 ? "policy" : "policies"),
    types: inventoryOnly ? summary.inventory.length : summary.typesBackedUp,
    inventoryOnly,
  }
}

/** A completed backup with warnings: the engine's count, or its message for a job without results. */
export function completedWithWarnings(job: { isComplete: boolean; isSuccessful: boolean; progressMessage: string; results?: BackupResults }): boolean {
  if (!job.isComplete || !job.isSuccessful) return false
  // Types left out only for missing access are neutral coverage, not a warning. Without type
  // results the cause is unknown, so incomplete coverage stays a warning.
  const types = job.results?.types ?? []
  const accessOnly = types.some((type) => type.state === "skipped") && types.every((type) => type.state !== "unreadable" && !(type.failed > 0))
  if (job.results?.coverage === "incomplete" && !accessOnly) return true
  return job.results?.warnings !== undefined ? job.results.warnings > 0 : /with \d+ warnings?/.test(job.progressMessage)
}

/** A type label as a row heading: "compliance policies" becomes "Compliance policies". */
export function typeHeading(label: string): string {
  return label.charAt(0).toUpperCase() + label.slice(1)
}

/** "5s", "2m 5s"; empty when the job has not started. */
export function formatBackupDuration(startTime?: string, endTime?: string, now = Date.now()): string {
  if (!startTime) return ""
  const seconds = Math.max(0, Math.round(((endTime ? new Date(endTime).getTime() : now) - new Date(startTime).getTime()) / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}
