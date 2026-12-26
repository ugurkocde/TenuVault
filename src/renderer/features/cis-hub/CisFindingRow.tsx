import { uiKnown, uiText, useUiText } from "@desktop/lib/i18n"
import { ChevronDown } from "lucide-react"
import { groupObservationsByValue, isSelectableFinding, settingDisplayName } from "../../../shared/frameworks/cis-display"
import { recommendationLabel, type PackRecommendation } from "../../../shared/frameworks/cis-recommendations"
import type { Finding, Observation } from "../../../shared/frameworks/policies"
import { summarizeSetting } from "../../../shared/frameworks/setting-summary"
import type { SettingNames } from "../../../shared/intune/drift"
import { settingLine } from "../scores/cis-text"

export function needsTargeting(finding: Finding): boolean {
  return finding.status === "Present" && !finding.observed.some(({ targeting }) =>
    targeting?.targets.some(target => target.kind === "allDevices" || target.kind === "allUsers" || (target.kind === "group" && target.groupId)))
}

export function openFinding(finding: Finding): boolean {
  return finding.status !== "Present" || needsTargeting(finding)
}

export function targetingText(observation: Observation): string {
  if (!observation.targeting || observation.targeting.state === "unavailable") return uiText("frameworks.targetingUnavailable")
  if (observation.targeting.state === "unassigned") return uiText("frameworks.targetingUnassigned")
  if (observation.targeting.state === "review") return uiText("frameworks.targetingAssignedNeedsReview")
  return uiText("frameworks.targetingAssigned")
}

/**
 * One CIS finding. Settings and choices show their display names from `names` when they were read,
 * with the raw setting id as secondary text; without names the raw values stay as they are.
 * `selectable` is false while a run streams partial results, which cannot be selected yet.
 */
