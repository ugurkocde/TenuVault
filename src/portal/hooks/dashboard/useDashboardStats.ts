import { uiKnown, uiText } from "@desktop/lib/i18n"
import { moduleForFolder } from "../../../shared/services/modules"
import type { ModuleId } from "../../../shared/services/modules"
import { normalizeBackupStatus, backupHealth, backupSummary, latestComplete, type LiveBackupRun } from "~/lib/backup-health"
import { useLicense, tenantLicense, tenantPlan } from "@desktop/lib/license"
import { allowsAuditLog } from "../../../shared/plans"
import { bridge } from "@desktop/lib/bridge"
import { useQuery } from "@tanstack/react-query"
import { useTenants } from "~/contexts/TenantContext"
import type { DashboardStats, BackupHistoryItem, ScheduleInfo } from "~/types/dashboard"

const debugLog = (...args: unknown[]) => {
  if (process.env.NODE_ENV !== "production") {
    console.debug("[dashboard]", ...args)
  }
}

function truncateMessage(message: string, maxLength = 120) {
  if (!message) return ""
  if (message.length <= maxLength) return message
  return `${message.slice(0, maxLength - 3)}...`
}

/** Policies in a backup, counted by type from its folder layout (see /api/list-backups). */
export interface PolicyBreakdown {
  deviceConfigurations: number
  compliancePolicies: number
  configurationPolicies: number
  appProtectionPolicies: number
  conditionalAccess: number
}

/** `runId` is the backup job that wrote the folder, when the folder records it. */
export type DashboardBackup = BackupHistoryItem & { policies?: PolicyBreakdown; runId?: string | null; capturedServices?: ModuleId[]; coverageIncomplete?: boolean; needsAccess?: boolean }

/** A failed backup attempt, recorded by the app on this device. */
export interface FailedAttemptItem {
  tenantId: number
  timestamp: Date
  runId: string
  message: string
}

interface BackupHistoryResult {
  items: DashboardBackup[]
  /** Why the backups could not be listed; null when the list is complete. */
  error: string | null
  /** Folders left out because their ownership could not be read. */
  unresolved?: number
}

/** Dashboard stats plus the details the tile layout shows for the selected tenant. */
export interface TenantDashboardStats extends DashboardStats {
  latestBackup: DashboardBackup | null
  latestCompleteBackup: DashboardBackup | null
  /** Every backup in storage, newest first, across reporting periods. */
  backupHistory: DashboardBackup[]
  /** Failed attempts, newest first. One whose run left a backup in storage counts once, from the backup. */
  failedAttempts: FailedAttemptItem[]
  /** Run ids of backups the app is running for the tenant, from any trigger. */
  liveRuns: string[]
  scopedLiveRuns?: LiveBackupRun[]
  /** Start of the selected reporting period. Pass these to backupSummary for the tile counts. */
  periodStart: Date
  /** Set when the backup list could not be loaded, so an empty list is not shown as "no backups". */
  backupsError: string | null
  /** Backup folders left out of the counts because their ownership could not be read; a refresh may bring them back. */
  unresolvedBackups?: number
  /** The most recent saved drift comparison, read through the desktop fetch bridge. */
  lastDriftCheck: { time: Date; succeeded: boolean } | null
}

