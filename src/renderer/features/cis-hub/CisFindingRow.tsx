import { cisAssignmentReview, CIS_ASSIGNMENT_NOTES } from "../../../shared/frameworks/cis-assignments"
import { uiKnown, uiText, useUiText } from "@desktop/lib/i18n"
import { useRef } from "react"
import { groupObservationsByValue, isSelectableFinding, settingDisplayName } from "../../../shared/frameworks/cis-display"
import { recommendationLabel, type PackRecommendation } from "../../../shared/frameworks/cis-recommendations"
import type { Finding, Observation } from "../../../shared/frameworks/policies"
import { summarizeSetting } from "../../../shared/frameworks/setting-summary"
import type { SettingNames } from "../../../shared/intune/drift"
import { settingLine } from "../scores/cis-text"

function hasIncludedTarget({ targeting }: Observation): boolean {
  return targeting?.state !== "unavailable" && !!targeting?.targets.some(target =>
    target.kind === "allDevices" || target.kind === "allUsers" || (target.kind === "group" && target.groupId))
}

export function needsTargeting(finding: Finding): boolean {
  return finding.status === "Present" && !finding.observed.some(hasIncludedTarget)
}

export function openFinding(finding: Finding): boolean {
  return finding.status !== "Present" || needsTargeting(finding)
}

export function targetingText(observation: Observation): string {
  if (!observation.targeting || observation.targeting.state === "unavailable") return uiText("frameworks.targetingUnavailable")
  if (observation.targeting.state === "unassigned") return uiText("frameworks.targetingUnassigned")
  if (!hasIncludedTarget(observation)) return uiText("frameworks.hubScopeReview")
  if (observation.targeting.state === "review") return uiText("frameworks.targetingAssignedNeedsReview")
  return uiText("frameworks.targetingAssigned")
}

export function scopeText(item: Observation, scopeNames?: Record<string, string>): string {
  const ui = uiText
  if (item.targeting?.state === "unavailable") return targetingText(item)
  return item.targeting?.targets.map(target => [
    target.kind === "allDevices" ? ui("common.allDevices") : target.kind === "allUsers" ? ui("common.allUsers") : target.kind === "exclusion" ? ui("common.excluded") : "",
    target.groupId && (scopeNames?.[target.groupId.toLowerCase()] ?? target.groupId), target.filterMode === "none" ? "" : target.filterMode, target.filterId,
  ].filter(Boolean).join(" ")).join(", ") || targetingText(item)
}

/**
 * One CIS finding. Settings and choices show their display names from `names` when they were read,
 * with the raw setting id as secondary text; without names the raw values stay as they are.
 * `selectable` is false while a run streams partial results, which cannot be selected yet.
 */
