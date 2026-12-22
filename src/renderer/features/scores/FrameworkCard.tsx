import { UiText, uiKnown, useUiText } from "@desktop/lib/i18n"
import { Link } from "react-router-dom"
import { ArrowUpRight, ListTree } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Chip } from "~/components/dashboard/tiles"
import type { FrameworkScore } from "./api"
import { ageText, formatDate, formatPercent, formatScore, scopeLabel } from "./api"
import { Trend } from "./Trend"
import { complianceText, knownSentences, priorityText } from "../../lib/compliance-text"

const PRIORITY_TONE = { critical: "danger", high: "warning", medium: "neutral", low: "neutral" } as const

const scoreParts = { score: <span className="text-4xl font-light tracking-tight" />, coverage: <span className="text-lg font-light text-gray-700" /> }

/** One framework's score from its newest saved comparison, with coverage and top gaps. */
export function FrameworkCard({ score, tenantName, onDrillDown, selected }: { score: FrameworkScore; tenantName: string; onDrillDown: () => void; selected: boolean }) {
  const ui = useUiText()
  const latest = score.latest
  if (!latest) return null
  const { identity, freshness } = latest
  const scored = latest.score.state === "scored"
  const counts = latest.score.counts
  const age = ageText(freshness.assessedAt, freshness.ageDays)
  const total = counts.matching + counts.different + counts.missing + counts.unknown + counts.outsideScope
  return (
    <section aria-label={ui("scores.frameworkScore", { framework: identity.frameworkName })} className="flex flex-col gap-5 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-lg font-medium text-gray-900">{identity.frameworkName}</h3>
          <p className="mt-0.5 text-sm text-gray-500">
            {ui("scores.versionVersionProfileMappingMapping", { version: identity.frameworkVersion, profile: uiKnown(identity.profile), mapping: identity.rulesetVersion })}
            {latest.versionDetail && <span className="block break-all font-mono text-xs">{uiKnown(latest.versionDetail)}</span>}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {freshness.stale && <Chip tone="warning" title={ui("scores.olderThanTheStaleLimit")}>{ui("common.stale")}</Chip>}
          {latest.incompleteCollection.length > 0 && <Chip tone="warning" title={latest.incompleteCollection.map((entry) => complianceText(entry)).join("; ")}>{ui("common.partialCollection")}</Chip>}
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-x-8 gap-y-3">
        <div>
          <p className="text-sm text-gray-500">{ui("scores.technicalScore")}</p>
          {scored ? (
            <p className="text-gray-900 tabular-nums" aria-label={ui("scores.technicalScoreScore", { score: formatScore(latest.score) })}>
              {latest.score.coverage === null
                ? <UiText id="scores.scoreCoverageUnknown" values={{ score: formatPercent(latest.score.score) }} components={scoreParts} />
                : <UiText id="scores.scoreOnCoverageCoverage" values={{ score: formatPercent(latest.score.score), coverage: formatPercent(latest.score.coverage) }} components={scoreParts} />}
            </p>
          ) : (
            <p className="text-4xl font-light tracking-tight text-gray-900">{ui("common.notScored")}</p>
          )}
          {!scored && <p className="mt-1 max-w-xs text-sm text-gray-600">{uiKnown(latest.score.reason)}</p>}
        </div>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
          <div>
            <dt className="text-gray-500">{ui("common.unknown")}</dt>
            <dd className="font-medium text-gray-900 tabular-nums">{counts.unknown}</dd>
          </div>
          <div>
            <dt className="text-gray-500" title={latest.unit === "setting" ? ui("scores.validatedPoliciesWithADifferent") : ui("scores.countedDifferentPlusCountedMissing")}>{latest.unit === "setting" ? ui("scores.policiesWithGaps") : ui("scores.gaps")}</dt>
            <dd className="font-medium text-gray-900 tabular-nums">{latest.gapCount}</dd>
          </div>
        </dl>
      </div>

      <p className="text-xs text-gray-500">
        {latest.unit === "setting"
          ? ui("scores.countSettingsCountedMatchingMatching", { count: total, ...counts })
          : ui("scores.countCapabilitiesCountedMatchingMatching", { count: total, ...counts })}
        {latest.uncheckedReferences > 0 && ` ${ui("scores.countOfTheUnknownAre", { count: latest.uncheckedReferences })}`}{" "}
        {age
          ? ui("scores.tenantTenantAssessedAssessedAt", { tenant: tenantName, assessedAt: formatDate(freshness.assessedAt), age, scope: scopeLabel(identity.platforms) })
          : ui("scores.tenantTenantAssessedAssessedAtScope", { tenant: tenantName, assessedAt: formatDate(freshness.assessedAt), scope: scopeLabel(identity.platforms) })}
      </p>

      <Trend score={score} />
      {score.message && <p className="text-xs text-gray-500">{knownSentences(score.message)}</p>}

      {latest.topGaps.length > 0 && (
        <div>
          <p className="text-xs font-medium text-gray-500">{ui("scores.topActionableGaps")}</p>
          <ul className="mt-2 divide-y divide-gray-100 dark:divide-gray-800">
            {latest.topGaps.map((gap) => (
              <li key={gap.key} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="min-w-0 text-gray-800">
                  {uiKnown(gap.capabilityName)}
                  <span className="block text-xs text-gray-500">{ui("scores.countedAsCountControls", { count: gap.controls.length, countedAs: uiKnown(gap.countedAs) })}</span>
                </span>
                <span className="flex gap-1.5">
                  {gap.mixed && <Chip tone="warning" title={ui("scores.anAssignedPolicyMatchesPart")}>{ui("scores.mixedEvidence")}</Chip>}
                  <Chip tone={PRIORITY_TONE[gap.ranking.level]} title={gap.ranking.reasons.map((entry) => uiKnown(entry)).join(" ")}>{priorityText(gap.ranking.level)}</Chip>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-auto flex flex-wrap gap-2">
        <Button type="button" variant={selected ? "default" : "outline"} size="sm" onClick={onDrillDown} aria-pressed={selected}>
          <ListTree className="h-4 w-4" />
          {ui("scores.howThisScoreIsCounted")}
        </Button>
        <Button asChild variant="ghost" size="sm">
          <Link to={score.frameworkId.startsWith("oib-") ? "/portal/oib/validate" : `/portal/frameworks/${score.frameworkId}`}>
            {ui("scores.openComparison")}
            <ArrowUpRight className="h-4 w-4" />
          </Link>
        </Button>
      </div>
    </section>
  )
}
