import { useTenantAccess } from "@desktop/lib/tenant-access"
import { UiText, uiKnown, uiLocale, useUiText } from "@desktop/lib/i18n"
import { expandedEntraScope } from "../../shared/intune/entra-scope"
import { privilegedRestoreEnabled } from "../../shared/intune/directory-review-folders"
import { NoticeCard, noticeActionClass } from "./NoticeCard"
import { backupAreaCoverage, needsBackupAccess } from "../../shared/services/backup-coverage"
import { TENUVAULT_CLIENT_ID } from "../../shared/tenant-connection"
import { servicesStatusKey } from "../features/notifications/optional-permissions"
import { ApplicationRestoreDisclosure } from "./ApplicationRestoreDisclosure"
import { AddPermissions } from "./AddPermissions"
import { useEffect, useId, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { AlertCircle, CheckCircle2, ChevronDown, ExternalLink, HardDrive, MinusCircle, Monitor, RefreshCw, ShieldCheck, User } from "lucide-react"
import { Link, useLocation, useSearchParams } from "react-router-dom"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import { cn } from "~/lib/utils"
import { useConfirm } from "~/components/ConfirmDialog"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import type { ServicesStatus } from "../../shared/ipc"
import type { AreaHealth, ConnectionHealthReport, ServiceHealth, SignInHealth } from "../../shared/connection-health/model"
import { PERSONAL_DATA } from "../../shared/services/onboarding"
import { BASE_PERMISSIONS } from "../../shared/services/manifest"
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
export function PermissionRoutes({ report, missing, inApp = false, restoring = false, compact = false, expandedFor }: {
  report: Pick<ConnectionHealthReport, "tenantId" | "clientId">
  missing: readonly string[]
  inApp?: boolean
  restoring?: boolean
  compact?: boolean
  expandedFor?: "backup" | "restore"
}) {
  const ui = useUiText()
  const fix = permissionRemediation(report, missing)
  if (!fix.names.length) return null
  const names = <p className="break-words font-mono">{fix.names.join(", ")}</p>
  if (report.clientId.toLowerCase() === TENUVAULT_CLIENT_ID) return <div className="space-y-2">
    {expandedFor && names}
    <Link className="block text-sm font-medium text-blue-800 underline" to={settingsHref("signin", `sign-in-${report.tenantId}`)}>{ui("settings.reviewTenuvaultAppPermissionPacks")}</Link>
  </div>
  const summary = compact ? ui("settings.reviewMissingPermissions") : ui("settings.needsCountMorePermissions", { count: fix.names.length })
  const manual = <div className="space-y-3">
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
  </div>
  const add = inApp && <AddPermissions tenantId={report.tenantId} clientId={report.clientId} missing={fix.names} restoring={restoring} />
  const details = <div className="space-y-3">
    {names}
    {expandedFor ? <>
      {add}
      <details className="space-y-2"><summary className="cursor-pointer font-medium">{ui("settings.moreOptions")}</summary>{manual}</details>
    </> : <>{manual}{add}</>}
    <p className="text-xs">{restoring || expandedFor === "restore" ? ui("settings.thenSelectCheckAgainTo") : ui("settings.thenSelectCheckAgainAnd")}</p>
  </div>
  return <div data-permission-routes>
    {expandedFor ? <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-gray-700">
      <p className="text-sm font-medium text-amber-900">{summary}</p>
      {details}
    </div> : <NoticeCard summary={summary} details={details} />}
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

interface ServiceProps {
  service: ServiceHealth
  report: ConnectionHealthReport
  busy: boolean
  run: (action: () => Promise<ConnectionHealthReport>) => void
}

function AreaPermission({ state, requested }: { state: AreaHealth["permissions"]; requested: boolean }) {
  const ui = useUiText()
  if (state === "unknown") return ui("common.unknown")
  if (state === "present") return <span className="inline-flex items-center gap-1.5">
    <CheckCircle2 className="size-3.5 shrink-0 text-green-700" aria-hidden="true" />{ui("settings.granted")}
  </span>
  return <span className={cn("inline-flex items-center gap-1.5", requested && "text-amber-800")}>
    {requested ? <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" /> : <MinusCircle className="size-3.5 shrink-0" aria-hidden="true" />}
    {ui("settings.notGranted")}
  </span>
}

function Areas({ service, report, busy, run, optional }: ServiceProps & { optional: boolean }) {
  const ui = useUiText()
  const areas = service.areas.filter(area => area.optIn === optional)
  if (!areas.length) return null
  const showPermissions = areas.some(area => area.enabled)
  return <table className="w-full table-fixed text-left">
    <thead className="text-gray-700">
      <tr className="border-b border-border">
        <th scope="col" className="pb-2 font-semibold">{optional ? ui("settings.optionalAreas") : ui("settings.standardAreas")}</th>
        {showPermissions && <>
          <th scope="col" className="w-[22%] pb-2 pl-2 font-semibold">{ui("common.backup")}</th>
          <th scope="col" className="w-[22%] pb-2 pl-2 font-semibold">{ui("common.restore")}</th>
        </>}
        {optional && <th scope="col" className="w-24"><span className="sr-only">{ui("common.included")}</span></th>}
      </tr>
    </thead>
    {areas.map(area => {
      const deferred = deferredEntraArea(service, area)
      const backupOnly = backupOnlyArea(service.id, area.id)
      // Only repeat verification when the area's result differs or a failed read needs explanation.
      const sameVerification = (area.verified.state === "verified" || area.verified.state === "noBackup") &&
        area.verified.state === service.verified.state && area.verified.at === service.verified.at && area.verified.mode === service.verified.mode
      // The shared app always leads to the same tenant pack. Own apps can request a smaller set per area.
      const separateFix = area.missing.length > 0 && report.clientId.toLowerCase() !== TENUVAULT_CLIENT_ID &&
        (area.missing.length !== service.missing.length || area.missing.some(name => !service.missing.includes(name)))
      return <tbody key={area.id} data-area={area.id} className="border-b border-border last:border-b-0">
        <tr>
          <th scope="row" className="py-2.5 text-sm font-medium text-gray-900">{uiKnown(area.label)}</th>
          {showPermissions && <>
            <td className="pl-2">{area.enabled && <AreaPermission state={area.permissions} requested />}</td>
            <td className="pl-2">{area.enabled && (backupOnly ? ui("restoreWizard.cannotBeRestored") : deferred ? ui("settings.availableInALaterVersion") :
              <AreaPermission state={area.restore} requested={service.access === "restore" && area.missing.length > 0} />)}</td>
          </>}
          {optional && <td className="text-right">{area.hasTypes && <Switch checked={area.enabled} disabled={busy || !service.enabled} label={ui("settings.includeAreaLabelInBackups", { areaLabel: uiKnown(area.label) })} onChange={enabled => run(() => bridge.services.setArea(report.tenantId, service.id, area.id, enabled))} />}</td>}
        </tr>
        <tr><td colSpan={1 + (showPermissions ? 2 : 0) + (optional ? 1 : 0)} className="space-y-2 pb-3 empty:hidden">
          {service.id === "entra" && area.id === "externalIdentities" && area.hasTypes && <p>{ui("settings.apiConnectorsRequireTheBackup")}</p>}
          {service.id === "entra" && area.id === "governance" && area.hasTypes && <p>{/* i18n-ignore: lab builds only */ expandedEntraScope ? "Access packages, review definitions, lifecycle workflows and terms of use. PDFs, review decisions and workflow history are excluded." : ui("settings.agreementSettingsAndFileMetadata")}</p>}
          {privilegedRestoreEnabled && service.id === "entra" && area.id === "applications" && <ApplicationRestoreDisclosure />}
          {area.personalData && <p>{uiKnown(PERSONAL_DATA[area.id]) ?? ui("settings.storesPersonalDataInBackup")}</p>}
          {!area.hasTypes ? <p>{ui("settings.notVerifiedThisVersionHas")}</p> : area.enabled && !sameVerification && <Verification value={area.verified} />}
          {area.losses.length > 0 && <NoticeCard tone="warning" summary={ui("settings.backupAccessWasLostFor", { count: new Set(area.losses.map(loss => loss.folder)).size })}
            details={<ul className="space-y-1">{area.losses.map(loss => <li key={`${loss.mode}/${loss.folder}`}>
              {loss.mode === "app-only"
                ? ui("settings.scheduledBackupsWithTheBackup", { folder: loss.folder, since: healthDate(loss.since) })
                : ui("settings.backupsWithYourSignIn", { folder: loss.folder, since: healthDate(loss.since) })}{" "}{ui(HEALTH_CAUSE_TEXT[loss.cause])}
            </li>)}</ul>} />}
          {area.enabled && separateFix && <PermissionRoutes inApp report={report} missing={area.missing} />}
        </td></tr>
      </tbody>
    })}
  </table>
}

function ServiceStatus({ service, restore, restoreGap }: { service: ServiceHealth; restore: ServiceHealth["permissions"]; restoreGap: boolean }) {
  const ui = useUiText()
  if (!service.enabled) return ui("settings.notIncludedInBackups")
  if (!service.hasTypes) return ui("settings.thisVersionHasNoBackup", { serviceLabel: uiKnown(service.label) })
  if (service.permissions === "unknown") return ui("settings.permissionsNotKnown")
  if (service.permissions === "missing" || service.missing.length > 0) {
    return <span className="inline-flex items-center gap-1.5 text-amber-800">
      <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
      {service.permissions === "missing" ? ui("settings.backupPermissionsMissing") : restoreGap ? ui("settings.restorePermissionsMissing") : ui("settings.signInPermissionsMissing")}
    </span>
  }
  return <span className="inline-flex items-center gap-1.5">
    <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0 text-green-700" />
    {service.access === "restore" && restore === "present" ? ui("settings.backupAndRestorePermissionsPresent") : ui("settings.backupPermissionsPresent")}
  </span>
}

function Service({ service, conditionalAccess, report, busy, toggle, run }: ServiceProps & { conditionalAccess?: ServiceHealth; toggle: (service: ServiceHealth, enabled: boolean) => void }) {
  const ui = useUiText()
  const [open, setOpen] = useState(false)
  const id = useId()
  const module = MODULE_BY_ID.get(service.id)
  const label = service.id === "conditionalAccess" ? ui("common.conditionalAccess") : uiKnown(service.label)
  const Icon = service.id === "entra" ? User : service.id === "conditionalAccess" ? ShieldCheck : Monitor
  const losses = service.areas.flatMap(area => area.losses)
  const included = service.areas.filter(area => area.enabled && !deferredEntraArea(service, area) && !backupOnlyArea(service.id, area.id))
  const restore = !included.length ? "unknown" : included.every(area => area.restore === "present") ? "present" : included.some(area => area.restore === "missing") ? "missing" : "unknown"
  // The missing list can also include permissions for sign-in, even on a backup-only service.
  const missingServicePermissions = service.missing.filter(name => !BASE_PERMISSIONS.includes(name))
  const restoreNeeds = service.access === "restore" && service.permissions === "present" ? missingServicePermissions : []
  // Coverage groups Conditional Access under Entra. Show the notice on the enabled row.
  const coverageId = service.id === "conditionalAccess" && !report.services.find(entry => entry.id === "entra")?.enabled ? "entra" : service.id
  const coverage = report.coverage?.find(row => row.service === coverageId)
  const signInNeedsAccess = service.enabled && needsBackupAccess(coverage)
  const readerOnly = signInNeedsAccess && coverage && report.readerReadableServices?.includes(coverage.service)
  const needsAccess = signInNeedsAccess && !readerOnly
  const signInSettings = settingsHref("signin", `sign-in-${report.tenantId}`)
  const failedRead = service.verified.state === "partly" || service.verified.state === "notVerified"
  const showReadWarning = service.enabled && failedRead && !signInNeedsAccess
  return <section id={`service-${service.id}`} aria-labelledby={`${id}-label`} className="scroll-mt-4" data-service={service.id}>
    <div className="group relative flex items-center gap-3 px-4 py-4 hover:bg-muted/40">
      <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-gray-700"><Icon className="size-5" aria-hidden="true" /></span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <h3 id={`${id}-label`} className="font-medium text-gray-900">{label}</h3>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-gray-600">
            <ServiceStatus service={service} restore={restore} restoreGap={restoreNeeds.length > 0} />
            {needsAccess && <span className="font-medium text-amber-800">{ui("common.needsAccess")}</span>}
          </div>
        </div>
        <button type="button" data-service-expand aria-expanded={open} aria-controls={id} aria-labelledby={`${id}-label ${id}-action`}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg py-1 text-sm font-medium text-gray-700 outline-none after:absolute after:inset-0 group-hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setOpen(!open)}>
          <span id={`${id}-action`}>{open ? ui("settings.areasAndAccessCount", { count: service.areas.length }) : ui("settings.areasAndAccess")}</span>
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground", open && "rotate-180")} aria-hidden="true" />
        </button>
      </div>
      {module?.switchable && <div className="relative flex min-w-20 shrink-0 border-l border-border pl-4 [&_label]:cursor-pointer">
        <Switch checked={service.enabled} disabled={busy} label={ui("settings.includeLabelInBackups", { label })} onChange={enabled => toggle(service, enabled)} />
      </div>}
    </div>
    {readerOnly && <NoticeCard className="mx-4 mb-3" summary={ui("settings.onlyTheBackupReaderCan")}
      details={ui("settings.scheduledBackupsCanReadThis")} />}
    {needsAccess && coverage && <NoticeCard tone="warning" className="mx-4 mb-3" summary={ui("settings.yourChoiceIsSavedBackups")}
      action={report.clientId.toLowerCase() === TENUVAULT_CLIENT_ID &&
        <Link className={noticeActionClass} to={signInSettings}>{ui("settings.reviewSignInOptions")}</Link>}
      details={<>
        <p>{ui("settings.askAMicrosoftAdministratorTo")}</p>
        <p className="font-medium">{ui("common.areasNeedingAccess")}</p>
        <ul className="list-disc pl-4">{backupAreaCoverage(coverage).missing.map(area => <li key={area}>{uiKnown(area)}</li>)}</ul>
      </>} />}
    {losses.length > 0 && <p className="mx-4 mb-3 text-sm text-amber-800">{losses.some(loss => loss.mode === "app-only") ? ui("settings.theBackupReaderLostAccess") : ui("settings.yourSignInLostAccess")}{" "}{ui("settings.seeTheAffectedAreasBelow")}</p>}
    {showReadWarning && (service.verified.notVerified.length > 1
      ? <NoticeCard tone="warning" className="mx-4 mb-3" summary={ui("settings.lastBackupUnreadTypes", { count: service.verified.notVerified.length })} details={<Verification value={service.verified} />} />
      : <div className="mx-4 mb-3 rounded-lg bg-amber-50 p-3"><Verification value={service.verified} /></div>)}
    <div id={id} hidden={!open} className="space-y-4 border-t border-border bg-muted/25 px-5 py-4 text-xs text-gray-600" data-service-details>
      <p>{uiKnown(module?.description)}</p>
      <div className="space-y-2">
        <label data-no-select className="flex flex-wrap items-center gap-3 text-sm font-medium text-gray-900">{ui("settings.accessToRequest")}
          <select aria-label={ui("settings.labelAccessToRequest", { label })} className="max-w-full rounded-lg border border-border bg-card p-2 text-foreground" disabled={busy} value={service.access} onChange={event => run(() => bridge.services.setAccess(report.tenantId, service.id, event.target.value as "backup" | "restore"))}>
            <option value="backup">{ui("common.backup")}</option><option value="restore">{ui("settings.backupAndRestore")}</option>
          </select>
        </label>
        <p>{ui("settings.thisChoiceNamesThePermissions")}</p>
        {!privilegedRestoreEnabled && service.id === "entra" && <p>{ui("settings.restoreForAppRegistrationsEnterprise")}</p>}
      </div>
      {service.enabled ? <div className="space-y-1">
        <p><UiText id="settings.backupBackupRestoreRestore" values={{ backup: <PermissionState state={service.permissions} />, restore: <PermissionState state={restore} /> }} /></p>
        {service.hasTypes && !showReadWarning && <Verification value={service.verified} />}
        {restoreNeeds.length > 0 && <p className="text-amber-800">{ui("settings.backupPermissionsArePresentRestore", { missing: restoreNeeds.join(", ") })}</p>}
      </div> : <p>{ui("settings.offNewManualAndScheduled")}</p>}
      {service.enabled && service.missing.length > 0 && <PermissionRoutes expandedFor={restoreNeeds.length ? "restore" : "backup"} inApp report={report} missing={service.missing} />}
      <Areas optional service={service} report={report} busy={busy} run={run} />
      <Areas optional={false} service={service} report={report} busy={busy} run={run} />
    </div>
    {/* Conditional Access has its own switch and can run while the rest of Entra ID is off. */}
    {conditionalAccess && <div className="border-t border-border"><Service service={conditionalAccess} report={report} busy={busy} toggle={toggle} run={run} /></div>}
  </section>
}

function SignInState({ label, state, storage = false }: { label: string; state: SignInHealth; storage?: boolean }) {
  const ui = useUiText()
  return <div className="min-w-0 rounded-xl bg-muted/60 p-3">
    <h3 className="text-sm font-medium text-gray-900">{label}</h3>
    <p className="mt-1 text-xs text-gray-600">{ui((storage ? STORAGE_HEALTH_TEXT : SIGN_IN_HEALTH_TEXT)[state.state])}</p>
    {state.checkedAt && <p className="mt-1 text-xs text-gray-500">{ui("common.checkedCheckedAt", { checkedAt: healthDate(state.checkedAt) })}</p>}
    {state.code && <p className="mt-1 break-words text-xs text-gray-600">{state.code}{state.link && <>: <a href={state.link} target="_blank" rel="noreferrer" className="underline">{ui("settings.microsoftsDescription")}</a></>}</p>}
    {state.state !== "healthy" && state.state !== "local" && <Link className="mt-2 inline-block text-xs font-medium text-blue-700 underline" to={settingsHref(storage ? "storage" : "signin")}>{storage ? ui("settings.openStorageSettings") : ui("common.openSignInSettings")}</Link>}
  </div>
}

const disclosureSummary = "flex cursor-pointer list-none items-center gap-3 rounded-lg py-4 text-sm font-medium hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"

function ConnectionHealth({ report }: { report: ConnectionHealthReport }) {
  const ui = useUiText()
  const checks = [
    { label: ui("settings.microsoftGraphSignIn"), state: report.readsAsApp ? "app" : report.graph.state },
    { label: ui("settings.backupReader"), state: report.reader.state },
    { label: ui("common.backupStorage"), state: report.storage.state },
  ]
  const needsAttention = (state: string) => !["healthy", "local", "app", "notSetUp"].includes(state)
  return <details data-connection-health className="group/health" open={checks.some(check => needsAttention(check.state))}>
    <summary className={disclosureSummary}>
      <span className="flex flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {ui("settings.connectionHealth")}
        <span className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-normal text-gray-600">
          {checks.map(({ label, state }) => <span key={label} className="inline-flex items-center gap-1.5">
            {needsAttention(state) ? <AlertCircle className="size-4 text-amber-800" aria-label={ui("governance.needsAttention")} />
              : state === "healthy" ? <CheckCircle2 className="size-4 text-green-700" aria-label={ui("audit.linked")} />
              : state === "local" ? <HardDrive className="size-4" aria-label={ui("settings.onThisComputer")} />
              : <MinusCircle className="size-4 text-muted-foreground" aria-label={state === "app" ? ui("settings.appSignIn") : ui("known.settingsTransfer.notSetUp")} />}
            {label}
          </span>)}
        </span>
      </span>
      <ChevronDown className="size-4 shrink-0 text-muted-foreground group-open/health:rotate-180" aria-hidden="true" />
    </summary>
    <div className="mb-4 grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2">
      {report.readsAsApp
        ? <div className="min-w-0 rounded-xl bg-muted/60 p-3"><h3 className="text-sm font-medium text-gray-900">{ui("settings.microsoftGraphSignIn")}</h3><p className="mt-1 text-xs text-gray-600">{ui("settings.appSignInIsOnThis")}</p></div>
        : <SignInState label={ui("settings.microsoftGraphSignIn")} state={report.graph} />}
      <div className="min-w-0 rounded-xl bg-muted/60 p-3"><h3 className="text-sm font-medium text-gray-900">{ui("settings.backupReader")}</h3>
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
  </details>
}

/** Each mounted tenant owns every request, error and receipt, so late answers cannot cross tenants. */
function TenantServices({ tenantId, clientId, active }: { tenantId: string; clientId: string; active: boolean }) {
  const ui = useUiText()
  const { hash } = useLocation()
  const [report, setReport] = useState<ConnectionHealthReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  type Operation = "check" | "refresh" | "save"
  const [pending, setPending] = useState<Operation | null>(null)
  const busy = pending !== null
  const generation = useRef(0)
  const alive = useRef(true)
  const acknowledged = useRef(new Set<string>())
  const queryClient = useQueryClient()
  const denied = useTenantAccess(tenantId).reason("config.edit")
  const statusKey = servicesStatusKey(tenantId, clientId)
  const { confirm, confirmDialog } = useConfirm()
  const run = async (action: () => Promise<ConnectionHealthReport>, operation: Operation = "save") => {
    const sent = ++generation.current
    setPending(operation)
    setError(null)
    try {
      if (operation === "refresh") await queryClient.cancelQueries({ queryKey: statusKey, exact: true })
      const next = await action()
      if (!alive.current || sent !== generation.current || next.tenantId.toLowerCase() !== tenantId.toLowerCase() || next.clientId.toLowerCase() !== clientId.toLowerCase()) return
      setReport(next)
      const optional = optionalPermissionStatus(next.granted ? { kind: "delegated", permissions: new Set(next.granted) } : undefined)
      const cached = queryClient.setQueryData<ServicesStatus>(statusKey, previous => previous ? { ...previous, optional } : previous)
      if (!cached && next.granted) void queryClient.invalidateQueries({ queryKey: statusKey, exact: true })
    } catch (failure) {
      if (alive.current && sent === generation.current) {
        if (operation === "refresh") {
          setReport(previous => previous ? { ...previous, granted: null } : previous)
          queryClient.setQueryData<ServicesStatus>(statusKey, cached => cached ? { ...cached, optional: optionalPermissionStatus(undefined) } : cached)
        }
        const error = failure instanceof Error ? failure.message : String(failure)
        setError(operation === "save" ? ui("plans.couldNotSaveTheChoice", { error: uiKnown(error) }) : ui("settings.connectionHealthCouldNotBe", { error: uiKnown(error) }))
      }
    } finally {
      if (alive.current && sent === generation.current) setPending(null)
    }
  }
  useEffect(() => {
    alive.current = true
    // Hidden Settings panels stay mounted. Discard old account evidence before each activation.
    setReport(null)
    if (active) void run(() => bridge.health.check(tenantId), "check")
    const unsubscribe = bridge.auth?.onAccountsChanged?.(changed => {
      if (active && changed.toLowerCase() === tenantId.toLowerCase()) {
        setReport(null)
        void run(() => bridge.health.check(tenantId), "check")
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
  return <>
    {confirmDialog}
    {denied && <p role="status" className="w-full text-sm text-muted-foreground">{denied}</p>}
    <div data-no-select className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
      <span role="status" className="text-xs text-muted-foreground">
        {pending === "save" ? ui("settings.saving") : busy ? ui("settings.checkingConnectionHealth") : report && ui("settings.asOfEvaluatedAt", { evaluatedAt: new Date(report.evaluatedAt).toLocaleString(uiLocale(), { dateStyle: "medium", timeStyle: "short" }) })}
      </span>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => bridge.health.check(tenantId, true), "refresh")}>
        <RefreshCw className={cn("size-4", busy && "motion-safe:animate-spin")} aria-hidden="true" />{ui("common.checkAgain")}
      </Button>
    </div>
    {error && <p role="alert" className="w-full text-sm text-red-700">{error}</p>}
    {report && active && <div className="w-full min-w-0 space-y-5 [overflow-wrap:anywhere]">
      {report.changes.length > 0 && <NoticeCard key={report.acknowledgement} revealDetails
        summary={ui("settings.connectionHealthFoundCountChanges", { count: report.changes.length })}
        details={<ul className="list-disc space-y-2 pl-4">{report.changes.map((change, index) => <li key={index}>{changeText(change, report.since)}</li>)}</ul>} />}
      <div>
        <h2 className="mb-2.5 text-sm font-semibold">{ui("settings.backupServices")}</h2>
        <div className="divide-y divide-border overflow-clip rounded-2xl border border-border">
          {BACKUP_SERVICES.map(({ id }) => {
            const service = report.services.find(entry => entry.id === id)
            return service && <Service key={service.id} service={service} conditionalAccess={service.id === "entra" ? report.services.find(entry => entry.id === "conditionalAccess") : undefined} report={report} busy={busy || !!denied} toggle={toggle} run={run} />
          })}
        </div>
        <p className="mt-2.5 text-xs text-muted-foreground">{ui("settings.checkPermissionsHint")}</p>
      </div>
      <div className="divide-y divide-border border-t border-border">
        <ConnectionHealth report={report} />
        <OptionalPermissions tenantId={tenantId} entries={optionalPermissionStatus(report.granted ? { kind: "delegated", permissions: new Set(report.granted) } : undefined)} clientId={clientId} checking={pending === "refresh"} />
      </div>
    </div>}
  </>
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
    <CardContent className="flex flex-wrap items-center justify-between gap-x-4 gap-y-5">
      {current ? <>
        {tenants.length > 1 ? <label data-no-select htmlFor={id} className="flex min-w-0 max-w-full items-center gap-3 text-sm text-gray-700">
          {ui("common.tenant")}
          <select id={id} value={current.credentials!.tenantId} onChange={event => setSelected(event.target.value)} className="h-9 min-w-0 max-w-64 rounded-lg border border-border bg-card px-2 font-medium text-foreground">
            {tenants.map(tenant => <option key={tenant.id} value={tenant.credentials!.tenantId}>{tenant.name}</option>)}
          </select>
        </label> : <span className="break-words text-sm font-medium">{current.name}</span>}
        <TenantServices key={`${current.credentials!.tenantId}/${current.credentials!.appId}`} tenantId={current.credentials!.tenantId} clientId={current.credentials!.appId} active={active} />
      </> : <p className="text-sm text-gray-600">{ui("settings.connectAndSignInTo")} <Link className={noticeActionClass} to={settingsHref("signin")}>{ui("common.openSignInSettings")}</Link></p>}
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
  const counts = { granted: displayed.filter(entry => entry.granted).length, total: displayed.length }
  const unknown = displayed.some(entry => entry.granted === null)
  return <section aria-labelledby="optional-permissions-heading">
    {/* Announce refreshes even when the list is collapsed and the result hasn't changed. */}
    <p role="status" aria-live="polite" className="sr-only">
      {checking ? ui("settings.checkingFeaturePermissions") : unknown ? ui("settings.featurePermissionsCouldNotBe") : ui("settings.grantedOfTotalFeaturePermissions", counts)}
    </p>
    <details className="group/features">
      <summary className={disclosureSummary}>
        <span className="flex flex-1 flex-wrap items-center justify-between gap-2">
          <span id="optional-permissions-heading">{ui("settings.featurePermissions")}</span>
          <span className="text-xs font-normal text-gray-600">{checking ? ui("common.checking") : unknown ? ui("common.couldNotBeChecked") : ui("settings.featureGrants", counts)}</span>
        </span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground group-open/features:rotate-180" aria-hidden="true" />
      </summary>
      {shared ? (
        <p className="text-xs text-gray-500"><UiText id="settings.theIntunePacksIncludeGroup" components={{ a: <Link className="font-medium text-blue-800 underline" to={settingsHref("signin", `sign-in-${tenantId}`)} /> }} /></p>
      ) : <p className="text-xs text-gray-500">
        <UiText id="settings.forFeaturePermissionsWithA" components={{ span: <span className="font-mono" />, span1: <span className="font-mono" />, span2: <span className="font-mono" /> }} />
      </p>}
      <ul className="mt-3 divide-y divide-border">
        {displayed.map(entry => (
          <li key={entry.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 py-3 text-xs text-gray-600">
            <div className="min-w-0 flex-[1_1_18rem] space-y-1">
              <p className="text-sm font-medium text-gray-900">{uiKnown(entry.label)}</p>
              <p className="font-mono">{entry.permissions.join(", ")}</p>
              {entry.id === "groupRecipients" && <p>{ui("settings.alsoNeedsGroupRead")}</p>}
              {!shared && entry.id === "groupRead" && <p>{ui("settings.includedInNewAppRegistrations")}</p>}
              {!shared && entry.granted === false && entry.setupSwitch && <p><UiText id="settings.newAppRegistrationSetupSwitch" values={{ setupSwitch: entry.setupSwitch }} components={{ span: <span className="font-mono" /> }} /></p>}
            </div>
            <div className="space-y-2 text-right">
              <p className="flex items-center justify-end gap-1.5">
                {entry.granted === true ? <CheckCircle2 className="size-4 shrink-0 text-green-700" aria-hidden="true" /> : <MinusCircle className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
                {entry.granted === true ? ui("settings.granted") : entry.granted === null ? ui("common.couldNotBeChecked") :
                  entry.missing.length === entry.permissions.length ? ui("settings.notGranted") : ui("settings.notGrantedMissing", { missing: entry.missing.join(", ") })}
              </p>
              {!shared && entry.granted === false && <a href={entraApiPermissionsUrl(clientId, tenantId)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-blue-700 underline underline-offset-2">{ui("common.openInEntra")}<ExternalLink className="size-3" aria-hidden="true" /></a>}
            </div>
          </li>
        ))}
      </ul>
    </details>
  </section>
}
