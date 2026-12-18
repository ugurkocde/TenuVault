"use client"

import { ServiceBackupNotice } from "@desktop/components/ServiceBackupNotice"
import { useState, useEffect, useMemo, Suspense } from "react"
import { useRouter } from "next/navigation"
import { Link } from "react-router-dom"
import {
  Activity,
  Ban,
  CheckCircle,
  AlertCircle,
  CalendarClock,
  Database,
  GitCompareArrows,
  RefreshCw,
  Play,
  Settings,
  Building2,
  ArrowUpRight,
  BadgeCheck,
  Layers,
  Loader2,
  HardDrive,
  Gauge,
} from "lucide-react"
import { cn } from "~/lib/utils"
import { Button } from "~/components/ui/button"
import { useDashboardStats } from "~/hooks/dashboard/useDashboardStats"
import { backupSummary } from "~/lib/backup-health"
import { unresolvedNotice } from "~/components/backup/types"
import { useBaselineScore } from "~/hooks/dashboard/useBaselineScore"
import { formatDate, formatPercent } from "@desktop/features/scores/api"
import { useBackupProgress } from "~/contexts/BackupProgressContext"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import { storageLabel } from "~/lib/storage-label"
import DashboardEmptyState from "~/components/dashboard/empty-state/dashboard-empty-state"
import { BarList, BigValue, Chip, Fact, RoundIconButton, Ring, Tile, TileIcon, TileLabel } from "~/components/dashboard/tiles"
import { Alert, AlertDescription } from "~/components/ui/alert"
import { bridge } from "@desktop/lib/bridge"
import { tenantPlanName, tenantLicense, tenantPlan, useLicense, formatDateTime } from "@desktop/lib/license"
import { PlanBadge } from "@desktop/components/UpgradeNote"
import { FirstBackupHero, quietLink, scheduleHref, useFirstBackupHero } from "~/components/dashboard/first-backup-hero"
import { TenantTrialLine } from "@desktop/components/TenantTrial"
import { TrialOfferCard } from "@desktop/components/TrialOfferCard"
import type { Tenant } from "~/contexts/TenantContext"
import { allows, type Plan } from "../../../../shared/plans"
import { describeSchedule, formatWhen, useRefusals, useSchedules } from "@desktop/lib/schedules"
import { settingsHref } from "@desktop/lib/settings-section"
import type { SignedInAccount } from "../../../../shared/ipc"
import { connectionNeedsMethod, type TenantConnection } from "../../../../shared/tenant-connection"

// Simple time ago formatter to avoid date-fns issues
function formatDistanceToNow(
  date: Date,
  options?: { addSuffix?: boolean },
  nowOverride?: Date
): string {
  if (!date || Number.isNaN(date.getTime())) return ""
  const now = nowOverride ?? new Date()
  const diffMs = now.getTime() - date.getTime()
  const isPast = diffMs >= 0
  const diff = Math.abs(diffMs)
  const seconds = Math.floor(diff / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)

  let distance = ""
  if (days > 0) {
    distance = `${days} day${days > 1 ? 's' : ''}`
  } else if (hours > 0) {
    distance = `${hours} hour${hours > 1 ? 's' : ''}`
  } else if (minutes > 0) {
    distance = `${minutes} minute${minutes > 1 ? 's' : ''}`
  } else {
    distance = `${seconds} second${seconds > 1 ? 's' : ''}`
  }

  if (!options?.addSuffix) return distance
  return isPast ? `${distance} ago` : `in ${distance}`
}

const quickActions = [
  { icon: Play, label: "Run Backup", href: "/portal/backup" },
  { icon: RefreshCw, label: "Restore policies", href: "/portal/backup?tab=restore" },
  { icon: Building2, label: "Connect tenant", href: "/portal/onboarding" },
  { icon: Settings, label: "Settings", href: "/portal/settings" },
]

const periodLabels: Record<string, string> = {
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
}

const policyTypeLabels = [
  ["configurationPolicies", "Settings catalog"],
  ["deviceConfigurations", "Device configurations"],
  ["compliancePolicies", "Compliance policies"],
  ["appProtectionPolicies", "App protection"],
  ["conditionalAccess", "Conditional Access"],
] as const

const healthChip = {
  healthy: { tone: "success", label: "Healthy" },
  needsAccess: { tone: "neutral", label: "Needs access" },
  warning: { tone: "warning", label: "Warning" },
  critical: { tone: "danger", label: "Critical" },
} as const

function TileSkeleton({ className }: { className?: string }) {
  return (
    <Tile className={className}>
      <div className="animate-pulse space-y-4">
        <div className="h-4 w-24 rounded-full bg-gray-200" />
        <div className="h-8 w-32 rounded-full bg-gray-200" />
        <div className="h-3 w-40 rounded-full bg-gray-200" />
      </div>
    </Tile>
  )
}

