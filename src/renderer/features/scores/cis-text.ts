import { uiKnown, uiPercent, uiText } from "@desktop/lib/i18n"
import { coverageSourceLabel, formatRate, levelCheckCounts, ratePercent, type CisHeadline, type CisLevelReadiness, type ListedException } from "../../../shared/frameworks/cis-readiness"
import { cisRunHeading, type CisRunPhase } from "../../../shared/frameworks/cis-run"
import { adjustedTrendRate, trendRate, type CisTrendLevel } from "../../../shared/frameworks/cis-trend"
import type { FindingPolicyGroup } from "../../../shared/frameworks/cis-display"

export const rateText = (rate: number | null): string => {
  const value = ratePercent(rate)
  return value === null ? uiKnown(formatRate(rate)) : uiPercent(value)
}

export function exclusionsLabel(head: Pick<CisHeadline, "basis" | "rate" | "adjusted" | "exclusions">, percent: (rate: number) => string = rateText): string | null {
  if (head.adjusted === null || !head.exclusions) return null
  if (head.basis === "recommendations" && head.adjusted === head.rate) return uiText("scores.countExclusionsNoRecommendationFully", { count: head.exclusions })
  return uiText("scores.rateWithCountExclusions", { count: head.exclusions, rate: percent(head.adjusted) })
}

export function trendExclusionsLabel(level: CisTrendLevel): string | null {
  return exclusionsLabel({ basis: level.basis ?? "settings", rate: trendRate(level), adjusted: level.exclusions ? adjustedTrendRate(level) : null, exclusions: level.exclusions ?? 0 })
}

export function unassignedLabel(level: Pick<CisLevelReadiness, "present" | "presentInUnassigned">): string | null {
  if (level.presentInUnassigned === null) return null
  return uiText("scores.unassignedOfCountPresentSettings", { count: level.present, unassigned: level.presentInUnassigned })
}

export function levelCheckLabel(level: Parameters<typeof levelCheckCounts>[0] & Pick<CisLevelReadiness, "level">): string {
  const { checked, manual, total } = levelCheckCounts(level)
  if (total !== null) {
    if (!manual) return uiText("scores.levelLevelTenuvaultChecksAll", { count: checked, level: level.level })
    return `${uiText("scores.levelLevelTenuvaultChecksChecked", { count: total, checked, level: level.level })} ${uiText("scores.theOtherCountNeedA", { count: manual })}`
  }
  const rest = !manual ? uiText("scores.recommendationsOutsideThePackIncluding")
    : checked ? uiText("scores.theOtherCountListedHere", { count: manual })
    : uiText("scores.theCountManualRecommendationsListed", { count: manual })
  return `${checked
    ? uiText("scores.levelLevelTenuvaultChecksCount", { count: checked, level: level.level })
    : uiText("scores.levelLevelTenuvaultComparesThe", { level: level.level })} ${rest}`
}

export function coverageLabel(level: Pick<CisLevelReadiness, "level" | "coverage" | "assessedAutomated" | "denominator" | "coverageSource" | "enumerated" | "denominatorIdentifiers">): string {
  if (level.denominator === null && (level.denominatorIdentifiers ?? []).length) return uiText("scores.noPolicyPackForLevel", { level: level.level })
  if (level.denominator === null) return uiText("scores.coverageOfTheFullBenchmark")
  if (level.coverage === null) return uiText("scores.coverageOfTheFullBenchmarkIs", { level: level.level })
  const coverage = uiText("scores.coverageRateAssessedOfTotal", { rate: rateText(level.coverage), assessed: level.assessedAutomated, total: level.denominator, source: uiKnown(coverageSourceLabel(level.coverageSource)) })
  return level.enumerated === 0 && !level.assessedAutomated ? `${coverage} ${uiText("scores.thePackPoliciesDoNot")}` : coverage
}

export function exclusionNote(item: Pick<ListedException, "exception" | "state" | "note" | "usedElsewhere">): string | null {
  if (!item.note) return null
  if (item.state !== "in-use" && item.usedElsewhere.length) return uiText("scores.notUsedByThisAssessment", { uses: item.usedElsewhere.join(", ") })
  return item.state === "version" ? uiText("scores.notInUseVersionVersion", { version: item.exception.version }) : uiKnown(item.note)
}

export function statusMixLabel(counts: FindingPolicyGroup["counts"]): string {
  return [
    counts.Present && uiText("scores.countPresent", { count: counts.Present }),
    counts.Different && uiText("common.countDifferent", { count: counts.Different }),
    counts.Missing && uiText("common.countMissing", { count: counts.Missing }),
    counts.Review && uiText("scores.countReview", { count: counts.Review }),
  ].filter(Boolean).join(", ")
}

export function trendSummaryLabel(latest: { assessedAt: string; levels: CisTrendLevel[] } | undefined, count: number, formatDate: (value: string) => string): string {
  if (!latest?.levels.length) return uiText("scores.trendNotAvailableYet")
  const values = { rates: latest.levels.map(level => uiText("common.levelLevelRate", { level: level.level, rate: rateText(trendRate(level)) })).join(", "), date: formatDate(latest.assessedAt) }
  return count === 1 ? uiText("scores.trendRatesOnDateFirst", values) : uiText("scores.trendRatesOnDateCount", { ...values, count })
}

export function runHeadingText(phase: CisRunPhase, rerun: boolean): string {
  if (!rerun) return uiKnown(cisRunHeading(phase))
  switch (phase) {
    case "connecting": return uiText("scores.reRunningAssessmentConnectingTo")
    case "reading": return uiText("scores.reRunningAssessmentReadingTenant")
    case "comparing": return uiText("scores.reRunningAssessmentComparingWith")
    case "saving": return uiText("scores.reRunningAssessmentSavingThe")
    case "done": return uiText("scores.reRunningAssessmentAssessmentComplete")
    case "failed": return uiText("scores.reRunningAssessmentAssessmentFailed")
  }
}

export function settingLine(line: string): string {
  const match = /^(\s*(?:.*?: )??)(Selected option|Value): (.*)$/s.exec(line)
  if (!match) return uiKnown(line)
  return `${match[1]}${match[2] === "Value" ? uiText("scores.valueValue", { value: match[3] }) : uiText("scores.selectedOptionValue", { value: match[3] })}`
}
