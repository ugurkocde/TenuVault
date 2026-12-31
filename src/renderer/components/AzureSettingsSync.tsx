import { useTenantAccess } from "@desktop/lib/tenant-access"
import { useCallback, useEffect, useState } from "react"
import { CloudCog } from "lucide-react"
import { uiKnown, uiLocale, uiSource, useUiText } from "@desktop/lib/i18n"
import { useTenants } from "~/contexts/TenantContext"
import { useConfirm } from "~/components/ConfirmDialog"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import { Button } from "~/components/ui/button"
import type { AzureCoverage, AzureSettingsAction, AzureSettingsStatus } from "../../shared/azure-settings"
import { includedTypes } from "../../shared/intune/scope"
import { MODULES } from "../../shared/services/modules"
import { bridge } from "../lib/bridge"
import { retentionTierSummary } from "../lib/retention-text"
import { describeRecurrence } from "../lib/schedules"

const problems = {
  rollback: uiSource("azureSync.rollback"),
  missing: uiSource("azureSync.missing"),
  replaced: uiSource("azureSync.replaced"), update: uiSource("azureSync.update"),
  damaged: uiSource("azureSync.damaged"),
  access: uiSource("azureSync.access"), review: uiSource("azureSync.review"), invalid: uiSource("azureSync.invalid"),
  changed: uiSource("azureSync.changed"), busy: uiSource("azureSync.busy"), schedule: uiSource("azureSync.schedule"),
}

function Coverage({ label, value, compare }: { label: string; value: AzureCoverage; compare?: AzureCoverage }) {
  const ui = useUiText()
  const folders = includedTypes(value.scope, value.selection)
  const other = new Set(compare ? includedTypes(compare.scope, compare.selection).map(row => row.folder) : [])
  const services = MODULES.filter(m => value.selection.services.includes(m.id)).map(m => {
    const areas = m.areas.filter(area => value.selection.areas?.[m.id]?.includes(area.id)).map(area => uiKnown(area.label))
    return [uiKnown(m.label), ...areas].join(" · ")
  })
  return <section className="min-w-0 space-y-2 rounded-xl border p-4">
    <h3 className="font-medium">{label}</h3>
    <p>{services.join(", ")}</p>
    <details>
      <summary className="cursor-pointer">{ui("common.included")} · {folders.length}</summary>
      <ul className="mt-2 max-h-48 list-disc space-y-1 overflow-auto pl-5 text-muted-foreground">
        {folders.map(row => <li key={row.folder} className={compare && !other.has(row.folder) ? "font-semibold text-foreground" : undefined}>{uiKnown(row.label)}</li>)}
      </ul>
    </details>
  </section>
}

