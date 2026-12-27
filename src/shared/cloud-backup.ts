import type { ScheduleInput } from "./ipc"
import { describeSchedule, normalizeSchedule, upcomingSlots, VALID_TIME } from "./schedule-slots"

/**
 * Cloud backups: scheduled Intune backups that run in an Azure Automation account in the
 * customer's own tenant instead of on an admin's computer (see
 * resources/runbooks/Invoke-TenuVaultBackup.ps1). The desktop app never creates or edits the
 * Azure resources itself: setup happens through New-TenuVaultCloudBackup.ps1 or the Deploy to
 * Azure template, both print a setup block, and the admin pastes that block into the app so it
 * can show where backups run, when the next one is due, and how the last one ended.
 */

import { allowsAuditLog, type Plan } from "./plans"

type CloudRecurrence = Pick<ScheduleInput, "frequency" | "time" | "times" | "weekday" | "weekdays" | "intervalHours" | "monthDay">

export interface CloudBackupConfig extends CloudRecurrence {
  tenantId: string
  subscriptionId: string
  resourceGroup: string
  automationAccount: string
  storageAccount: string
  secondaryStorageAccount?: string
  secondaryContainer?: string
  /**
   * Only in setup output from before runbook 1.2.0, which kept the recovery key in this Key
   * Vault. Current setups create no vault and print no keyVault line.
   */
  keyVault?: string
  profile?: string
  scheduleName: string
  /** Local time in `timeZone`, "HH:MM". Empty when the template path could not report it. */
  time: string
  /** 0 = Sunday, for weekly schedules. */
  weekday: number
  timeZone: string
  tenantKey: string
  /** False while the Graph roles are still missing and no schedule is linked in Azure. */
  linked: boolean
}

export interface CloudBackupStatus {
  profile?: string
  expectedEveryHours?: number
  lastRunAt: string
  lastStatus: string
  lastMessage: string
  backupFolder: string | null
  runbookVersion: string
  auditCapability?: boolean
  auditStatusUnavailable?: boolean
  auditPending?: number
  auditScanIncomplete?: boolean
  auditOlderPending?: number
  auditOlderUnchecked?: boolean
  auditReceiptFailed?: boolean
}

const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const STORAGE_ACCOUNT = /^[a-z0-9]{3,24}$/
const BLOB_CONTAINER = /^[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]$/

export type SecondaryCopyResult = "Verified" | "Failed" | "Skipped"

/** How the newest second copy ended, of a regular run or a backup profile. */
export interface SecondaryCopyStatus {
  lastRunAt: string
  storageAccount: string
  container: string
  result: SecondaryCopyResult
}

function secondaryStorage(account: string, container: string) {
  return STORAGE_ACCOUNT.test(account) && BLOB_CONTAINER.test(container)
    ? { secondaryStorageAccount: account, secondaryContainer: container }
    : {}
}

/** The per tenant suffix setup uses for Automation variables and the schedule name. */
export function cloudTenantKey(tenantId: string): string {
  return tenantId.slice(0, 8).toLowerCase()
}

/** The status blob the runbook writes at the end of every run. */
const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,23}$/

export function cloudStatusBlobName(tenantId: string, profile?: string): string {
  if (profile && !PROFILE_NAME.test(profile)) throw new Error("Invalid backup profile name")
  return `cloud-backup-status-${cloudTenantKey(tenantId)}${profile ? `-${profile}` : ""}.json`
}

/** The blob every run with a second copy writes. Profiles share it, so a failed copy of theirs is never hidden. */
export function cloudCopyStatusBlobName(tenantId: string): string {
  return `cloud-backup-copy-status-${cloudTenantKey(tenantId)}.json`
}

/** Reads the runbook's second copy blob, or null when it does not describe a target of this tenant. */
export function parseSecondaryCopy(value: unknown, tenantId: string): SecondaryCopyStatus | null {
  const record = value as Record<string, unknown> | null
  if (typeof record?.TenantId !== "string" || record.TenantId.toLowerCase() !== tenantId.toLowerCase() || record.Source !== "TenuVault Cloud Backup") return null
  const { LastRunAt: lastRunAt, SecondaryStorageAccount: storageAccount, SecondaryContainer: container, SecondaryCopy: result } = record
  if (typeof storageAccount !== "string" || typeof container !== "string" || !STORAGE_ACCOUNT.test(storageAccount) || !BLOB_CONTAINER.test(container)) return null
  if (result !== "Verified" && result !== "Failed" && result !== "Skipped") return null
  return { lastRunAt: typeof lastRunAt === "string" ? lastRunAt : "", storageAccount, container, result }
}

