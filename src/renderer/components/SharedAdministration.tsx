import { DEFAULT_SELECTION, disabledFolders, MODULES } from "../../shared/services/modules"
import { useConfirm } from "~/components/ConfirmDialog"
import { useState } from "react"
import { Users } from "lucide-react"
import { useTenants } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import type { ManagedAction, ManagedStatus, SharedDraft } from "../../shared/managed-backup"
import { INTUNE_TYPES } from "../../shared/intune/registry"
import { DEFAULT_SCOPE } from "../../shared/intune/scope"
import { bridge } from "../lib/bridge"
import { toast } from "../lib/toast"

const field = "block w-full rounded-lg border bg-background px-3 py-2 text-sm"

function ServiceSettings({ tenant }: { tenant: string }) {
  const [status, setStatus] = useState<ManagedStatus>()
  const [revision, setRevision] = useState(0)
  const { confirm, confirmDialog } = useConfirm()
  const [problem, setProblem] = useState("")
  const [busy, setBusy] = useState(false)
  const [reader, setReader] = useState("")
  const [draft, setDraft] = useState<SharedDraft>({
    schedule: { tenantId: tenant, enabled: false, frequency: "daily", time: "02:00", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    scope: DEFAULT_SCOPE, secondaryId: null, retentionDays: 30,
  })
  const run = async (action: ManagedAction) => {
    setBusy(true)
    setProblem("")
    try {
      const result = await bridge.backups.managed(tenant, action)
      setStatus(result)
      if (action.action === "read" || action.action === "save" || action.action === "discard") {
        setRevision(result.revision)
        if (result.policy) setDraft({ ...result.policy, secondaryId: result.policy.secondaryId === result.secondaryId ? result.secondaryId : null })
        setReader(result.reader?.clientId ?? "")
      }
      if (action.action === "save") toast("Shared settings saved.", "success")
    } catch (e) { setProblem(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  const schedule = draft.schedule
  const selection = draft.selection ?? DEFAULT_SELECTION
  const off = new Set(disabledFolders(selection))
  return <fieldset disabled={busy} className="space-y-4 text-sm">
    <Button size="sm" variant="outline" onClick={() => void run({ action: "read" })}>{status ? "Reload shared settings" : "Connect to this computer’s service"}</Button>
    <Button size="sm" variant="outline" onClick={async () => {
      if (!await confirm({ title: "Disconnect this profile?", confirmLabel: "Disconnect",
        description: "The service will keep running. This profile will stop checking shared retention and schedule conflicts." })) return
      setBusy(true)
      try {
        await bridge.backups.disconnectManaged(tenant)
        setStatus(undefined)
        setProblem("")
        toast("Disconnected this profile.", "success")
      } catch (e) { setProblem(e instanceof Error ? e.message : String(e)) }
      finally { setBusy(false) }
    }}>Disconnect</Button>
    {confirmDialog}
    {problem && <p role="alert">{problem}</p>}
    {status && <>
      <div className="space-y-1 rounded-xl bg-muted p-4" role="status">
        <p className="font-medium">{status.running ? "Running" : status.policy?.schedule.enabled ? "Scheduled" : "Paused"} · Revision {status.revision}</p>
        <p>{status.account.startsWith("tvlocal-") ? "Encrypted service storage on this computer" : "Azure storage · " + status.account}</p>
        <p>Service {status.serviceVersion} · Protocol {status.protocolVersion} · Schema {status.schemaVersion}</p>
        {status.desktopVersion !== status.serviceVersion && <p role="alert">Service and desktop versions differ. Windows checks for a newer machine-wide installation at startup and every four hours.</p>}
        {status.lastUpdate && <p role={status.lastUpdate.result === "failed" ? "alert" : undefined}>
          Last service update{status.lastUpdate.version && " to " + status.lastUpdate.version} · {new Date(status.lastUpdate.time).toLocaleString()} · {status.lastUpdate.result === "updated"
            ? "Installed" : "Failed. Check the installed publisher, disk space and Windows service logs before retrying."}
        </p>}
        {status.last?.staging === "failed" && <p role="alert">The secondary copy could not be queued. Check disk space and run another backup.</p>}
        {status.actor && <p className="break-all">Last changed by Windows SID {status.actor}</p>}
        {status.last && <p>{status.last.status} · {new Date(status.last.time).toLocaleString()} · {status.last.backup}</p>}
        {status.destination && <p className="break-all">{status.destination} · {status.copies?.pending ?? status.pending} copies pending</p>}
        {status.policy?.secondaryId && status.policy.secondaryId !== status.secondaryId && <p role="alert">The approved destination changed. Review shared copies before saving.</p>}
        {!!status.copies?.needsAttention && <p role="alert"><strong>Copies are failing, retention is paused.</strong> Copies needing attention after 24 attempts · {status.copies.needsAttention}. Check primary storage access, then retry or discard the unfinished copies.</p>}
        {!!status.copies?.failed && <p role="alert">Check primary and destination access. {status.copies.failed} copies need attention.</p>}
        {status.copies?.lastObject && <p className="break-all">Newest verified backup · {status.copies.lastBackup} · {status.copies.lastObject}</p>}
        {status.copies?.capturedAt && <Button variant="outline" onClick={() => void run({ action: "index" })}>Save service recovery index…</Button>}
        {!!status.pending && status.secondaryId && <Button variant="outline" disabled={status.running || status.transferring} onClick={() => void run({ action: "retryCopies" })}>Retry shared copies</Button>}
        {!!status.pending && <Button variant="outline" disabled={status.running} onClick={() => void run({ action: "discard", expected: status.revision, pending: status.pending })}>Discard pending and stop shared copies…</Button>}
        <p>{status.expires ? "License verified through " + new Date(status.expires).toLocaleString() : "Open a licensed Pro or MSP connection to refresh the service license."}</p>
      </div>
      {status.account.startsWith("tvlocal-") && status.savedKey && <div className="space-y-2">
        <p>To browse shared backups, import the service recovery key and copy the history into this profile’s local storage.</p>
        <Button size="sm" variant="outline" disabled={status.running} onClick={() => void run({ action: "history" })}>Copy service history…</Button>
      </div>}
      {status.interrupted && <div role="alert">An interrupted backup may already exist. Check the last run. Later slots continue automatically.
        <Button size="sm" variant="outline" onClick={() => void run({ action: "acknowledge" })}>Acknowledge interruption</Button></div>}
      <h3 className="font-medium">Service identity</h3>
      <p>Save the public certificate and add it to the tenant’s read-only Backup Reader registration. Each administrator signs in separately for manual work.</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => void run({ action: "certificate" })}>{status.reader?.state === "verified" && !status.reader.renewal ? "Create renewal certificate" : "Save public certificate"}</Button>
        <Button size="sm" variant="outline" onClick={() => void run({ action: "recovery" })}>{status.savedKey ? "Save recovery key again" : "Save service recovery key"}</Button>
      </div>
      {status.reader && <>
        <p>Certificate {status.reader.renewal ? "awaiting renewal" : status.reader.state} · expires {new Date(status.reader.notAfter).toLocaleDateString()}</p>
        {status.reader.renewal && <Button size="sm" variant="outline" onClick={() => void run({ action: "cancelRenewal" })}>Cancel certificate renewal</Button>}
        <label className="block">Backup Reader client ID<input className={field} value={reader} onChange={event => setReader(event.target.value.trim())} /></label>
        <Button size="sm" variant="outline" disabled={!reader} onClick={() => void run({ action: "verify", clientId: reader })}>Verify with Microsoft</Button>
      </>}
      <h3 className="font-medium">Shared schedule</h3>
      <p>Pause personal schedules on every participating profile. Check Azure Automation for duplicate schedules.</p>
      <label className="flex gap-2"><input type="checkbox" checked={schedule.enabled} onChange={e => setDraft({ ...draft, schedule: { ...schedule, enabled: e.target.checked } })} /> Run while users are signed out</label>
      <div className="grid gap-3 md:grid-cols-2">
        <label>Repeat<select className={field} value={schedule.frequency} onChange={e => setDraft({ ...draft, schedule: { ...schedule, frequency: e.target.value as "weekly" | "daily", weekday: 1 } })}>
          <option value="daily">Daily</option><option value="weekly">Weekly</option>
        </select></label>
        {schedule.frequency === "weekly" && <label>Day<select className={field} value={schedule.weekday} onChange={e => setDraft({ ...draft, schedule: { ...schedule, weekday: Number(e.target.value) } })}>
          {["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"].map((day, i) => <option key={day} value={i}>{day}</option>)}
        </select></label>}
        <label>Time<input className={field} type="time" value={schedule.time} onChange={e => setDraft({ ...draft, schedule: { ...schedule, time: e.target.value } })} /></label>
        <label>Time zone<input className={field} value={schedule.timeZone} onChange={e => setDraft({ ...draft, schedule: { ...schedule, timeZone: e.target.value } })} /></label>
        <label>Retention in days (0 keeps all)<input className={field} type="number" min="0" max="3650" value={draft.retentionDays} onChange={e => setDraft({ ...draft, retentionDays: Number(e.target.value) })} /></label>
      </div>
      {status.secondaryId && <label className="flex gap-2"><input type="checkbox" checked={!!draft.secondaryId} onChange={e => setDraft({ ...draft, secondaryId: e.target.checked ? status.secondaryId : null })} /> Send copies to the administrator-approved destination. Enabling this creates a small .check file.</label>}
      <details>
        <summary className="cursor-pointer">Backup scope · {draft.scope.excluded.length} types excluded</summary>
        <p className="my-2">Only types covered by the service’s enabled workloads and verified permissions will run.</p>
        <div className="max-h-64 space-y-2 overflow-auto">
          {MODULES.filter(m => m.areas.some(a => a.folders.length)).map(m => <div key={m.id}>
            <label className="flex gap-2 font-medium"><input type="checkbox" checked={selection.services.includes(m.id)}
              onChange={e => setDraft({ ...draft, selection: { ...selection, services: e.target.checked ? [...selection.services, m.id] : selection.services.filter(id => id !== m.id) } })} />{m.label}</label>
            {selection.services.includes(m.id) && m.areas.filter(a => a.optIn).map(a => {
              const selected = selection.areas?.[m.id] ?? []
              return <label className="ml-4 flex gap-2" key={a.id}><input type="checkbox" checked={selected.includes(a.id)}
                onChange={e => setDraft({ ...draft, selection: { ...selection, areas: { ...selection.areas, [m.id]: e.target.checked ? [...selected, a.id] : selected.filter(id => id !== a.id) } } })} />{a.label}</label>
            })}
          </div>)}
          {INTUNE_TYPES.filter(type => !off.has(type.folder)).map(type => <label key={type.folder} className="flex gap-2">
            <input type="checkbox" checked={!draft.scope.excluded.includes(type.folder)} onChange={e => setDraft({ ...draft, scope: { excluded: e.target.checked ? draft.scope.excluded.filter(item => item !== type.folder) : [...draft.scope.excluded, type.folder] } })} />{type.label}
          </label>)}
        </div>
      </details>
      {revision !== status.revision && <p role="alert">Another operator changed this policy. Reload before editing.</p>}
      <Button disabled={busy || status.running || revision !== status.revision} onClick={() => void run({ action: "save", expected: revision, policy: draft })}>Save shared settings</Button>
    </>}
  </fieldset>
}

export function SharedAdministration() {
  const tenants = useTenants().filter(t => t.credentials?.tenantId)
  const [selected, setSelected] = useState("")
  const id = tenants.find(t => t.credentials!.tenantId === selected)?.credentials?.tenantId ?? tenants[0]?.credentials?.tenantId
  if (!id || !navigator.platform?.startsWith("Win") || (typeof __TV_LAB_BUILD__ !== "undefined" && __TV_LAB_BUILD__)) return null
  return <Card>
    <CardHeader className="p-7 pb-4">
      <CardTitle className="flex items-center gap-3 text-xl font-medium"><Users className="size-5" />Shared administration</CardTitle>
      <CardDescription>Manage this Windows host with individual administrator accounts. Install the tenant service from the machine-wide installation first.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4 px-7 pb-7">
      <label className="block text-sm">Tenant<select className={field} value={id} onChange={e => setSelected(e.target.value)}>
        {tenants.map(t => <option key={t.id} value={t.credentials!.tenantId}>{t.name}</option>)}
      </select></label>
      <ServiceSettings key={id} tenant={id} />
    </CardContent>
  </Card>
}
