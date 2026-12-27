import { uiKnown, uiText, useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { Link } from "react-router-dom"
import { useMutation } from "@tanstack/react-query"
import type { Tenant } from "~/contexts/TenantContext"
import { Chip, Tile } from "~/components/dashboard/tiles"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import { toast } from "../../lib/toast"
import { formatTime, healthApi, SEVERITY_TONE, type Finding, type Run } from "./api"
import { GovernanceExportButtons } from "../shared/GovernanceExportButtons"
import { healthCsv, healthJson } from "../shared/governance-export"

/**
 * Stored findings of the health review. Unknown findings are labelled as unknown evidence,
 * never as passing. Resolved findings are listed separately with the evidence time that
 * resolved them. In read-only mode (plan without the feature) no action is offered.
 */
/** What the list says when no finding is shown: never run, clean, or only resolved findings. */
export function emptyFindingsText(lastRun: Pick<Run, "status" | "finishedAt"> | null | undefined, findings: Finding[]): string {
  if (!lastRun) return findings.length ? uiText("healthReview.noOpenFindings") : uiText("healthReview.noReviewHasRunYet")
  const when = formatTime(lastRun.finishedAt)
  if (lastRun.status === "partial") return uiText("healthReview.noOpenFindingsInTheLatest", { when })
  if (lastRun.status !== "completed") return uiText("healthReview.noOpenFindingsButThe", { when })
  return uiText("healthReview.noOpenFindingsInThe", { when })
}

/**
 * `load` is the state of the findings read: the list and its empty-state text show only after a
 * successful read, never while it loads or after it failed.
 */
export function FindingsList({ tenant, findings, lastRun, load = { status: "success", error: null }, readOnly = false, onChanged }: { tenant: Tenant; findings: Finding[]; lastRun?: Run | null; load?: { status: "pending" | "error" | "success"; error: unknown }; readOnly?: boolean; onChanged: () => void }) {
  const ui = useUiText()
  const [showResolved, setShowResolved] = useState(false)
  const active = findings.filter((finding) => finding.state !== "resolved")
  const resolved = findings.filter((finding) => finding.state === "resolved")
  const shown = showResolved ? [...active, ...resolved] : active
  return (
    <Tile aria-labelledby="health-findings-heading" className="gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="health-findings-heading" className="text-lg font-medium text-gray-900">{ui("common.findings")}</h3>
        <GovernanceExportButtons kind="health" tenantName={tenant.name} disabled={load.status !== "success" || shown.length === 0} buildCsv={() => healthCsv(shown)} buildJson={(exportedAt) => healthJson(shown, tenant.name, exportedAt)} />
        {resolved.length > 0 && (
          <Button type="button" variant="outline" size="sm" onClick={() => setShowResolved((value) => !value)} aria-pressed={showResolved}>
            {showResolved ? ui("healthReview.hideResolved") : ui("healthReview.showResolvedCountResolved", { resolvedCount: resolved.length })}
          </Button>
        )}
      </div>
      {load.status === "pending" && <p className="text-sm text-gray-500">{ui("healthReview.loadingFindings")}</p>}
      {load.status === "error" && (
        <div role="alert" className="flex flex-wrap items-start justify-between gap-3 text-sm text-red-700">
          <p>{load.error instanceof Error ? uiKnown(load.error.message) : ui("healthReview.theFindingsCouldNotBe")}</p>
          <Button type="button" variant="outline" size="sm" onClick={onChanged}>{ui("common.retry")}</Button>
        </div>
      )}
      {load.status === "success" && shown.length === 0 && <p className="text-sm text-gray-500">{emptyFindingsText(lastRun, findings)}</p>}
      {load.status === "success" && (
        <ul className="divide-y divide-gray-100 dark:divide-gray-800">
          {shown.map((finding) => (
            <FindingRow key={finding.id} tenant={tenant} finding={finding} readOnly={readOnly} onChanged={onChanged} />
          ))}
        </ul>
      )}
    </Tile>
  )
}

function FindingRow({ tenant, finding, readOnly, onChanged }: { tenant: Tenant; finding: Finding; readOnly: boolean; onChanged: () => void }) {
  const ui = useUiText()
  const [owner, setOwner] = useState(finding.owner ?? "")
  const acknowledge = useMutation({ mutationFn: () => healthApi.acknowledge(tenant, finding.id), onSuccess: onChanged, onError: (error) => toast(error instanceof Error ? uiKnown(error.message) : ui("common.failed"), "error") })
  const saveOwner = useMutation({ mutationFn: () => healthApi.owner(tenant, finding.id, owner.trim() || null), onSuccess: () => { toast(ui("healthReview.ownerSaved"), "success"); onChanged() }, onError: (error) => toast(error instanceof Error ? uiKnown(error.message) : ui("common.failed"), "error") })
  const resolved = finding.state === "resolved"
  const link = finding.link === "/portal/frameworks/cis-benchmarks" && tenant.credentials?.tenantId
    ? finding.link + "?" + new URLSearchParams({ tenant: tenant.credentials.tenantId, ...(finding.check === "cis-readiness" ? { signal: finding.key } : {}) })
    : finding.link
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={resolved ? "success" : SEVERITY_TONE[finding.severity]}>{resolved ? ui("healthReview.resolved") : uiKnown(finding.severity)}</Chip>
        {finding.state === "unknown" && <Chip tone="warning">{ui("healthReview.unknownEvidence")}</Chip>}
        {finding.occurrence > 1 && <Chip tone="neutral">{ui("healthReview.reopenedOccurrenceX", { occurrence: finding.occurrence - 1 })}</Chip>}
        {finding.acknowledgedAt && !resolved && <Chip tone="neutral">{ui("healthReview.acknowledgedByAdmin", { admin: finding.acknowledgedBy ?? ui("healthReview.anAdmin") })}</Chip>}
        <span className="font-medium text-gray-900">{uiKnown(finding.title)}</span>
      </div>
      <p className="mt-1 text-sm text-gray-600">
        {uiKnown(finding.reason)}
        {finding.link && (
          <>
            {" "}
            <Link to={link} className="font-medium text-gray-900 underline underline-offset-2">{ui("common.open")}</Link>
          </>
        )}
      </p>
      <p className="mt-1 text-xs text-gray-500">
        {ui("healthReview.firstSeenFirstSeenLast", { firstSeen: formatTime(finding.firstSeenAt), lastChecked: formatTime(finding.lastSeenAt), evidence: formatTime(finding.observedAt, ui("healthReview.neverUnknown")) })}
        {resolved && `; ${ui("healthReview.resolvedByFreshEvidenceResolved", { resolvedAt: formatTime(finding.resolvedAt) })}`}
      </p>
      {readOnly ? (
        finding.owner && <p className="mt-1 text-xs text-gray-500">{ui("healthReview.ownerOwner", { owner: finding.owner })}</p>
      ) : (
        !resolved && (
          <form className="mt-2 flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); saveOwner.mutate() }}>
            <label className="sr-only" htmlFor={`owner-${finding.id}`}>{ui("healthReview.ownerOfFindingTitle", { findingTitle: uiKnown(finding.title) })}</label>
            <Input id={`owner-${finding.id}`} className="h-8 w-56" placeholder={ui("common.owner")} maxLength={200} value={owner} onChange={(event) => setOwner(event.target.value)} />
            <Button type="submit" size="sm" variant="outline" disabled={saveOwner.isPending}>{ui("healthReview.saveOwner")}</Button>
            {!finding.acknowledgedAt && <Button type="button" size="sm" variant="outline" disabled={acknowledge.isPending} onClick={() => acknowledge.mutate()}>{ui("common.acknowledge")}</Button>}
          </form>
        )
      )}
    </li>
  )
}
