import { ACCESS_ERRORS, can, workloadsForSelection } from "../../shared/managed-access"
import { Assignments, ServiceActivity, YourAccess } from "./ServiceAccess"
import { ServiceChannels } from "./ServiceChannels"
import { useTenantAccess } from "../lib/tenant-access"
import { type UiKey, UiText, uiKnown, uiLocale, uiSource, useUiText } from "@desktop/lib/i18n"
import { DEFAULT_SELECTION, disabledFolders, MODULES } from "../../shared/services/modules"
import { useConfirm } from "~/components/ConfirmDialog"
import { useEffect, useState } from "react"
import { Users } from "lucide-react"
import { useTenants } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import { copyDestinations, copyLabel, destinationSelection, selectedDestinations, unfinishedCopies, SERVICE_BUSY, type ManagedAction, type ManagedStatus, type SharedDraft } from "../../shared/managed-backup"
import { INTUNE_TYPES } from "../../shared/intune/registry"
import { DEFAULT_SCOPE } from "../../shared/intune/scope"
import { allowsAuditLog } from "../../shared/plans"
import { tenantLicense, tenantPlan, useLicense } from "../lib/license"
import { bridge } from "../lib/bridge"
import { scheduleTimeZones } from "../lib/schedule-draft"
import { weekdayName } from "../lib/schedules"
import { CopyDetails } from "./CopyDetails"
import { toast } from "../lib/toast"

const field = "block w-full rounded-lg border bg-background px-3 py-2 text-sm"

const setupGuide = "https://docs.tenuvault.com/getting-started/multiple-admins/#share-a-schedule-on-one-windows-computer"
const operations: Record<string, UiKey> = {
  recovery: uiSource("settings.exportRecoveryKey"), saved: uiSource("settings.confirmKeySaved"), save: uiSource("settings.saveSharedSettings"),
  discard: uiSource("settings.discardCopies"), certificate: uiSource("settings.exportCertificate"), verify: uiSource("settings.verifyBackupReader"),
  cancelRenewal: uiSource("settings.cancelRenewal"), retryCopies: uiSource("settings.retryCopies"), acknowledge: uiSource("settings.acknowledgeInterruption"),
  recoverAudit: uiSource("audit.recoverService"),
  index: uiSource("settings.exportRecoveryIndex"),
}

// IPC may wrap a service error with the channel name.
function lostAccess(message?: string) {
  return message?.includes(ACCESS_ERRORS.denied) || message?.includes("Incompatible Windows service.") || message?.includes("Access denied.") // i18n-ignore: service error matching
}

