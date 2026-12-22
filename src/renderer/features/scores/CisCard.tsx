import { uiPercent, uiSource, useUiText } from "@desktop/lib/i18n"
import { Link } from "react-router-dom"
import { ArrowUpRight } from "lucide-react"
import { Button } from "~/components/ui/button"
import { formatDate } from "./api"
import { cardExclusions, cisCardPath, type CisScoreCard } from "./cis"

export const CIS_CARD_NOTE = uiSource("scores.cisChecksConfigurationSettingsIn")

/** One saved CIS benchmark with the same headline rate as the CIS page, linking to that benchmark there. */
export function CisCard({ card }: { card: CisScoreCard }) {
  const ui = useUiText()
  return (
    <section aria-label={ui("scores.benchmarkReadiness", { benchmark: card.title })} className="flex flex-col gap-4 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      <div>
        <h3 className="text-lg font-medium text-gray-900">{card.title}</h3>
        <p className="mt-0.5 text-sm text-gray-500">{card.version ? ui("scores.cisBenchmarksVersionVersionNewest", { version: card.version, assessedAt: formatDate(card.assessedAt) }) : ui("scores.cisBenchmarksNewestSavedAssessment", { assessedAt: formatDate(card.assessedAt) })}</p>
      </div>
      <div className="flex flex-wrap gap-x-8 gap-y-3">
        {card.levels.map((level) => (
          <div key={level.level}>
            <p className="text-sm text-gray-500">{level.basis === "recommendations" ? ui("common.levelLevelRecommendationPassRate", { level: level.level }) : ui("common.levelLevelSettingsPassRate", { level: level.level })}</p>
            <p className="text-gray-900 tabular-nums">
              <span className="text-4xl font-light tracking-tight">{level.rate === null ? ui("common.notAvailable") : uiPercent(level.rate)}</span>
            </p>
            {level.withExclusions !== null && <p className="text-sm text-gray-700">{cardExclusions(level)}<span className="block text-xs text-gray-500">{ui("common.exclusionsAsOfExclusionsAs", { exclusionsAsOf: formatDate(`${level.exclusionsAsOf}T00:00:00`) })}</span></p>}
          </div>
        ))}
        {card.levels.length === 0 && <p className="text-sm text-gray-600">{ui("scores.noLevelCouldBeRead")}</p>}
      </div>
      <p className="text-xs text-gray-500">{ui(CIS_CARD_NOTE)}</p>
      <div className="mt-auto">
        <Button asChild variant="ghost" size="sm">
          <Link to={cisCardPath(card)}>
            {ui("scores.openCisBenchmarks")}
            <ArrowUpRight className="h-4 w-4" />
          </Link>
        </Button>
      </div>
    </section>
  )
}
