"use client"

import { type UiKey, uiKnown, uiLocale, uiPercent, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { durationText } from "@desktop/lib/duration"
import { knownSentences } from "@desktop/lib/compliance-text"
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
import { allowsAuditLog, type Plan } from "../../../../shared/plans"
import { describeSchedule, formatWhen, useRefusals, useSchedules } from "@desktop/lib/schedules"
import { settingsHref } from "@desktop/lib/settings-section"
import type { SignedInAccount } from "../../../../shared/ipc"
import { connectionNeedsMethod, type TenantConnection } from "../../../../shared/tenant-connection"

// Simple time ago formatter to avoid date-fns issues
function relativeTime(date: Date, now: Date): string {
  if (!date || Number.isNaN(date.getTime())) return ""
  const diffMs = now.getTime() - date.getTime()
  const isPast = diffMs >= 0
  const seconds = Math.floor(Math.abs(diffMs) / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)

  if (days > 0) return isPast ? uiText("common.countDaysAgo", { count: days }) : uiText("dashboard.inCountDays", { count: days })
  if (hours > 0) return isPast ? uiText("common.countHoursAgo", { count: hours }) : uiText("dashboard.inCountHours", { count: hours })
  if (minutes > 0) return isPast ? uiText("common.countMinutesAgo", { count: minutes }) : uiText("dashboard.inCountMinutes", { count: minutes })
  if (seconds > 0) return isPast ? uiText("dashboard.countSecondsAgo", { count: seconds }) : uiText("dashboard.inCountSeconds", { count: seconds })
  return isPast ? uiText("dashboard.0SecondAgo") : uiText("dashboard.in0Second")
}

const quickActions = [
  { icon: Play, label: uiSource("common.runBackup"), href: "/portal/backup" },
  { icon: RefreshCw, label: uiSource("dashboard.restorePolicies"), href: "/portal/backup?tab=restore" },
  { icon: Building2, label: uiSource("common.connectTenant"), href: "/portal/onboarding" },
  { icon: Settings, label: uiSource("common.settings"), href: "/portal/settings" },
]

const periodLabels: Record<string, UiKey> = {
  "24h": uiSource("dashboard.last24Hours"),
  "7d": uiSource("common.last7Days"),
  "30d": uiSource("common.last30Days"),
}

const policyTypeLabels = [
  ["configurationPolicies", uiSource("dashboard.settingsCatalog")],
  ["deviceConfigurations", uiSource("dashboard.deviceConfigurations")],
  ["compliancePolicies", uiSource("common.compliancePolicies")],
  ["appProtectionPolicies", uiSource("dashboard.appProtection")],
  ["conditionalAccess", uiSource("common.conditionalAccess")],
] as const

const healthChip = {
  healthy: { tone: "success", label: uiSource("dashboard.healthy") },
  needsAccess: { tone: "neutral", label: uiSource("common.needsAccess") },
  warning: { tone: "warning", label: uiSource("common.warning") },
  critical: { tone: "danger", label: uiSource("common.critical") },
} as const

const activityLabels: Record<string, UiKey> = { backup: uiSource("dashboard.backup"), restore: uiSource("dashboard.restore"), schedule: uiSource("dashboard.schedule"), policy: uiSource("common.policyInline"), auth: uiSource("dashboard.auth") }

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
export function ViewAllActivityButton({ plan, auditLog }: { plan: Plan | null; auditLog?: false }) {
  const ui = useUiText()
  const router = useRouter()
  return (
    <Button
      variant="default"
      size="sm"
      onClick={() => router.push("/portal/audit")}
      className="bg-blue-600 hover:bg-blue-700 text-white"
    >
      <ArrowUpRight className="h-4 w-4" />
      {ui("dashboard.viewAllActivity")}
      {plan !== null && !allowsAuditLog(plan, auditLog) && <PlanBadge feature="auditLog" />}
    </Button>
  )
}

/**
 * Newest baseline score of the tenant, linking to the gated scores screen. Community sees a
 * badged teaser and no score: the score is a paid projection and is not computed for it.
 */
export function BaselineScoreTile({ tenant, plan }: { tenant: Tenant; plan: Plan | null }) {
  const ui = useUiText()
  const router = useRouter()
  const score = useBaselineScore(tenant, plan)
  const latest = score.latest?.latest ?? null
  const open = () => router.push("/portal/governance/scores")
  if (score.isLoading) return <TileSkeleton className="md:col-span-2 xl:col-span-1" />
  return (
    <Tile className="md:col-span-2 xl:col-span-1" aria-label={ui("dashboard.baselineScore")}>
      <div className="flex items-start justify-between gap-3">
        <TileIcon icon={Gauge} />
        {!score.enabled ? (plan ? <PlanBadge feature="baselineScores" /> : <Chip>{ui("common.notChecked")}</Chip>)
          : latest?.freshness.stale ? <Chip tone="warning">{ui("common.stale")}</Chip>
          : latest && latest.incompleteCollection.length > 0 ? <Chip tone="warning">{ui("common.partial")}</Chip>
          : null}
      </div>
      <TileLabel className="mt-6">{latest ? ui("dashboard.baselineScoreFrameworkName", { frameworkName: latest.identity.frameworkName }) : ui("dashboard.baselineScore")}</TileLabel>
      {!score.enabled ? (
        <p className="mt-1 text-sm text-gray-500">{ui("dashboard.scoresAndCoverageFromYour")}</p>
      ) : score.error ? (
        <>
          <BigValue className="mt-1">{ui("common.unavailable")}</BigValue>
          <p className="mt-1 line-clamp-2 text-sm text-gray-500">{score.error instanceof Error ? uiKnown(score.error.message) : ui("dashboard.scoresCouldNotBeRead")}</p>
        </>
      ) : !latest && score.unavailable > 0 ? (
        <>
          <BigValue className="mt-1">{ui("common.unavailable")}</BigValue>
          <p className="mt-1 text-sm text-gray-500">{ui("dashboard.savedComparisonsCouldNotBe")}</p>
        </>
      ) : !latest && score.historyOnly ? (
        <>
          <BigValue className="mt-1">{ui("dashboard.noCurrentScore")}</BigValue>
          <p className="mt-1 line-clamp-3 text-sm text-gray-500">{score.historyOnly.frameworkName}: {knownSentences(score.historyOnly.message)}</p>
        </>
      ) : !latest ? (
        <>
          <BigValue className="mt-1">{ui("dashboard.noScore")}</BigValue>
          <p className="mt-1 text-sm text-gray-500">{ui("dashboard.noSavedFrameworkComparisonOr")}</p>
        </>
      ) : (
        <>
          <BigValue className="mt-1">{formatPercent(latest.score.score)}</BigValue>
          <p className="mt-1 line-clamp-2 text-sm text-gray-500">
            {latest.score.score === null ? uiKnown(latest.score.reason) : ui("dashboard.onCoverageCoverageUnknownUnknown", { coverage: formatPercent(latest.score.coverage, ui("common.unknownInline")), unknown: latest.score.counts.unknown })} {score.assessed > 1 ? ui("dashboard.theMostRecentlyAssessedOf", { assessed: score.assessed, assessedAt: formatDate(latest.freshness.assessedAt) }) : ui("dashboard.assessedAssessedAt", { assessedAt: formatDate(latest.freshness.assessedAt) })}
          </p>
          {latest.identity.selectionSha256 && <p className="mt-1 text-xs text-gray-500">{ui("dashboard.selectedDeployedOibPoliciesOnly")}</p>}
        </>
      )}
      <div className="mt-auto pt-5">
        <Button variant="outline" size="sm" onClick={open}>{score.enabled ? ui("dashboard.openScores") : ui("dashboard.seeBaselineScores")}</Button>
      </div>
    </Tile>
  )
}

function DashboardContent() {
  const ui = useUiText()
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
    ? relativeTime(new Date(dataUpdatedAt), nowDate)
    : ""
  const lastUpdatedLabel = computedLastUpdated || null
  const statsErrorMessage = statsError
    ? (statsError instanceof Error ? statsError.message : ui("dashboard.unableToLoadDashboardData"))
    : null

  const account = accounts?.find((a) => a.tenantId === tenantGuid)
  const license = tenantLicense(licenseStatus, tenantGuid)
  const plan = tenantPlan(license)
  const trial = license?.entitled && license.source === "trial" && !license.trialAcknowledged ? license : null
  const needsMethod = connectionNeedsMethod(connection)
  const methodPaused = needsMethod || Boolean(schedule?.pausedReason?.includes("Choose a sign-in method")) // i18n-ignore: compared with the stored reason
  const schedulePaused = Boolean(schedule?.lastSkipped || (schedule?.enabled && (methodPaused || schedule.pausedReason)))
  const latest = stats?.latestBackup ?? null
  const protectedBackup = stats?.latestCompleteBackup ?? null
  const scheduleAction = schedulesReady && !scheduleEnabled && !schedulePaused
    ? plan === "community" ? ui("dashboard.setUpAutomaticBackups") : ui("common.turnOnDailyBackups")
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
    if (diff < 0) return ui("dashboard.runningSoon")
    const hours = Math.floor(diff / (1000 * 60 * 60))
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60))
    if (hours > 24) {
      const days = Math.floor(hours / 24)
      return durationText({ day: days, hour: hours % 24 })
    }
    return durationText({ hour: hours, minute: minutes })
  }
  const nextIn = getTimeUntilNextBackup()

  // Show empty state when no tenants are connected
  if (tenants.length === 0 || !tenant) {
    return <DashboardEmptyState />
  }

  const signInAction = () => router.push(needsMethod && tenantGuid ? settingsHref("signin", `sign-in-${tenantGuid}`) : "/portal/settings?section=signin")
  const policyItems = protectedBackup?.policies
    ? policyTypeLabels.map(([key, label]) => ({ label: ui(label), value: protectedBackup.policies?.[key] ?? 0 }))
    : null

  return (
    <div className="mx-auto max-w-[1600px] space-y-6 p-6 lg:p-8">
      {trial && <TenantTrialLine key={trial.tenantId} tenant={trial} />}
      {/* Header: title and tenant on the left, date and controls on the right */}
      <header className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          <h1 className="text-4xl font-light tracking-tight text-gray-900">{ui("common.dashboard")}</h1>
          <p className="mt-1 truncate text-2xl font-light tracking-tight text-gray-400">
            {tenant.name}
          </p>
          <p className="mt-2 text-sm text-gray-500">{ui("dashboard.backupOverviewForTenant", { tenant: tenant.domain || tenant.name })}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-3 pr-1">
            <span className="inline-flex size-14 items-center justify-center rounded-full border border-gray-200 text-2xl font-light text-gray-900 tabular-nums">
              {nowDate.getDate()}
            </span>
            <span className="text-sm leading-tight text-gray-700">
              {nowDate.toLocaleDateString(uiLocale(), { weekday: "short" })},
              <br />
              {nowDate.toLocaleDateString(uiLocale(), { month: "long" })}
            </span>
          </div>
          <span aria-hidden className="mx-1 hidden h-10 w-px bg-gray-200 sm:block" />
          <select
            aria-label={ui("dashboard.reportingPeriod")} value={selectedPeriod}
            onChange={(e) => setSelectedPeriod(e.target.value)}
            className="h-10 rounded-full border border-gray-200 bg-white px-4 text-sm text-gray-900 focus:border-blue-500 focus:outline-none disabled:opacity-60"
            disabled={statsLoading || isFetching}
          >
            <option value="24h">{ui("dashboard.last24Hours")}</option>
            <option value="7d">{ui("common.last7Days")}</option>
            <option value="30d">{ui("common.last30Days")}</option>
          </select>
          <Button
            variant="outline"
            size="icon"
            aria-label={ui("dashboard.refreshDashboard")} onClick={() => { void loadAccounts(); reloadSchedules(); void refetchStats() }}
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
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-nowrap">{ui("dashboard.lastUpdated59SecondsAgo")}</span>
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-nowrap">{ui("dashboard.lastUpdated59MinutesAgo")}</span>
              <span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-nowrap">{ui("dashboard.lastUpdated99999DaysAgo")}</span>
              <span className="col-start-1 row-start-1 whitespace-nowrap">{ui("dashboard.lastUpdatedLastUpdatedLabel", { lastUpdatedLabel })}</span>
            </span>
          )}
        </div>
      </header>

      {showHero && <FirstBackupHero key={tenantGuid} backup={protectedBackup} scheduleAction={scheduleAction} isCommunity={plan === "community"} dismiss={hero.dismiss} />}
      {tenantGuid && <TrialOfferCard tenantId={tenantGuid} />}

      {statsErrorMessage && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{uiKnown(statsErrorMessage)}</AlertDescription>
        </Alert>
      )}
      {unresolvedBackups > 0 && (
        <Alert>
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{ui("common.countBackupsCouldNotBe", { count: unresolvedBackups })}</AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        {/* Last backup */}
        {statsLoading ? <TileSkeleton className="md:col-span-2" /> : (
          <Tile className="md:col-span-2" aria-label={ui("common.lastBackup")}>
            <div className="flex items-start justify-between gap-3">
              <TileIcon icon={Database} />
              <div className="flex flex-wrap items-center justify-end gap-2">
                {backupStats?.latestStatus ? (
                  backupStats.latestStatus === "success" ? <Chip tone="success">{ui("common.completed")}</Chip>
                    : backupStats.latestStatus === "partial" ? <Chip tone="warning">{ui("common.completedWithWarnings")}</Chip>
                    : backupStats.latestStatus === "running" ? <Chip tone="coral">{ui("common.running")}</Chip>
                    : backupStats.latestStatus === "unknown" ? <Chip tone="warning">{ui("dashboard.statusUnknown")}</Chip>
                    : backupStats.latestStatus === "cancelled" ? <Chip>{ui("common.cancelled")}</Chip>
                    : <Chip tone="danger">{backupStats.latestStatus === "incomplete" ? ui("dashboard.incomplete") : ui("common.failed")}</Chip>
                ) : null}
                {latest?.coverageIncomplete && <Chip>{ui("common.coverageIncomplete")}</Chip>}
                {health && (
                  <Chip tone={healthChip[health].tone} title={ui("dashboard.tenantHealthBasedOnThe")}>
                    {ui("dashboard.tenantHealthLabel", { label: ui(healthChip[health].label) })}
                  </Chip>
                )}
              </div>
            </div>
            <TileLabel className="mt-6">{ui("common.lastBackup")}</TileLabel>
            {latest ? (
              <>
                <BigValue className="mt-1 text-4xl">{relativeTime(latest.timestamp, nowDate)}</BigValue>
                <p className="mt-1 text-sm text-gray-500">
                  {latest.timestamp.toLocaleString(uiLocale(), { dateStyle: "medium", timeStyle: "short" })}
                  {`, ${ui("dashboard.policiesPolicies", { policies: latest.policiesBackedUp })}`}{!!latest.inventoryBackedUp && `, ${ui("dashboard.objectsInventoryObjects", { objects: latest.inventoryBackedUp })}`}
                </p>
              </>
            ) : backupsError ? (
              <>
                <BigValue className="mt-1 text-4xl">{ui("common.unavailable")}</BigValue>
                <p className="mt-1 line-clamp-2 text-sm text-gray-500" title={uiKnown(backupsError)}>{uiKnown(backupsError)}</p>
              </>
            ) : (
              <>
                <BigValue className="mt-1 text-4xl">{ui("common.noBackupsYet")}</BigValue>
                <p className="mt-1 text-sm text-gray-500">{ui("dashboard.runTheFirstBackupTo")}</p>
              </>
            )}
            <div className="mt-auto flex flex-wrap items-center gap-2 pt-6">
              {needsMethod ? (
                <Button variant={showHero ? "outline" : "default"} className={showHero ? undefined : "bg-blue-600 text-white hover:bg-blue-700"} onClick={signInAction}>{ui("common.chooseASignInMethod")}</Button>
              ) : !account && accounts !== null ? (
                <Button variant={showHero ? "outline" : "default"} className={showHero ? undefined : "bg-blue-600 text-white hover:bg-blue-700"} onClick={signInAction}>{ui("common.signIn")}</Button>
              ) : (
                <Button variant={showHero ? "outline" : "default"} className={showHero ? undefined : "bg-blue-600 text-white hover:bg-blue-700"} onClick={() => router.push("/portal/backup")}>
                  <Play className="h-4 w-4" /> {ui("common.runBackup")}
                </Button>
              )}
              <Button variant={showHero ? "outline" : "default"} onClick={() => router.push("/portal/backup?tab=restore")}>{ui("dashboard.restorePolicies")}</Button>
              {backupStats && backupStats.stored > 0 && (
                <span className="ml-auto text-sm text-gray-500 tabular-nums">
                  {ui("dashboard.countBackupsInStorage", { count: backupStats.stored })}
                </span>
              )}
            </div>
          </Tile>
        )}

        {statsLoading ? <TileSkeleton /> : earlyRate && !backupsError ? (
          <Tile aria-label={ui("dashboard.completedWithoutWarnings")}>
            <TileIcon icon={Gauge} />
            <TileLabel className="mt-6">{ui("dashboard.completedWithoutWarnings")}</TileLabel>
            <BigValue className="mt-1">{ui("dashboard.notEnoughDataYet")}</BigValue>
          </Tile>
        ) : (
          <Tile focal data-below-target={successRateValue !== null && successRateValue < successTarget} aria-label={ui("dashboard.completedWithoutWarnings")} className="items-center text-center">
            <p className="self-start text-sm text-white/70">{ui("dashboard.completedWithoutWarnings")}</p>
            <div className="my-3 text-white">
              <Ring value={successRateValue} marker={successTarget}>
                <span className="text-3xl font-light tabular-nums">
                  {successRateValue !== null ? uiPercent(successRateValue, successRateValue === 100 ? 0 : 1) : ui("dashboard.noData")}
                </span>
                <span className="mt-0.5 text-xs text-white/70">{uiKnown(periodLabels[selectedPeriod])}</span>
              </Ring>
            </div>
            <p className="mt-auto text-xs text-white/70">
              {successRateValue !== null
                ? ui("dashboard.targetTargetSuccessfulOfFinished", { target: successTarget, successful: backupStats?.successful ?? 0, finished: backupStats?.finished ?? 0 })
                : backupsError ? ui("dashboard.backupsCouldNotBeRead") : ui("dashboard.noFinishedBackupsInThis")}
            </p>
          </Tile>
        )}

        {/* Automatic backups / next backup */}
        <Tile aria-label={ui("dashboard.nextBackup")}>
          <div className="flex items-start justify-between gap-3">
            <TileIcon icon={CalendarClock} />
            {schedulesLoading ? null : schedulesError ? <Chip tone="warning">{ui("common.unknown")}</Chip> : schedulePaused ? <Chip>{ui("common.paused")}</Chip> : schedule?.enabled ? <Chip tone="success">{ui("common.on")}</Chip> : <Chip>{ui("common.off")}</Chip>}
          </div>
          <TileLabel className="mt-6">{ui("dashboard.nextBackup")}</TileLabel>
          <ServiceBackupNotice tenantId={tenantGuid} />
          {schedulesLoading ? <p className="mt-1 text-sm text-gray-500">{ui("dashboard.loadingSchedule")}</p> : schedulesError ? (
            <>
              <BigValue className="mt-1">{ui("common.unavailable")}</BigValue>
              <p className="mt-1 text-sm text-gray-500" title={uiKnown(schedulesError)}>{ui("dashboard.schedulesCouldNotBeLoaded")}</p>
            </>
          ) : schedulePaused ? (
            <p className="mt-1 text-sm text-gray-500">
              {methodPaused ? ui("dashboard.pausedUntilYouChooseA") : uiKnown(schedule?.pausedReason ?? schedule?.lastSkipped?.reason)}
            </p>
          ) : schedule?.enabled ? (
            <>
              <BigValue className="mt-1">{nextIn ?? ui("common.notScheduled")}</BigValue>
              <p className="mt-1 text-sm text-gray-500">{describeSchedule(schedule)}</p>
              <p className="text-sm text-gray-500">{formatWhen(schedule.nextRunAt, schedule.fallbackWeekday === undefined ? schedule.timeZone : undefined)}</p>
            </>
          ) : (
            <BigValue className="mt-1">{ui("dashboard.noScheduleYet")}</BigValue>
          )}
          {schedule?.lastSkipped ? <p className="mt-2 text-xs text-gray-500">{ui("dashboard.skippedSlot", { slot: formatWhen(schedule.lastSkipped.slot) })}</p>
            : skipped && (!schedule?.lastAttemptAt || skipped.at > schedule.lastAttemptAt) && (
              <p className="mt-2 text-xs text-gray-500">{ui("dashboard.skippedSlotReason", { slot: formatWhen(skipped.slot), reason: uiKnown(skipped.reason) })}</p>
            )}
          {schedule?.lastAttemptAt && (
            <p className={cn("mt-2 text-xs", schedule.lastStatus === "Failed" ? "text-red-700" : "text-gray-500")}>
              {schedule.lastStatus === "Failed" ? ui("common.lastAutomaticBackupAttemptFailedWhen", { when: formatWhen(schedule.lastAttemptAt) })
                : schedule.lastStatus === "Cancelled" ? ui("common.lastAutomaticBackupCancelledWhen", { when: formatWhen(schedule.lastAttemptAt) })
                : ui("common.lastAutomaticBackupWhen", { when: formatWhen(schedule.lastAttemptAt) })}
            </p>
          )}
          {failedBeforeFirstBackup && (
            <p className="mt-2 text-xs text-red-700">{ui("dashboard.automaticBackupFailedBeforeA")}</p>
          )}
          {!showHero && (
            <div className="mt-auto pt-5">
              {scheduleAction ? <Link className={quietLink} to={scheduleHref}>{scheduleAction}</Link> : !schedulesLoading && (
                <Button asChild variant="outline" size="sm"><Link to={scheduleHref}>{schedule?.enabled ? ui("dashboard.editSchedule") : ui("dashboard.openSchedule")}</Link></Button>
              )}
            </div>
          )}
        </Tile>

        {/* Policies protected, by type */}
        {statsLoading ? <TileSkeleton className="md:col-span-2 xl:row-span-2" /> : (
          <Tile className="md:col-span-2 xl:row-span-2" aria-label={ui("dashboard.policiesProtected")}>
            <div className="flex items-start justify-between gap-3">
              <TileIcon icon={Layers} />
              <RoundIconButton icon={ArrowUpRight} label={ui("dashboard.openBackups")} onClick={() => router.push("/portal/backup")} />
            </div>
            <TileLabel className="mt-6">{ui("dashboard.policiesProtected")}</TileLabel>
            {protectedBackup ? (
              <>
                <BigValue className="mt-1 text-5xl">{protectedBackup.policiesBackedUp}</BigValue>
                {!!protectedBackup.inventoryBackedUp && <p className="mt-1 text-sm text-gray-500">{ui("dashboard.inventoryBackedUpInventoryObjects", { inventoryBackedUp: protectedBackup.inventoryBackedUp })}</p>}
                <p className="mt-1 text-sm text-gray-500">
                  {ui("dashboard.inTheLatestCompleteBackup", { timestamp: protectedBackup.timestamp.toLocaleDateString(uiLocale(), { dateStyle: "medium" }) })}
                </p>
                {policyItems && (
                  <div className="mt-8">
                    <BarList items={policyItems} />
                  </div>
                )}
              </>
            ) : (
              <div className="flex flex-1 flex-col">
                <BigValue className="mt-1">{backupsError ? ui("common.unavailable") : ui("dashboard.noCompleteBackup")}</BigValue>
                <p className="mt-1 max-w-sm text-sm text-gray-500">
                  {backupsError
                    ? ui("dashboard.policyCountsAppearOnceThe")
                    : ui("dashboard.afterTheFirstCompleteSuccessful")}
                </p>
                <div className="mt-8 space-y-3.5" aria-hidden>
                  {policyTypeLabels.map(([key, label]) => (
                    <div key={key}>
                      <p className="mb-1.5 text-sm text-gray-400">{ui(label)}</p>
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
          <Tile aria-label={ui("dashboard.successfulBackups")} className="@container">
            <div className="flex items-start justify-between gap-3">
              <TileIcon icon={CheckCircle} />
            </div>
            <TileLabel className="mt-6">{ui("dashboard.successfulBackups")}</TileLabel>
            <BigValue className="mt-1 text-4xl">{backupStats?.successful || 0}</BigValue>
            <p className="text-sm text-gray-500">{uiKnown(periodLabels[selectedPeriod])}</p>
            <p className="mt-1 text-xs text-gray-500">{ui("dashboard.failedIncludesAttemptsThatSaved")}</p>
            {/* Below a 216px content width the three boxes stack as full width rows, so "Scheduled" never truncates. */}
            <div className="mt-auto grid grid-cols-1 gap-2 pt-5 text-center @min-[216px]:grid-cols-3">
              {[
                [ui("common.failed"), backupStats?.failed || 0],
                [ui("common.running"), backupStats?.inProgress || 0],
                [ui("common.scheduled"), stats?.backups.scheduled || 0],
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
          <Tile aria-label={ui("common.drift")}>
            <div className="flex items-start justify-between gap-3">
              <TileIcon icon={GitCompareArrows} />
              {stats?.lastDriftCheck && (
                stats.lastDriftCheck.succeeded ? <Chip tone="success">{ui("dashboard.checked")}</Chip> : <Chip tone="danger">{ui("dashboard.checkFailed")}</Chip>
              )}
            </div>
            <TileLabel className="mt-6">{ui("common.drift")}</TileLabel>
            {stats?.lastDriftCheck ? (
              <>
                <BigValue className="mt-1">{relativeTime(stats.lastDriftCheck.time, nowDate)}</BigValue>
                <p className="mt-1 text-sm text-gray-500">{ui("dashboard.lastComparisonOfBackups")}</p>
              </>
            ) : (
              <>
                <BigValue className="mt-1">{ui("common.notChecked")}</BigValue>
                <p className="mt-1 text-sm text-gray-500">
                  {!backupsError && (backupStats?.stored ?? 0) < 2
                    ? ui("dashboard.driftComparesTwoBackupsRun")
                    : ui("dashboard.noDriftCheckInRecent")}
                </p>
              </>
            )}
            <div className="mt-auto pt-5">
              <Button variant="outline" size="sm" onClick={() => router.push("/portal/drift")}>{ui("dashboard.checkDrift")}</Button>
            </div>
          </Tile>
        )}

        {/* License */}
        <Link to="/license" className="flex min-w-0 rounded-3xl transition-shadow hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
          <Tile className="flex-1">
            <div className="flex items-start justify-between gap-3">
              <TileIcon icon={BadgeCheck} />
              {license?.entitled ? <Chip tone="success">{license.trial ? ui("dashboard.proTrial") : ui("common.licensed")}</Chip>
                : license?.plan === "community" ? <Chip>{ui("dashboard.freePlan")}</Chip>
                : license ? <Chip tone="warning">{ui("common.notLicensed")}</Chip>
                : <Chip>{ui("common.notChecked")}</Chip>}
            </div>
            <TileLabel className="mt-6">{ui("common.license")}</TileLabel>
            {license?.entitled ? (
              <>
                <BigValue className="mt-1">{tenantPlanName(license)}</BigValue>
                <p className="mt-1 text-sm text-gray-500">
                  {license.trial ? ui("common.trialEndsDate", { date: formatDateTime(license.trialEndsAt ?? license.validUntil ?? license.expiresAt!) }) : license.source === "tenant" ? ui("common.licensedThroughYourOrganization") : ui("dashboard.licensedWithThisDevicesKey")}
                </p>
                {license.expiresAt && !license.trial && <p className="text-xs text-gray-500">{ui("dashboard.tokenValidUntilExpiresAt", { expiresAt: formatDateTime(license.expiresAt) })}</p>}
              </>
            ) : license?.plan === "community" ? (
              <>
                <BigValue className="mt-1">{ui("common.community")}</BigValue>
                <p className="mt-1 text-sm text-gray-500">{ui("dashboard.freeForOneTenantPro")}</p>
              </>
            ) : license ? (
              <>
                <BigValue className="mt-1">{ui("common.notLicensed")}</BigValue>
                <p className="mt-1 line-clamp-2 text-sm text-gray-500" title={uiKnown(license.message)}>
                  {ui("dashboard.backupsOfThisTenantNeed")}
                </p>
              </>
            ) : (
              <>
                <BigValue className="mt-1">{ui("dashboard.unchecked")}</BigValue>
                <p className="mt-1 text-sm text-gray-500">{ui("common.licenseCheckedAtFirstUse")}</p>
              </>
            )}
            <div className="mt-auto pt-5">
              <span className="inline-flex h-9 items-center justify-center rounded-full border border-input bg-background px-3 text-sm font-medium">
                {license?.entitled ? ui("dashboard.manageLicense") : ui("common.checkLicense")}
              </span>
            </div>
          </Tile>
        </Link>

        {/* Storage and sign-in */}
        <Tile aria-label={ui("common.storage")}>
          <div className="flex items-start justify-between gap-3">
            <TileIcon icon={HardDrive} />
            {isLocal && <Chip tone="coral">{ui("dashboard.encrypted")}</Chip>}
          </div>
          <TileLabel className="mt-6">{ui("common.storage")}</TileLabel>
          <BigValue className="mt-1 truncate text-2xl" >{isLocal ? ui("dashboard.thisDevice") : storageLabel(tenant.resources?.storageAccountName)}</BigValue>
          <dl className="mt-auto grid gap-3 pt-5">
            <Fact label={ui("dashboard.signedInAs")}>
              {account ? account.username : accountsError ? <span className="text-red-600" title={uiKnown(accountsError)}>{ui("common.couldNotBeChecked")}</span> : accounts === null ? ui("common.checking") : <span className="text-amber-800">{ui("common.notSignedIn")}</span>}
            </Fact>
          </dl>
        </Tile>

        {/* Recent activity */}
        {/* Baseline score */}
        <BaselineScoreTile tenant={tenant} plan={plan} />

        <Tile className="md:col-span-2 xl:col-span-2" aria-label={ui("dashboard.recentActivity")}>
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-xl font-light tracking-tight text-gray-900">{ui("dashboard.recentActivity")}</h2>
            <ViewAllActivityButton plan={plan} auditLog={license?.auditLog} />
          </div>
          <div className="mt-4 flex flex-1 flex-col">
            {statsLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
              </div>
            ) : recentActivities.length === 0 ? (
              <div className="flex flex-1 items-center justify-center rounded-2xl bg-gray-100 px-4 py-8 text-center text-sm text-gray-500">
                {ui("dashboard.noRecentActivity")}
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
                          <p className="truncate text-sm font-medium text-gray-900">{activity.actionHeading ? uiKnown(activity.tenant) : activity.tenant}</p>
                          <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">
                            {ui(activityLabels[activity.type] ?? activity.type)}
                          </span>
                        </div>
                        <span className="whitespace-nowrap text-xs text-gray-500">
                          {relativeTime(activity.time, nowDate)}
                        </span>
                      </div>
                      <p className="mt-0.5 text-sm text-gray-600">{uiKnown(activity.message)}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Tile>

        {/* Quick actions */}
        <Tile className="md:col-span-2 xl:col-span-1" aria-label={ui("dashboard.quickActions")}>
          <h2 className="text-xl font-light tracking-tight text-gray-900">{ui("dashboard.quickActions")}</h2>
          <div className="mt-4 grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-2">
            {quickActions.map((action) => (
              <button
                key={action.href}
                type="button"
                onClick={() => router.push(action.href)}
                className="group flex flex-col items-center gap-2 rounded-2xl p-3 text-center transition-colors hover:bg-gray-50"
              >
                <span className="inline-flex size-11 items-center justify-center rounded-full border border-gray-200 text-gray-700 transition-colors group-hover:border-coral-300 group-hover:text-blue-700">
                  <action.icon className="h-5 w-5" />
                </span>
                <span className="text-xs font-medium text-gray-900">{ui(action.label)}</span>
              </button>
            ))}
          </div>
        </Tile>
      </div>
    </div>
  )
}

export default function DashboardPage() {
  const ui = useUiText()
  return (
    <Suspense fallback={<div className="p-6">{ui("common.loading2")}</div>}>
      <DashboardContent />
    </Suspense>
  )
}