/** Opens the audit log. It always navigates; a known plan without the audit log shows its plan badge, and the page explains the plan. */
export function ViewAllActivityButton({ plan }: { plan: Plan | null }) {
  const router = useRouter()
  return (
    <Button
      variant="default"
      size="sm"
      onClick={() => router.push("/portal/audit")}
      className="bg-blue-600 hover:bg-blue-700 text-white"
    >
      <ArrowUpRight className="h-4 w-4" />
      View All Activity
      {plan !== null && !allows(plan, "auditLog") && <PlanBadge feature="auditLog" />}
    </Button>
  )
}

/**
 * Newest baseline score of the tenant, linking to the gated scores screen. Community sees a
 * badged teaser and no score: the score is a paid projection and is not computed for it.
 */
export function BaselineScoreTile({ tenant, plan }: { tenant: Tenant; plan: Plan | null }) {
  const router = useRouter()
  const score = useBaselineScore(tenant, plan)
  const latest = score.latest?.latest ?? null
  const open = () => router.push("/portal/governance/scores")
  if (score.isLoading) return <TileSkeleton className="md:col-span-2 xl:col-span-1" />
  return (
    <Tile className="md:col-span-2 xl:col-span-1" aria-label="Baseline score">
      <div className="flex items-start justify-between gap-3">
        <TileIcon icon={Gauge} />
        {!score.enabled ? (plan ? <PlanBadge feature="baselineScores" /> : <Chip>Not checked</Chip>)
          : latest?.freshness.stale ? <Chip tone="warning">Stale</Chip>
          : latest && latest.incompleteCollection.length > 0 ? <Chip tone="warning">Partial</Chip>
          : null}
      </div>
      <TileLabel className="mt-6">{latest ? `Baseline score: ${latest.identity.frameworkName}` : "Baseline score"}</TileLabel>
      {!score.enabled ? (
        <p className="mt-1 text-sm text-gray-500">Scores and coverage from your saved framework comparisons and OIB validations, with trends. Framework comparisons stay available on every plan.</p>
      ) : score.error ? (
        <>
          <BigValue className="mt-1">Unavailable</BigValue>
          <p className="mt-1 line-clamp-2 text-sm text-gray-500">{score.error instanceof Error ? score.error.message : "Scores could not be read."}</p>
        </>
      ) : !latest && score.unavailable > 0 ? (
        <>
          <BigValue className="mt-1">Unavailable</BigValue>
          <p className="mt-1 text-sm text-gray-500">Saved comparisons could not be read, so there is no score.</p>
        </>
      ) : !latest && score.historyOnly ? (
        <>
          <BigValue className="mt-1">No current score</BigValue>
          <p className="mt-1 line-clamp-3 text-sm text-gray-500">{score.historyOnly.frameworkName}: {score.historyOnly.message}</p>
        </>
      ) : !latest ? (
        <>
          <BigValue className="mt-1">No score</BigValue>
          <p className="mt-1 text-sm text-gray-500">No saved framework comparison or OIB validation yet.</p>
        </>
      ) : (
        <>
          <BigValue className="mt-1">{formatPercent(latest.score.score)}</BigValue>
          <p className="mt-1 line-clamp-2 text-sm text-gray-500">
            {latest.score.score === null ? latest.score.reason : `On ${formatPercent(latest.score.coverage, "unknown")} coverage, ${latest.score.counts.unknown} unknown.`} {score.assessed > 1 ? `The most recently assessed of ${score.assessed} scored frameworks, ${formatDate(latest.freshness.assessedAt)}.` : `Assessed ${formatDate(latest.freshness.assessedAt)}.`}
          </p>
          {latest.identity.selectionSha256 && <p className="mt-1 text-xs text-gray-500">Selected deployed OIB policies only.</p>}
        </>
      )}
      <div className="mt-auto pt-5">
        <Button variant="outline" size="sm" onClick={open}>{score.enabled ? "Open scores" : "See baseline scores"}</Button>
      </div>
    </Tile>
  )
}

