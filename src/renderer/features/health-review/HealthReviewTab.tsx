import { type UiKey, uiKnown, uiLocale, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { PausedOnCommunity } from "../../components/PausedOnCommunity"
import { Link } from "react-router-dom"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Clock, Play } from "lucide-react"
import { BigValue, Chip, Tile, TileLabel } from "~/components/dashboard/tiles"
import { Button } from "~/components/ui/button"
import { toast } from "../../lib/toast"
import { startBackgroundTask, useBackgroundTask } from "../../lib/background-tasks"
import type { FeatureTabProps } from "../types"
import { evidenceAge, formatTime, healthApi, OUTCOME_LABELS, STALE_EVIDENCE_DAYS, type Finding, type Status } from "./api"
import { EndpointsPanel } from "./EndpointsPanel"
import { FindingsList } from "./FindingsList"
import { PortfolioHealth } from "./PortfolioHealth"

const INTERVALS = [6, 12, 24, 48, 168]

/**
 * Health review (#147): scheduled review of stale backups, with opt-in
 * notifications. Without the feature it shows only stored results,
 * read-only, and nothing when there are none.
 */
export default function HealthReviewTab({ tenant, plan, allowed }: FeatureTabProps) {
  const ui = useUiText()
  const tenantId = tenant.credentials?.tenantId
  const client = useQueryClient()
  const status = useQuery({ queryKey: ["health-status", tenantId], queryFn: () => healthApi.status(tenant), enabled: !!tenantId })
  const findings = useQuery({ queryKey: ["health-findings", tenantId], queryFn: () => healthApi.findings(tenant), enabled: !!tenantId })
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["health-status", tenantId] })
    void client.invalidateQueries({ queryKey: ["health-findings", tenantId] })
  }
  // The review runs as a background task, so it keeps going and stays visible in the activity
  // panel while the admin works elsewhere; coming back here shows it still running.
  const reviewKey = tenantId ? `health-review:${tenantId.toLowerCase()}` : undefined
  const reviewTask = useBackgroundTask(reviewKey)
  const reviewing = reviewTask?.status === "running"
  const startReview = () => {
    if (!reviewKey) return
    startBackgroundTask(reviewKey, { title: () => ui("common.healthReview"), detail: () => ui("healthReview.reviewingBackupsOfTenantName", { tenantName: tenant.name }), href: "/portal/operations/health-review", tenantId }, async () => {
      try {
        const result = await healthApi.run(tenant)
        const outcome = () => `${reviewOutcome(result.run.status)} ${uiKnown(result.run.summary)}`
        // A run that could not read the tenant at all is a failure, not a completed review.
        if (result.run.status === "could-not-authenticate" || result.run.status === "failed") throw new Error(outcome())
        return outcome
      } finally {
        refresh()
      }
    })
  }
  const schedule = useMutation({
    mutationFn: (body: { enabled?: boolean; intervalHours?: number }) => healthApi.schedule(tenant, body),
    onError: (error) => toast(error instanceof Error ? uiKnown(error.message) : ui("healthReview.theScheduleCouldNotBe"), "error"),
    onSettled: refresh,
  })

  const data = status.data
  const stored = findings.data ?? []
  if (!allowed) {
    if (!data?.schedule?.enabled && !data?.lastRun && stored.length === 0) return null
    return (
      <div className="space-y-4">
        {plan === "community" && data?.schedule?.enabled && <PausedOnCommunity />}
        {data && <StatusTiles status={data} findings={stored} />}
        <FindingsList tenant={tenant} findings={stored} lastRun={data?.lastRun} load={findings} readOnly onChanged={refresh} />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {status.error && <p className="text-sm text-red-700" role="alert">{status.error instanceof Error ? uiKnown(status.error.message) : ui("healthReview.statusCouldNotBeLoaded")}</p>}
      {data && <StatusTiles status={data} findings={stored} review={{ run: startReview, running: reviewing }} />}

      <Tile aria-labelledby="health-schedule-heading" className="gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 id="health-schedule-heading" className="flex items-center gap-2 text-lg font-medium text-gray-900">
              <Clock className="h-4 w-4 text-gray-500" aria-hidden="true" />
              {ui("common.schedule")}
            </h3>
            <p className="max-w-3xl text-sm text-gray-600">{uiKnown(data?.readiness.note)}</p>
          </div>
          <Button type="button" onClick={startReview} disabled={reviewing}>
            <Play className="h-4 w-4" aria-hidden="true" />
            {reviewing ? ui("healthReview.reviewingInBackground") : ui("healthReview.reviewNow")}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <label className="flex items-center gap-2 text-gray-800">
            <input
              type="checkbox"
              className="size-4 accent-coral-600"
              checked={data?.schedule?.enabled ?? false}
              disabled={schedule.isPending || !data}
              onChange={(event) => schedule.mutate({ enabled: event.target.checked })}
            />
            {ui("healthReview.reviewOnASchedule")}
          </label>
          <label className="flex items-center gap-2 text-gray-700">
            {ui("common.every")}
            <select
              className="h-9 rounded-full border border-gray-200 bg-white px-3 text-sm text-gray-900 dark:bg-input/30"
              value={data?.schedule?.intervalHours ?? 24}
              disabled={schedule.isPending || !data}
              onChange={(event) => schedule.mutate({ intervalHours: Number(event.target.value) })}
            >
              {INTERVALS.map((hours) => (
                <option key={hours} value={hours}>{hours === 168 ? ui("healthReview.7Days") : ui("healthReview.countHours", { count: hours })}</option>
              ))}
            </select>
          </label>
        </div>
        {data && (
          <p className="text-xs text-gray-500">
            {ui("healthReview.thresholdsBackupsHealthyBelowBackup", { backupWarningHours: data.thresholds.backupWarningHours, backupCriticalHours: data.thresholds.backupCriticalHours })}
          </p>
        )}
      </Tile>

      <FindingsList tenant={tenant} findings={stored} lastRun={data?.lastRun} load={findings} onChanged={refresh} />
      <EndpointsPanel tenant={tenant} endpoints={data?.endpoints ?? []} onChanged={refresh} />
      <PortfolioHealth tenant={tenant} plan={plan} />
    </div>
  )
}