async function fetchBackupHistory(tenant: any): Promise<BackupHistoryResult> {
  if (!tenant.credentials || !tenant.resources) return { items: [], error: uiText("dashboard.backupStorageIsNotConfigured") }
  
  try {
    const response = await fetch("/api/list-backups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        summary: true,
        tenantId: tenant.credentials.tenantId,
        appId: tenant.credentials.appId,
        clientSecret: tenant.credentials.clientSecret,
        subscriptionId: tenant.resources.subscriptionId,
        resourceGroupName: tenant.resources.resourceGroupName,
        storageAccountName: tenant.resources.storageAccountName,
      }),
    })
    
    if (!response.ok) {
      console.error("Failed to fetch backups:", response.status)
      const body = await response.json().catch(() => null) as { error?: string } | null
      return { items: [], error: body?.error ?? uiText("dashboard.backupsCouldNotBeLoaded") }
    }
    
    const data = await response.json()
    debugLog("backup history fetched", { tenant: tenant.name, count: Array.isArray(data) ? data.length : data?.backups?.length })
    
    // Handle both array and object with backups property
    const backups = Array.isArray(data) ? data : (data.backups || [])
    
    const items: DashboardBackup[] = backups.map((backup: any) => ({
      id: backup.name,
      tenantId: tenant.id,
      tenantName: tenant.name,
      timestamp: new Date(backup.lastModified || backup.properties?.lastModified || backup.timestamp),
      status: normalizeBackupStatus(backup),
      policiesBackedUp: backup.metadata?.policyCount ?? backup.policyCount ?? backup.totalPolicies ?? 0, // Use actual count from backup
      inventoryBackedUp: backup.inventoryCount ?? Math.max(0, (backup.totalPolicies ?? 0) - (backup.metadata?.policyCount ?? backup.policyCount ?? backup.totalPolicies ?? 0)),
      duration: backup.duration || 0,
      size: backup.size || backup.properties?.contentLength || 0,
      error: backup.error || backup.errorMessage || backup.properties?.errorMessage,
      policies: backup.policies,
      capturedServices: [...new Set<ModuleId>(Object.entries(backup.counts ?? {}).flatMap(([folder, count]) => {
        const module = moduleForFolder(folder)?.module.id
        return module && typeof count === "number" && count > 0 ? [module === "conditionalAccess" ? "entra" : module] : []
      }))],
      coverageIncomplete: backup.coverage === "incomplete",
      needsAccess: Object.values(backup.notReadCauses ?? {}).some(cause => cause === "permission" || cause === "role"),
      runId: typeof backup.runId === "string" ? backup.runId : null,
    })).sort((a: BackupHistoryItem, b: BackupHistoryItem) => 
      b.timestamp.getTime() - a.timestamp.getTime() // Sort by newest first
    )
    return { items, error: null, unresolved: typeof data?.unresolved === "number" ? data.unresolved : 0 }
  } catch (error) {
    console.error("Error fetching backup history for", tenant.name, ":", error)
    return { items: [], error: uiText("dashboard.backupsCouldNotBeLoaded") }
  }
}

/** Failed attempts are kept by the app on this device, for every plan. */
async function fetchFailedAttempts(tenant: any): Promise<FailedAttemptItem[]> {
  const tenantId = tenant.credentials?.tenantId
  if (!tenantId) return []
  try {
    const attempts = await bridge.backups.failedAttempts(tenantId)
    return attempts.map((attempt) => ({ tenantId: tenant.id, timestamp: new Date(attempt.at), runId: attempt.runId, message: attempt.message }))
  } catch (error) {
    console.error("Error reading failed backup attempts for", tenant.name, ":", error)
    return []
  }
}

/** Backups the app is running for the tenant right now, from any trigger. */
async function fetchLiveRuns(tenant: any): Promise<string[]> {
  const tenantId = tenant.credentials?.tenantId
  if (!tenantId) return []
  try {
    return await bridge.backups.liveRuns(tenantId)
  } catch (error) {
    console.error("Error reading running backups for", tenant.name, ":", error)
    return []
  }
}

/** Reads saved scan time independently of audit history and the current plan. */
async function fetchDriftCheck(tenant: any): Promise<TenantDashboardStats["lastDriftCheck"]> {
  if (!tenant.credentials?.tenantId) return null
  try {
    const response = await fetch("/api/drift-scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "result", tenantId: tenant.credentials.tenantId }),
    })
    if (!response.ok) return null
    const { result } = await response.json()
    const time = typeof result?.lastScan === "string" ? new Date(result.lastScan) : null
    return time && Number.isFinite(time.getTime()) ? { time, succeeded: true } : null
  } catch {
    return null
  }
}

async function fetchAuditLogs(tenant: any, limit: number = 10): Promise<any[]> {
  if (!tenant.credentials || !tenant.resources) return []
  
  try {
    const response = await fetch("/api/audit/logs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenantId: tenant.credentials.tenantId,
        appId: tenant.credentials.appId,
        clientSecret: tenant.credentials.clientSecret,
        storageAccountName: tenant.resources.storageAccountName,
        filter: {
          limit,
          sortBy: 'timestamp',
          sortOrder: 'desc'
        }
      }),
    })
    
    if (!response.ok) return []
    
    const data = await response.json()
    return data.data || []
  } catch (error) {
    console.error("Error fetching audit logs:", error)
    return []
  }
}

