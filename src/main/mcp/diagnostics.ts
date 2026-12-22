import type { BackupSummary } from "../../portal/components/backup/types"
import { backupHealth, backupSummary, normalizeBackupStatus } from "../../portal/lib/backup-health"
import type { ConnectionHealthReport } from "../../shared/connection-health/model"
import { damagedFileKindsFrom } from "../../shared/damaged-files"
import { isBackupName, isFailedItemBackup } from "../../shared/intune/backup-names"
import { INTUNE_TYPES } from "../../shared/intune/registry"
import type { BackupSchedule, FailedBackupAttempt } from "../../shared/ipc"
import { effectiveSchedule, normalizeSchedule } from "../../shared/schedule-slots"
import { McpRequestError } from "./route-adapter"

export type ListingEntry = Pick<BackupSummary, "id" | "timestamp" | "status"> &
  Partial<BackupSummary> & { runId?: string | null }

export interface BackupListing {
  backups: ListingEntry[]
  retryBackups?: ListingEntry[]
  warnings?: string[]
  damagedFiles?: number
  damagedKinds?: unknown
  damageCheckIncomplete?: boolean
  sealed?: number
  unresolved?: number
}

/** Device evidence is read only after the selected tenant passes the same gate as a backup read. */
export interface McpDiagnostics {
  settings: (tenantId: string) => {
    configuredFolders: string[]
    savedScope: boolean
    retentionDays: number
    retentionMonths?: number
    retentionYears?: number
    schedule?: BackupSchedule
    attempts: FailedBackupAttempt[]
    live: string[]
  }
  recoveryExportRecorded: () => boolean | null
  connection: (tenantId: string) => ConnectionHealthReport
}

type Settings = ReturnType<McpDiagnostics["settings"]>
const DAY = 86_400_000
const knownFolders = new Set(INTUNE_TYPES.map(type => type.folder))
const folders = (values?: string[]) => [...new Set((Array.isArray(values) ? values : []).filter(value => knownFolders.has(value)))]
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
function instant(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return null
  // The oldest backup folders record a day, not a time of capture.
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : new Date(value).toISOString()
}

export function statusOf(status: string) {
  const state = normalizeBackupStatus({ status })
  return state === "success" ? "completed" : status === "unavailable" ? "unavailable" : state
}

export function normalizeListing(data: BackupListing): BackupListing {
  const valid = (row: ListingEntry) => isBackupName(row.id) && row.id.length <= 64
  const retry = (row: ListingEntry) => row.failedItemsOnly || isFailedItemBackup(row.id)
  const newest = (a: ListingEntry, b: ListingEntry) => Date.parse(b.timestamp) - Date.parse(a.timestamp)
  const entries = data.backups.filter(valid)
  return {
    ...data, backups: entries.filter(row => !retry(row)).sort(newest),
    retryBackups: [...entries.filter(retry), ...(data.retryBackups ?? []).filter(valid)]
      .map(row => ({ ...row, failedItemsOnly: true as const })).sort(newest),
  }
}

function evidence(entry: ListingEntry) {
  const included = Array.isArray(entry.scope?.included) ? folders(entry.scope.included) : null
  const missing = new Set([...folders(entry.notRead), ...folders(entry.skippedTypes), ...folders(entry.failedTypes)])
  // A legacy run may have failed to read individual objects without naming their folders.
  const unattributed = entry.coverage == null && (entry.failures ?? 0) > folders(entry.failedTypes).length
  const unreadable = entry.failedItemsOnly || unattributed || !["completed", "partial"].includes(statusOf(entry.status))
  const readable = new Set(unreadable || !included ? [] : folders(entry.readableTypes)
    .filter(folder => included.includes(folder) && !missing.has(folder)))
  return { included, missing, readable }
}

