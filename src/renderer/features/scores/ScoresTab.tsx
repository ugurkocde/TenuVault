import { UiText, uiKnown, useUiText } from "@desktop/lib/i18n"
import { useEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import type { Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import type { FeatureTabProps } from "../types"
import { freshData, groupUnavailable, loadCisWorkspace, loadSummary, namesLabel } from "./api"
import { FrameworkCard } from "./FrameworkCard"
import { PortfolioScores } from "./PortfolioScores"
import { ComplianceScoringNotice } from "../../components/ComplianceScoringNotice"
import { ScoreDetail } from "./ScoreDetail"
import { GovernanceExportButtons } from "../shared/GovernanceExportButtons"
import { knownSentences } from "../../lib/compliance-text"
import { scoresCsv, scoresJson } from "../shared/governance-export"
import { invalidateScores } from "./invalidate"
import { cisScoreCards } from "./cis"
import { CisCard } from "./CisCard"
import { canUse } from "../../components/PlanGate"
import { FreshnessStrip } from "../governance/FreshnessStrip"

/**
 * Baseline scores (#137), projected from the comparisons saved on the Frameworks page. Scores
 * are computed on request and never stored, so without the plan there are no stored records
 * to show and the hub's locked preview stands alone.
 */
export default function ScoresTab({ tenant, plan, allowed }: FeatureTabProps) {
  const ui = useUiText()
  const client = useQueryClient()
  // One detail panel at a time, opened from a card or from the portfolio.
  const [drill, setDrill] = useState<{ tenant: Tenant; frameworkId: string } | null>(null)
  const detailRef = useRef<HTMLDivElement>(null)
  const tenantId = tenant.credentials?.tenantId
  const query = useQuery({ queryKey: ["scores-summary", tenantId], queryFn: () => loadSummary(tenant), enabled: allowed })
  // CIS Benchmarks cards follow the plan, like the CIS page: Pro and MSP include them.
  const cisAccess = canUse(plan, "baselineAllPlatforms")
  // CIS assessments change on the CIS page, which does not notify this tab, so the workspace is
  // read fresh every time the tab opens and cards show only once that read is in.
  const cisEnabled = allowed && cisAccess && !!tenantId
  const cis = useQuery({ queryKey: ["scores-cis", tenantId], queryFn: () => loadCisWorkspace(tenantId!), enabled: cisEnabled, staleTime: 0, refetchOnMount: "always" })
  const [mountedAt] = useState(() => Date.now())
  const cisFresh = freshData(cis, mountedAt)
  const cisCards = useMemo(() => (tenantId ? cisScoreCards(cisAccess, cisFresh, tenantId) : []), [cisAccess, cisFresh, tenantId])
  const drillKey = drill ? `${drill.tenant.credentials?.tenantId}:${drill.frameworkId}` : null
  useEffect(() => {
    if (drillKey) detailRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" })
  }, [drillKey])
  if (!allowed) return null

  // Scores show only from a successful read; after a failed refresh the old scores and exports
  // are hidden behind the error with Retry instead of shown as current.
  const summary = freshData(query)
  const frameworks = summary?.frameworks ?? []
  const assessed = frameworks.filter((framework) => framework.latest).sort((a, b) => Date.parse(b.latest!.freshness.assessedAt) - Date.parse(a.latest!.freshness.assessedAt))
  const unavailable = frameworks.filter((framework) => framework.state === "unavailable")
  const historyOnly = frameworks.filter((framework) => framework.state === "history-only")
  const notAssessed = frameworks.filter((framework) => framework.state === "not-assessed")
  const refresh = () => invalidateScores(client)
  const toggle = (frameworkId: string) => setDrill((current) => (current && current.frameworkId === frameworkId && current.tenant.credentials?.tenantId === tenantId ? null : { tenant, frameworkId }))

  return (
    <div className="space-y-6">
      <ComplianceScoringNotice key={tenantId} changed={summary?.scoringChanged === true} />
      <section aria-label={ui("scores.howScoresWork")} className="flex flex-wrap items-start justify-between gap-4 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <div className="max-w-3xl space-y-2 text-sm text-gray-600">
          <FreshnessStrip source={ui("scores.savedFrameworkComparisonsAndOpenintunebaseline")} at={assessed[0]?.latest?.freshness.assessedAt ?? null} stale={assessed.some((framework) => framework.latest!.freshness.stale)} staleLabel={ui("scores.someScoresStale")} />
          <details>
            <summary className="cursor-pointer font-medium text-gray-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">{ui("scores.howScoresWork")}</summary>
            <div className="mt-2 space-y-2">
              <p>{uiKnown(summary?.formula) ?? ui("scores.scoresComeFromSavedNative")}</p>
              <p>
                {ui("scores.theScoreIsShownWith")}
              </p>
              <p>
                {ui("scores.aScoreComparesIntuneAnd", { days: summary?.staleAfterDays ?? 30 })}
              </p>
            </div>
          </details>
        </div>
        <div className="flex flex-wrap items-start gap-2">
          <GovernanceExportButtons kind="scores" tenantName={summary?.tenantName ?? tenant.name} disabled={frameworks.length === 0} buildCsv={() => scoresCsv(frameworks)} buildJson={(exportedAt) => scoresJson(frameworks, summary?.tenantName ?? tenant.name, exportedAt)} />
          <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={query.isFetching}>
            <RefreshCw className={query.isFetching ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
            {ui("common.refresh")}
          </Button>
        </div>
      </section>

      {query.isLoading && <div className="h-40 animate-pulse rounded-3xl bg-card" />}
      {query.status === "error" && (
        <section aria-label={ui("scores.scoresUnavailable")} className="flex flex-wrap items-start justify-between gap-3 rounded-3xl bg-card p-6 text-sm text-red-700">
          <p>{query.error instanceof Error ? uiKnown(query.error.message) : ui("scores.scoresCouldNotBeLoaded")}</p>
          <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={query.isFetching}>
            {ui("common.retry")}
          </Button>
        </section>
      )}

      {summary && assessed.length === 0 && unavailable.length === 0 && historyOnly.length === 0 && (
        <section className="rounded-3xl bg-card p-6 text-sm text-gray-600">
          <UiText id="scores.noSavedFrameworkComparisonOr" components={{ a: <Link to="/portal/frameworks" className="font-medium text-gray-900 underline underline-offset-2" />, a1: <Link to="/portal/oib/validate" className="font-medium text-gray-900 underline underline-offset-2" /> }} />
        </section>
      )}

      {assessed.length > 0 && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {assessed.map((framework) => (
            <FrameworkCard key={framework.frameworkId} score={framework} tenantName={summary?.tenantName ?? tenant.name} selected={!!drill && drill.frameworkId === framework.frameworkId && drill.tenant.credentials?.tenantId === tenantId} onDrillDown={() => toggle(framework.frameworkId)} />
          ))}
        </div>
      )}

      {drill && (
        <div ref={detailRef}>
          <ScoreDetail key={drillKey} tenant={drill.tenant} frameworkId={drill.frameworkId} onClose={() => setDrill(null)} />
        </div>
      )}

      {cisCards.length > 0 && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {cisCards.map((card) => <CisCard key={card.key} card={card} />)}
        </div>
      )}
      {cisEnabled && !cisFresh && cis.isFetching && <div aria-label={ui("scores.loadingSavedCisAssessments")} className="h-40 animate-pulse rounded-3xl bg-card" />}
      {cisEnabled && cis.status === "error" && !cis.isFetching && (
        <section aria-label={ui("scores.cisAssessmentsUnavailable")} className="flex flex-wrap items-start justify-between gap-3 rounded-3xl bg-card p-6 text-sm text-red-700">
          <p>{cis.error instanceof Error ? uiKnown(cis.error.message) : ui("scores.theSavedCisAssessmentsCouldNot")}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void cis.refetch()}>
            {ui("common.retry")}
          </Button>
        </section>
      )}

      {historyOnly.length > 0 && (
        <section aria-label={ui("scores.savedResultsWithoutAScore")} className="rounded-3xl bg-card p-6 text-sm text-gray-700">
          <p className="font-medium text-gray-900">{ui("scores.savedResultsWithoutAScore")}</p>
          <ul className="mt-2 space-y-1.5">
            {historyOnly.map((framework) => (
              <li key={framework.frameworkId}>
                <Link to={framework.frameworkId.startsWith("oib-") ? "/portal/oib/validate" : `/portal/frameworks/${framework.frameworkId}`} className="font-medium text-gray-900 underline underline-offset-2">
                  {framework.frameworkName}
                </Link>
                : {knownSentences(framework.message)}
              </li>
            ))}
          </ul>
        </section>
      )}

      {unavailable.length > 0 && (
        <section aria-label={ui("scores.unavailableFrameworks")} className="rounded-3xl bg-amber-50 p-6 text-sm text-amber-900">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <p className="font-medium">{ui("scores.someSavedResultsCouldNot")}</p>
              {groupUnavailable(unavailable).map((group) => (
                <p key={group.message}>
                  {namesLabel(group.names)}: {uiKnown(group.message)}
                </p>
              ))}
            </div>
            <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={query.isFetching}>
              {ui("common.retry")}
            </Button>
          </div>
        </section>
      )}

      {assessed.length > 0 && notAssessed.length > 0 && (
        <p className="text-sm text-gray-500">{ui("scores.notAssessedYetNoScore", { frameworks: notAssessed.map((framework) => framework.frameworkName).join(", ") })}</p>
      )}

      <PortfolioScores tenant={tenant} plan={plan} onDrill={(target, frameworkId) => setDrill({ tenant: target, frameworkId })} />
    </div>
  )
}