export function CisFindingRow({ finding, recommendations, checked, disabled, onChange, onFix, onAssign, work, scopeNames, expanded, manualOpen, visit, excluded = false, names, selectable = true }: { finding: Finding; recommendations: PackRecommendation[]; checked: boolean; disabled: boolean; onChange: () => void; work?: React.ReactNode; scopeNames?: Record<string, string>; expanded?: boolean; manualOpen?: boolean; visit?: (key?: string, manual?: boolean) => void; onFix?: () => void; onAssign?: (policyId: string) => void; excluded?: boolean; names: SettingNames; selectable?: boolean }) {
  const ui = useUiText()
  const recommendation = recommendations.length > 2 ? ui("frameworks.recommendationAndCountMoreRecommendations", { recommendation: recommendationLabel(recommendations.slice(0, 1)), count: recommendations.length - 1 }) : recommendationLabel(recommendations)
  const colors = { Present: "bg-green-50 text-green-800", Missing: "bg-amber-50 text-amber-900", Different: "bg-red-50 text-red-800", Review: "bg-gray-100 text-gray-700" }
  const recommendedLines = summarizeSetting(finding.recommended, names)
  const groups = groupObservationsByValue(finding.observed, finding.recommended)
  const settingName = settingDisplayName(finding.settingId, names)
  const detail = useRef<HTMLDetailsElement>(null)
  const manual = useRef<HTMLDetailsElement>(null)
  const review = cisAssignmentReview(finding)
  const scope = (item: Observation) => scopeText(item, scopeNames)
  const showManual = () => {
    if (visit && !expanded) return visit(finding.key, true)
    if (!detail.current || !manual.current) return
    detail.current.open = true
    manual.current.open = true
    manual.current.querySelector("summary")?.focus()
  }
  return <div className="relative py-3 text-sm">
    {!expanded && selectable && isSelectableFinding(finding) && <input type="checkbox" aria-label={ui("frameworks.selectFindingSettingNameFrom", { settingName, policyName: finding.policyName })} checked={checked} disabled={disabled} onChange={onChange} className="absolute left-1 top-5 h-4 min-h-0 w-4" />}
    <details ref={detail} open={expanded} className="group"><summary id={"finding-" + finding.key} onClick={event => { if (visit) { event.preventDefault(); visit(expanded ? undefined : finding.key) } }} className={expanded ? "hidden" : "grid min-h-16 cursor-pointer xl:min-h-12 list-none grid-cols-[2fr_1fr_1.5fr_1.6fr] items-start px-3 [&::-webkit-details-marker]:hidden"}>
        <span className="min-w-0 pl-4 pr-3">
          <span title={settingName} className="block break-words font-medium text-gray-900 group-open:underline">{settingName}</span>
          {recommendation && <span title={recommendation} className="block truncate text-xs text-gray-600">{recommendation}</span>}
        </span>
        <span><span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${colors[finding.status]}`}>{uiKnown(finding.status)}</span>
        {(needsTargeting(finding) || review) && <span className="block text-xs text-amber-800 dark:text-amber-300">{ui("frameworks.hubScopeReview")}</span>}
        {excluded && <span className="block text-xs">{ui("common.excluded")}</span>}</span>
        <span className="min-w-0 pr-2">{finding.observed.length ? finding.observed.map((item, i) => <span className="block" key={i}><span className="block truncate font-medium" title={item.policyName}>{item.policyName}</span><span title={scope(item)} className="block truncate text-xs text-gray-600">{scope(item)}</span></span>) : ui("frameworks.hubNoSetting")}</span>
      </summary>
      {review && <p className="mb-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">{uiKnown(CIS_ASSIGNMENT_NOTES[review.state])}</p>}
      <div className="mb-4 grid gap-4 sm:grid-cols-2 [&>div]:rounded-2xl [&>div]:bg-gray-50 [&>div]:p-4">
        <div><p className="mb-1.5 text-xs font-semibold text-gray-600">{ui("common.recommendedConfiguration")}</p><ul className="space-y-1 border-l-2 border-gray-200 pl-3 text-xs leading-5 text-gray-700">{recommendedLines.map((line, index) => <li key={index} className="whitespace-pre-wrap break-words">{settingLine(line)}</li>)}</ul></div>
        <div><p className="mb-1.5 text-xs font-semibold text-gray-600">{ui("common.observedPoliciesAndConfiguration")}</p>{groups.length ? <div className="divide-y divide-gray-100">{groups.map(group => <div key={group.key} className="py-2 text-xs first:pt-0 last:pb-0"><div className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="min-w-0 truncate font-medium text-gray-800" title={group.policyNames.join(", ")}>{group.policyNames.join(", ")}</span>{group.observations.length > 1 && <span className="text-gray-500">{ui("frameworks.observationsCountPoliciesWithThis", { observationsCount: group.observations.length })}</span>}<span className={`ml-auto shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${group.matchesRecommended ? "bg-green-50 text-green-800" : "bg-red-50 text-red-800"}`}>{group.matchesRecommended ? ui("frameworks.matchesRecommended") : ui("frameworks.differs")}</span></div><ul className="mt-1.5 space-y-0.5 leading-5 text-gray-700">{summarizeSetting(group.value, names).map((line, index) => <li key={index} className="whitespace-pre-wrap break-words">{settingLine(line)}</li>)}</ul><p className="mt-1 text-gray-500">{group.observations.map(item => [item.policyName, targetingText(item), scope(item)].join(" · ")).join(", ")}</p></div>)}</div> : <p className="text-xs leading-5 text-gray-600">{ui("frameworks.hubNoSetting")}</p>}</div>
      </div>
      {expanded && onFix && isSelectableFinding(finding) && !excluded && <button className="rounded-full bg-primary px-6 py-2 font-medium text-primary-foreground" onClick={onFix} disabled={disabled}>{ui("frameworks.hubFix")}</button>}
      <p className="my-4 rounded-xl bg-amber-50 p-3 text-xs text-amber-900">{ui("frameworks.hubEffect")}</p>
      {work}
      {onAssign && finding.observed.map((item, index) => <button key={index} type="button" className="my-2 block text-sm font-medium text-blue-700 hover:underline" disabled={disabled} onClick={() => onAssign(item.policyId)}>{ui("oib.manageAssignments")} · {item.policyName}</button>)}
      {openFinding(finding) && <details ref={manual} open={expanded && manualOpen} className="my-3 rounded-2xl bg-gray-50 p-4 text-sm">
        <summary id={expanded ? "hub-manual" : undefined} className="cursor-pointer font-medium">{ui("frameworks.hubManual")}</summary>
        <p className="mt-2">{needsTargeting(finding) || review ? ui("frameworks.hubManualScope") : finding.status === "Review" ? ui("frameworks.hubReview") : finding.status === "Missing" ? ui("frameworks.hubCreate") : ui("frameworks.hubEdit")}</p>
        {finding.status !== "Review" && finding.status !== "Present" && <p className="mt-2">{ui("frameworks.hubRecheck", { setting: settingName })}</p>}
      </details>}
      <details className="mt-3"><summary className="cursor-pointer text-xs font-medium text-gray-600">{ui("common.details")}</summary>      <p className="break-all font-mono text-xs text-gray-500">{finding.settingId}</p>
      {recommendations.length > 0 && <div className="mt-3"><p className="mb-1.5 text-xs font-semibold text-gray-600">{ui("frameworks.recommendations")}</p><ul className="space-y-0.5 text-xs leading-5 text-gray-700">{recommendations.map(item => <li key={item.id}><span className="font-medium">{item.id}</span> {item.title}</li>)}</ul></div>}
<p>{ui("frameworks.rawGraphValues")}</p><div className="mt-3 grid gap-3 xl:grid-cols-2"><div><p className="mb-2 text-xs font-semibold text-gray-600">{ui("common.recommendedConfiguration")}</p><pre className="max-h-72 overflow-auto rounded-2xl bg-gray-50 p-3 text-xs">{JSON.stringify(finding.recommended, null, 2)}</pre></div><div><p className="mb-2 text-xs font-semibold text-gray-600">{ui("common.observedPoliciesAndConfiguration")}</p><pre className="max-h-72 overflow-auto rounded-2xl bg-gray-50 p-3 text-xs">{finding.observed.length ? JSON.stringify(finding.observed, null, 2) : ui("frameworks.hubNoSetting")}</pre></div></div></details>
    </details>
    <div className={expanded ? "mt-3 flex gap-2" : "absolute right-0 top-3 flex max-w-[31%] flex-wrap items-center justify-end gap-2"}>
      {!expanded && onFix && isSelectableFinding(finding) && !excluded && <button type="button" className="rounded-full bg-primary px-4 py-1.5 font-medium text-primary-foreground disabled:opacity-50" onClick={onFix} disabled={disabled}>{ui("frameworks.hubFix")}</button>}
      {onAssign && needsTargeting(finding) && finding.observed.length === 1 && <button className="font-medium text-blue-700" disabled={disabled} onClick={() => onAssign(finding.observed[0]!.policyId)}>{ui("oib.assign")}</button>}
      {!expanded && openFinding(finding) && <button type="button" className="rounded-full px-2 py-1.5 font-medium text-blue-700 hover:underline" onClick={showManual}>{ui("frameworks.hubManual")}</button>}
    </div>
  </div>
}