function DashboardContent() {
  const router = useRouter()
  const [selectedPeriod, setSelectedPeriod] = useState("7d")
  const [relativeNow, setRelativeNow] = useState(() => Date.now())
  const [accounts, setAccounts] = useState<SignedInAccount[] | null>(null)
  const [accountsError, setAccountsError] = useState<string | null>(null)
  const [connection, setConnection] = useState<TenantConnection | null>(null)
  useEffect(() => {
    const interval = window.setInterval(() => setRelativeNow(Date.now()), 1000)
    return () => window.clearInterval(interval)
  }, [])
  const loadAccounts = () => bridge.auth.accounts().then((next) => { setAccounts(next); setAccountsError(null) }, (error: unknown) => setAccountsError(error instanceof Error ? error.message : String(error)))
  useEffect(() => void loadAccounts(), [])

  const tenants = useTenants()
  const { selectedTenant } = useSelectedTenant()
  // The dashboard follows the tenant switcher; before a choice is stored it shows the first tenant.
  const tenant = selectedTenant ?? tenants[0]
  const tenantGuid = tenant?.credentials?.tenantId?.toLowerCase() ?? ""
  useEffect(() => {
    if (!tenantGuid) { setConnection(null); return }
    let active = true
    const load = () => {
      const fetchConnection = bridge.auth?.connection
      if (!fetchConnection) return
      void fetchConnection(tenantGuid).then(
        (value) => { if (active) setConnection(value) },
        () => { if (active) setConnection(null) },
      )
    }
    load()
    const unsubscribe = bridge.auth?.onAccountsChanged?.((changed) => {
      if (changed.toLowerCase() === tenantGuid) load()
    })
    return () => { active = false; unsubscribe?.() }
  }, [tenantGuid])
  const { schedules, loading: schedulesLoading, error: schedulesError, reload: reloadSchedules } = useSchedules()
  const { status: licenseStatus } = useLicense()
  const { activeJobs } = useBackupProgress()
  const {
    data: stats,
    isLoading: statsLoading,
    isFetching,
    refetch: refetchStats,
    error: statsError,
    dataUpdatedAt,
  } = useDashboardStats(selectedPeriod, tenant?.id)

  useEffect(() => window.tenuvault?.backups?.onFinished?.(({ tenantId, storageAccountName }) => {
    if (tenantId.toLowerCase() === tenantGuid && storageAccountName.toLowerCase() === tenant?.resources?.storageAccountName?.toLowerCase()) void refetchStats()
  }), [tenantGuid, tenant?.resources?.storageAccountName, refetchStats])

  // Finished jobs stay in the progress list until dismissed; only unfinished ones are running.
  const tenantJobs = activeJobs.filter((job) => job.tenantId?.toLowerCase() === tenantGuid && !job.isComplete && !job.retryOf)
  // Every backup count on the tiles comes from this one summary, so the tiles cannot disagree.
  const backupStats = stats
    ? backupSummary(stats.backupHistory, stats.failedAttempts, { since: stats.periodStart, live: [...(stats.scopedLiveRuns ?? stats.liveRuns.map(runId => ({ tenantId: tenant?.id, runId }))), ...tenantJobs.map((job) => ({ tenantId: tenant?.id, runId: job.jobId }))] })
    : null
  const nowDate = new Date(relativeNow)
  const historySummary = useMemo(() => stats && backupSummary(stats.backupHistory, stats.failedAttempts, { since: new Date(0), live: stats.scopedLiveRuns }), [stats])
  const schedule = schedules.find((s) => s.tenantId === tenantGuid)
  const { refusals } = useRefusals(tenantGuid)
  const skipped = refusals.find(entry => entry.tenantId === tenantGuid && entry.slot)
  const schedulesReady = !schedulesLoading && !schedulesError
  const scheduleEnabled = Boolean(schedule?.enabled)
  const hero = useFirstBackupHero(
    tenantGuid,
    stats?.backupsError || stats?.unresolvedBackups ? null : historySummary,
    { scheduleEnabled, schedulesReady },
  )
  const earlyRate = !!historySummary && historySummary.finished < 3 && relativeNow - historySummary.firstFinishedAt < 7 * 86400_000
  // Null when no backup finished in the period, or the backups could not be read, which the tile shows as "No data".
  const successTarget = 95
  const successRateValue = stats?.backupsError ? null : backupStats?.successRate ?? null
  const recentActivities = stats?.recentActivity ?? []
  const computedLastUpdated = dataUpdatedAt
    ? formatDistanceToNow(new Date(dataUpdatedAt), { addSuffix: true }, nowDate)
    : ""
  const lastUpdatedLabel = computedLastUpdated || null
  const statsErrorMessage = statsError
    ? (statsError instanceof Error ? statsError.message : "Unable to load dashboard data.")
    : null

  const account = accounts?.find((a) => a.tenantId === tenantGuid)
  const license = tenantLicense(licenseStatus, tenantGuid)
  const plan = tenantPlan(license)
  const trial = license?.entitled && license.source === "trial" && !license.trialAcknowledged ? license : null
  const needsMethod = connectionNeedsMethod(connection)
  const methodPaused = needsMethod || Boolean(schedule?.pausedReason?.includes("Choose a sign-in method"))
  const schedulePaused = Boolean(schedule?.lastSkipped || (schedule?.enabled && (methodPaused || schedule.pausedReason)))
  const latest = stats?.latestBackup ?? null
  const protectedBackup = stats?.latestCompleteBackup ?? null
  const scheduleAction = schedulesReady && !scheduleEnabled && !schedulePaused
    ? plan === "community" ? "Set up automatic backups" : "Turn on daily backups"
    : null
  const showHero = hero.visible && !!protectedBackup && !!scheduleAction
  const backupsError = stats?.backupsError ?? null
  const failedBeforeFirstBackup = schedule?.lastStatus === "Failed" && !!backupStats && !backupsError && backupStats.stored === 0
  const unresolvedBackups = stats?.unresolvedBackups ?? 0
  const health =
    stats && stats.tenants.total > 0
      ? stats.tenants.critical > 0 ? "critical" : stats.tenants.warning > 0 ? "warning" : protectedBackup?.needsAccess ? "needsAccess" : "healthy"
      : null
  const isLocal = tenant?.resources?.storageAccountName?.startsWith("tvlocal-") ?? false

  // Format time until next backup
  const getTimeUntilNextBackup = () => {
    if (!schedule?.enabled || !schedule.nextRunAt) return null
    const diff = new Date(schedule.nextRunAt).getTime() - relativeNow
    if (!Number.isFinite(diff)) return null
    if (diff < 0) return "Running soon"
    const hours = Math.floor(diff / (1000 * 60 * 60))
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60))
    if (hours > 24) {
      const days = Math.floor(hours / 24)
      return `${days}d ${hours % 24}h`
    }
    return `${hours}h ${minutes}m`
  }
  const nextIn = getTimeUntilNextBackup()

  // Show empty state when no tenants are connected
  if (tenants.length === 0 || !tenant) {
    return <DashboardEmptyState />
  }

  const signInAction = () => router.push(needsMethod && tenantGuid ? settingsHref("signin", `sign-in-${tenantGuid}`) : "/portal/settings?section=signin")
  const policyItems = protectedBackup?.policies
    ? policyTypeLabels.map(([key, label]) => ({ label, value: protectedBackup.policies?.[key] ?? 0 }))
    : null

  return (
    <div className="mx-auto max-w-[1600px] space-y-6 p-6 lg:p-8">
      {trial && <TenantTrialLine key={trial.tenantId} tenant={trial} />}
      {/* Header: title and tenant on the left, date and controls on the right */}
      <header className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          <h1 className="text-4xl font-light tracking-tight text-gray-900">Dashboard</h1>
          <p className="mt-1 truncate text-2xl font-light tracking-tight text-gray-400">
            {tenant.name}
          </p>
          <p className="mt-2 text-sm text-gray-500">Backup overview for {tenant.domain || tenant.name}.</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-3 pr-1">
            <span className="inline-flex size-14 items-center justify-center rounded-full border border-gray-200 text-2xl font-light text-gray-900 tabular-nums">
              {nowDate.getDate()}
            </span>
            <span className="text-sm leading-tight text-gray-700">
              {nowDate.toLocaleDateString(undefined, { weekday: "short" })},
              <br />
              {nowDate.toLocaleDateString(undefined, { month: "long" })}
            </span>
          </div>
          <span aria-hidden className="mx-1 hidden h-10 w-px bg-gray-200 sm:block" />
          <select
            aria-label="Reporting period" value={selectedPeriod}
            onChange={(e) => setSelectedPeriod(e.target.value)}
            className="h-10 rounded-full border border-gray-200 bg-white px-4 text-sm text-gray-900 focus:border-blue-500 focus:outline-none disabled:opacity-60"
            disabled={statsLoading || isFetching}
          >
            <option value="24h">Last 24 hours</option>
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
          </select>
          <Button
            variant="outline"
            size="icon"
            aria-label="Refresh dashboard" onClick={() => { void loadAccounts(); reloadSchedules(); void refetchStats() }}
            disabled={statsLoading || isFetching}
          >
            {isFetching ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
          </Button>
          {lastUpdatedLabel && (
            // The invisible sizers reserve the widest label, so the ticking
            // count never widens this box and shifts the whole header row.
            <span className="grid w-full text-xs text-gray-500 tabular-nums lg:w-auto">
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-nowrap">Last updated 59 seconds ago</span>
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-nowrap">Last updated 59 minutes ago</span>
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-nowrap">Last updated 99999 days ago</span>
              <span className="col-start-1 row-start-1 whitespace-nowrap">Last updated {lastUpdatedLabel}</span>
            </span>
          )}
        </div>
      </header>

      {showHero && <FirstBackupHero key={tenantGuid} backup={protectedBackup} scheduleAction={scheduleAction} isCommunity={plan === "community"} dismiss={hero.dismiss} />}
      {tenantGuid && <TrialOfferCard tenantId={tenantGuid} />}

      {statsErrorMessage && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{statsErrorMessage}</AlertDescription>
        </Alert>
      )}
      {unresolvedBackups > 0 && (
        <Alert>
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{unresolvedNotice(unresolvedBackups)}</AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        {/* Last backup */}
        {statsLoading ? <TileSkeleton className="md:col-span-2" /> : (
          <Tile className="md:col-span-2" aria-label="Last backup">
            <div className="flex items-start justify-between gap-3">
              <TileIcon icon={Database} />
              <div className="flex flex-wrap items-center justify-end gap-2">
                {backupStats?.latestStatus ? (
                  backupStats.latestStatus === "success" ? <Chip tone="success">Completed</Chip>
                    : backupStats.latestStatus === "partial" ? <Chip tone="warning">Completed with warnings</Chip>
                    : backupStats.latestStatus === "running" ? <Chip tone="coral">Running</Chip>
                    : backupStats.latestStatus === "unknown" ? <Chip tone="warning">Status unknown</Chip>
                    : backupStats.latestStatus === "cancelled" ? <Chip>Cancelled</Chip>
                    : <Chip tone="danger">{backupStats.latestStatus === "incomplete" ? "Incomplete" : "Failed"}</Chip>
                ) : null}
                {latest?.coverageIncomplete && <Chip>Coverage incomplete</Chip>}
                {health && (
                  <Chip tone={healthChip[health].tone} title="Tenant Health, based on the newest successful backup">
                    Tenant Health: {healthChip[health].label}
                  </Chip>
                )}
              </div>
            </div>
            <TileLabel className="mt-6">Last backup</TileLabel>
            {latest ? (
              <>
                <BigValue className="mt-1 text-4xl">{formatDistanceToNow(latest.timestamp, { addSuffix: true }, nowDate)}</BigValue>
                <p className="mt-1 text-sm text-gray-500">
                  {latest.timestamp.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                  {`, ${latest.policiesBackedUp} policies`}{!!latest.inventoryBackedUp && `, ${latest.inventoryBackedUp} inventory objects`}
                </p>
              </>
            ) : backupsError ? (
              <>
                <BigValue className="mt-1 text-4xl">Unavailable</BigValue>
                <p className="mt-1 line-clamp-2 text-sm text-gray-500" title={backupsError}>{backupsError}</p>
              </>
            ) : (
              <>
                <BigValue className="mt-1 text-4xl">No backups yet</BigValue>
                <p className="mt-1 text-sm text-gray-500">Run the first backup to protect this tenant&apos;s policies.</p>
              </>
            )}
            <div className="mt-auto flex flex-wrap items-center gap-2 pt-6">
              {needsMethod ? (
                <Button variant={showHero ? "outline" : "default"} className={showHero ? undefined : "bg-blue-600 text-white hover:bg-blue-700"} onClick={signInAction}>Choose a sign-in method</Button>
              ) : !account && accounts !== null ? (
                <Button variant={showHero ? "outline" : "default"} className={showHero ? undefined : "bg-blue-600 text-white hover:bg-blue-700"} onClick={signInAction}>Sign in</Button>
              ) : (
                <Button variant={showHero ? "outline" : "default"} className={showHero ? undefined : "bg-blue-600 text-white hover:bg-blue-700"} onClick={() => router.push("/portal/backup")}>
                  <Play className="h-4 w-4" /> Run Backup
                </Button>
              )}
              <Button variant={showHero ? "outline" : "default"} onClick={() => router.push("/portal/backup?tab=restore")}>Restore policies</Button>
              {backupStats && backupStats.stored > 0 && (
                <span className="ml-auto text-sm text-gray-500 tabular-nums">
                  {backupStats.stored} backup{backupStats.stored === 1 ? "" : "s"} in storage
                </span>
              )}
            </div>
          </Tile>
        )}

        {statsLoading ? <TileSkeleton /> : earlyRate && !backupsError ? (
          <Tile aria-label="Completed without warnings">
            <TileIcon icon={Gauge} />
            <TileLabel className="mt-6">Completed without warnings</TileLabel>
            <BigValue className="mt-1">Not enough data yet</BigValue>
          </Tile>
        ) : (
          <Tile focal data-below-target={successRateValue !== null && successRateValue < successTarget} aria-label="Completed without warnings" className="items-center text-center">
            <p className="self-start text-sm text-white/70">Completed without warnings</p>
            <div className="my-3 text-white">
              <Ring value={successRateValue} marker={successTarget}>
                <span className="text-3xl font-light tabular-nums">
                  {successRateValue !== null ? `${successRateValue.toFixed(successRateValue === 100 ? 0 : 1)}%` : "No data"}
                </span>
                <span className="mt-0.5 text-xs text-white/70">{periodLabels[selectedPeriod]}</span>
              </Ring>
            </div>
            <p className="mt-auto text-xs text-white/70">
              {successRateValue !== null
                ? <>Target {successTarget}%, {backupStats?.successful ?? 0} of {backupStats?.finished ?? 0} backups completed without warnings</>
                : backupsError ? "Backups could not be read" : "No finished backups in this period"}
            </p>
          </Tile>
        )}

        {/* Automatic backups / next backup */}
        <Tile aria-label="Next Backup">
          <div className="flex items-start justify-between gap-3">
            <TileIcon icon={CalendarClock} />
            {schedulesLoading ? null : schedulesError ? <Chip tone="warning">Unknown</Chip> : schedulePaused ? <Chip>Paused</Chip> : schedule?.enabled ? <Chip tone="success">On</Chip> : <Chip>Off</Chip>}
          </div>
          <TileLabel className="mt-6">Next Backup</TileLabel>
          <ServiceBackupNotice tenantId={tenantGuid} />
          {schedulesLoading ? <p className="mt-1 text-sm text-gray-500">Loading schedule</p> : schedulesError ? (
            <>
              <BigValue className="mt-1">Unavailable</BigValue>
              <p className="mt-1 text-sm text-gray-500" title={schedulesError}>Schedules could not be loaded. Refresh the dashboard to try again.</p>
            </>
          ) : schedulePaused ? (
            <p className="mt-1 text-sm text-gray-500">
              {methodPaused ? "Paused until you choose a sign-in method" : schedule?.pausedReason ?? schedule?.lastSkipped?.reason}
            </p>
          ) : schedule?.enabled ? (
            <>
              <BigValue className="mt-1">{nextIn ?? "Not scheduled"}</BigValue>
              <p className="mt-1 text-sm text-gray-500">{describeSchedule(schedule)}</p>
              <p className="text-sm text-gray-500">{formatWhen(schedule.nextRunAt, schedule.fallbackWeekday === undefined ? schedule.timeZone : undefined)}</p>
            </>
          ) : (
            <BigValue className="mt-1">No schedule yet</BigValue>
          )}
          {schedule?.lastSkipped ? <p className="mt-2 text-xs text-gray-500">Skipped {formatWhen(schedule.lastSkipped.slot)}</p>
            : skipped && (!schedule?.lastAttemptAt || skipped.at > schedule.lastAttemptAt) && (
              <p className="mt-2 text-xs text-gray-500">Skipped {formatWhen(skipped.slot)}. {skipped.reason}</p>
            )}
          {schedule?.lastAttemptAt && (
            <p className={cn("mt-2 text-xs", schedule.lastStatus === "Failed" ? "text-red-700" : "text-gray-500")}>
              {schedule.lastStatus === "Failed" ? "Last automatic backup attempt failed" : schedule.lastStatus === "Cancelled" ? "Last automatic backup cancelled" : "Last automatic backup"} {formatWhen(schedule.lastAttemptAt)}
            </p>
          )}
          {failedBeforeFirstBackup && (
            <p className="mt-2 text-xs text-red-700">Automatic backup failed before a backup was saved.</p>
          )}
          {!showHero && (
            <div className="mt-auto pt-5">
              {scheduleAction ? <Link className={quietLink} to={scheduleHref}>{scheduleAction}</Link> : !schedulesLoading && (
                <Button asChild variant="outline" size="sm"><Link to={scheduleHref}>{schedule?.enabled ? "Edit schedule" : "Open schedule"}</Link></Button>
              )}
            </div>
          )}
        </Tile>

        {/* Policies protected, by type */}
        {statsLoading ? <TileSkeleton className="md:col-span-2 xl:row-span-2" /> : (
          <Tile className="md:col-span-2 xl:row-span-2" aria-label="Policies protected">
            <div className="flex items-start justify-between gap-3">
              <TileIcon icon={Layers} />
              <RoundIconButton icon={ArrowUpRight} label="Open backups" onClick={() => router.push("/portal/backup")} />
            </div>
            <TileLabel className="mt-6">Policies protected</TileLabel>
            {protectedBackup ? (
              <>
                <BigValue className="mt-1 text-5xl">{protectedBackup.policiesBackedUp}</BigValue>
                {!!protectedBackup.inventoryBackedUp && <p className="mt-1 text-sm text-gray-500">{protectedBackup.inventoryBackedUp} inventory objects backed up separately</p>}
                <p className="mt-1 text-sm text-gray-500">
                  In the latest complete backup, {protectedBackup.timestamp.toLocaleDateString(undefined, { dateStyle: "medium" })}
                </p>
                {policyItems && (
                  <div className="mt-8">
                    <BarList items={policyItems} />
                  </div>
                )}
              </>
            ) : (
              <div className="flex flex-1 flex-col">
                <BigValue className="mt-1">{backupsError ? "Unavailable" : "No complete backup"}</BigValue>
                <p className="mt-1 max-w-sm text-sm text-gray-500">
                  {backupsError
                    ? "Policy counts appear once the backups of this tenant can be read."
                    : "After the first complete successful backup, its policies are counted here by type."}
                </p>
                <div className="mt-8 space-y-3.5" aria-hidden>
                  {policyTypeLabels.map(([key, label]) => (
                    <div key={key}>
                      <p className="mb-1.5 text-sm text-gray-400">{label}</p>
                      <div className="tv-bar-track h-2.5 rounded-full bg-gray-100" />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </Tile>
        )}

        {/* Backup status in the period */}
        {statsLoading ? <TileSkeleton /> : (
          <Tile aria-label="Successful backups" className="@container">
            <div className="flex items-start justify-between gap-3">
              <TileIcon icon={CheckCircle} />
            </div>
            <TileLabel className="mt-6">Successful backups</TileLabel>
            <BigValue className="mt-1 text-4xl">{backupStats?.successful || 0}</BigValue>
            <p className="text-sm text-gray-500">{periodLabels[selectedPeriod]}</p>
            <p className="mt-1 text-xs text-gray-500">Failed includes attempts that saved no backup.</p>
            {/* Below a 216px content width the three boxes stack as full width rows, so "Scheduled" never truncates. */}
            <div className="mt-auto grid grid-cols-1 gap-2 pt-5 text-center @min-[216px]:grid-cols-3">
              {[
                ["Failed", backupStats?.failed || 0],
                ["Running", backupStats?.inProgress || 0],
                ["Scheduled", stats?.backups.scheduled || 0],
              ].map(([label, value]) => (
                <div key={label} className="flex min-w-0 items-center justify-between rounded-2xl bg-gray-100 px-3 py-2 @min-[216px]:block @min-[216px]:px-1 @min-[216px]:py-2.5">
                  <p className="text-lg font-light text-gray-900 tabular-nums">{value}</p>
                  <p className="truncate text-[11px] leading-4 text-gray-500">{label}</p>
                </div>
              ))}
            </div>
          </Tile>
        )}

        {/* Drift */}
        {statsLoading ? <TileSkeleton /> : (
          <Tile aria-label="Drift">
            <div className="flex items-start justify-between gap-3">
              <TileIcon icon={GitCompareArrows} />
              {stats?.lastDriftCheck && (
                stats.lastDriftCheck.succeeded ? <Chip tone="success">Checked</Chip> : <Chip tone="danger">Check failed</Chip>
              )}
            </div>
            <TileLabel className="mt-6">Drift</TileLabel>
            {stats?.lastDriftCheck ? (
              <>
                <BigValue className="mt-1">{formatDistanceToNow(stats.lastDriftCheck.time, { addSuffix: true }, nowDate)}</BigValue>
                <p className="mt-1 text-sm text-gray-500">Last comparison of backups</p>
              </>
            ) : (
              <>
                <BigValue className="mt-1">Not checked</BigValue>
                <p className="mt-1 text-sm text-gray-500">
                  {!backupsError && (backupStats?.stored ?? 0) < 2
                    ? "Drift compares two backups. Run another backup first."
                    : "No drift check in recent activity."}
                </p>
              </>
            )}
            <div className="mt-auto pt-5">
              <Button variant="outline" size="sm" onClick={() => router.push("/portal/drift")}>Check drift</Button>
            </div>
          </Tile>
        )}

        {/* License */}
        <Link to="/license" className="flex min-w-0 rounded-3xl transition-shadow hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
          <Tile className="flex-1">
            <div className="flex items-start justify-between gap-3">
              <TileIcon icon={BadgeCheck} />
              {license?.entitled ? <Chip tone="success">{license.trial ? "Pro trial" : "Licensed"}</Chip>
                : license?.plan === "community" ? <Chip>Free plan</Chip>
                : license ? <Chip tone="warning">Not licensed</Chip>
                : <Chip>Not checked</Chip>}
            </div>
            <TileLabel className="mt-6">License</TileLabel>
            {license?.entitled ? (
              <>
                <BigValue className="mt-1">{tenantPlanName(license)}</BigValue>
                <p className="mt-1 text-sm text-gray-500">
                  {license.trial ? "Trial ends " + formatDateTime(license.trialEndsAt ?? license.validUntil ?? license.expiresAt!) : license.source === "tenant" ? "Licensed through your organization" : "Licensed with this device's key"}
                </p>
                {license.expiresAt && !license.trial && <p className="text-xs text-gray-500">Token valid until {formatDateTime(license.expiresAt)}</p>}
              </>
            ) : license?.plan === "community" ? (
              <>
                <BigValue className="mt-1">Community</BigValue>
                <p className="mt-1 text-sm text-gray-500">Free for one tenant. Pro adds daily backups, full restore and more.</p>
              </>
            ) : license ? (
              <>
                <BigValue className="mt-1">Not licensed</BigValue>
                <p className="mt-1 line-clamp-2 text-sm text-gray-500" title={license.message ?? undefined}>
                  Backups of this tenant need a license.
                </p>
              </>
            ) : (
              <>
                <BigValue className="mt-1">Unchecked</BigValue>
                <p className="mt-1 text-sm text-gray-500">License checked at first use</p>
              </>
            )}
            <div className="mt-auto pt-5">
              <span className="inline-flex h-9 items-center justify-center rounded-full border border-input bg-background px-3 text-sm font-medium">
                {license?.entitled ? "Manage license" : "Check license"}
              </span>
            </div>
          </Tile>
        </Link>

        {/* Storage and sign-in */}
        <Tile aria-label="Storage">
          <div className="flex items-start justify-between gap-3">
            <TileIcon icon={HardDrive} />
            {isLocal && <Chip tone="coral">Encrypted</Chip>}
          </div>
          <TileLabel className="mt-6">Storage</TileLabel>
          <BigValue className="mt-1 truncate text-2xl" >{isLocal ? "This device" : storageLabel(tenant.resources?.storageAccountName)}</BigValue>
          <dl className="mt-auto grid gap-3 pt-5">
            <Fact label="Signed in as">
              {account ? account.username : accountsError ? <span className="text-red-600" title={accountsError}>Could not be checked</span> : accounts === null ? "Checking" : <span className="text-amber-800">Not signed in</span>}
            </Fact>
          </dl>
        </Tile>

        {/* Recent activity */}
        {/* Baseline score */}
        <BaselineScoreTile tenant={tenant} plan={plan} />

        <Tile className="md:col-span-2 xl:col-span-2" aria-label="Recent Activity">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-xl font-light tracking-tight text-gray-900">Recent Activity</h2>
            <ViewAllActivityButton plan={plan} />
          </div>
          <div className="mt-4 flex flex-1 flex-col">
            {statsLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
              </div>
            ) : recentActivities.length === 0 ? (
              <div className="flex flex-1 items-center justify-center rounded-2xl bg-gray-100 px-4 py-8 text-center text-sm text-gray-500">
                No recent activity
              </div>
            ) : (
              <ul className="divide-y divide-gray-100">
                {recentActivities.slice(0, 5).map((activity) => (
                  <li key={activity.id} className="flex items-start gap-3 py-3">
                    <span className={cn(
                      "mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-full",
                      activity.status === "success" && "bg-green-100",
                      activity.status === "warning" && "bg-yellow-100",
                      activity.status === "failed" && "bg-red-100",
                      activity.status === "info" && "bg-blue-100",
                      activity.status === "neutral" && "bg-gray-100"
                    )}>
                      {activity.status === "success" && <CheckCircle className="h-4 w-4 text-green-700" />}
                      {activity.status === "warning" && <AlertCircle className="h-4 w-4 text-yellow-600" />}
                      {activity.status === "failed" && <AlertCircle className="h-4 w-4 text-red-600" />}
                      {activity.status === "info" && <Activity className="h-4 w-4 text-blue-600" />}
                      {activity.status === "neutral" && <Ban className="h-4 w-4 text-gray-500" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <p className="truncate text-sm font-medium text-gray-900">{activity.tenant}</p>
                          <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">
                            {activity.type}
                          </span>
                        </div>
                        <span className="whitespace-nowrap text-xs text-gray-500">
                          {formatDistanceToNow(activity.time, { addSuffix: true }, nowDate)}
                        </span>
                      </div>
                      <p className="mt-0.5 text-sm text-gray-600">{activity.message}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Tile>

        {/* Quick actions */}
        <Tile className="md:col-span-2 xl:col-span-1" aria-label="Quick Actions">
          <h2 className="text-xl font-light tracking-tight text-gray-900">Quick Actions</h2>
          <div className="mt-4 grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-2">
            {quickActions.map((action) => (
              <button
                key={action.label}
                type="button"
                onClick={() => router.push(action.href)}
                className="group flex flex-col items-center gap-2 rounded-2xl p-3 text-center transition-colors hover:bg-gray-50"
              >
                <span className="inline-flex size-11 items-center justify-center rounded-full border border-gray-200 text-gray-700 transition-colors group-hover:border-coral-300 group-hover:text-blue-700">
                  <action.icon className="h-5 w-5" />
                </span>
                <span className="text-xs font-medium text-gray-900">{action.label}</span>
              </button>
            ))}
          </div>
        </Tile>
      </div>
    </div>
  )
}

export default function DashboardPage() {
  return (
    <Suspense fallback={<div className="p-6">Loading...</div>}>
      <DashboardContent />
    </Suspense>
  )
}