export function captureSummary(entry: ListingEntry) {
  const { included, missing, readable } = evidence(entry)
  return {
    backupId: entry.id, createdAt: instant(entry.timestamp), status: statusOf(entry.status),
    retryOnly: !!entry.failedItemsOnly, untrustedDate: !!entry.untrustedDate,
    trigger: entry.type === "manual" || entry.type === "scheduled" || entry.type === "tray" ? entry.type : null,
    totalItems: count(entry.totalPolicies), failures: count(entry.failures),
    coverage: entry.coverage === "complete" || entry.coverage === "incomplete" ? entry.coverage : "unknown",
    selectedTypes: included?.length ?? null, readableTypes: included ? readable.size : null,
    ...(included && included.length <= 10 && { selectedFolders: included }),
    unreadTypes: missing.size, maskedItems: entry.maskedItems?.length ?? 0,
    hasWarning: !!(entry.warning || entry.error || entry.largeProblems?.length || entry.ordinaryOnlyExport ||
      entry.ordinaryOnlyAvailable || entry.maskedItems?.length || entry.failures || missing.size || entry.coverage === "incomplete"),
  }
}

/** Storage strings are untrusted. Never copy a manifest, raw error, note or file name through this projection. */
export function listEntry(entry: ListingEntry) {
  const { included } = evidence(entry)
  const description = entry.failedItemsOnly ? "Failed items only"
    : included ? `${included.length} of ${knownFolders.size} types` : "Scope not recorded"
  return {
    ...captureSummary(entry),
    folderCounts: Object.fromEntries(folders(Object.keys(entry.counts ?? {})).map(folder => [folder, count(entry.counts?.[folder])])),
    scopeSummary: entry.scope ? { included, excluded: folders(entry.scope.excluded), description } : null,
    companionBackupId: isBackupName(entry.companionId) ? entry.companionId : undefined,
  }
}

export function scheduleDetails(tenantId: string, settings: Settings) {
  const { schedule, retentionDays, retentionMonths = 0, retentionYears = 0, savedScope, configuredFolders, attempts, live } = settings
  const own = schedule?.tenantId.toLowerCase() === tenantId ? schedule : undefined
  const effective = own ? normalizeSchedule({ ...effectiveSchedule(own), enabled: own.enabled, tenantId }) : null
  const state = !own ? "not_configured" : !own.enabled ? "disabled" : own.pausedReason ? "paused" : "enabled"
  return {
    tenantId, source: "this_device", state, retentionDays: count(retentionDays), keepForever: retentionDays === 0,
    ...(retentionDays > 0 && (retentionMonths > 0 || retentionYears > 0) && { monthlyCopies: count(retentionMonths), yearlyCopies: count(retentionYears) }),
    savedScope, configuredFolders: folders(configuredFolders), activeRuns: live.length,
    ...(effective && own && {
      frequency: effective.frequency, times: effective.times ?? [effective.time], intervalHours: effective.intervalHours,
      weekdays: effective.weekdays ?? (effective.weekday === undefined ? undefined : [effective.weekday]),
      monthDay: effective.monthDay, timeZone: effective.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      blackout: effective.blackout, planFallback: own.fallbackWeekday !== undefined,
      lastSuccessAt: instant(own.lastRunAt), lastAttemptAt: instant(own.lastAttemptAt),
      lastStatus: own.lastStatus ? statusOf(own.lastStatus) : null, failedAttemptsInSlot: count(own.attempts),
      nextRunAt: state === "enabled" ? instant(own.nextRunAt) : null,
    }),
    recentFailedAttempts: attempts.filter(item => item.tenantId.toLowerCase() === tenantId).slice(0, 10)
      .map(item => ({ at: instant(item.at), trigger: item.trigger === "manual" || item.trigger === "tray" || item.trigger === "scheduled" ? item.trigger : null,
        unreachable: item.unreachable === true })),
  }
}

