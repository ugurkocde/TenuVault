import { type UiKey, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { useQuery } from "@tanstack/react-query"
import { Link } from "react-router-dom"
import { X } from "lucide-react"
import type { Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Chip } from "~/components/dashboard/tiles"
import { CONTROL_STATUS_LABELS } from "../../../shared/compliance/presentation"
import { complianceText, controlTitleText, expectedText, observedText, priorityText } from "../../lib/compliance-text"
import { formatDate, formatScore, freshData, loadDetail, scopeLabel, type CountedItem, type CountedResult, type RankedGap } from "./api"

/** The groups of the detail, in the order a reader works through a low score. */
const GROUPS: Array<{ result: CountedResult; label: UiKey; open: boolean }> = [
  { result: "different", label: uiSource("common.different"), open: true },
  { result: "missing", label: uiSource("common.missing"), open: true },
  { result: "unknown", label: uiSource("common.unknown"), open: false },
  { result: "matching", label: uiSource("scores.matching"), open: false },
  { result: "outsideScope", label: uiSource("scores.outsideScope"), open: false },
]

/** Every counted item of a saved comparison grouped by its counted result, so each card count can be traced item by item. */
export function groupCounted(items: CountedItem[]): Array<{ result: CountedResult; label: UiKey; open: boolean; items: CountedItem[] }> {
  return GROUPS.map((group) => ({ ...group, items: items.filter((item) => item.result === group.result) }))
}

/** A control title without the control number it repeats, such as "Endpoint evidence mapping 8.1" for control 8.1. */
export function controlTitle(id: string, title: string): string {
  const trimmed = title.endsWith(` ${id}`) ? title.slice(0, -id.length).trim() : title
  return trimmed || title
}

/** Why the per-control gap counts can add up to more than the gap count of the score card. */
export const SOURCE_CONTROLS_NOTE = uiSource("scores.aCapabilityCanSupportSeveral")

/**
 * Drill-down of a framework score: every counted capability under its counted result with the
 * reason, the evidence of each gap, and the source controls. Used for the selected tenant and,
 * for MSP, for a tenant picked in the portfolio.
 */
export function ScoreDetail({ tenant, frameworkId, onClose }: { tenant: Tenant; frameworkId: string; onClose: () => void }) {
  const ui = useUiText()
  const query = useQuery({ queryKey: ["scores-detail", tenant.credentials?.tenantId, frameworkId], queryFn: () => loadDetail(tenant, frameworkId) })
  // Evidence shows only from a successful read; a failed refresh hides it behind the error.
  const current = freshData(query)
  const detail = current?.detail
  const gapsById = new Map((detail?.gaps ?? []).map((gap) => [gap.capabilityId, gap]))

  return (
    <section aria-label={ui("scores.howThisScoreIsCounted")} className="space-y-5 rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-medium text-gray-900">{detail ? ui("scores.frameworkNameHowTheScore", { frameworkName: detail.identity.frameworkName }) : ui("scores.howThisScoreIsCounted")}</h3>
          <p className="text-sm text-gray-500">
            {detail
              ? ui("scores.tenantAssessedAssessedAtScope", { tenant: current?.tenantName ?? tenant.name, assessedAt: formatDate(detail.freshness.assessedAt), scope: scopeLabel(detail.identity.platforms), version: detail.identity.frameworkVersion, score: formatScore(detail.score) })
              : current?.tenantName ?? tenant.name}
          </p>
          {detail?.versionDetail && <p className="break-all font-mono text-xs text-gray-500">{uiKnown(detail.versionDetail)}</p>}
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          <X className="h-4 w-4" />
          {ui("common.close")}
        </Button>
      </div>

      {query.isLoading && <div className="h-24 animate-pulse rounded-2xl bg-gray-100" />}
      {query.status === "error" && (
        <div className="flex flex-wrap items-start justify-between gap-3 text-sm text-red-700">
          <p>{query.error instanceof Error ? uiKnown(query.error.message) : ui("scores.theComparisonCouldNotBe")}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>
            {ui("common.retry")}
          </Button>
        </div>
      )}

      {detail && (
        <>
          {detail.incompleteCollection.length > 0 && (
            <p className="rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
              {ui("scores.collectionWasIncompleteIncompleteCollection", { incompleteCollection: detail.incompleteCollection.map((entry) => complianceText(entry)).join("; ") })}
            </p>
          )}
          {detail.unassessedNote && <p className="text-xs text-gray-500">{complianceText(detail.unassessedNote)}</p>}

          {detail.items.length > 0 ? (
            <div className="space-y-2">
              <h4 className="text-sm font-medium text-gray-900">{detail.unit === "setting" ? ui("scores.countedSettingsCount", { count: detail.items.length }) : ui("scores.countedCapabilitiesCount", { count: detail.items.length })}</h4>
              <p className="text-xs text-gray-500">{detail.unit === "setting" ? ui("scores.eachSettingCountsOnceUnder") : ui("scores.eachCapabilityCountsOnceUnder")}</p>
              {groupCounted(detail.items).map((group) => (
                <details key={group.result} open={group.open && group.items.length > 0} className="rounded-2xl bg-gray-50 p-4 text-sm dark:bg-gray-900/40">
                  <summary className="cursor-pointer font-medium text-gray-900">{ui(group.label)} ({group.items.length})</summary>
                  {group.items.length === 0 ? (
                    <p className="mt-2 text-gray-600">{ui("scores.none")}</p>
                  ) : (
                    <ul className="mt-2 space-y-3">
                      {group.items.map((item) => (
                        <CountedRow key={`${item.kind}:${item.id}`} item={item} gap={gapsById.get(item.id)} />
                      ))}
                    </ul>
                  )}
                </details>
              ))}
            </div>
          ) : (
            <div>
              <h4 className="text-sm font-medium text-gray-900">{ui("scores.gapsGapsCount", { gapsCount: detail.gaps.length })}</h4>
              {detail.gaps.length === 0 ? (
                <p className="mt-2 text-sm text-gray-600">{ui("scores.noEvaluatedSettingDiffersOr")}</p>
              ) : (
                <ul className="mt-2 space-y-3">
                  {detail.gaps.map((gap) => (
                    <li key={gap.key} className="rounded-2xl bg-gray-50 p-4 text-sm dark:bg-gray-900/40">
                      <span className="font-medium text-gray-900">{uiKnown(gap.capabilityName)}</span>
                      <GapEvidence gap={gap} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {detail.controls.length > 0 && (
            <div className="overflow-x-auto">
              <h4 className="text-sm font-medium text-gray-900">{ui("scores.sourceControlsControlsCount", { controlsCount: detail.controls.length })}</h4>
              <p className="text-xs text-gray-500">{ui(SOURCE_CONTROLS_NOTE)}</p>
              <table className="mt-2 w-full text-left text-sm">
                <thead className="text-xs text-gray-500">
                  <tr>
                    <th scope="col" className="py-2 pr-4 font-medium">{ui("scores.control")}</th>
                    <th scope="col" className="py-2 pr-4 font-medium">{ui("common.status")}</th>
                    <th scope="col" className="py-2 font-medium">{ui("scores.gaps")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                  {detail.controls.map((control) => (
                    <tr key={control.id}>
                      <td className="py-2 pr-4 text-gray-800">
                        <span className="font-mono text-xs">{control.id}</span> {controlTitleText(controlTitle(control.id, control.title))}
                      </td>
                      <td className="py-2 pr-4 text-gray-600">{control.unavailable ? ui("scores.notCheckableReason", { reason: complianceText(control.unavailable) }) : uiKnown(CONTROL_STATUS_LABELS[control.status])}</td>
                      <td className="py-2 text-gray-600 tabular-nums">{control.gapCapabilityIds.length}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  )
}

const PLATFORM_LABEL: Record<string, string | UiKey> = { windows: "Windows", macos: "macOS", ios: "iOS", android: "Android", tenant: uiSource("common.conditionalAccess") }

/** A framework reference is named "8.1 Endpoint evidence mapping 8.1". */
const referenceName = (item: CountedItem) => item.name.startsWith(`${item.id} `) ? `${item.id} ${controlTitleText(item.name.slice(item.id.length + 1))}` : item.name
const asSaved = (value: string) => value

function CountedRow({ item, gap }: { item: CountedItem; gap: RankedGap | undefined }) {
  const ui = useUiText()
  return (
    <li className="break-words">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-gray-900">{item.kind === "reference" ? referenceName(item) : uiKnown(item.name)}</span>
        <span className="text-xs text-gray-500">{item.kind === "reference" ? ui("scores.frameworkReference") : item.platform ? uiKnown(PLATFORM_LABEL[item.platform] ?? item.platform) : ""}</span>
      </div>
      <p className="mt-0.5 text-gray-600">{complianceText(item.reason)}</p>
      {gap && (
        <details className="mt-1">
          <summary className="cursor-pointer text-xs font-medium text-gray-700">{ui("scores.evidenceAndPriorityLevel", { level: priorityText(gap.ranking.level) })}</summary>
          <GapEvidence gap={gap} />
        </details>
      )}
    </li>
  )
}

function GapEvidence({ gap }: { gap: RankedGap }) {
  const ui = useUiText()
  return (
    <div className="mt-2 space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {gap.mixed && <Chip tone="warning" title={ui("scores.anAssignedPolicyMatchesPart")}>{ui("scores.mixedEvidence")}</Chip>}
        <Chip tone={gap.ranking.level === "critical" ? "danger" : gap.ranking.level === "high" ? "warning" : "neutral"}>{priorityText(gap.ranking.level)}</Chip>
      </div>
      <p className="text-gray-600">{ui("scores.controls")}{" "}{gap.controls.map((control) => `${control.id} ${controlTitleText(control.title)}`).join("; ") || ui("scores.noneMapped")}</p>
      {gap.settings.length > 0 && (
        <ul className="space-y-1 text-xs text-gray-600">
          {gap.settings.map((setting, index) => {
            const policy = gap.policies.find((entry) => entry.policyId === setting.policyId)
            const policyName = policy?.policyName ?? setting.policyId
            return (
              <li key={`${setting.settingId}:${setting.policyId ?? index}`} className="break-words">
                <span className="font-mono text-gray-800">{setting.settingId}</span>: {setting.result === "missing" ? ui("scores.missingExpectedExpected", { expected: expectedText(setting.expected, asSaved) }) : ui("scores.observedObservedExpectedExpected", { observed: setting.observed == null ? ui("scores.noValue") : observedText(setting.observed, asSaved), expected: expectedText(setting.expected, asSaved) })}
                {setting.policyId ? ` ${policy?.assignment === "notAssigned" ? ui("scores.policyPolicyNotAssigned", { policy: policyName }) : policy?.assignment === "unknown" ? ui("scores.policyPolicyAssignmentUnknown", { policy: policyName }) : ui("scores.policyPolicy", { policy: policyName })}` : ""}{" "}
                <Link to={`/portal/governance/customizations?setting=${encodeURIComponent(setting.settingId)}${policy?.policyName ? `&policy=${encodeURIComponent(policy.policyName)}` : ""}`} className="font-medium text-gray-900 underline underline-offset-2">{ui("scores.documentAsCustomization")}</Link>
              </li>
            )
          })}
        </ul>
      )}
      {gap.limitations.length > 0 && <p className="text-xs text-amber-800">{gap.limitations.map((entry) => complianceText(entry)).join(" ")}</p>}
      <p className="text-xs text-gray-500">{ui("scores.priorityReasonsReasons", { reasons: gap.ranking.reasons.map((entry) => uiKnown(entry)).join(" ") })}</p>
    </div>
  )
}