function reviewOutcome(status: string): string {
  switch (status) {
    case "completed": return uiText("healthReview.reviewCompleted")
    case "partial": return uiText("healthReview.reviewPartialSomeEvidenceCould")
    case "could-not-authenticate": return uiText("healthReview.reviewCouldNotAuthenticate")
    case "not-licensed": return uiText("healthReview.reviewSkippedNotLicensed")
    case "failed": return uiText("healthReview.reviewFailed")
    default: return uiText("healthReview.reviewStatus", { status })
  }
}

/** Where stale evidence is refreshed, by the screen a finding links to. */
const REFRESH_LABELS: Record<string, UiKey> = { "/portal/governance/hygiene": uiSource("healthReview.scanTheLatestBackupIn") }

export function StatusTiles({ status, findings, review, now }: { status: Status; findings: Finding[]; review?: { run: () => void; running: boolean }; now?: number }) {
  const ui = useUiText()
  const { schedule, readiness, lastRun, counts } = status
  const open = counts.critical + counts.high + counts.medium + counts.low
  const tone = readiness.state === "ready" ? "success" : readiness.state === "disabled" ? "neutral" : "warning"
  const evidence = evidenceAge(findings, now)
  return (
    <div className="space-y-4">
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
      <Tile>
        <TileLabel>{ui("healthReview.lastReview")}</TileLabel>
        <BigValue className="text-xl">{formatTime(schedule?.lastReviewAt ?? lastRun?.finishedAt)}</BigValue>
        {lastRun && <p className="mt-2 text-sm text-gray-600">{uiKnown(OUTCOME_LABELS[lastRun.status] ?? lastRun.status)}{lastRun.trigger === "catch-up" ? `, ${ui("healthReview.catchUpAfterCountMissed", { count: lastRun.missedWindows })}` : ""}</p>}
      </Tile>
      <Tile>
        <TileLabel>{ui("healthReview.evidenceFrom")}</TileLabel>
        <BigValue className="text-xl">{evidence.oldest ? new Date(evidence.oldest).toLocaleDateString(uiLocale(), { dateStyle: "medium" }) : ui("healthReview.noDatedEvidence")}</BigValue>
        {evidence.ageDays !== null && <p className="mt-2 text-sm text-gray-600">{evidence.ageDays === 0 ? ui("healthReview.oldestEvidenceOfTheOpen") : ui("healthReview.oldestEvidenceOfTheOpenFindings", { count: evidence.ageDays })}</p>}
        {evidence.stale > 0 && <div className="mt-2"><Chip tone="warning">{ui("common.stale")}</Chip></div>}
      </Tile>
      <Tile>
        <TileLabel>{ui("healthReview.schedulingReadiness")}</TileLabel>
        <div className="mt-1"><Chip tone={tone}>{readiness.state === "ready" ? ui("common.ready") : readiness.state === "disabled" ? ui("common.off") : readiness.state === "sign-in-required" ? ui("common.signInRequired") : ui("common.notLicensed")}</Chip></div>
        <p className="mt-2 text-sm text-gray-600">{uiKnown(readiness.message)}</p>
        {schedule?.enabled && <p className="mt-1 text-sm text-gray-600">{ui("healthReview.nextDueDate", { date: formatTime(schedule.nextDueAt, ui("healthReview.now")) })}</p>}
      </Tile>
      <Tile>
        <TileLabel>{ui("healthReview.openFindings")}</TileLabel>
        <BigValue>{lastRun || open ? open : ui("common.unknown")}</BigValue>
        <p className="mt-2 text-sm text-gray-600">
          {ui("healthReview.criticalCriticalHighHighMedium", { critical: counts.critical, high: counts.high, medium: counts.medium, low: counts.low, unknown: counts.unknown })}
        </p>
      </Tile>
    </div>
    {evidence.stale > 0 && (
      <div role="status" aria-label={ui("healthReview.staleEvidence")} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-950">
        <span>
          {ui("healthReview.countOpenFindingsAreBased", { count: evidence.stale, days: STALE_EVIDENCE_DAYS, oldest: formatTime(evidence.oldest) })}
        </span>
        {evidence.staleLink && <Link to={evidence.staleLink} className="font-medium text-gray-900 underline underline-offset-2">{uiKnown(REFRESH_LABELS[evidence.staleLink]) ?? ui("healthReview.openTheSource")}</Link>}
        {review && <Button type="button" size="sm" variant="outline" onClick={review.run} disabled={review.running}>{review.running ? ui("healthReview.reviewing") : ui("healthReview.reviewNow")}</Button>}
      </div>
    )}
    </div>
  )
}