export function storageDetails(listing: BackupListing | null, local: boolean, exported: boolean | null) {
  const files = local && listing ? count(listing.damagedFiles ?? 0) : null
  const kinds = files ? damagedFileKindsFrom(listing?.damagedKinds, files) : null
  const incomplete = local && (listing?.damageCheckIncomplete || files === null)
  const warnings: string[] = []
  if (!listing) warnings.push("inventory_unavailable")
  // Azure warnings may concern unowned data in a shared container. Never expose their contents or counts.
  if (listing?.warnings?.length) warnings.push("inventory_warning")
  if (incomplete) warnings.push("file_check_incomplete")
  if (files) warnings.push("unreadable_files")
  if (local && listing?.sealed) warnings.push("sealed_backups")
  if (local && listing?.unresolved) warnings.push("unresolved_backups")
  if (local && exported === false) warnings.push("recovery_export_not_recorded")
  if (local && exported === null) warnings.push("recovery_export_unknown")
  return {
    storageSource: local ? "local" : "azure", inventoryAvailable: !!listing, warnings,
    payloadIntegrityVerified: false,
    ...(local && {
      unreadableFiles: incomplete ? null : files, unreadableByCause: kinds?.counts ?? null,
      ...(kinds?.counts.key && { keyWarning: "No available key opened these files. A different recovery key or file damage can cause this." }),
      ...(incomplete && files ? { atLeastUnreadableFiles: files } : {}),
      recoveryExportRecordedOnDevice: exported, sealedBackups: listing ? count(listing.sealed ?? 0) : null,
      unresolvedBackups: listing ? count(listing.unresolved ?? 0) : null,
    }),
  }
}

export function connectionDetails(tenantId: string, clientId: string, report: ConnectionHealthReport) {
  if (report.tenantId.toLowerCase() !== tenantId || report.clientId.toLowerCase() !== clientId.toLowerCase()) {
    throw new McpRequestError(409, "Connection evidence does not match the current registration.")
  }
  const signIn = ({ state, checkedAt }: ConnectionHealthReport["graph"] | ConnectionHealthReport["reader"]) =>
    ({ state, checkedAt: instant(checkedAt) })
  return {
    tenantId, source: "cached_observations", evaluatedAt: instant(report.evaluatedAt),
    graph: signIn(report.graph), storage: signIn(report.storage),
    backupReader: { ...signIn(report.reader), expiresAt: instant(report.reader.notAfter) },
    services: report.services.filter(service => service.enabled && service.hasTypes).map(service => ({
      service: service.id, access: service.access, permissions: service.permissions,
      missingPermissions: service.missing.filter(scope => /^[A-Za-z0-9.]{1,100}$/.test(scope)).slice(0, 50),
      lastBackup: { state: service.verified.state, at: instant(service.verified.at), cause: service.verified.cause,
        unverifiedFolders: folders(service.verified.notVerified) },
    })),
  }
}

function reliableDate(row: ListingEntry, now: number) {
  return !row.untrustedDate && row.timestamp.includes("T") && Date.parse(row.timestamp) <= now
}

export function coverageDetails(listing: BackupListing, settings: Settings, requested?: string, onlyFolder?: string, now = Date.now()) {
  const row = requested ? [...listing.backups, ...(listing.retryBackups ?? [])].find(item => item.id === requested) : listing.backups[0]
  if (requested && !row) throw new McpRequestError(404, "Backup not found for this tenant.")
  const current = new Set(folders(settings.configuredFolders))
  const { included, missing, readable } = row ? evidence(row) : { included: null, missing: new Set<string>(), readable: new Set<string>() }
  const lastRead = new Map<string, ListingEntry>()
  for (const entry of listing.backups) {
    if (!reliableDate(entry, now)) continue
    for (const folder of evidence(entry).readable) if (!lastRead.has(folder)) lastRead.set(folder, entry)
  }
  const relevant = new Set([...current, ...(included ?? []), ...missing, ...folders(Object.keys(row?.counts ?? {}))])
  return {
    capture: row ? captureSummary(row) : null, inventoryWarning: !!listing.warnings?.length,
    folders: INTUNE_TYPES.filter(({ folder }) => onlyFolder ? folder === onlyFolder : relevant.has(folder)).map(({ folder, label }) => {
      const cause = row?.notReadCauses?.[folder]
      const last = lastRead.get(folder)
      const state = row?.failedItemsOnly ? "item_retry" : missing.has(folder) ? "not_read"
        : readable.has(folder) ? row?.emptyTypes?.includes(folder) ? "empty" : "read"
        : included && !included.includes(folder) ? "outside_scope" : "unknown"
      return {
        folder, label, configured: current.has(folder), state, items: count(row?.counts?.[folder]) ?? (state === "empty" ? 0 : null),
        cause: cause === "license" || cause === "role" || cause === "permission" ? cause : undefined,
        lastReadAt: instant(last?.timestamp), lastReadBackupId: last?.id ?? null,
      }
    }),
  }
}

