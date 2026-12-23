"use client"

import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useEffect, useRef, useState } from "react"
import { Button } from "~/components/ui/button"
import type { BackupTenant } from "./types"

interface Review { warnings?: string[]; runId: string; fingerprint: string; kind: string; changes: Array<{ property: string; before: unknown; after: unknown }> }
/** Separate from selection and restore all: each policy gets its own reviewed run. */
export function ConfigurationRestore({ tenant, backupId, path, singleton }: { tenant: BackupTenant; backupId: string; path: string; singleton: boolean }) {
  const ui = useUiText()
  const [open, setOpen] = useState(false)
  const [operation, setOperation] = useState<"create" | "update">("update")
  const [allowRemoval, setAllowRemoval] = useState(false)
  const [review, setReview] = useState<Review | null>(null)
  const [busy, setBusy] = useState(false)
  const [notices, setNotices] = useState<string[]>([])
  const [message, setMessage] = useState("")
  const hintOnly = path.split("/")[1] === "EntraCompanyBranding"
  const generation = useRef(0)
  useEffect(() => () => { generation.current++ }, [])
  const send = async (action: "preview" | "restore") => {
    const run = ++generation.current
    setBusy(true); setMessage(""); setNotices([])
    try {
      const response = await fetch("/api/restore-configuration", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...tenant.credentials, storageAccountName: tenant.storageAccountName, backupId, path, action, operation, mode: operation === "update" ? "replace" : "copy", restoreType: "selective", selectedPolicies: [path], allowRemoval, ...(action === "restore" ? { runId: review?.runId, fingerprint: review?.fingerprint } : {}) }) })
      const data = await response.json()
      if (generation.current !== run) return
      if (!response.ok) throw new Error(data.error ?? ui("configurationRestore.thisRestoreCouldNotFinish"))
      if (action === "preview") setReview(data)
      else { setReview(null); setNotices(data.warnings ?? []); setMessage(data.success ? ui("configurationRestore.restoreCompletedTheSavedResult") : data.error ?? ui("configurationRestore.restoreIsPartialReviewThe")) }
    } catch (error) { if (generation.current === run) { setReview(null); setMessage(error instanceof Error ? error.message : ui("configurationRestore.thisRestoreCouldNotFinish")) } }
    finally { if (generation.current === run) setBusy(false) }
  }
  return <div className="px-4 pb-3 pl-11 text-sm" data-no-select>
    <Button size="sm" variant="outline" disabled={busy} onClick={() => { setOpen(!open); setReview(null) }}>{ui("configurationRestore.reviewThisConfiguration")}</Button>
    {open && <div className="mt-2 space-y-3 rounded-lg border border-blue-200 bg-blue-50 p-3 text-gray-900">
      <p>{ui("configurationRestore.thisPolicyRequiresItsOwn")}</p>
      {hintOnly && <p>{ui("configurationRestore.onlyTheDefaultUsernameHint")}</p>}
      {!singleton && <label className="block">{ui("configurationRestore.operation")}{" "}<select className="ml-2 rounded border bg-white p-1 text-gray-900" value={operation} disabled={busy} onChange={event => { setOperation(event.target.value as "create" | "update"); setReview(null) }}><option value="update">{ui("common.replaceTheExistingPolicy")}</option><option value="create">{ui("configurationRestore.recreateAMissingPolicy")}</option></select></label>}
      <label className="flex items-start gap-2"><input type="checkbox" checked={allowRemoval} disabled={busy} onChange={event => { setAllowRemoval(event.target.checked); setReview(null) }} />{ui("configurationRestore.allowRemovalOfCollectionEntries")}</label>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void send("preview")}>{busy ? ui("common.working2") : ui("configurationRestore.previewExactChanges")}</Button>
      {(review?.warnings ?? notices).map(warning => <p role="alert" key={warning}>{uiKnown(warning)}</p>)}
      {review && <><p>{ui("configurationRestore.confirmationKindCountPropertiesChange", { count: review.changes.length, kind: review.kind === "automatic-enrollment" ? ui("configurationRestore.automaticEnrollment") : uiKnown(review.kind) })}</p><div className="max-h-72 space-y-2 overflow-auto">{review.changes.map(change => <div key={change.property}><strong>{change.property}</strong><p className="break-all">{ui("configurationRestore.currentBefore", { before: JSON.stringify(change.before) })}</p><p className="break-all">{ui("configurationRestore.restoreAfter", { after: JSON.stringify(change.after) })}</p></div>)}</div><Button size="sm" disabled={busy} onClick={() => void send("restore")}>{ui("configurationRestore.confirmAndRestoreThisPolicy")}</Button></>}
      <p role="status" aria-live="polite">{uiKnown(message)}</p>
    </div>}
  </div>
}