/** Backup schedules run by the app (see Backup & Restore, Schedule tab). */
async function fetchSchedules(tenant: any): Promise<ScheduleInfo[]> {
  const tenantId = tenant.credentials?.tenantId?.toLowerCase()
  if (!tenantId) return []
  let schedules: Awaited<ReturnType<typeof bridge.schedules.list>>
  try {
    schedules = await bridge.schedules.list()
  } catch (error) {
    // Like the other reads here: the rest of the dashboard still loads.
    console.error("Error fetching schedules:", error)
    return []
  }
  return schedules
    .filter((schedule) => schedule.tenantId === tenantId)
    .map((schedule) => ({
      id: schedule.tenantId,
      tenantId: tenant.id,
      tenantName: tenant.name,
      frequency: schedule.frequency,
      nextRun: schedule.nextRunAt ? new Date(schedule.nextRunAt) : new Date(),
      lastRun: schedule.lastRunAt ? new Date(schedule.lastRunAt) : null,
      isEnabled: schedule.enabled && !schedule.pausedReason && !schedule.lastSkipped,
      time: schedule.time,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }))
}

/**
 * Backup, schedule and activity stats. With `tenantId` only that tenant is loaded, which is
 * what the per-tenant dashboard shows; without it all connected tenants are combined.
 */