export function healthDetails(tenantId: string, listing: BackupListing | null, settings: Settings,
  storage: ReturnType<typeof storageDetails>, now = Date.now()) {
  const schedule = scheduleDetails(tenantId, settings)
  const configured = schedule.configuredFolders
  const backups = listing?.backups ?? []
  const latest = backups[0]
  const complete = backups.find(row => {
    if (statusOf(row.status) !== "completed" || !reliableDate(row, now) || row.coverage !== "complete" ||
        !configured.length || captureSummary(row).hasWarning) return false
    const { readable } = evidence(row)
    return configured.every(folder => readable.has(folder))
  })
  const since = new Date(now - 7 * DAY)
  const attempts = settings.attempts.filter(item => item.tenantId.toLowerCase() === tenantId)
  const summary = backupSummary(backups.map(row => ({ runId: row.runId, timestamp: new Date(row.timestamp), status: normalizeBackupStatus(row) })),
    attempts.map(item => ({ runId: item.runId, timestamp: new Date(item.at) })), { since, until: new Date(now + 1), live: settings.live })
  const warnings = [...storage.warnings]
  if (listing && !latest) warnings.push("no_visible_capture")
  if (listing && !complete) warnings.push("no_verified_capture_of_current_scope")
  if (latest) {
    const { included, readable } = evidence(latest)
    if (!reliableDate(latest, now)) warnings.push("unreliable_capture_date")
    if (!included || latest.coverage == null) warnings.push("scope_or_coverage_unknown")
    if (included && configured.some(folder => !included.includes(folder))) warnings.push("narrower_than_current_scope")
    if (captureSummary(latest).hasWarning || (included && readable.size < included.length)) warnings.push("capture_has_gaps")
    if (statusOf(latest.status) !== "completed") warnings.push("latest_capture_" + statusOf(latest.status))
  }
  if (summary.failed) warnings.push("recent_unsuccessful_runs")
  if (schedule.state !== "enabled") warnings.push("schedule_" + schedule.state)
  if (schedule.lastStatus === "failed") warnings.push("last_scheduled_attempt_failed")
  const freshness = complete ? backupHealth([{ status: "success", timestamp: new Date(complete.timestamp) }], new Date(now)) : "unknown"
  if (freshness === "warning" || freshness === "critical") warnings.push("configured_scope_older_than_24h")
  return {
    tenantId, checkedAt: new Date(now).toISOString(), warnings,
    latestCapture: latest ? captureSummary(latest) : null,
    latestCompleteForCurrentScope: complete ? { ...captureSummary(complete), ageHours: Math.floor((now - Date.parse(complete.timestamp)) / 3_600_000) } : null,
    configuredTypes: configured.length, supportedTypes: knownFolders.size, configuredScopeFreshness: freshness,
    ...(configured.length <= 10 && { configuredFolders: configured }),
    visibleCaptures: listing ? backups.length : null, itemOnlyRetries: listing ? listing.retryBackups?.length ?? 0 : null,
    inProgress: listing ? summary.inProgress : null,
    lastSevenDays: listing ? { successful: summary.successful, failedOrPartial: summary.failed, since: since.toISOString() } : null,
    storage, schedule: { state: schedule.state, nextRunAt: schedule.nextRunAt, lastSuccessAt: schedule.lastSuccessAt,
      lastStatus: schedule.lastStatus, retentionDays: schedule.retentionDays, keepForever: schedule.keepForever,
      activeRunsOnDevice: schedule.activeRuns, lastFailedAttempt: schedule.recentFailedAttempts[0] ?? null },
  }
}
