import { useTenantAccess } from "@desktop/lib/tenant-access"
import { UiText, uiKnown, uiLocale, useUiText } from "@desktop/lib/i18n"
import { expandedEntraScope } from "../../shared/intune/entra-scope"
import { privilegedRestoreEnabled } from "../../shared/intune/directory-review-folders"
import { NoticeCard, noticeActionClass } from "./NoticeCard"
import { backupAreaCoverage, needsBackupAccess } from "../../shared/services/backup-coverage"
import { needsAccessText } from "./BackupAccessHelp"
import { TENUVAULT_CLIENT_ID } from "../../shared/tenant-connection"
import { servicesStatusKey } from "../features/notifications/optional-permissions"
import { ApplicationRestoreDisclosure } from "./ApplicationRestoreDisclosure"
import { AddPermissions } from "./AddPermissions"
import { useEffect, useId, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { AlertCircle, CheckCircle2, ExternalLink, Loader2, MinusCircle, RefreshCw, User } from "lucide-react"
import { Link, useLocation, useSearchParams } from "react-router-dom"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import { useConfirm } from "~/components/ConfirmDialog"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import type { ServicesStatus } from "../../shared/ipc"
import type { AreaHealth, ConnectionHealthReport, ServiceHealth, SignInHealth } from "../../shared/connection-health/model"
import { PERSONAL_DATA } from "../../shared/services/onboarding"
import { BACKUP_SERVICES } from "../../shared/services/presentation"
import { MODULE_BY_ID, backupOnlyArea, entraApiPermissionsUrl } from "../../shared/services/modules"
import { optionalPermissionStatus, type OptionalPermissionStatus } from "../../shared/services/optional-permissions"
import { HEALTH_CAUSE_TEXT, READER_HEALTH_TEXT, SIGN_IN_HEALTH_TEXT, STORAGE_HEALTH_TEXT, changeText, healthDate, permissionRemediation, verificationText } from "../lib/connection-health-view"
import { bridge } from "../lib/bridge"
import { settingsHref } from "../lib/settings-section"
import { toast } from "../lib/toast"
import { Switch } from "./Switch"

export { Switch } from "./Switch"

async function copy(text: string, copied: string, failed: string) {
  try { await navigator.clipboard.writeText(text); toast(copied, "success") }
  catch { toast(failed, "error") }
}

function PermissionState({ state }: { state: ServiceHealth["permissions"] }) {
  const ui = useUiText()
  return <span className="text-xs text-gray-600">{state === "present" ? ui("settings.permissionsPresent") : state === "missing" ? ui("settings.permissionsMissing") : ui("settings.permissionsNotKnown")}</span>
}

/** These routes change only the exact gaps reported for the selected service or area. */
export function PermissionRoutes({ report, missing, inApp = false, restoring = false, compact = false }: { compact?: boolean; inApp?: boolean; restoring?: boolean; report: Pick<ConnectionHealthReport, "tenantId" | "clientId">; missing: readonly string[] }) {
  const ui = useUiText()
  const fix = permissionRemediation(report, missing)
  if (!fix.names.length) return null
  if (report.clientId.toLowerCase() === TENUVAULT_CLIENT_ID) return (
    <Link className="block text-sm text-blue-800 underline" to={settingsHref("signin", `sign-in-${report.tenantId}`)}>{ui("settings.reviewTenuvaultAppPermissionPacks")}</Link>
  )
  return <div data-permission-routes>
    <NoticeCard summary={compact ? ui("settings.reviewMissingPermissions") : ui("settings.needsCountMorePermissions", { count: fix.names.length })}
      details={<div className="space-y-3">
      <p className="break-words">{fix.names.join(", ")}</p>
      <p>{ui("settings.addTheseAsDelegatedMicrosoft")}</p>
      <details><summary className="cursor-pointer font-medium">{ui("settings.azureCliCommands")}</summary>
        <p className="mt-2 text-xs">{ui("settings.runInBashOrZsh")}</p>
        <pre className="my-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-card p-3 text-xs">{fix.commands}</pre>
        <Button variant="outline" size="sm" onClick={() => void copy(fix.commands, ui("settings.copiedTheAzureCliCommands"), ui("settings.couldNotCopyTheAzure"))}>{ui("settings.copyAzureCliCommands")}</Button>
      </details>
      <details><summary className="cursor-pointer font-medium">{ui("settings.registrationInEntra")}</summary>
        <p className="my-2 text-xs">{ui("settings.apiPermissionsAddAPermission")}</p>
        <a className="inline-flex items-center gap-1 underline" href={entraApiPermissionsUrl(report.clientId, report.tenantId)} target="_blank" rel="noreferrer">{ui("settings.openApiPermissionsInEntra")}<ExternalLink aria-hidden="true" className="size-3" /></a>
      </details>
      <details><summary className="cursor-pointer font-medium">{ui("settings.textForYourAdministrator")}</summary>
        <p className="my-2 break-words text-xs">{fix.request}</p>
        <Button variant="outline" size="sm" onClick={() => void copy(fix.request, ui("settings.copiedTheRequestForYour"), ui("settings.couldNotCopyTheRequest"))}>{ui("settings.copyTextForAdministrator")}</Button>
      </details>
      {inApp && <AddPermissions tenantId={report.tenantId} clientId={report.clientId} missing={fix.names} restoring={restoring} />}
      <p className="text-xs">{restoring ? ui("settings.thenSelectCheckAgainTo") : ui("settings.thenSelectCheckAgainAnd")}</p>
      </div>} />
  </div>
}

function Verification({ value }: { value: AreaHealth["verified"] }) {
  const ui = useUiText()
  return <div className="space-y-1 text-xs text-gray-600">
    <p>{verificationText(value)}</p>
    {value.cause && <p>{ui(HEALTH_CAUSE_TEXT[value.cause])}</p>}
  </div>
}


function deferredEntraArea(service: ServiceHealth, area: AreaHealth) {
  return !privilegedRestoreEnabled && service.id === "entra" && ["applications", "roles"].includes(area.id)
}

function Area({ area, service, report, busy, run }: { area: AreaHealth; service: ServiceHealth; report: ConnectionHealthReport; busy: boolean; run: (action: () => Promise<ConnectionHealthReport>) => void }) {
  const ui = useUiText()
  const deferred = deferredEntraArea(service, area)
  const backupOnly = backupOnlyArea(service.id, area.id)
  return <div className="space-y-2 border-t border-border py-3" data-area={area.id}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="text-sm font-medium text-gray-900">{uiKnown(area.label)} <span className="text-xs font-normal text-gray-500">{area.enabled ? ui("common.on") : ui("common.off")}</span></h4>
      {area.optIn && area.hasTypes && <Switch checked={area.enabled} disabled={busy || !service.enabled} label={ui("settings.includeAreaLabelInBackups", { areaLabel: uiKnown(area.label) })} onChange={enabled => run(() => bridge.services.setArea(report.tenantId, service.id, area.id, enabled))} />}
    </div>
    {service.id === "entra" && area.id === "externalIdentities" && area.hasTypes && <p className="text-xs text-gray-600">{ui("settings.apiConnectorsRequireTheBackup")}</p>}
    {service.id === "entra" && area.id === "governance" && area.hasTypes && <p className="text-xs text-gray-600">{/* i18n-ignore: lab builds only */ expandedEntraScope ? "Access packages, review definitions, lifecycle workflows and terms of use. PDFs, review decisions and workflow history are excluded." : ui("settings.agreementSettingsAndFileMetadata")}</p>}
    {privilegedRestoreEnabled && service.id === "entra" && area.id === "applications" && <ApplicationRestoreDisclosure />}
    {area.personalData && <p className="text-xs text-gray-600">{uiKnown(PERSONAL_DATA[area.id]) ?? ui("settings.storesPersonalDataInBackup")}</p>}
    {(!(service.id === "intune" && area.optIn) || area.enabled) && <p className="text-xs text-gray-600"><UiText id="settings.backupBackupRestoreRestore" values={{ backup: <PermissionState state={area.permissions} />, restore: backupOnly ? ui("restoreWizard.cannotBeRestored") : deferred ? ui("settings.availableInALaterVersion") : <PermissionState state={area.restore} /> }} /></p>}
    {!backupOnly && !deferred && area.enabled && area.permissions === "present" && area.restore === "missing" && service.access === "restore" && <p className="text-xs text-gray-600">{ui("settings.backupPermissionsArePresentRestore", { missing: area.missing.join(", ") })}</p>}
    {!area.hasTypes ? <p className="text-xs text-gray-500">{ui("settings.notVerifiedThisVersionHas")}</p> : area.enabled ? <Verification value={area.verified} /> : <p className="text-xs text-gray-500">{ui("settings.notIncludedInBackups")}</p>}
    {area.losses.length > 0 && <NoticeCard summary={ui("settings.backupAccessWasLostFor", { count: new Set(area.losses.map(loss => loss.folder)).size })}
      details={<ul className="space-y-1">{area.losses.map(loss => <li key={`${loss.mode}/${loss.folder}`}>
        {loss.mode === "app-only"
          ? ui("settings.scheduledBackupsWithTheBackup", { folder: loss.folder, since: healthDate(loss.since) })
          : ui("settings.backupsWithYourSignIn", { folder: loss.folder, since: healthDate(loss.since) })}{" "}{ui(HEALTH_CAUSE_TEXT[loss.cause])}
      </li>)}</ul>} />}
    {area.enabled && area.missing.length > 0 && <PermissionRoutes inApp report={report} missing={area.missing} />}
  </div>
}

function Service({ service, conditionalAccess, report, busy, toggle, run }: { service: ServiceHealth; conditionalAccess?: ServiceHealth; report: ConnectionHealthReport; busy: boolean; toggle: (service: ServiceHealth, enabled: boolean) => void; run: (action: () => Promise<ConnectionHealthReport>) => void }) {
  const ui = useUiText()
  const label = service.id === "conditionalAccess" ? ui("common.conditionalAccess") : uiKnown(service.label)
  const losses = service.areas.flatMap(area => area.losses)
  const included = service.areas.filter(area => area.enabled && !deferredEntraArea(service, area) && !backupOnlyArea(service.id, area.id))
  const restore = !included.length ? "unknown" : included.every(area => area.restore === "present") ? "present" : included.some(area => area.restore === "missing") ? "missing" : "unknown"
  const coverage = report.coverage?.find(row => row.service === service.id)
  const signInNeedsAccess = needsBackupAccess(coverage) && (service.enabled || conditionalAccess?.enabled)
  const readerOnly = signInNeedsAccess && coverage && report.readerReadableServices?.includes(coverage.service)
  const needsAccess = signInNeedsAccess && !readerOnly
  const signInSettings = settingsHref("signin", `sign-in-${report.tenantId}`)
  return <section id={`service-${service.id}`} className="scroll-mt-4 rounded-2xl border border-border p-4" data-service={service.id}>
    <div className="flex items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {service.id === "entra" && <User className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />}
        <h3 className="font-medium text-gray-900">{label}</h3>
        {needsAccess && <span className="rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-gray-700">{ui("common.needsAccess")}</span>}
      </div>
      {MODULE_BY_ID.get(service.id)?.switchable && <Switch checked={service.enabled} disabled={busy} label={ui("settings.includeLabelInBackups", { label })} onChange={enabled => toggle(service, enabled)} />}
    </div>
    {readerOnly && <NoticeCard className="mt-3" summary={ui("settings.onlyTheBackupReaderCan")}
      details={ui("settings.scheduledBackupsCanReadThis")} />}
    {needsAccess && coverage && <NoticeCard className="mt-3" summary={needsAccessText([label])}
      action={report.clientId.toLowerCase() === TENUVAULT_CLIENT_ID &&
        <Link className={noticeActionClass} to={signInSettings}>{ui("settings.reviewSignInOptions")}</Link>}
      details={<>
        <p>{ui("settings.yourChoiceIsSavedBackups")}</p>
        <p>{ui("settings.askAMicrosoftAdministratorTo")}</p>
        <p className="font-medium">{ui("common.areasNeedingAccess")}</p>
        <ul className="list-disc pl-4">{backupAreaCoverage(coverage).missing.map(area => <li key={area}>{uiKnown(area)}</li>)}</ul>
      </>} />}
    <p className="mt-1 text-xs text-gray-500">{uiKnown(MODULE_BY_ID.get(service.id)?.description)}</p>
    <div className="mt-3 space-y-1">
      <p className="text-xs text-gray-600"><UiText id="settings.backupBackupRestoreRestore" values={{ backup: <PermissionState state={service.permissions} />, restore: <PermissionState state={restore} /> }} /></p>
      {service.enabled && service.permissions === "present" && service.access === "restore" && service.missing.length > 0 && <p className="text-sm text-gray-600">{ui("settings.backupPermissionsArePresentRestore", { missing: service.missing.join(", ") })}</p>}
      {!service.enabled && <p className="text-sm text-gray-600">{ui("settings.offNewManualAndScheduled")}</p>}
      {!service.hasTypes ? <p className="text-sm text-gray-600">{ui("settings.thisVersionHasNoBackup", { serviceLabel: uiKnown(service.label) })}</p> : service.enabled ? <Verification value={service.verified} /> : null}
      {losses.length > 0 && <p className="text-sm text-amber-800">{losses.some(loss => loss.mode === "app-only") ? ui("settings.theBackupReaderLostAccess") : ui("settings.yourSignInLostAccess")}{" "}{ui("settings.seeTheAffectedAreasBelow")}</p>}
      {conditionalAccess && <p className="text-xs text-gray-600">{conditionalAccess.enabled ? ui("settings.conditionalAccessOnManagedUnder") : ui("settings.conditionalAccessOffManagedUnder")}</p>}
    </div>
    {service.enabled && service.missing.length > 0 && <div className="mt-3"><PermissionRoutes inApp report={report} missing={service.missing} /></div>}
    <details className="mt-3" data-service-details>
      <summary className="cursor-pointer text-sm font-medium text-gray-700">{conditionalAccess ? ui("settings.areasAndAccessCountConditional", { count: service.areas.length }) : ui("settings.areasAndAccessCount", { count: service.areas.length })}</summary>
      <div data-no-select className="my-3 space-y-1 text-xs text-gray-600">
        <label className="flex flex-wrap items-center gap-2">{ui("settings.accessToRequest")}
          <select aria-label={ui("settings.labelAccessToRequest", { label })} className="rounded-lg border border-border bg-card p-2 text-foreground" disabled={busy} value={service.access} onChange={event => run(() => bridge.services.setAccess(report.tenantId, service.id, event.target.value as "backup" | "restore"))}>
            <option value="backup">{ui("common.backup")}</option><option value="restore">{ui("settings.backupAndRestore")}</option>
          </select>
        </label>
        <p>{ui("settings.thisChoiceNamesThePermissions")}</p>
        {!privilegedRestoreEnabled && service.id === "entra" && <p>{ui("settings.restoreForAppRegistrationsEnterprise")}</p>}
      </div>
      {conditionalAccess && <Service service={conditionalAccess} report={report} busy={busy} toggle={toggle} run={run} />}
      {service.areas.map(area => <Area key={area.id} area={area} service={service} report={report} busy={busy} run={run} />)}
    </details>
  </section>
}

function SignInState({ label, state, storage = false }: { label: string; state: SignInHealth; storage?: boolean }) {
  const ui = useUiText()
  return <div className="min-w-0 rounded-xl bg-muted p-3">
    <h3 className="text-sm font-medium text-gray-900">{label}</h3>
    <p className="mt-1 text-xs text-gray-600">{ui((storage ? STORAGE_HEALTH_TEXT : SIGN_IN_HEALTH_TEXT)[state.state])}</p>
    {state.checkedAt && <p className="mt-1 text-xs text-gray-500">{ui("common.checkedCheckedAt", { checkedAt: healthDate(state.checkedAt) })}</p>}
    {state.code && <p className="mt-1 break-words text-xs text-gray-600">{state.code}{state.link && <>: <a href={state.link} target="_blank" rel="noreferrer" className="underline">{ui("settings.microsoftsDescription")}</a></>}</p>}
    {state.state !== "healthy" && state.state !== "local" && <Link className="mt-2 inline-block text-xs font-medium text-blue-700 underline" to={settingsHref(storage ? "storage" : "signin")}>{storage ? ui("settings.openStorageSettings") : ui("common.openSignInSettings")}</Link>}
  </div>
}

/** Each mounted tenant owns every request, error and receipt, so late answers cannot cross tenants. */
function TenantServices({ tenantId, clientId, name, active }: { tenantId: string; clientId: string; name: string; active: boolean }) {
  const ui = useUiText()
  const { hash } = useLocation()
  const [report, setReport] = useState<ConnectionHealthReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const alive = useRef(true)
  const acknowledged = useRef(new Set<string>())
  const queryClient = useQueryClient()
  const denied = useTenantAccess(tenantId).reason("config.edit")
  const statusKey = servicesStatusKey(tenantId, clientId)
  const { confirm, confirmDialog } = useConfirm()
  const run = async (action: () => Promise<ConnectionHealthReport>, refresh = false) => {
    const sent = ++generation.current
    setBusy(true)
    setError(null)
    try {
      if (refresh) await queryClient.cancelQueries({ queryKey: statusKey, exact: true })
      const next = await action()
      if (!alive.current || sent !== generation.current || next.tenantId.toLowerCase() !== tenantId.toLowerCase() || next.clientId.toLowerCase() !== clientId.toLowerCase()) return
      setReport(next)
      const optional = optionalPermissionStatus(next.granted ? { kind: "delegated", permissions: new Set(next.granted) } : undefined)
      const cached = queryClient.setQueryData<ServicesStatus>(statusKey, previous => previous ? { ...previous, optional } : previous)
      if (!cached && next.granted) void queryClient.invalidateQueries({ queryKey: statusKey, exact: true })
    } catch (failure) {
      if (alive.current && sent === generation.current) {
        if (refresh) {
          setReport(previous => previous ? { ...previous, granted: null } : previous)
          queryClient.setQueryData<ServicesStatus>(statusKey, cached => cached ? { ...cached, optional: optionalPermissionStatus(undefined) } : cached)
        }
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    } finally {
      if (alive.current && sent === generation.current) setBusy(false)
    }
  }
  useEffect(() => {
    alive.current = true
    // Hidden Settings panels stay mounted. Discard old account evidence before each activation.
    setReport(null)
    if (active) void run(() => bridge.health.check(tenantId))
    const unsubscribe = bridge.auth?.onAccountsChanged?.(changed => {
      if (active && changed.toLowerCase() === tenantId.toLowerCase()) {
        setReport(null)
        void run(() => bridge.health.check(tenantId))
      }
    })
    return () => { alive.current = false; generation.current++; unsubscribe?.() }
  }, [tenantId, clientId, active])

  useEffect(() => {
    if (!active || !report?.changes.length || !report.acknowledgement || acknowledged.current.has(report.acknowledgement)) return
    const receipt = report.acknowledgement
    const sent = generation.current
    // The change list is expanded in the committed DOM. Wait for a paint before acknowledging it.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (!alive.current || sent !== generation.current) return
        acknowledged.current.add(receipt)
        // Keep the displayed changes on screen; the answer may already include newer observations.
        void bridge.health.acknowledge(tenantId, receipt).catch(() => { acknowledged.current.delete(receipt) })
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [report, tenantId, active])

  const hasReport = Boolean(report)
  useEffect(() => {
    if (!active || !hasReport || !BACKUP_SERVICES.some(service => hash === `#service-${service.id}`)) return
    const frame = requestAnimationFrame(() => document.getElementById(hash.slice(1))?.scrollIntoView?.({ block: "nearest" }))
    return () => cancelAnimationFrame(frame)
  }, [active, hasReport, hash])

  const toggle = async (service: ServiceHealth, enabled: boolean) => {
    const sent = generation.current
    let confirmed = false
    if (!enabled && MODULE_BY_ID.get(service.id)?.defaultOn) {
      const serviceLabel = uiKnown(service.label)
      const ok = await confirm({ title: ui("settings.turnOffServiceLabel2", { serviceLabel }), description: ui("settings.descriptionNewManualBackupsAnd", { description: uiKnown(MODULE_BY_ID.get(service.id)?.description), serviceLabel }), confirmLabel: ui("settings.turnOffServiceLabel", { serviceLabel }), destructive: true })
      if (!ok || !alive.current || sent !== generation.current) return
      confirmed = true
    }
    await run(async () => { await bridge.services.setEnabled(tenantId, clientId, service.id, enabled, confirmed ? { confirmed: true } : undefined); return bridge.health.report(tenantId) })
  }
  return <div className="space-y-4">
    {denied && <p role="status">{denied}</p>}
    {confirmDialog}
    <div data-no-select className="flex flex-wrap items-center gap-3">
      <h3 className="text-sm font-medium text-gray-900">{name}</h3>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => bridge.health.check(tenantId, true), true)}><RefreshCw className="size-4" aria-hidden="true" />{ui("common.checkAgain")}</Button>
      {report && <span className="text-xs text-gray-500">{ui("settings.asOfEvaluatedAt", { evaluatedAt: new Date(report.evaluatedAt).toLocaleString(uiLocale()) })}</span>}
    </div>
    {busy && <p role="status" className="flex items-center gap-2 text-sm text-gray-600"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />{ui("settings.checkingConnectionHealth")}</p>}
    {error && <p role="alert" className="text-sm text-red-700">{ui("settings.connectionHealthCouldNotBe", { error: uiKnown(error) })}</p>}
    {report && active && <>
      <div className="grid gap-2 sm:grid-cols-3">
        {report.readsAsApp
          ? <div className="min-w-0 rounded-xl bg-muted p-3"><h3 className="text-sm font-medium text-gray-900">{ui("settings.microsoftGraphSignIn")}</h3><p className="mt-1 text-xs text-gray-600">{ui("settings.appSignInIsOnThis")}</p></div>
          : <SignInState label={ui("settings.microsoftGraphSignIn")} state={report.graph} />}
        <div className="min-w-0 rounded-xl bg-muted p-3"><h3 className="text-sm font-medium text-gray-900">{ui("settings.backupReader")}</h3>
          <p className="mt-1 text-xs text-gray-600">{ui(READER_HEALTH_TEXT[report.reader.state])}</p>
          {report.reader.notAfter && !report.reader.notAfter.startsWith("9999") && <p className="mt-1 text-xs text-gray-500">{report.reader.daysLeft !== undefined
            ? ui("settings.certificateExpiresNotAfterCount", { notAfter: healthDate(report.reader.notAfter), count: report.reader.daysLeft })
            : ui("settings.certificateExpiresNotAfter", { notAfter: healthDate(report.reader.notAfter) })}</p>}
          {report.reader.code && <p className="mt-1 text-xs text-gray-600">{report.reader.code}{report.reader.link && <>: <a className="underline" href={report.reader.link} target="_blank" rel="noreferrer">{ui("settings.microsoftsDescription")}</a></>}</p>}
          {report.reader.roleChange && <p className="mt-1 break-words text-xs text-gray-600">{ui("settings.addedAddedRemovedRemoved", { added: report.reader.roleChange.added.join(", ") || ui("common.noneInline"), removed: report.reader.roleChange.removed.join(", ") || ui("common.noneInline") })}</p>}
          <Link className="mt-2 inline-block text-xs font-medium text-blue-700 underline" to={settingsHref("background")}>{ui("settings.openBackupReaderSettings")}</Link>
        </div>
        <SignInState label={ui("common.backupStorage")} state={report.storage} storage />
      </div>
      {report.changes.length > 0 && <NoticeCard
        summary={ui("settings.connectionHealthFoundCountChanges", { count: report.changes.length })}
        details={<ul className="list-disc space-y-2 pl-4">{report.changes.map((change, index) => <li key={index}>{changeText(change, report.since)}</li>)}</ul>} />}
      {BACKUP_SERVICES.map(({ id }) => {
        const service = report.services.find(entry => entry.id === id)
        return service && <Service key={service.id} service={service} conditionalAccess={service.id === "entra" ? report.services.find(entry => entry.id === "conditionalAccess") : undefined} report={report} busy={busy || !!denied} toggle={(service, enabled) => void toggle(service, enabled)} run={action => void run(action)} />
      })}
      <OptionalPermissions tenantId={tenantId} entries={optionalPermissionStatus(report.granted ? { kind: "delegated", permissions: new Set(report.granted) } : undefined)} clientId={clientId} checking={busy} />
    </>}
  </div>
}

export function ServicesSettings({ active = true }: { active?: boolean }) {
  const ui = useUiText()
  const tenants = useTenants().filter(tenant => tenant.credentials?.tenantId)
  const { selectedTenant } = useSelectedTenant()
  const activeTenantId = selectedTenant?.credentials?.tenantId ?? ""
  const { key: locationKey } = useLocation()
  const [params] = useSearchParams()
  const requestedTenant = params.get("tenant")
  const [selected, setSelected] = useState(requestedTenant ?? (activeTenantId || tenants[0]?.credentials?.tenantId || ""))
  useEffect(() => { if (requestedTenant) setSelected(requestedTenant) }, [requestedTenant, locationKey])
  useEffect(() => { if (!requestedTenant && activeTenantId) setSelected(activeTenantId) }, [activeTenantId, requestedTenant, locationKey])
  const id = useId()
  const current = tenants.find(tenant => tenant.credentials?.tenantId?.toLowerCase() === selected.toLowerCase()) ?? tenants[0]
  return <Card id="services">
    <CardHeader><CardTitle>{ui("settings.servicesAndPermissions")}</CardTitle><CardDescription>{ui("settings.chooseWhatEachTenantBacks")}</CardDescription></CardHeader>
    <CardContent className="space-y-4">
      {tenants.length > 1 && <label data-no-select htmlFor={id} className="flex items-center gap-3 text-sm text-gray-700">{ui("common.tenant")}<select id={id} value={current?.credentials?.tenantId} onChange={event => setSelected(event.target.value)} className="rounded-lg border border-border bg-card p-2 text-foreground">{tenants.map(tenant => <option key={tenant.id} value={tenant.credentials!.tenantId}>{tenant.name}</option>)}</select></label>}
      {current ? <TenantServices key={`${current.credentials!.tenantId}/${current.credentials!.appId}`} tenantId={current.credentials!.tenantId} clientId={current.credentials!.appId} name={current.name} active={active} /> : <p className="text-sm text-gray-600">{ui("settings.connectAndSignInTo")}</p>}
    </CardContent>
  </Card>
}
/**
 * Delegated permissions used by specific features.
 */
function OptionalPermissions({ entries, clientId, tenantId, checking }: { entries: OptionalPermissionStatus[]; clientId: string; tenantId: string; checking: boolean }) {
  const ui = useUiText()
  const shared = clientId.toLowerCase() === TENUVAULT_CLIENT_ID
  const displayed = shared ? entries.filter(entry => entry.id === "conditionalAccessWatching" || entry.id === "groupRead") : entries
  return (
    <section aria-labelledby="optional-permissions-heading" className="space-y-2 border-t border-gray-100 pt-4 dark:border-gray-800">
      <h3 id="optional-permissions-heading" className="text-sm font-medium text-gray-900">{ui("settings.featurePermissions")}</h3>
      {/* The text switches to "Checking" while Check again runs, so every finished check is announced, also when the result is unchanged. */}
      <p role="status" aria-live="polite" className="sr-only">
        {checking ? ui("settings.checkingFeaturePermissions") : displayed.some((entry) => entry.granted === null) ? ui("settings.featurePermissionsCouldNotBe") : ui("settings.grantedOfTotalFeaturePermissions", { granted: displayed.filter((entry) => entry.granted).length, total: displayed.length })}
      </p>
      {shared ? (
        <p className="text-xs text-gray-500"><UiText id="settings.theIntunePacksIncludeGroup" components={{ a: <Link className="font-medium text-blue-800 underline" to={settingsHref("signin", `sign-in-${tenantId}`)} /> }} /></p>
      ) : <p className="text-xs text-gray-500">
        <UiText id="settings.forFeaturePermissionsWithA" components={{ span: <span className="font-mono" />, span1: <span className="font-mono" />, span2: <span className="font-mono" /> }} />
      </p>}
      <ul className="divide-y divide-gray-100 dark:divide-gray-800">
        {displayed.map((entry) => (
          <li key={entry.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm">
            {entry.granted === true ? <CheckCircle2 className="h-4 w-4 text-green-600" aria-hidden="true" /> : entry.granted === false ? <MinusCircle className="h-4 w-4 text-gray-400" aria-hidden="true" /> : <AlertCircle className="h-4 w-4 text-gray-400" aria-hidden="true" />}
            <span className="font-medium text-gray-900">{uiKnown(entry.label)}</span>
            <span className="font-mono text-xs text-gray-600">{entry.permissions.join(", ")}</span>
            <span className="text-xs text-gray-500">{entry.granted === true ? ui("settings.granted") : entry.granted === false ? ui("settings.notGrantedMissing", { missing: entry.missing.join(", ") }) : ui("common.couldNotBeChecked")}</span>
            {entry.id === "groupRecipients" && <span className="text-xs text-gray-500">{ui("settings.alsoNeedsGroupRead")}</span>}
            {!shared && entry.id === "groupRead" && <span className="basis-full text-xs text-gray-500">{ui("settings.includedInNewAppRegistrations")}</span>}
            {!shared && entry.granted === false && (
              <span className="ml-auto flex flex-wrap items-center gap-2 text-xs text-gray-500">
                {entry.setupSwitch && <span><UiText id="settings.newAppRegistrationSetupSwitch" values={{ setupSwitch: entry.setupSwitch }} components={{ span: <span className="font-mono" /> }} /></span>}
                <a href={entraApiPermissionsUrl(clientId, tenantId)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2">{ui("common.openInEntra")}<ExternalLink className="h-3 w-3" aria-hidden="true" /></a>
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