export function cloudAuditStatusBlobName(value: unknown, tenantId: string): string | null {
  const status = value as Record<string, unknown> | null
  if (status?.AuditStatusInResults !== true || status.AuditCapability !== true ||
    typeof status.TenantId !== "string" || status.TenantId.toLowerCase() !== tenantId.toLowerCase() ||
    status.Source !== "TenuVault Cloud Backup" || typeof status.RunId !== "string" || !GUID.test(status.RunId)) return null
  return `audit-status/${tenantId.toLowerCase()}/${status.RunId.toLowerCase()}.json`
}

const TEMPLATE_URL =
  "https://raw.githubusercontent.com/ugurkocde/TenuVault/main/resources/cloud-backup/azuredeploy.json"

/** The Deploy to Azure portal link for the checked in template. */
export function deployToAzureUrl(): string {
  return `https://portal.azure.com/#create/Microsoft.Template/uri/${encodeURIComponent(TEMPLATE_URL)}`
}

export const CLOUD_BACKUP_GUIDE_URL = "https://docs.tenuvault.com/backups/cloud/"

/**
 * Parses the setup block printed by New-TenuVaultCloudBackup.ps1 or the template outputs.
 * Returns null when the pasted text cannot be a cloud backup setup, so the caller can say so
 * instead of storing half a configuration.
 */
export function parseCloudSetup(text: string): CloudBackupConfig | null {
  const fields = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z][A-Za-z0-9]*)\s*=\s*(.+?)\s*$/.exec(line)
    if (match) fields.set(match[1]!.toLowerCase(), match[2]!.replace(/^"|"$/g, ""))
  }
  const get = (name: string) => fields.get(name) ?? ""
  const tenantId = get("tenantid")
  const storageAccount = get("storageaccount")
  const automationAccount = get("automationaccount")
  const resourceGroup = get("resourcegroup")
  if (!GUID.test(tenantId) || !STORAGE_ACCOUNT.test(storageAccount) || !automationAccount || !resourceGroup) return null
  const repeat = get("frequency").toLowerCase()
  const frequency = repeat === "weekly" || repeat === "week" ? "weekly"
    : repeat === "hourly" || repeat === "hour" || repeat === "interval" ? "interval"
    : repeat === "monthly" || repeat === "month" ? "monthly" : "daily"
  const parseDay = (day: string) => /^[0-6]$/.test(day)
    ? Number(day) : WEEKDAYS.findIndex(name => name.toLowerCase() === day.toLowerCase())
  const weekdayIndex = parseDay(get("weekday"))
  const weekday = weekdayIndex >= 0 ? weekdayIndex : 0
  const times = get("times") ? get("times").split(",").map(time => time.trim()) : undefined
  const weekdays = get("weekdays") ? get("weekdays").split(",").map(day => parseDay(day.trim())) : undefined
  const time = times?.[0] ?? (VALID_TIME.test(get("time")) ? get("time") : "")
  const intervalHours = get("intervalhours") ? Number(get("intervalhours")) : undefined
  const monthDay = get("monthday") ? Number(get("monthday")) : undefined
  let schedule: ScheduleInput | undefined
  if (times || weekdays || frequency === "interval" || frequency === "monthly") {
    try {
      schedule = normalizeSchedule({ tenantId, enabled: true, frequency, time, times, weekday, weekdays, intervalHours, monthDay })
    } catch {
      return null
    }
  }
  return {
    tenantId: tenantId.toLowerCase(),
    subscriptionId: GUID.test(get("subscriptionid")) ? get("subscriptionid").toLowerCase() : "",
    resourceGroup,
    automationAccount,
    storageAccount,
    ...secondaryStorage(get("secondarystorageaccount"), get("secondarycontainer")),
    ...(get("keyvault") ? { keyVault: get("keyvault") } : {}),
    ...(PROFILE_NAME.test(get("profile")) ? { profile: get("profile") } : {}),
    scheduleName: get("schedulename") || `TenuVaultBackup-${cloudTenantKey(tenantId)}`,
    frequency,
    time: schedule?.time ?? time,
    weekday: schedule?.weekday ?? weekday,
    ...(schedule?.times && { times: schedule.times }),
    ...(schedule?.weekdays && { weekdays: schedule.weekdays }),
    ...(schedule?.intervalHours && { intervalHours: schedule.intervalHours }),
    ...(schedule?.monthDay && { monthDay: schedule.monthDay }),
    timeZone: get("timezone") || "UTC",
    tenantKey: get("tenantkey") || cloudTenantKey(tenantId),
    linked: get("linked").toLowerCase() !== "false",
  }
}