export function useDashboardStats(selectedPeriod: string = "7d", tenantId?: number) {
  const allTenants = useTenants()
  const { status: license } = useLicense()
  const tenants = tenantId === undefined ? allTenants : allTenants.filter(t => t.id === tenantId)
  
  const auditAllowed = tenants.map((tenant) => {
    const entitlement = tenantLicense(license, tenant.credentials?.tenantId)
    return allowsAuditLog(tenantPlan(entitlement), entitlement?.auditLog)
  })
  return useQuery({
    queryKey: ["dashboard-stats", tenants.map(t => t.id), selectedPeriod, auditAllowed],
    queryFn: async (): Promise<TenantDashboardStats> => {
      // Fetch data for all tenants in parallel
      const backupPromises = tenants.map(tenant => fetchBackupHistory(tenant))
      const schedulePromises = tenants.map(tenant => fetchSchedules(tenant))
      const auditPromises = tenants.map((tenant, index) => auditAllowed[index] ? fetchAuditLogs(tenant, 20) : Promise.resolve([]))
      
      const [allBackups, allSchedules, allAuditLogs, driftChecks, allFailedAttempts, allLiveRuns] = await Promise.all([
        Promise.all(backupPromises),
        Promise.all(schedulePromises),
        Promise.all(auditPromises),
        Promise.all(tenants.map(fetchDriftCheck)),
        Promise.all(tenants.map(fetchFailedAttempts)),
        Promise.all(tenants.map(fetchLiveRuns)),
      ])
      
      // Flatten arrays
      const backupHistory = allBackups.flatMap(result => result.items)
        .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
      const backupsError = allBackups.find(result => result.error)?.error ?? null
      const unresolvedBackups = allBackups.reduce((sum, result) => sum + (result.unresolved ?? 0), 0)
      const schedules = allSchedules.flat()
      const auditLogs = allAuditLogs.flatMap((logs, index) => logs.map(log => ({ log, tenant: tenants[index] })))
      
      // Calculate time range based on selected period
      const now = new Date()
      const periodMs = selectedPeriod === "24h" ? 24 * 60 * 60 * 1000 :
                      selectedPeriod === "7d" ? 7 * 24 * 60 * 60 * 1000 :
                      30 * 24 * 60 * 60 * 1000
      const periodStart = new Date(now.getTime() - periodMs)
      
      // Filter backups within period
      const backupsInPeriod = backupHistory.filter(b => b.timestamp >= periodStart)
      const failedAttempts = allFailedAttempts.flat()
      const liveRuns = allLiveRuns.flat()
      const scopedLiveRuns = allLiveRuns.flatMap((runs, index) => runs.map(runId => ({ tenantId: tenants[index]!.id, runId })))
      const tenantHealth = tenants.map((tenant, index) => backupHealth(
        backupHistory.filter((backup) => backup.tenantId === tenant.id), now, !!allBackups[index]?.error,
      ))

      const healthyTenants = tenantHealth.filter(h => h === "healthy").length
      const warningTenants = tenantHealth.filter(h => h === "warning").length
      const criticalTenants = tenantHealth.filter(h => h === "critical").length
      
      // Find next scheduled backup
      const enabledSchedules = schedules.filter(s => s.isEnabled)
      const nextSchedule = enabledSchedules.length > 0 
        ? enabledSchedules.reduce((prev, curr) => 
            curr.nextRun < prev.nextRun ? curr : prev
          )
        : null
      
      // Calculate trend (compare to previous period)
      const prevPeriodStart = new Date(periodStart.getTime() - periodMs)
      const successRate = backupSummary(backupHistory, failedAttempts, { since: periodStart, live: scopedLiveRuns }).successRate
      const prevSuccessRate = backupSummary(backupHistory, failedAttempts, { since: prevPeriodStart, until: periodStart, live: scopedLiveRuns }).successRate
      const trend = successRate !== null && prevSuccessRate !== null ? successRate - prevSuccessRate : 0
      
      // Create recent activity from audit logs and backups
      const auditActivity = auditLogs
        .filter(({ log }) => log.timestamp)
        .map(({ log, tenant }) => ({
          id: log.id || `audit-${log.timestamp}`,
          type: log.eventType?.includes('BACKUP') ? "backup" as const : 
                log.eventType?.includes('SCHEDULE') ? "schedule" as const :
                log.eventType?.includes('POLICY') ? "policy" as const :
                log.eventType?.includes('AUTH') ? "auth" as const :
                "backup" as const,
          status: log.eventType === 'BACKUP_CANCELLED' ? "neutral" as const :
                  log.result === 'SUCCESS' ? "success" as const : 
                  log.result === 'FAILURE' ? "failed" as const : 
                  log.severity === 'WARNING' ? "warning" as const : 
                  "info" as const,
          tenant: (log.job?.stage === "terminal" && log.eventType?.startsWith("BACKUP_") ? tenant?.name : undefined)
            || log.resource?.name || log.user?.name || uiText("dashboard.system"),
          // The audit log keeps the action as the name of the object. Every other heading is a name.
          actionHeading: !(log.job?.stage === "terminal" && log.eventType?.startsWith("BACKUP_") && tenant?.name) && !!log.resource?.name && log.resource.name === log.action,
          tenantId: 0, // Audit activity rows do not link to a tenant.
          time: new Date(log.timestamp),
          message: log.action || log.eventType || uiText("dashboard.activityLogged"),
          details: log,
        }))
      
      const backupActivity = backupsInPeriod
        .map(backup => ({
          id: backup.id,
          type: "backup" as const,
          status: backup.status === "success" ? "success" as const : backup.status === "failed" ? "failed" as const : backup.status === "running" ? "info" as const : backup.status === "cancelled" ? "neutral" as const : "warning" as const,
          tenant: backup.tenantName,
          tenantId: backup.tenantId,
          time: backup.timestamp,
          message: backup.status === "failed"
            ? backup.error ? uiText("dashboard.backupFailedError", { error: truncateMessage(uiKnown(backup.error)) }) : uiText("common.backupFailed")
            : backup.status === "cancelled" ? uiText("common.backupCancelled")
            : backup.status === "partial"
              ? backup.inventoryBackedUp
                ? uiText("dashboard.backupCompletedWithWarningsPoliciesPolicies", { policies: backup.policiesBackedUp, objects: backup.inventoryBackedUp })
                : uiText("dashboard.backupCompletedWithWarningsPolicies", { policies: backup.policiesBackedUp })
              : backup.status === "success" ? backup.inventoryBackedUp
                ? uiText("dashboard.backupCompletedSuccessfullyPoliciesPoliciesObjects", { policies: backup.policiesBackedUp, objects: backup.inventoryBackedUp })
                : uiText("dashboard.backupCompletedSuccessfullyPoliciesPolicies", { policies: backup.policiesBackedUp })
              : backup.status === "running" ? uiText("dashboard.backupIsStillRunning")
              : backup.status === "incomplete" ? uiText("dashboard.backupIsIncomplete") : uiText("dashboard.backupStatusIsUnknown"),
          details: backup,
        }))
      
      // Combine and sort all activities
      const recentActivity = [...auditActivity, ...backupActivity]
        .sort((a, b) => b.time.getTime() - a.time.getTime())
        .slice(0, 10)
      
      return {
        tenants: {
          total: tenants.length,
          healthy: healthyTenants,
          warning: warningTenants,
          critical: criticalTenants,
        },
        backups: {
          scheduled: enabledSchedules.length,
          trend,
        },
        nextBackup: nextSchedule ? {
          tenantName: nextSchedule.tenantName,
          tenantId: nextSchedule.tenantId,
          scheduledTime: nextSchedule.nextRun,
          type: nextSchedule.frequency,
        } : null,
        recentActivity,
        latestBackup: backupHistory[0] ?? null,
        latestCompleteBackup: latestComplete(backupHistory),
        backupHistory,
        failedAttempts,
        liveRuns,
        scopedLiveRuns,
        periodStart,
        backupsError,
        unresolvedBackups,
        lastDriftCheck: driftChecks.filter(check => check !== null)
          .sort((a, b) => b.time.getTime() - a.time.getTime())[0] ?? null,
      }
    },
    enabled: tenants.length > 0,
    refetchInterval: 30000, // Refetch every 30 seconds
  })
}
