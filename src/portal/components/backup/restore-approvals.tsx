"use client"

import { type UiKey, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import type { RestoreOutcome } from "~/lib/policies/graph-restore"

import { useEffect, useState } from "react"
import { Button } from "~/components/ui/button"
import { TENANT_ADMIN, inTenant } from "../../../shared/intune/admin-links"
import type { BackupTenant } from "./types"

interface ApprovalRow {
  id: string
  label: string
  operation: string
  status: string
  approverNote?: string
  warning?: string
  expiresAt?: string
  stepNumber: number
  totalSteps: number
  canComplete: boolean
  requesterName?: string
}
const STATUS_LABELS: Record<string, UiKey> = {
  needsApproval: uiSource("common.waitingForApproval"), approved: uiSource("restoreApprovals.approvedReadyToComplete"), rejected: uiSource("restoreApprovals.rejected"),
  cancelled: uiSource("restoreApprovals.withdrawn"), expired: uiSource("common.expired"), completed: uiSource("common.completed"), stale: uiSource("restoreApprovals.changedSinceSubmission"),
  "justification-required": uiSource("restoreApprovals.notSubmittedYet"),
}
const OPERATION_LABELS: Record<string, UiKey> = { create: uiSource("common.create"), update: uiSource("common.update"), assign: uiSource("common.assignments"), delete: uiSource("common.delete") }
const STATUS_TONES: Record<string, string> = {
  needsApproval: "bg-amber-50 text-amber-900", approved: "bg-blue-50 text-blue-900", completed: "bg-green-50 text-green-900",
  rejected: "bg-red-50 text-red-900", "justification-required": "bg-gray-100 text-gray-800",
}

export function RestoreApprovals({ tenant, revision = 0, openRevision = 0, enabled = false, onOutcome, onChanged, heading }: { tenant: BackupTenant; enabled?: boolean; revision?: number; openRevision?: number; onOutcome?: (outcome: RestoreOutcome) => void; onChanged?: () => void; heading?: string }) {
  const ui = useUiText()
  const [open, setOpen] = useState(false)
  useEffect(() => { if (openRevision > 0) setOpen(true) }, [openRevision])
  const [records, setRecords] = useState<ApprovalRow[]>([])
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [justification, setJustification] = useState("")
  const call = async (approvalAction: string, approvalId?: string, refresh = false) => {
    const response = await fetch("/api/restore-backup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...tenant.credentials, storageAccountName: tenant.storageAccountName, approvalAction, approvalId, refresh, justification }) })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error ?? ui("restoreApprovals.couldNotUpdateApprovals"))
    return data
  }
  const refresh = async () => {
    setBusy(true)
    try { setRecords((await call("list", undefined, true)).records ?? []); setError("") }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    setError("")
    if (!open) return
    let active = true
    const load = () => { if (document.visibilityState === "hidden") return; void call("list", undefined, true).then(data => { if (active) setRecords(data.records ?? []) }).catch(error => { if (active) setError(String(error.message)) }) }
    load()
    const timer = setInterval(load, 60_000)
    return () => { active = false; clearInterval(timer) }
  }, [open, tenant.credentials.tenantId])
  useEffect(() => {
    let active = true
    void call("list").then(data => { if (active) setRecords(data.records ?? []) }).catch(() => {})
    return () => { active = false }
  }, [revision, tenant.credentials.tenantId])
  const act = async (action: string, id: string) => {
    setBusy(true)
    try { const data = await call(action, id); if (data.outcome) onOutcome?.(data.outcome); onChanged?.(); await refresh(); if (data.outcome?.error) setError(data.outcome.error) }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }
  if (!enabled && !records.length) return null
  return <section id="restore-approval-list" className="rounded-xl border bg-white p-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <span className="flex items-center gap-1"><Button variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>{heading ?? ui("common.waitingForApproval")}</Button>{records.length > 0 && <span className="rounded-full bg-gray-100 px-2 text-xs text-gray-700">{ui("restoreApprovals.countRequests", { count: records.length })}</span>}</span>
      <a className="text-sm underline" href={inTenant(TENANT_ADMIN("multiAdminApproval").url, tenant.credentials.tenantId)} target="_blank" rel="noreferrer">{ui("common.openMultiAdminApprovalIn")}</a>
    </div>
    {open && <div className="mt-3 space-y-3" aria-live="polite">
      <Button variant="outline" disabled={busy} onClick={() => void refresh()}>{ui("common.refresh")}</Button>
      {error && <p role="alert" className="text-sm text-red-700">{uiKnown(error)}</p>}
      {!records.length && <p className="text-sm text-gray-500">{ui("restoreApprovals.noSavedApprovalRequestsFor")}</p>}
      {records.some(record => record.status === "justification-required") && <label className="block text-sm">{ui("common.justification")}<textarea className="mt-1 block w-full rounded border p-2" name="justification" autoComplete="off" maxLength={700} value={justification} onChange={event => setJustification(event.target.value)} /></label>}
      <ul className="divide-y border-y">{records.map(record => <li key={record.id} className="space-y-2 break-words py-3 text-sm">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="min-w-0 font-medium">{record.label}<span className="mt-0.5 block text-xs font-normal text-gray-500">{ui(OPERATION_LABELS[record.operation] ?? record.operation)}, {ui("restoreApprovals.stepStepOfTotal", { step: record.stepNumber, total: record.totalSteps })}</span></p>
          <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs ${STATUS_TONES[record.status] ?? "bg-gray-100 text-gray-700"}`}>{ui(STATUS_LABELS[record.status] ?? record.status)}</span>
        </div>
        {record.approverNote && <p>{ui("restoreApprovals.approverNoteApproverNote", { approverNote: record.approverNote })}</p>}
        {record.warning && <p className="text-amber-900">{uiKnown(record.warning)}</p>}
        {record.expiresAt && ["needsApproval", "approved"].includes(record.status) && <p title={record.expiresAt}>{ui("restoreApprovals.hoursHoursLeft", { hours: Math.max(0, Math.ceil((Date.parse(record.expiresAt) - Date.now()) / 3_600_000)) })}</p>}
        {record.requesterName && <p>{ui("restoreApprovals.requesterRequesterName", { requesterName: record.requesterName })}</p>}
        {!record.canComplete && <p>{ui("restoreApprovals.theOriginalRequesterRequesterMust", { requester: record.requesterName ?? ui("restoreApprovals.signedInRequester") })}</p>}
        <div className="flex flex-wrap gap-2">
          {record.status === "approved" && record.canComplete && <Button disabled={busy} onClick={() => void act("complete", record.id)}>{ui("restoreApprovals.complete")}</Button>}
          {record.status === "justification-required" && record.canComplete && <Button disabled={busy || !justification.trim()} onClick={() => void act("submit", record.id)}>{ui("common.submitForApproval")}</Button>}
          {["needsApproval", "approved", "stale"].includes(record.status) && record.canComplete && <Button variant="outline" disabled={busy} onClick={() => void act("withdraw", record.id)}>{ui("restoreApprovals.withdraw")}</Button>}
          {["justification-required", "stale", "rejected", "cancelled", "expired", "completed"].includes(record.status) && (record.canComplete || record.status === "justification-required") && <Button variant="outline" disabled={busy} onClick={() => void act("dismiss", record.id)}>{ui("common.dismiss")}</Button>}
        </div>
      </li>)}</ul>
    </div>}
  </section>
}
