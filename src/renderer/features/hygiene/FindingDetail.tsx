import { AuditLogLink } from "../shared/AuditLogLink"
import { UiText, uiKnown, useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { Link } from "react-router-dom"
import { useMutation, useQuery } from "@tanstack/react-query"
import type { Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { toast } from "../../lib/toast"
import { CLASSIFICATION_LABELS, formatDate, loadFinding, reviewFinding, STATUS_LABELS } from "./api"

const inputClass = "w-full rounded-2xl border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"

/** One finding: rule, evidence, affected objects, review and history. Review actions only with the plan. */
export function FindingDetail({ tenant, findingId, readOnly, onChanged }: { tenant: Tenant; findingId: string; readOnly: boolean; onChanged: () => void }) {
  const ui = useUiText()
  const [note, setNote] = useState("")
  const detail = useQuery({ queryKey: ["hygiene-finding", tenant.credentials?.tenantId, findingId], queryFn: () => loadFinding(tenant, findingId) })
  const review = useMutation({
    mutationFn: (action: "acknowledge" | "mark-false-positive" | "reopen") => reviewFinding(tenant, action, findingId, note.trim()),
    onSuccess: () => {
      setNote("")
      toast(ui("hygiene.findingUpdated"), "success")
      onChanged()
      void detail.refetch()
    },
    onError: (error) => toast(error instanceof Error ? uiKnown(error.message) : ui("hygiene.theFindingCouldNotBeUpdated"), "error"),
  })

  if (detail.isLoading) return <div className="h-20 animate-pulse rounded-2xl bg-gray-100 dark:bg-gray-800" />
  if (detail.error || !detail.data) return <p className="text-sm text-red-700 dark:text-red-400">{detail.error instanceof Error ? uiKnown(detail.error.message) : ui("hygiene.theFindingCouldNotBe")}</p>
  const { finding, rule, scan } = detail.data
  const reviewed = finding.status === "acknowledged" || finding.status === "false-positive"
  const nameOf = (id: string) => finding.policies.find((policy) => policy.id === id)?.name ?? id

  return (
    <div className="space-y-4 text-sm">
      <div className="space-y-1">
        <p className="text-gray-800">{uiKnown(finding.explanation)}</p>
        <p className="text-gray-600">
          <span className="font-medium text-gray-700">{ui(CLASSIFICATION_LABELS[finding.classification])}.</span>{" "}
          {finding.classification === "definite" ? ui("hygiene.aConfigurationProblemInThe") : finding.ruleId === "conflicting-setting" ? ui("hygiene.needsGroupFilterOrDevice") : ui("hygiene.needsReviewTheCollectedData")}
        </p>
        <p className="text-xs text-gray-500">{ui("hygiene.ruleRuleIdDescriptionLimits", { ruleId: rule.id, description: uiKnown(rule.description), limits: uiKnown(rule.limits) })}</p>
        <p className="text-xs text-gray-500">{ui("hygiene.evidenceFromBackupBackupId", { backupId: finding.backupId, collectedAt: formatDate(finding.collectedAt), firstSeenAt: formatDate(finding.firstSeenAt), evidenceSha256: finding.evidenceSha256.slice(0, 16) })}{finding.ruleId === "deprecated-setting" && scan?.catalog?.state === "checked" ? ` ${ui("hygiene.settingsCatalogCheckedDateTotal", { date: formatDate(scan.catalog.checkedAt), total: scan.catalog.total })}` : ""}</p>
      </div>

      <div>
        <p className="font-medium text-gray-800">{ui("hygiene.affectedObjects")}</p>
        <ul className="mt-1 space-y-0.5 text-gray-700">
          {finding.policies.map((policy) => <li key={`${policy.folder}/${policy.id}`} className="break-words">{policy.name} <span className="text-xs text-gray-500">({policy.folder}, {policy.id})</span></li>)}
        </ul>
      </div>

      {finding.settings.map((setting) => (
        <div key={setting.definitionId}>
          <p className="break-all font-medium text-gray-800">{setting.definitionId}</p>
          <table className="mt-1 w-full text-left text-sm">
            <thead className="text-xs text-gray-500"><tr><th scope="col" className="py-1 pr-4 font-medium">{ui("common.policy")}</th><th scope="col" className="py-1 font-medium">{ui("common.value")}</th></tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {setting.values.map((value) => <tr key={value.policyId}><td className="py-1 pr-4 text-gray-700">{nameOf(value.policyId)}</td><td className="break-all py-1 text-gray-900">{value.display}</td></tr>)}
            </tbody>
          </table>
        </div>
      ))}

      {Object.keys(finding.details).length > 0 && (
        <p className="text-xs text-gray-500">{Object.entries(finding.details).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : key === "catalogState" ? uiKnown(String(value)) : value}`).join("; ")}</p>
      )}

      {finding.review && (
        <p className="rounded-2xl bg-gray-50 p-3 text-gray-700 dark:bg-gray-800 dark:text-gray-200">
          {finding.review.action === "false-positive"
            ? ui("hygiene.markedAsFalsePositiveBy", { admin: finding.review.by ?? ui("hygiene.unknownAdmin"), date: formatDate(finding.review.at) })
            : ui("hygiene.acknowledgedByAdminOnDate", { admin: finding.review.by ?? ui("hygiene.unknownAdmin"), date: formatDate(finding.review.at) })}{finding.review.note ? `: ${finding.review.note}` : "."}{" "}
          <AuditLogLink tenantId={tenant.credentials?.tenantId} decisionId={finding.id} className="font-medium text-gray-900 underline underline-offset-2">{ui("hygiene.viewDecisionInAuditLog")}</AuditLogLink>
        </p>
      )}

      {!readOnly && finding.settings[0] && (
        <p className="text-sm">
          <UiText id="hygiene.documentThisSettingAsA" components={{ a: <Link to={`/portal/governance/customizations?setting=${encodeURIComponent(finding.settings[0].definitionId)}${finding.policies[0] ? `&policy=${encodeURIComponent(finding.policies[0].name)}` : ""}`} className="font-medium text-gray-900 underline underline-offset-2" />, span: <span className="text-gray-500" /> }} />
        </p>
      )}

      {!readOnly && finding.status !== "resolved" && (
        <div className="space-y-2">
          <label className="block text-xs text-gray-500">
            {reviewed ? ui("hygiene.reasonForReopeningOptional") : ui("hygiene.noteOrFalsePositiveReason")}
            <textarea className={`${inputClass} mt-1`} rows={2} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
          <div className="flex flex-wrap gap-2">
            {!reviewed && <Button type="button" size="sm" variant="outline" disabled={review.isPending} onClick={() => review.mutate("acknowledge")}>{ui("common.acknowledge")}</Button>}
            {finding.status !== "false-positive" && <Button type="button" size="sm" variant="outline" disabled={review.isPending || !note.trim()} title={note.trim() ? undefined : ui("hygiene.enterTheReasonFirst")} onClick={() => review.mutate("mark-false-positive")}>{ui("hygiene.markAsFalsePositive")}</Button>}
            {reviewed && <Button type="button" size="sm" variant="outline" disabled={review.isPending} onClick={() => review.mutate("reopen")}>{ui("hygiene.reopen")}</Button>}
          </div>
          <p className="text-xs text-gray-500">{ui("hygiene.reviewsNeverChangeOrDelete")}</p>
        </div>
      )}

      {finding.history && finding.history.length > 0 && (
        <details>
          <summary className="cursor-pointer rounded-full text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{ui("common.historyHistoryCount", { historyCount: finding.history.length })}</summary>
          <ol className="mt-2 space-y-1 text-xs text-gray-600">
            {[...finding.history].reverse().map((entry, index) => (
              <li key={`${entry.at}-${index}`}>{formatDate(entry.at)}, {entry.actor ?? ui("hygiene.unknownAdmin")}: {uiKnown(entry.reason)} ({ui("hygiene.statusEvidenceHash", { status: ui(STATUS_LABELS[entry.snapshot.status]), hash: entry.snapshot.evidenceSha256.slice(0, 12) })})</li>
            ))}
          </ol>
        </details>
      )}
    </div>
  )
}