function ServiceSettings({ tenant }: { tenant: string }) {
  const ui = useUiText()
  const license = tenantLicense(useLicense().status, tenant)
  const damageRole = allowsAuditLog(tenantPlan(license), license?.auditLog) ? "alert" : undefined
  const { access } = useTenantAccess(tenant)
  const [section, select] = useState("status")
  const [status, setStatus] = useState<ManagedStatus>()
  const [revision, setRevision] = useState(0)
  const { confirm, confirmDialog } = useConfirm()
  const [callerName, setCallerName] = useState<string>()
  const [offline, setOffline] = useState(false)
  const [problem, setProblem] = useState("")
  const [busy, setBusy] = useState(false)
  const [reader, setReader] = useState("")
  const [draft, setDraft] = useState<SharedDraft>({
    schedule: { tenantId: tenant, enabled: false, frequency: "daily", time: "02:00", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    scope: DEFAULT_SCOPE, secondaryId: null, retentionDays: 30,
  })
  const run = async (action: ManagedAction | { action: "runNow" }) => {
    setBusy(true)
    setProblem("")
    try {
      const result = action.action === "runNow" ? await bridge.backups.runManaged(tenant) : await bridge.backups.managed(tenant, action)
      if (action.action === "read") { setCallerName(result.callerName); setOffline(false) }
      setStatus(result)
      if (action.action === "read" || action.action === "save" || action.action === "discard") {
        // Reconnecting after a busy service must not throw away edits made to an unchanged policy.
        const keepEdits = action.action === "read" && (offline || problem === SERVICE_BUSY) && !!status && result.revision === revision
        setRevision(result.revision)
        if (result.policy && !keepEdits) {
          const available = copyDestinations(result.copies).filter(c => c.location).map(c => c.destinationId ?? result.secondaryId)
          setDraft({ ...result.policy, ...destinationSelection(selectedDestinations(result.policy).filter(id => available.includes(id))) })
        }
        setReader(result.reader?.clientId ?? "")
      }
      if (result.indexSaved) toast(ui("settings.indexSaved"), "success")
      if (action.action === "save") toast(ui("settings.sharedSettingsSaved"), "success")
    } catch (e) {
      if (status?.mode === "roles" && e instanceof Error && lostAccess(e.message)) setStatus(undefined)
      else if (status?.mode === "roles" && (action.action === "read" || e instanceof Error && e.message === SERVICE_BUSY)) setOffline(true)
      setProblem(e instanceof Error ? e.message : String(e))
    } finally { setBusy(false) }
  }
  const [, refreshClock] = useState(0)
  const expires = Date.parse(status?.expires ?? "")
  useEffect(() => {
    if (!(expires > Date.now())) return
    let timer: ReturnType<typeof setTimeout>
    const update = () => {
      const remaining = expires - Date.now()
      if (remaining > 0) timer = setTimeout(update, Math.min(remaining, 86400_000))
      else refreshClock(value => value + 1)
    }
    update()
    return () => clearTimeout(timer)
  }, [expires])
  const licensed = expires > Date.now()
  const licencePaused = status?.policy?.schedule.enabled && !licensed
  const lastSuccess = status?.lastSuccess ?? (status?.last?.status === "Completed" && status.last.backup ? status.last : undefined)
  const destinations = copyDestinations(status?.copies)
  const approved = selectedDestinations(draft)
  const schedule = draft.schedule
  const selection = draft.selection ?? DEFAULT_SELECTION
  const off = new Set(disabledFolders(selection))
  const roles = status?.mode === "roles" || !!access?.governed
  const unavailable = !!access?.governed && !access.available
  const rights = roles && access?.governed && access.available ? access.rights : status?.rights
  const config = !roles || can(rights, "config.edit")
  const scheduleAllowed = !roles || (config || !!status?.policy && !status.policyUnreadable) &&
    (!status?.policy || can(rights, "schedule.edit", status.workloads)) && can(rights, "schedule.edit", workloadsForSelection(selection))
  const recovery = !roles || can(rights, "recovery.key")
  const audit = can(rights, "audit.read")
  const manage = can(rights, "access.manage")
  const runAllowed = can(rights, "backup.run", status?.workloads)
  const tabs = [
    ["status", ui("common.status"), true], ["schedule", ui("common.schedule"), scheduleAllowed],
    ["configuration", ui("roles.configuration"), config || recovery], ["notifications", ui("common.notifications"), config],
    ["access", ui("roles.access"), manage], ["activity", ui("roles.activity"), audit],
  ] as const
  const active = tabs.some(([id,, visible]) => visible && id === section) ? section : "status"
  const show = (id: string) => !roles || active === id
  const save = status && <>
    {revision !== status.revision && <p role="alert">{ui("settings.anotherOperatorChangedThisPolicy")}</p>}
    <Button disabled={busy || status.running || revision !== status.revision || roles && !licensed}
      onClick={() => void run({ action: "save", expected: revision, policy: !config && status.policy ? { ...status.policy, schedule } : draft })}>{ui("settings.saveSharedSettings")}</Button>
  </>
  return <fieldset data-shared disabled={busy} className="min-w-0 space-y-4 break-words text-sm">
    <p><button type="button" className="underline underline-offset-4" onClick={() => void bridge.app.openExternal(setupGuide)}>{ui("settings.openTheWindowsServiceSetup")}</button></p>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" onClick={() => void run({ action: "read" })}>
        {problem === SERVICE_BUSY ? ui("settings.retryConnection") : status ? ui("settings.reloadSharedSettings") : ui("settings.connectToThisComputersService")}
      </Button>
      <Button size="sm" variant="outline" onClick={async () => {
        if (!await confirm({ title: ui("settings.disconnectThisProfile"), confirmLabel: ui("settings.disconnect"),
          description: ui("settings.theServiceWillKeepRunning") })) return
        setBusy(true)
        try {
          await bridge.backups.disconnectManaged(tenant)
          setOffline(false)
          setStatus(undefined)
          setProblem("")
          toast(ui("settings.disconnectedThisProfile"), "success")
        } catch (e) { setProblem(e instanceof Error ? e.message : String(e)) }
        finally { setBusy(false) }
      }}>{ui("settings.disconnect")}</Button>
    </div>
    {confirmDialog}
    {problem && <p role="alert">{uiKnown(problem)}</p>}
    {!problem && access?.governed && !access.available && <p role="alert">{uiKnown(access.message) || ui("known.managedBackup.cannotVerifyWindowsServiceAccess")}</p>}
    {status && !lostAccess(access?.message) && <fieldset className="min-w-0 space-y-4" disabled={offline || unavailable}>
      {!roles && <p className="rounded-xl bg-muted p-3">{ui("roles.operators")} <button type="button" className="underline" onClick={() => void bridge.app.openExternal("https://docs.tenuvault.com/getting-started/multiple-admins/#give-each-admin-a-role")}>{ui("common.learnMore")}</button></p>}
      {roles && <>
        {!licensed && <p role="alert">{ui("roles.expired")}</p>}
        <div className="flex flex-wrap gap-2">{tabs.map(([id, label, visible]) => visible &&
          <Button size="sm" key={id} aria-pressed={active === id} variant={active === id ? "default" : "outline"} onClick={() => select(id)}>{label}</Button>)}</div>
        {active === "access" && <Assignments tenant={tenant} licensed={licensed} caller={status.caller!} />}
        {active === "activity" && <ServiceActivity tenant={tenant} />}
        {active === "notifications" && <ServiceChannels tenant={tenant} licensed={licensed} channels={status.channels ?? []} onSaved={channels => setStatus(current => current && { ...current, channels })} />}
        {active === "status" && <>
          <YourAccess rights={rights ?? {}} caller={status.caller ?? ""} name={callerName} />
          <div className="space-y-1 text-muted-foreground">
            {!config && <p>{ui("roles.configuration")} · {ui("common.notifications")} · {ui("roles.access")} · {ui("roles.required", { role: ui("roles.administrator") })}</p>}
            {!audit && <p>{ui("roles.activity")} · {ui("roles.required", { role: ui("roles.auditor") })}</p>}
            {!runAllowed && <p>{ui("known.managedBackup.aBackupOperatorAssignmentIs")}</p>}
          </div>
          {runAllowed && <Button size="sm" disabled={!licensed || status.running || status.policyUnreadable || !status.revision} onClick={() => void run({ action: "runNow" })}>{status.running ? ui("common.running") : ui("roles.run")}</Button>}
        </>}
      </>}
      {show("status") && <>
      <div className="space-y-1 rounded-xl bg-muted p-4" role="status">
        {status.policyUnreadable && <p role="alert">{ui("roles.policyUnreadable")}</p>}
        <p className="font-medium">{licencePaused ? ui("settings.pausedRefreshTheServiceLicence") : status.running ? ui("common.running") : roles && !status.policy ? ui("common.status") : status.policy?.schedule.enabled ? ui("common.scheduled") : ui("common.paused")} · {ui("settings.revisionRevision", { revision: status.revision })}</p>
        {licencePaused && <p role="alert">{ui("settings.theServiceHasNoValid")}</p>}
        {licensed && <p>{ui("settings.licenceVerifiedThroughExpires", { expires: new Date(expires).toLocaleString(uiLocale()) })}</p>}
        {!licensed && !licencePaused && <p>{ui("settings.openALicensedProOr")}</p>}
        <p>{status.lastTick ? ui("settings.lastServiceCheckCheckedAt", { checkedAt: new Date(status.lastTick).toLocaleString(uiLocale()) }) : ui("settings.lastServiceCheckNoCheck")}</p>
        <p>{lastSuccess ? ui("settings.lastSuccessfulBackupTimeBackup", { time: new Date(lastSuccess.time).toLocaleString(uiLocale()), backup: lastSuccess.backup }) : ui("settings.lastSuccessfulBackupNoSuccess")}</p>
        {!!status.recoveryFailed && <p role="alert">{ui("audit.recoveryFailed", { total: status.recoveryFailed })}</p>}
        {(!roles || audit) && <>
        {status.auditGaps?.map(gap => <p role={damageRole} key={gap.id}>{ui("audit.queueDamage")} · {ui("audit.count")} {gap.count ?? ui("common.unknown")}</p>)}
        {status.auditFailure && <p role={damageRole}>{ui("audit.recordingFailed")} · {ui("audit.count")} {status.auditFailure.count} · {status.auditFailure.first} → {status.auditFailure.last}</p>}
        {status.auditPending === null && <p role="alert">{ui("audit.pendingAuditEventsCouldNot")}</p>}
        {typeof status.auditPending === "number" && status.auditPending > 0 &&
          <p role="status">{ui("audit.windows")} · {ui("audit.pendingCountAuditEventS", { pendingCount: status.auditPending })} {config && <Button size="sm" variant="outline" disabled={busy} onClick={async () => {
            if (await confirm({ title: ui("audit.recoverService"), confirmLabel: ui("audit.recoverService"), description: ui("audit.recoverExplain") })) await run({ action: "recoverAudit" })
          }}>{ui("audit.recoverService")}</Button>}</p>}
        </>}
        {status.last && <p>{ui("settings.lastResultStatusTimeBackup", { status: uiKnown(status.last.status), time: new Date(status.last.time).toLocaleString(uiLocale()), backup: status.last.backup })}</p>}
        <p>{status.account.startsWith("tvlocal-") ? ui("settings.encryptedServiceStorageOnThis") : ui("settings.azureStorageAccount", { account: status.account })}</p>
        <p>{ui("settings.serviceServiceVersionProtocolProtocol", { serviceVersion: status.serviceVersion, protocolVersion: status.protocolVersion, schemaVersion: status.schemaVersion })}</p>
        {status.desktopVersion !== status.serviceVersion && <p role="alert">{ui("settings.serviceAndDesktopVersionsDiffer")}</p>}
        {status.lastUpdate && <p role={status.lastUpdate.result === "failed" ? "alert" : undefined}>
          {status.lastUpdate.version ? ui("settings.lastServiceUpdateToVersion", { version: status.lastUpdate.version }) : ui("settings.lastServiceUpdate")} · {new Date(status.lastUpdate.time).toLocaleString(uiLocale())} · {status.lastUpdate.result === "updated"
            ? ui("common.installed") : ui("settings.failedCheckTheInstalledPublisher")}
        </p>}
        {config && status.last?.staging === "failed" && <p role="alert">{ui("settings.theSecondaryCopyCouldNot")}</p>}
        {(!roles || audit) && status.actor && <p className="break-all">{ui("settings.lastChangedByWindowsSid", { actor: status.actor })}</p>}
        {(!roles || audit) && !!status.operations?.length && <details className="py-2">
          <summary className="cursor-pointer font-medium">{ui("settings.recentServiceOperations")}</summary>
          <ol className="mt-2 space-y-2">
            {status.operations.map((entry, i) => <li className="break-words" key={i}>
              {uiKnown(operations[entry.action])} · {entry.completed ? ui("common.completed") : ui("settings.requestedCompletionUnconfirmed")} · {new Date(entry.time).toLocaleString(uiLocale())}
              <span className="block break-all text-muted-foreground">{ui("settings.windowsSidActor", { actor: entry.actor })}</span>
            </li>)}
          </ol>
        </details>}
      </div>
      {!roles && status.account.startsWith("tvlocal-") && status.savedKey && <div className="space-y-2">
        <p>{ui("settings.toBrowseSharedBackupsImport")}</p>
        <Button size="sm" variant="outline" disabled={status.running} onClick={() => void run({ action: "history" })}>{ui("settings.copyServiceHistory")}</Button>
      </div>}
      {config && (!roles || licensed) && status.interrupted && <div role="alert">{ui("settings.anInterruptedBackupMayAlready")}
        <Button size="sm" variant="outline" onClick={() => void run({ action: "acknowledge" })}>{ui("settings.acknowledgeInterruption")}</Button></div>}
      </>}
      {show("configuration") && <fieldset className="min-w-0 space-y-3" disabled={roles && !licensed}>
        {config && <>
        {status.policy && selectedDestinations(status.policy).some(id => !destinations.some(c => c.location && c.destinationId === id)) &&
          <p role="alert">{ui("settings.theApprovedDestinationChangedReview")}</p>}
        {destinations.map(copy => {
          const scope = copy.destinationId ? { destinationId: copy.destinationId } : {}
          const pending = unfinishedCopies(copy)
          return <div key={copy.destinationId ?? status.secondaryId} role="group" aria-label={copyLabel(copy)} className="space-y-1 border-t pt-2">
            <p className="break-all font-medium">{copyLabel(copy)} · {ui("settings.pendingCopiesCount", { count: copy.pending })}</p>
            {!!copy.needsAttention && <p role="alert"><UiText id="settings.copiesAreFailingRetentionIs" values={{ needsAttention: copy.needsAttention }} components={{ strong: <strong /> }} /></p>}
            <CopyDetails state={copy} />
            {copy.problem ? <p role="alert">{uiKnown(copy.problem)}</p> : !!copy.failed && <p role="alert">{ui("settings.checkPrimaryAndDestinationAccess")}</p>}
            {copy.lastObject && <p className="break-all">{ui("settings.newestVerifiedBackupLastBackup", { lastBackup: copy.lastBackup, lastObject: copy.lastObject })}</p>}
            {(copy.capturedAt || !!pending) && <div className="flex flex-wrap gap-2 pt-2">
              {copy.location && copy.capturedAt && <Button size="sm" variant="outline" onClick={() => void run({ action: "index", ...scope })}>{ui("settings.saveServiceRecoveryIndex")}</Button>}
              {!!pending && copy.location && <Button size="sm" variant="outline" disabled={status.running || copy.transferring} onClick={() => void run({ action: "retryCopies", ...scope })}>{ui("settings.retrySharedCopies")}</Button>}
              {!!pending && <Button size="sm" variant="outline" disabled={status.running} onClick={() => void run({ action: "discard", expected: status.revision, pending, ...scope })}>{ui("settings.discardPendingAndStopShared")}</Button>}
            </div>}
          </div>
        })}
      <h3 className="font-medium">{ui("settings.serviceIdentity")}</h3>
      <p>{ui("settings.saveThePublicCertificateAnd")}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => void run({ action: "certificate" })}>{status.reader?.state === "verified" && !status.reader.renewal ? ui("settings.createRenewalCertificate") : ui("settings.savePublicCertificate")}</Button>
        <Button size="sm" variant="outline" onClick={() => void run({ action: "recovery" })}>{status.savedKey ? ui("settings.saveRecoveryKeyAgain") : ui("settings.saveServiceRecoveryKey")}</Button>
      </div>
      {status.reader && <>
        <p>{status.reader.renewal
          ? ui("settings.certificateAwaitingRenewalExpiresNot", { notAfter: new Date(status.reader.notAfter).toLocaleDateString(uiLocale()) })
          : ui("settings.certificateStateExpiresNotAfter", { state: uiKnown(status.reader.state), notAfter: new Date(status.reader.notAfter).toLocaleDateString(uiLocale()) })}</p>
        {status.reader.renewal && <Button size="sm" variant="outline" onClick={() => void run({ action: "cancelRenewal" })}>{ui("settings.cancelCertificateRenewal")}</Button>}
        <label className="block">{ui("settings.backupReaderClientId")}<input className={field} value={reader} onChange={event => setReader(event.target.value.trim())} /></label>
        <Button size="sm" variant="outline" disabled={!reader} onClick={() => void run({ action: "verify", clientId: reader })}>{ui("settings.verifyWithMicrosoft")}</Button>
      </>}
      <label className="block">{ui("settings.retentionInDays0Keeps")}<input className={field} type="number" min="0" max="3650" value={draft.retentionDays} onChange={e => setDraft({ ...draft, retentionDays: Number(e.target.value) })} /></label>
      {destinations.map(copy => {
        const id = copy.destinationId ?? status.secondaryId
        if (!id || !copy.location) return null
        return <div key={id} className="space-y-1">
          {copy.location.kind === "s3" && copy.location.format === "json" && <p className="font-medium">{ui("settings.jsonAccess")}</p>}
          <label className="flex gap-2 break-all"><input type="checkbox" checked={approved.includes(id)} onChange={e =>
            setDraft({ ...draft, ...destinationSelection(e.target.checked ? [...approved, id] : approved.filter(other => other !== id)) })} />
            {ui("settings.sendCopiesToTheAdministrator")} {copyLabel(copy)}
          </label>
        </div>
      })}
      <details>
        <summary className="cursor-pointer">{ui("settings.backupScopeCountTypesExcluded", { count: draft.scope.excluded.length })}</summary>
        <p className="my-2">{ui("settings.onlyTypesCoveredByThe")}</p>
        <div className="max-h-64 space-y-2 overflow-auto">
          {MODULES.filter(m => m.areas.some(a => a.folders.length)).map(m => <div key={m.id}>
            <label className="flex gap-2 font-medium"><input type="checkbox" checked={selection.services.includes(m.id)}
              onChange={e => setDraft({ ...draft, selection: { ...selection, services: e.target.checked ? [...selection.services, m.id] : selection.services.filter(id => id !== m.id) } })} />{uiKnown(m.label)}</label>
            {selection.services.includes(m.id) && m.areas.filter(a => a.optIn).map(a => {
              const selected = selection.areas?.[m.id] ?? []
              return <label className="ml-4 flex gap-2" key={a.id}><input type="checkbox" checked={selected.includes(a.id)}
                onChange={e => setDraft({ ...draft, selection: { ...selection, areas: { ...selection.areas, [m.id]: e.target.checked ? [...selected, a.id] : selected.filter(id => id !== a.id) } } })} />{uiKnown(a.label)}</label>
            })}
          </div>)}
          {INTUNE_TYPES.filter(type => !off.has(type.folder)).map(type => <label key={type.folder} className="flex gap-2">
            <input type="checkbox" checked={!draft.scope.excluded.includes(type.folder)} onChange={e => setDraft({ ...draft, scope: { excluded: e.target.checked ? draft.scope.excluded.filter(item => item !== type.folder) : [...draft.scope.excluded, type.folder] } })} />{uiKnown(type.label)}
          </label>)}
        </div>
      </details>
        {roles && save}
        </>}
        {!config && recovery && <Button size="sm" variant="outline" onClick={() => void run({ action: "recovery" })}>{ui("settings.saveServiceRecoveryKey")}</Button>}
      </fieldset>}
      {show("schedule") && <fieldset className="min-w-0 space-y-3" disabled={roles && !licensed}>
      <h3 className="font-medium">{ui("settings.sharedSchedule")}</h3>
      <p>{ui("settings.pausePersonalSchedulesOnEvery")}</p>
      <label className="flex gap-2"><input type="checkbox" checked={schedule.enabled} onChange={e => setDraft({ ...draft, schedule: { ...schedule, enabled: e.target.checked } })} /> {ui("settings.runWhileUsersAreSigned")}</label>
      <div className="grid gap-3 md:grid-cols-2">
        <label>{ui("settings.repeat")}<select className={field} value={schedule.frequency} onChange={e => setDraft({ ...draft, schedule: { ...schedule, frequency: e.target.value as "weekly" | "daily", weekday: 1 } })}>
          <option value="daily">{ui("settings.daily")}</option><option value="weekly">{ui("settings.weekly")}</option>
        </select></label>
        {schedule.frequency === "weekly" && <label>{ui("settings.day")}<select className={field} value={schedule.weekday} onChange={e => setDraft({ ...draft, schedule: { ...schedule, weekday: Number(e.target.value) } })}>
          {[0, 1, 2, 3, 4, 5, 6].map(day => <option key={day} value={day}>{weekdayName(day)}</option>)}
        </select></label>}
        <label>{ui("common.time")}<input className={field} type="time" value={schedule.time} onChange={e => setDraft({ ...draft, schedule: { ...schedule, time: e.target.value } })} /></label>
        <label>{ui("settings.timeZone")}<select className={field} value={schedule.timeZone} onChange={e => setDraft({ ...draft, schedule: { ...schedule, timeZone: e.target.value } })}>
          {scheduleTimeZones(schedule.timeZone).map(zone => <option key={zone}>{zone}</option>)}
        </select></label>
      </div>
        {save}
      </fieldset>}
    </fieldset>}
  </fieldset>
}

export function SharedAdministration() {
  const ui = useUiText()
  const tenants = useTenants().filter(t => t.credentials?.tenantId)
  const [selected, setSelected] = useState("")
  const id = tenants.find(t => t.credentials!.tenantId === selected)?.credentials?.tenantId ?? tenants[0]?.credentials?.tenantId
  if (!id || !navigator.platform?.startsWith("Win") || (typeof __TV_LAB_BUILD__ !== "undefined" && __TV_LAB_BUILD__)) return null
  return <Card>
    <CardHeader className="p-7 pb-4">
      <CardTitle className="flex items-center gap-3 text-xl font-medium"><Users className="size-5" />{ui("settings.sharedAdministration")}</CardTitle>
      <CardDescription>{ui("settings.manageThisWindowsHostWith")}</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4 px-7 pb-7">
      <label className="block text-sm">{ui("common.tenant")}<select className={field} value={id} onChange={e => setSelected(e.target.value)}>
        {tenants.map(t => <option key={t.id} value={t.credentials!.tenantId}>{t.name}</option>)}
      </select></label>
      <ServiceSettings key={id} tenant={id} />
    </CardContent>
  </Card>
}