/** Reads the runbook's status blob body, or null when it does not describe this tenant. */
export function parseCloudStatus(value: unknown, tenantId: string, auditStatus?: unknown): CloudBackupStatus | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.TenantId !== "string" || record.TenantId.toLowerCase() !== tenantId.toLowerCase()) return null
  if (record.Source !== "TenuVault Cloud Backup") return null
  const text = (name: string) => (typeof record[name] === "string" ? record[name] : "")
  const auditRecord = auditStatus as Record<string, unknown> | null | undefined
  const audit = record.AuditStatusInResults !== true ? record
    : typeof record.RunId === "string" && auditRecord?.RunId === record.RunId && auditRecord.TenantId === record.TenantId
      ? auditRecord : null
  return {
    ...(PROFILE_NAME.test(text("Profile")) ? { profile: text("Profile") } : {}),
    ...(typeof record.ExpectedEveryHours === "number" && Number.isSafeInteger(record.ExpectedEveryHours) && record.ExpectedEveryHours > 0
      ? { expectedEveryHours: record.ExpectedEveryHours } : {}),
    lastRunAt: text("LastRunAt"),
    lastStatus: text("LastStatus"),
    lastMessage: text("LastMessage"),
    backupFolder: typeof record.BackupFolder === "string" ? record.BackupFolder : null,
    runbookVersion: text("RunbookVersion"),
    ...(record.AuditCapability === true ? {
      auditCapability: true,
      ...(audit ? {
        auditPending: typeof audit.AuditPending === "number" && Number.isSafeInteger(audit.AuditPending) && audit.AuditPending >= 0 ? audit.AuditPending : undefined,
        auditScanIncomplete: audit.AuditScanIncomplete === true,
        ...(typeof audit.AuditOlderPending === "number" && Number.isSafeInteger(audit.AuditOlderPending) && audit.AuditOlderPending >= 0
          ? { auditOlderPending: audit.AuditOlderPending } : {}),
        ...(audit.AuditOlderUnchecked === true ? { auditOlderUnchecked: true } : {}),
        auditReceiptFailed: audit.AuditReceiptFailed === true,
      } : { auditStatusUnavailable: true }),
    } : {}),
  }
}

/** The first runbook that writes plain JSON and reads no Key Vault. */
export const PLAIN_CLOUD_RUNBOOK = "1.2.0"

/** The minimum runbook that backs up the latest supported Intune types. */
export const COVERAGE_CLOUD_RUNBOOK = "1.11.0"