export function CisFindingRow({ finding, recommendations, checked, disabled, onChange, onFix, onAssign, work, lockedFix, excluded = false, names, selectable = true }: { finding: Finding; recommendations: PackRecommendation[]; checked: boolean; disabled: boolean; onChange: () => void; work?: React.ReactNode; lockedFix?: React.ReactNode; onFix?: () => void; onAssign?: (policyId: string) => void; excluded?: boolean; names: SettingNames; selectable?: boolean }) {
  const ui = useUiText()
  const recommendation = recommendations.length > 2 ? ui("frameworks.recommendationAndCountMoreRecommendations", { recommendation: recommendationLabel(recommendations.slice(0, 1)), count: recommendations.length - 1 }) : recommendationLabel(recommendations)
  const colors = { Present: "bg-green-50 text-green-800", Missing: "bg-amber-50 text-amber-900", Different: "bg-red-50 text-red-800", Review: "bg-gray-100 text-gray-700" }
  const recommendedLines = summarizeSetting(finding.recommended, names)
  const groups = groupObservationsByValue(finding.observed, finding.recommended)
  const settingName = settingDisplayName(finding.settingId, names)
  return <div className="flex items-start gap-3 py-2.5">
    {/* A finding that can never be selected keeps the checkbox width, so every title starts at the same place. */}
    {selectable && (isSelectableFinding(finding)
      ? <input type="checkbox" aria-label={ui("frameworks.selectFindingSettingNameFrom", { settingName, policyName: finding.policyName })} checked={checked} disabled={disabled} onChange={onChange} className="mt-1 h-4 min-h-0 w-4 shrink-0" />
      : <span aria-hidden="true" data-checkbox-spacer="" className="mt-1 h-4 w-4 shrink-0" />)}
    <details className="group min-w-0 flex-1"><summary className="flex cursor-pointer list-none items-center gap-2.5 text-sm [&::-webkit-details-marker]:hidden">
        <span className={`w-[5.5rem] shrink-0 rounded-full px-2 py-0.5 text-center text-xs font-medium ${colors[finding.status]}`}>{uiKnown(finding.status)}</span>
        {needsTargeting(finding) && <span className="text-xs text-amber-800 dark:text-amber-300">{ui("frameworks.hubScopeReview")}</span>}
        {excluded && <span className="shrink-0 rounded-full bg-gray-200 px-2.5 py-0.5 text-xs font-medium text-gray-700">{ui("common.excluded")}</span>}
        <span className="min-w-0 flex-1">
          {recommendation && <span title={recommendation} className="block truncate font-medium text-gray-900">{recommendation}</span>}
          <span className={recommendation ? "block truncate text-xs text-gray-600" : "block truncate font-medium text-gray-800"}>{settingName}</span>
          <span title={finding.settingId} className="block truncate font-mono text-[11px] leading-4 text-gray-400">{finding.settingId}</span>
        </span>
        <ChevronDown className="h-4 w-4 shrink-0 text-gray-400 motion-safe:transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      {recommendations.length > 0 && <div className="mt-3"><p className="mb-1.5 text-xs font-semibold text-gray-600">{ui("frameworks.recommendations")}</p><ul className="space-y-0.5 text-xs leading-5 text-gray-700">{recommendations.map(item => <li key={item.id}><span className="font-medium">{item.id}</span> {item.title}</li>)}</ul></div>}
      <div className="mt-3 grid gap-x-6 gap-y-4 pb-2 lg:grid-cols-2">
        <div><p className="mb-1.5 text-xs font-semibold text-gray-600">{ui("common.recommendedConfiguration")}</p><ul className="space-y-1 border-l-2 border-gray-200 pl-3 text-xs leading-5 text-gray-700">{recommendedLines.map((line, index) => <li key={index} className="whitespace-pre-wrap break-words">{settingLine(line)}</li>)}</ul></div>
        <div><p className="mb-1.5 text-xs font-semibold text-gray-600">{ui("common.observedPoliciesAndConfiguration")}</p>{groups.length ? <div className="divide-y divide-gray-100">{groups.map(group => <div key={group.key} className="py-2 text-xs first:pt-0 last:pb-0"><div className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="min-w-0 truncate font-medium text-gray-800" title={group.policyNames.join(", ")}>{group.policyNames.join(", ")}</span>{group.observations.length > 1 && <span className="text-gray-500">{ui("frameworks.observationsCountPoliciesWithThis", { observationsCount: group.observations.length })}</span>}<span className={`ml-auto shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${group.matchesRecommended ? "bg-green-50 text-green-800" : "bg-red-50 text-red-800"}`}>{group.matchesRecommended ? ui("frameworks.matchesRecommended") : ui("frameworks.differs")}</span></div><ul className="mt-1.5 space-y-0.5 leading-5 text-gray-700">{summarizeSetting(group.value, names).map((line, index) => <li key={index} className="whitespace-pre-wrap break-words">{settingLine(line)}</li>)}</ul><p className="mt-1 text-gray-500">{group.observations.map(item => [item.policyName, targetingText(item)].join(" · ")).join(", ")}</p></div>)}</div> : <p className="text-xs leading-5 text-gray-600">{ui("frameworks.noMatchingRootSettingFound")}</p>}</div>
      </div>
      {work}
      {onAssign && finding.observed.map((item, index) => <button key={index} type="button" className="my-2 block text-sm font-medium text-blue-700 hover:underline" disabled={disabled} onClick={() => onAssign(item.policyId)}>{ui("oib.manageAssignments")} · {item.policyName}</button>)}
      {selectable && openFinding(finding) && <details className="my-3 rounded-2xl bg-gray-50 p-4 text-sm">
        <summary className="cursor-pointer font-medium">{ui("frameworks.hubManual")}</summary>
        <p className="mt-2">{needsTargeting(finding) ? ui("frameworks.hubManualScope") : finding.status === "Review" ? ui("frameworks.hubReview") : finding.status === "Missing" ? ui("frameworks.hubCreate") : ui("frameworks.hubEdit")}</p>
        {finding.status !== "Review" && finding.status !== "Present" && <p className="mt-2">{ui("frameworks.hubRecheck", { setting: settingName })}</p>}
      </details>}
      <details className="mt-3"><summary className="cursor-pointer text-xs font-medium text-gray-600">{ui("frameworks.rawGraphValues")}</summary><div className="mt-3 grid gap-3 xl:grid-cols-2"><div><p className="mb-2 text-xs font-semibold text-gray-600">{ui("common.recommendedConfiguration")}</p><pre className="max-h-72 overflow-auto rounded-2xl bg-gray-50 p-3 text-xs">{JSON.stringify(finding.recommended, null, 2)}</pre></div><div><p className="mb-2 text-xs font-semibold text-gray-600">{ui("common.observedPoliciesAndConfiguration")}</p><pre className="max-h-72 overflow-auto rounded-2xl bg-gray-50 p-3 text-xs">{finding.observed.length ? JSON.stringify(finding.observed, null, 2) : ui("frameworks.noMatchingRootSettingFound")}</pre></div></div></details>
    </details>
    {lockedFix && isSelectableFinding(finding) && !excluded && lockedFix}
    {onFix && isSelectableFinding(finding) && !excluded && <button type="button" className="shrink-0 rounded-full bg-primary px-4 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50" onClick={onFix} disabled={disabled}>{ui("frameworks.hubFix")}</button>}
  </div>
}