function TenantSync({ tenant, active }: { tenant: string; active: boolean }) {
  const ui = useUiText()
  const denied = useTenantAccess(tenant).reason("config.edit")
  const { confirm, confirmDialog } = useConfirm()
  const [status, setStatus] = useState<AzureSettingsStatus>()
  const [busy, setBusy] = useState(false)
  const run = useCallback(async (request: AzureSettingsAction) => {
    setBusy(true)
    try { setStatus(await bridge.settingsTransfer.azure(tenant, request)) }
    catch { setStatus(previous => ({ ...(previous ?? { enabled: false, owner: false, account: "" }), problem: "access" })) }
    finally { setBusy(false) }
  }, [tenant])
  useEffect(() => {
    if (!active || denied) return
    let current = true
    void bridge.settingsTransfer.azureStatus(tenant).then(local => {
      if (!current) return
      if (local.enabled && !local.problem) void run({ action: "status" })
      else setStatus(local)
    }).catch(() => { if (current) setStatus({ account: "", enabled: false, owner: false, problem: "access" }) })
    return () => { current = false }
  }, [active, denied, run, tenant])
  useEffect(() => {
    if (!active || denied || busy || !status?.enabled || status.preview) return
    let current = true
    const timer = setInterval(() => {
      void bridge.settingsTransfer.azureStatus(tenant).then(local => {
        if (!current) return
        if (!local.enabled || local.owner !== status.owner || local.account !== status.account || local.problem) setStatus(local)
        else if (status.problem) void run({ action: "status" })
      }).catch(() => undefined)
    }, 15_000)
    return () => { current = false; clearInterval(timer) }
  }, [active, busy, denied, run, status, tenant])
  if (denied) return <p role="status">{denied}</p>
  if (!status) return <p role="status">{ui("common.loading")}</p>
  const { preview, enabled } = status
  const policy = preview?.policy ?? status.policy
  const schedule = policy?.schedule
  return <fieldset disabled={busy} aria-busy={busy} className="space-y-3">
    {status.problem && <p role="alert" className="font-medium">{ui(problems[status.problem])}</p>}
    <p>{ui("azureSync.authority")}</p>
    {policy && <div role="status" className="space-y-1 rounded-xl bg-muted p-4">
      <p className="font-medium">{status.owner ? ui("azureSync.owner") : ui("azureSync.member")}</p>
      {status.updated && <p>{ui("settings.revisionRevision", { revision: status.revision })} · {new Date(status.updated).toLocaleString(uiLocale())}</p>}
      <p>{schedule?.enabled ? describeRecurrence(schedule) : ui("common.notScheduled")}
        {schedule?.enabled && schedule.blackout && ` · ${ui("common.paused")} ${schedule.blackout.start}–${schedule.blackout.end}`}</p>
      <p>{ui("settings.keepBackupsFor")} · {retentionTierSummary(policy.retentionDays, policy)
        ?? (policy.retentionDays ? ui("settings.countDays", { count: policy.retentionDays }) : ui("settings.forever"))}</p>
    </div>}
    {preview && <>
      <div className="grid gap-3 md:grid-cols-2">
        <Coverage label={ui("settings.onThisComputer")} value={preview.local} compare={preview.remote} />
        {preview.remote && <Coverage label={ui("settings.azureStorageAccount", { account: status.account })} value={preview.remote} compare={preview.local} />}
      </div>
      {preview.republish && <p role="alert" className="font-medium">{ui("azureSync.republish")}</p>}
      <p>{ui("azureSync.consent")}</p>
    </>}
    <div className="flex flex-wrap gap-2">
      {preview ? <>
        {preview.remote && <Button size="sm" onClick={() => void run({ action: "accept", review: preview.id })}>{ui("azureSync.accept")}</Button>}
        {(!preview.remote || enabled && !preview.acceptOnly) && <Button variant={preview.remote ? "outline" : "default"} size="sm" onClick={() => void run({ action: "publish", review: preview.id })}>
          {preview.remote ? ui("azureSync.replace") : ui("azureSync.publish")}</Button>}
        <Button size="sm" variant="ghost" onClick={() => void run({ action: "status" })}>{ui("common.cancel")}</Button>
      </> : <>
        {status.problem !== "damaged" && <Button variant="outline" size="sm" onClick={() => void run({ action: "review" })}>{ui("azureSync.compare")}</Button>}
        {enabled && <>
          {status.problem !== "damaged" && <Button size="sm" variant="outline" onClick={() => void run({ action: "refresh" })}>{ui("common.refresh")}</Button>}
          <Button size="sm" variant="ghost" onClick={async () => {
            if (await confirm({ title: ui("settings.disconnectThisProfile"), description: ui("azureSync.disconnect"), confirmLabel: ui("settings.disconnect") })) await run({ action: "disconnect" })
          }}>{ui("settings.disconnect")}</Button>
        </>}
      </>}
    </div>
    {confirmDialog}
  </fieldset>
}

export function AzureSettingsSync({ active, initialTenant }: { active: boolean; initialTenant?: string | null }) {
  const ui = useUiText()
  const tenants = useTenants().filter(t => t.credentials?.tenantId && /^[a-z0-9]{3,24}$/.test(t.resources?.storageAccountName ?? ""))
  const [selected, setSelected] = useState(initialTenant ?? "")
  useEffect(() => { if (initialTenant) setSelected(initialTenant) }, [initialTenant])
  const tenant = tenants.find(t => t.credentials!.tenantId.toLowerCase() === selected.toLowerCase()) ?? tenants[0]
  if (!tenant) return null
  const id = tenant.credentials!.tenantId
  return <Card id="azure-settings-sync">
    <CardHeader className="p-7 pb-4">
      <CardTitle className="flex items-center gap-3 text-xl font-medium"><CloudCog className="size-5" />{ui("azureSync.title")}</CardTitle>
      <CardDescription>{ui("azureSync.description")}</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4 px-7 pb-7 text-sm">
      <label className="block">{ui("common.tenant")}
        <select className="mt-1 block w-full rounded-lg border bg-background px-3 py-2" value={id} onChange={event => setSelected(event.target.value)}>
          {tenants.map(t => <option key={t.id} value={t.credentials!.tenantId}>{t.name} · {t.resources?.storageAccountName}</option>)}
        </select>
      </label>
      <TenantSync key={id + tenant.resources?.storageAccountName} tenant={id} active={active} />
    </CardContent>
  </Card>
}