/** Whether the reported runbook predates the minimum version. Unknown versions are not flagged. */
export function cloudRunbookNeedsUpgrade(version: string, minimum = COVERAGE_CLOUD_RUNBOOK): boolean {
  const parse = (text: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(text.trim())?.slice(1).map(Number)
  const current = parse(version)
  const required = parse(minimum) ?? []
  if (!current) return false
  for (const [index, part] of required.entries()) {
    if (current[index]! !== part) return current[index]! < part
  }
  return false
}

/** Deep link to the tenant's schedule in the Azure portal. */
export function cloudSchedulePortalUrl(config: CloudBackupConfig): string {
  const path = [
    "subscriptions", config.subscriptionId,
    "resourceGroups", config.resourceGroup,
    "providers/Microsoft.Automation/automationAccounts", config.automationAccount,
  ].map(encodeURIComponent).join("/")
  return `https://portal.azure.com/#@/resource/${path}/schedules`
}

/**
 * The setup command an admin copies for whoever can create Azure resources, with the choices
 * made in the app already filled in. It carries no secret: cloud backups need no recovery key.
 */
export function cloudSetupCommand(options: CloudRecurrence & {
  tenantId: string
  storageAccount: string
  timeZone: string
  scope: "everything" | "policies"
  /** Omit for scripts without the archive switch. Null means the current plan is unknown. */
  plan?: Plan | null
  auditLog?: false
  /**
   * Change reports by email through the notification watcher, when the admin chose a level in this
   * hand-off. Left out, the command carries no change report parameter, so a rerun keeps the
   * level and actors an earlier setup chose (off for a new setup).
   */
  changeReport?: "off" | "names" | "full"
  /** With a names or full report: leave out who made each change. */
  withoutActors?: boolean
  /** The tenant's name for change reports; passed only when a report is on. */
  tenantName?: string
  /** The tenant's known Azure placement, when the app has it; first setup needs one of these. */
  resourceGroup?: string
  location?: string
  subscriptionId?: string
}): string {
  const frequency = { interval: "Hourly", daily: "Daily", weekly: "Weekly", monthly: "Monthly" }[options.frequency]
  const parts = [
    "./New-TenuVaultCloudBackup.ps1",
    `-TenantId ${options.tenantId}`,
    `-StorageAccountName ${options.storageAccount}`,
    `-Frequency ${frequency}`,
    `-Times ${(options.times ?? [options.time]).map(time => `'${time}'`).join(",")}`,
  ]
  if (options.resourceGroup) parts.push(`-ResourceGroupName ${options.resourceGroup}`)
  if (options.location) parts.push(`-Location ${options.location}`)
  if (options.subscriptionId) parts.push(`-SubscriptionId ${options.subscriptionId}`)
  if (options.frequency === "interval") parts.push(`-IntervalHours ${options.intervalHours ?? 1}`)
  if (options.frequency === "weekly") parts.push(`-WeekDays ${(options.weekdays ?? [options.weekday ?? 0]).map(day => WEEKDAYS[day] ?? "Sunday").join(",")}`)
  if (options.frequency === "monthly") parts.push(`-MonthDay ${options.monthDay ?? 1}`)
  parts.push(`-TimeZone ${options.timeZone}`, `-Scope ${options.scope}`)
  const reportOn = options.changeReport === "names" || options.changeReport === "full"
  if (options.changeReport === "off") parts.push("-ChangeReport Off")
  if (options.changeReport === "names") parts.push("-ChangeReport Names")
  if (options.changeReport === "full") parts.push("-ChangeReport Full")
  // A level chosen here sets the actors too, so the command does what the hand-off shows.
  if (reportOn) parts.push(options.withoutActors ? "-ChangeReportWithoutActors" : "-ChangeReportWithoutActors:$false")
  // Single quoted for PowerShell: nothing in it is expanded, a quote is doubled, control characters go.
  // oxlint-disable-next-line no-control-regex
  const cleaned = options.tenantName?.replace(/[\u0000-\u001f\u007f]/g, " ").trim()
  // At most 200 UTF-16 units, never cut between the two halves of a surrogate pair.
  const cut = cleaned && cleaned.length > 200 && /[\uD800-\uDBFF]/.test(cleaned[199]!) ? 199 : 200
  const name = cleaned?.slice(0, cut).trim()
  if (name && reportOn) parts.push(`-TenantName '${name.replace(/'/g, "''")}'`)
  const { plan } = options
  if (plan !== undefined) {
    const archiveIntuneAudit = allowsAuditLog(plan, options.auditLog)
    parts.push(archiveIntuneAudit ? "-ArchiveIntuneAudit" : "-ArchiveIntuneAudit:$false")
  }
  parts.push("-GrantGraphRoles")
  return parts.join(" ")
}

/** Future starts in the zone reported by the setup. */
export function nextRunsInZone(schedule: CloudRecurrence, timeZone: string, from: Date, count: number): Date[] {
  try {
    return upcomingSlots({ ...schedule, timeZone }, from, count)
  } catch {
    return []
  }
}

/** One sentence an admin can check against the Azure schedule. */
export function describeCloudSchedule(config: CloudRecurrence & Pick<CloudBackupConfig, "timeZone" | "linked">, formatTime?: (time: string) => string): string {
  if (!config.linked) return "Set up in Azure, schedule not linked yet"
  if (!config.time) return `${{ interval: "Hourly", daily: "Daily", weekly: "Weekly", monthly: "Monthly" }[config.frequency]} in Azure${config.timeZone ? ` (${config.timeZone})` : ""}`
  return describeSchedule(config, formatTime)
}
