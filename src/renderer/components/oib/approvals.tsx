import { useEffect, useState } from "react"
import { useTenants } from "~/contexts/TenantContext"
import { RestoreApprovals } from "~/components/backup/restore-approvals"
import type { BackupTenant } from "~/components/backup/types"
import type { OibApproval } from "../../../shared/oib/types"
import { useOibJobs } from "./jobs"

/**
 * Intune Multi Admin Approval for OpenIntuneBaseline runs. Deployments, assignment changes and undo
 * send protected changes for approval with the admin's justification; the requests are listed,
 * completed and withdrawn in the same Waiting for approval list as restores.
 */

/** Fired after an approval request was completed, submitted or withdrawn, so run lists reload. */
export const APPROVALS_CHANGED = "tenuvault:oib-approvals-changed"

/** The tenant's credentials as the restore approval route takes them, or null while unknown. */
function useApprovalTenant(tenantId: string | undefined): BackupTenant | null {
  const tenant = useTenants().find(t => t.credentials?.tenantId === tenantId)
  const credentials = tenant?.credentials
  return credentials?.tenantId && credentials.appId ? { name: tenant!.name, credentials: { tenantId: credentials.tenantId, appId: credentials.appId, clientSecret: credentials.clientSecret ?? "" }, storageAccountName: tenant!.resources?.storageAccountName ?? "" } : null
}

/** Whether Multi Admin Approval policies exist in the tenant; false until known or when it cannot be read. */
export function useMultiAdminApproval(tenantId: string | undefined, active = true): boolean {
  return useMultiAdminApprovalIn(tenantId ? [tenantId] : [], active)
}

/** Whether any of the tenants has Multi Admin Approval policies, for runs that write to several tenants. */
export function useMultiAdminApprovalIn(tenantIds: string[], active = true): boolean {
  const all = useTenants()
  const targets = tenantIds.flatMap(id => {
    const credentials = all.find(t => t.credentials?.tenantId === id)?.credentials
    return credentials?.tenantId && credentials.appId ? [{ tenantId: credentials.tenantId, appId: credentials.appId, clientSecret: credentials.clientSecret ?? "" }] : []
  })
  const key = targets.map(t => t.tenantId).join("|")
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    setEnabled(false)
    if (!targets.length || !active) return
    const controller = new AbortController()
    for (const credentials of targets) {
      fetch("/api/restore-backup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...credentials, approvalAction: "detect" }), signal: controller.signal })
        .then(response => response.ok ? response.json() as Promise<{ enabled?: boolean }> : { enabled: false })
        .then(data => { if (!controller.signal.aborted && data.enabled === true) setEnabled(true) })
        .catch(() => {})
    }
    return () => controller.abort()
  }, [key, active])
  return enabled
}

/** The justification Intune shows the approving admin; required while the tenant uses Multi Admin Approval. */
export function JustificationField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <label className="block rounded-2xl border border-gray-200 p-4 text-sm">
    <span className="font-medium text-gray-900">Justification for approval</span>
    <span id="oib-justification-help" className="mt-1 block text-xs leading-5 text-gray-600">Multi Admin Approval protects policies in this tenant. Protected changes are sent to Intune with this text, and a second admin approves them before they apply. You complete them in Waiting for approval.</span>
    <textarea className="mt-3 block min-h-20 w-full rounded-xl border border-gray-200 p-3 text-sm text-gray-900" name="justification" autoComplete="off" maxLength={700} required value={value} onChange={event => onChange(event.target.value)} aria-describedby="oib-justification-help" />
    <span className="mt-1 block text-right text-xs text-gray-500">{value.length} of 700</span>
  </label>
}

/** The Waiting for approval list of a tenant, shown when it uses Multi Admin Approval or has requests. */
export function OibApprovals({ tenantId, open = false }: { tenantId: string; open?: boolean }) {
  const tenant = useApprovalTenant(tenantId)
  const enabled = useMultiAdminApproval(tenantId)
  const [revision, setRevision] = useState(0)
  // A finished run of the tenant may have sent changes for approval.
  const finished = useOibJobs().filter(j => j.tenantId === tenantId && j.finishedAt).map(j => j.finishedAt).sort().pop()
  useEffect(() => { if (finished) setRevision(value => value + 1) }, [finished])
  useEffect(() => {
    const reload = () => setRevision(value => value + 1)
    window.addEventListener(APPROVALS_CHANGED, reload)
    return () => window.removeEventListener(APPROVALS_CHANGED, reload)
  }, [])
  if (!tenant) return null
  return <RestoreApprovals key={tenantId} tenant={tenant} enabled={enabled} revision={revision} openRevision={open ? 1 : 0} heading="Waiting for approval"
    onChanged={() => window.dispatchEvent(new Event(APPROVALS_CHANGED))} />
}

/** What a change waiting for approval shows in a result list. */
export function approvalText(approval: Pick<OibApproval, "name" | "state">): string {
  return `${approval.name}: ${approval.state === "required" ? "protected by Multi Admin Approval, not sent yet. Enter a justification and submit it in Waiting for approval." : "sent to Intune for approval. Complete it in Waiting for approval once a second admin approves it."}`
}
