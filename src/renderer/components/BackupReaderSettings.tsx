import { useTenantAccess } from "@desktop/lib/tenant-access"
import { UiText, uiKnown, uiLanguage, uiLocale, useUiText } from "@desktop/lib/i18n"
import { useEffect, useId, useState } from "react"
import { AlertCircle, Check, CheckCircle2, Copy, Download, ExternalLink, Loader2, RefreshCw, ShieldCheck, Trash2 } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card"
import { Input } from "~/components/ui/input"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import { useConfirm } from "~/components/ConfirmDialog"
import readerScript from "../../../resources/New-TenuVaultBackupReader.ps1?raw"
import type { BackupReaderState } from "../../shared/ipc"
import { BACKUP_SERVICES } from "../../shared/services/presentation"
import { excludedSummary, READER_CA_GUIDE_URL, READER_GUIDE_URL, readerAzureRequest, readerEntraRequest, readerErrorGuidance, readerIdentityRequest, readerStorageCommand, readerView } from "../lib/backup-reader-view"
import { isGuid } from "../../shared/security"
import { bridge } from "../lib/bridge"
import { showFeaturePlanError } from "../lib/plan-dialog"
import { setupScriptWithHeader } from "../lib/script-header"
import { appSignInPrompt, useAppSignIn } from "../lib/use-app-sign-in"
import { toast } from "../lib/toast"
import { PlanBadge, UpgradeNote } from "./UpgradeNote"
import { ReaderCredentialPicker } from "./ReaderCredentialPicker"
import type { ReaderCredentialChoice } from "../../shared/app-sign-in"
import { settingsHref } from "../lib/settings-section"
import { Link } from "react-router-dom"


const day = (iso: string) => new Date(iso).toLocaleDateString(uiLocale(), { year: "numeric", month: "short", day: "numeric" })

/** One confidence-check line: passed, failed, or not yet known. */
function CheckLine({ state, children }: { state: "ok" | "fail" | "unknown"; children: React.ReactNode }) {
  const icon = state === "ok"
    ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-green-600" aria-hidden="true" />
    : state === "fail"
      ? <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-red-600" aria-hidden="true" />
      : <span className="mt-0.5 flex h-3.5 w-3.5 flex-shrink-0 items-center justify-center rounded-full border border-gray-300" aria-hidden="true" />
  return <li className="flex items-start gap-2">{icon}<span>{children}</span></li>
}

function CopyButton({ copied, onCopy, label }: { copied: boolean; onCopy: () => void; label: string }) {
  return (
    <button type="button" onClick={onCopy} className="flex size-6 flex-shrink-0 items-center justify-center rounded-full text-gray-500 transition-colors hover:bg-secondary hover:text-gray-800" aria-label={label}>
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  )
}

/** An error or warning with its next step and the docs page for it, instead of a bare message. */
function ReaderGuidance({ message, tone, cause = message }: { message: string; tone: "warning" | "error"; cause?: string }) {
  const guidance = readerErrorGuidance(cause)
  return (
    <div role="alert" className={tone === "warning" ? "space-y-1.5 rounded-xl bg-amber-50 px-4 py-3 text-amber-900" : "space-y-1.5 rounded-xl bg-coral-50 px-4 py-3 text-coral-800"}>
      <p>{uiKnown(message)}</p>
      <p className="text-xs">{guidance.hint}</p>
      <button type="button" className="text-xs font-medium underline" onClick={() => void bridge.app.openExternal(guidance.url)}>{guidance.label}</button>
    </div>
  )
}

/**
 * Settings for the optional read-only Backup Reader: scheduled backups that keep running when
 * Conditional Access session controls end the admin's sign-in. One tenant at a time.
 */
export function BackupReaderSettings() {
  const ui = useUiText()
  const tenants = useTenants().filter((tenant) => tenant.credentials?.tenantId)
  const { confirm, confirmDialog } = useConfirm()
  const ids = { tenant: useId(), appId: useId() }
  const { selectedTenant } = useSelectedTenant()
  const [tenantId, setTenantId] = useState(selectedTenant?.credentials?.tenantId ?? tenants[0]?.credentials?.tenantId ?? "")
  const [state, setState] = useState<BackupReaderState | null>(null)
  const [appId, setAppId] = useState("")
  const [busy, setBusy] = useState<"prepare" | "export" | "script" | "verify" | "test" | "remove" | "audit" | "appSignIn" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [renewing, setRenewing] = useState(false)
  const { state: signIn, setState: setSignIn } = useAppSignIn(tenantId)

  useEffect(() => {
    if (!tenantId && tenants[0]?.credentials?.tenantId) setTenantId(tenants[0].credentials.tenantId)
  }, [tenants, tenantId])
  useEffect(() => {
    if (!tenantId) return
    // A slow answer for the tenant selected before must not replace this tenant's state.
    let current = true
    setState(null)
    setError(null)
    setRenewing(false)
    bridge.backupReader.status(tenantId).then((next) => {
      if (!current) return
      setState(next)
      setAppId(next.reader?.clientId ?? "")
    }, (failure: unknown) => { if (current) setError(failure instanceof Error ? failure.message : String(failure)) })
    return () => { current = false }
  }, [tenantId])

  const run = async (action: NonNullable<typeof busy>, work: () => Promise<BackupReaderState | void>) => {
    setBusy(action)
    setError(null)
    try {
      const next = await work()
      if (next) setState(next)
    } catch (failure) {
      if (!showFeaturePlanError(failure)) setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(null)
    }
  }
  const copy = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text)
    setCopied(key)
    setTimeout(() => setCopied((current) => (current === key ? null : current)), 2000)
  }
  const prepare = (choice: ReaderCredentialChoice) => void run("prepare", async () => {
    const next = await bridge.backupReader.prepare(tenantId, choice)
    setRenewing(false)
    setAppId(next.reader?.clientId ?? "")
    return next
  })
  const copyScript = () => copy("script", setupScriptWithHeader([ui("settings.scriptBackupReaderSetup"), ui("common.scriptGuide", { url: READER_GUIDE_URL }), ui("common.scriptSaveBelow", { script: "New-TenuVaultBackupReader.ps1" })], readerScript))
  const remove = async () => {
    const ok = await confirm({
      title: ui("settings.removeTheBackupReader"),
      description: managed
        ? ui("settings.thisTenantUsesYourOwn")
        : reader?.credential === "windowsStore"
          ? ui("settings.thisTenantUsesYourOwnSign")
          : ui("settings.thisTenantUsesYourOwnSignIn"),
      confirmLabel: ui("common.remove"),
      destructive: true,
    })
    if (ok) await run("remove", () => bridge.backupReader.remove(tenantId))
  }

  const turnOnAppSignIn = async () => {
    if (await confirm(appSignInPrompt(ui))) await run("appSignIn", async () => {
      setSignIn(await bridge.auth.setAppSignIn(tenantId, true))
      toast(ui("settings.appSignInIsOn"), "success")
    })
  }

  const { reason } = useTenantAccess(tenantId)
  if (!tenants.length) return null
  const { reader, verified, waiting, managed, daysLeft, expiry, command, excluded, roleChange, storageAccountName, canAct } = readerView(state)
  const denied = reason("config.edit")
  const disabled = !!denied || !canAct || !!busy
  const configured = state?.services ?? []
  // App sign-in can also be turned off in the Sign-in section while this card stays open.
  const readsWithApp = signIn?.active ?? state?.appSignIn
  const names = BACKUP_SERVICES.flatMap(({ id, label }) => {
    if (configured.includes(id)) return [uiKnown(label)]
    return id === "entra" && configured.includes("conditionalAccess") ? [ui("settings.entraIdConditionalAccessOnly")] : []
  })

  return (
    <Card id="backup-reader" className="scroll-mt-4">
      <CardHeader className="p-7 pb-4">
        <div className="flex items-start justify-between gap-3">
          <CardTitle className="flex items-center gap-3 text-xl font-medium">
            <span className="flex size-10 items-center justify-center rounded-full bg-secondary" aria-hidden="true"><ShieldCheck className="h-[18px] w-[18px]" /></span> {ui("settings.backupReader")}
            {state && !state.available && <PlanBadge feature="backupReader" />}
          </CardTitle>
          <Button variant="ghost" size="sm" onClick={() => void bridge.app.openExternal(READER_GUIDE_URL)}>
            <ExternalLink className="mr-2 h-4 w-4" /> {ui("common.setupGuide")}
          </Button>
        </div>
        <CardDescription>
          <UiText id="settings.optionalASeparateReadOnly" components={{ a: <Link className="underline" to={settingsHref("signin")} /> }} />
          {names.length > 0 && <>{" "}{ui("settings.thisTenantBacksUpNames", { names: new Intl.ListFormat(uiLanguage(), { type: "conjunction" }).format(names) })}</>}
          {state?.services?.length === 0 && <> {ui("settings.noServicesAreConfiguredFor")}</>}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5 px-7 pb-7 text-sm text-gray-700">
        {denied && <p role="status">{denied}</p>}
        {state && !state.available && <UpgradeNote feature="backupReader" />}
        {state && !state.supported && <p>{ui("settings.availableInTheInstalledWindows")}</p>}
        {tenants.length > 1 && (
          <div className="flex items-center gap-3">
            <label htmlFor={ids.tenant}>{ui("common.tenant")}</label>
            <select id={ids.tenant} disabled={!!busy} className="h-10 rounded-full border border-gray-300 bg-white px-4" value={tenantId} onChange={(event) => {
              setState(null)
              setTenantId(event.target.value)
            }}>
              {tenants.map((tenant) => <option key={tenant.id} value={tenant.credentials!.tenantId}>{tenant.name}</option>)}
            </select>
          </div>
        )}
        {!state && !error && <p className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{" "}{ui("common.loading2")}</p>}

        {!!state?.auditStuck && (
          <div className="space-y-2 rounded-xl border border-gray-200 p-4">
            <p role="status">{ui("settings.auditStuckAuditEventS", { auditStuck: state.auditStuck })}</p>
            <p>{ui("settings.deliverThemUsingYourAdministrator")}</p>
            <Button variant="outline" disabled={!!denied || !!busy} onClick={() => void run("audit", () => bridge.backupReader.deliverAudit(tenantId))}>
              {busy === "audit" ? ui("settings.deliveringAuditEvents") : ui("settings.deliverAuditEventsAsAdministrator")}
            </Button>
          </div>
        )}

        {state && !reader && (
          <div className="space-y-3 rounded-xl border border-gray-200 p-4">
            <p>
              <UiText id="settings.useItWhenScheduledBackups" components={{ button: <button type="button" className="underline" onClick={() => void bridge.app.openExternal(READER_CA_GUIDE_URL)} /> }} />
            </p>
            <p>
              {ui("settings.whatItCanDoReadConfiguration")}
            </p>
            <ReaderCredentialPicker windows={state.windowsCredentials} disabled={disabled} busy={busy === "prepare"} onChoose={prepare} />
          </div>
        )}

        {reader && verified && signIn?.ready && !signIn.enabled && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-secondary/60 p-4">
            <div className="min-w-0 flex-1 basis-80">
              <p className="font-medium">{ui("settings.appSignIn")}</p>
              <p className="text-xs">{ui("settings.readThisTenantWithA")}</p>
            </div>
            <Button size="sm" disabled={disabled} onClick={() => void turnOnAppSignIn()}>
              {busy === "appSignIn" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{ui("settings.useAppSignIn")}
            </Button>
          </div>
        )}

        {reader && verified && (
          <div className="space-y-2 rounded-xl border border-gray-200 p-4">
            <p className="font-medium">{readsWithApp ? ui("settings.thisTenantIsReadWithThe") : ui("settings.scheduledBackupsOfThisTenant")}</p>
            <dl className="grid grid-cols-[max-content_1fr] items-center gap-x-4 gap-y-1.5 text-xs">
              <dt className="text-gray-500">{ui("settings.applicationId")}</dt>
              <dd className="flex items-center gap-2"><span className="font-mono">{reader.clientId}</span><CopyButton copied={copied === "appid"} onCopy={() => void copy("appid", reader.clientId)} label={ui("settings.copyApplicationId")} /></dd>
              {managed && <><dt className="text-gray-500">{ui("settings.identity")}</dt><dd>{reader.userAssigned ? ui("settings.userAssignedManagedIdentity") : ui("settings.managedIdentityOfThisComputer")}</dd></>}
              {!managed && <><dt className="text-gray-500">{ui("settings.certificateThisComputer")}</dt><dd>{reader.credential !== "windowsStore" ? reader.certificateName
                : reader.hardware ? ui("settings.certificateKeyInTheTpm", { certificate: reader.certificateName }) : ui("settings.certificateKeyInWindows", { certificate: reader.certificateName })}</dd>
              <dt className="text-gray-500">{ui("settings.thumbprintAsInEntraId")}</dt>
              <dd className="flex items-center gap-2"><span className="break-all font-mono">{reader.thumbprint}</span><CopyButton copied={copied === "thumbprint"} onCopy={() => void copy("thumbprint", reader.thumbprint)} label={ui("settings.copyThumbprint")} /></dd>
              <dt className="text-gray-500">{ui("settings.validUntil")}</dt><dd>{day(reader.notAfter)}{expiry ? ` (${expiry === "soon" ? ui("settings.countDaysLeft", { count: daysLeft }) : ui("settings.expired")})` : ""}</dd></>}
              <dt className="self-start text-gray-500">{ui("settings.permissions")}</dt>
              <dd className="flex flex-wrap gap-1">{reader.verifiedRoles?.map((role) => <span key={role} className="rounded-full bg-secondary px-2 py-0.5 font-mono">{role.replace("DeviceManagement", "").replace(".Read.All", "")}</span>)}</dd>
            </dl>
            {excluded.length > 0 && <p className="text-xs">{readsWithApp ? ui("settings.backupsLeaveOutExcludedAdd", { excluded: excludedSummary(excluded) }) : ui("settings.scheduledBackupsLeaveOutExcluded", { excluded: excludedSummary(excluded) })}</p>}
            {roleChange && <ReaderGuidance message={roleChange} cause="permissions changed since they were verified" tone="warning" />}
            <div className="space-y-1 border-t border-gray-100 pt-2">
              <p className="text-xs font-medium text-gray-500">{ui("settings.confidenceChecks")}</p>
              <ul className="space-y-1 text-xs">
                <CheckLine state="ok">{managed
                  ? reader.verifiedAt ? ui("settings.identityAndPermissionsAcceptedBy", { verifiedAt: day(reader.verifiedAt) }) : ui("settings.identityAndPermissionsAcceptedByMicrosoft")
                  : reader.verifiedAt ? ui("settings.certificateAndPermissionsAcceptedByMicrosoft", { verifiedAt: day(reader.verifiedAt) }) : ui("settings.certificateAndPermissionsAcceptedBy")}</CheckLine>
                <CheckLine state={reader.lastTest ? (reader.lastTest.graph ? "ok" : "fail") : "unknown"}>
                  {reader.lastTest ? ui("settings.readTestTestedAt", { testedAt: day(reader.lastTest.at) }) : ui("settings.readTestNotRunYet")}
                </CheckLine>
                <CheckLine state={reader.lastTest?.storage === null || reader.lastTest?.storage === undefined ? (storageAccountName ? "unknown" : "ok") : reader.lastTest.storage ? "ok" : "fail"}>
                  {storageAccountName ? ui("settings.azureBackupContainerInStorage", { storageAccountName }) : ui("settings.backupsStayOnThisDevice")}
                  {reader.lastTest?.message ? `: ${uiKnown(reader.lastTest.message)}` : ""}
                </CheckLine>
                <CheckLine state={reader.lastTest?.audit === true ? "ok" : reader.lastTest?.audit === false ? "fail" : storageAccountName ? "unknown" : "ok"}>
                  {storageAccountName ? reader.lastTest?.audit === true ? reader.lastTest.auditCreated ? ui("settings.auditCanaryCreatedAndRead") : ui("settings.auditCanaryReadAzureDenied") : reader.lastTest?.audit === false ? ui("settings.auditStorageAccessNeedsAttention") : ui("settings.auditStorageAccessTestPending") : ui("settings.auditUsesEncryptedStorageOn")}
                </CheckLine>
                <CheckLine state={reader.lastRun ? (reader.lastRun.status === "Completed" ? "ok" : reader.lastRun.status === "Cancelled" ? "unknown" : "fail") : "unknown"}>
                  {reader.lastRun ? ui("settings.lastScheduledBackupWithThe", { status: uiKnown(reader.lastRun.status).toLowerCase(), lastRunAt: day(reader.lastRun.at) }) : ui("settings.noScheduledBackupHasRun")}
                </CheckLine>
              </ul>
              {state?.auditSetupRequired && <p role="status">{ui("settings.theAuditContainerIsMissing")}</p>}
              {state?.auditPending === null && <p role="status">{ui("settings.pendingBackupAuditEventsCould")}</p>}
              {!!state?.auditPending && <p role="status">{ui("settings.auditPendingBackupAuditEvent", { auditPending: state.auditPending })}</p>}
              {reader.lastTest?.storage === false && (
                <div className="pt-1">
                  <code className="block break-words rounded-lg bg-secondary px-3 py-2 font-mono text-xs">{readerStorageCommand(storageAccountName, reader.clientId)}</code>
                  <Button className="mt-2" variant="outline" size="sm" onClick={() => void copy("azure-request", readerAzureRequest(readerStorageCommand(storageAccountName, reader.clientId), storageAccountName))}>
                    {copied === "azure-request" ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}{copied === "azure-request" ? ui("common.copied") : ui("settings.copyRequestForYourAzure")}
                  </Button>
                </div>
              )}
            </div>
            {expiry && (
              <p role="alert" className="text-xs text-coral-700">
                {expiry === "soon" ? ui("settings.theCertificateExpiresSoon") : ui("settings.theCertificateHasExpiredSo")}{" "}
                {reader.renewalPending ? ui("settings.uploadTheRenewalCertificateBelow") : ui("settings.renewItToKeepScheduled")}
              </p>
            )}
            <div className="flex flex-wrap gap-2 pt-2">
              <Button variant="outline" size="sm" title={reason("backup.run")} disabled={!!reason("backup.run") || !canAct || !!busy} onClick={() => void run("test", () => bridge.backupReader.test(tenantId))}>
                {busy === "test" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ShieldCheck className="mr-2 h-4 w-4" />} {reader.lastTest ? ui("settings.testAgain") : ui("settings.testNow")}
              </Button>
              {!managed && !reader.renewalPending && !renewing && (
                <Button variant="outline" size="sm" disabled={disabled} onClick={() => state?.windowsCredentials ? setRenewing(true) : prepare({ kind: "generated" })}>
                  <RefreshCw className="mr-2 h-4 w-4" /> {ui("settings.renewCertificate")}
                </Button>
              )}
              <Button variant="outline" size="sm" disabled={!!denied || !!busy} onClick={() => void run("verify", () => bridge.backupReader.verify(tenantId, reader.clientId, false))}>
                {busy === "verify" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Check className="mr-2 h-4 w-4" />} {ui("settings.verifyAgain")}
              </Button>
              <Button variant="ghost" size="sm" disabled={!!denied || !!busy} onClick={() => void remove()}>
                <Trash2 className="mr-2 h-4 w-4" /> {ui("common.remove")}
              </Button>
            </div>
          </div>
        )}

        {reader && renewing && !reader.renewalPending && (
          <div className="rounded-xl border border-gray-200 p-4">
            <ReaderCredentialPicker windows renewal disabled={disabled} busy={busy === "prepare"} onChoose={prepare} onCancel={() => setRenewing(false)} />
          </div>
        )}

        {reader && waiting && managed && (
          <ol className="list-decimal space-y-4 rounded-xl border border-gray-200 p-4 pl-9">
            <li>
              <p className="font-medium">{ui("settings.yourEntraAdministratorAssignsThe")}</p>
              <p className="mt-1 text-xs">{reader.userAssigned ? ui("settings.tenuvaultFoundTheUserAssigned") : ui("settings.tenuvaultFoundThisComputersIdentity")}</p>
              <code className="mt-2 block break-words rounded-lg bg-secondary px-3 py-2 font-mono text-xs">{command}</code>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => void copyScript()}>
                  {copied === "script" ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}{copied === "script" ? ui("common.copied") : ui("common.copySetupScript")}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => void copy("identity-request", readerIdentityRequest(command))}>
                  {copied === "identity-request" ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}{copied === "identity-request" ? ui("common.copied") : ui("settings.copyRequestForYourEntra")}
                </Button>
              </div>
              {storageAccountName && <>
                <p className="mt-3 text-xs"><UiText id="settings.backupsGoToAzureStorageAccount" values={{ storageAccountName }} components={{ span: <span className="font-mono" /> }} /></p>
                <code className="mt-2 block break-words rounded-lg bg-secondary px-3 py-2 font-mono text-xs">{readerStorageCommand(storageAccountName, reader.clientId)}</code>
              </>}
            </li>
            <li>
              <p className="font-medium">{ui("settings.verify")}</p>
              <p className="mt-1 text-xs">{ui("settings.doThisAfterTheScript")}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" disabled={disabled} onClick={() => void run("verify", () => bridge.backupReader.verify(tenantId, reader.clientId, false))}>
                  {busy === "verify" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Check className="mr-2 h-4 w-4" />} {ui("settings.verify")}
                </Button>
                <Button variant="ghost" size="sm" disabled={!!denied || !!busy} onClick={() => void remove()}><Trash2 className="mr-2 h-4 w-4" /> {ui("settings.cancelSetup")}</Button>
              </div>
            </li>
          </ol>
        )}

        {reader && waiting && !managed && (
          <ol className="list-decimal space-y-4 rounded-xl border border-gray-200 p-4 pl-9">
            <li>
              <p className="font-medium">{reader.renewalPending ? ui("settings.saveTheRenewalCertificate") : ui("settings.saveTheCertificate")}</p>
              <p className="mt-1 text-xs">{reader.credential === "windowsStore" ? ui("settings.onlyThePublicCertificateItsPrivate") : ui("settings.onlyThePublicCertificateIts")}</p>
              <Button className="mt-2" variant="outline" size="sm" disabled={!!denied || !!busy} onClick={() => void run("export", async () => {
                const result = await bridge.backupReader.exportCertificate(tenantId)
                if (!result.saved) return undefined
                toast(result.fileName ? ui("settings.certificateSavedAsFileName", { fileName: result.fileName }) : ui("settings.certificateSavedAsACer"), "success")
                return bridge.backupReader.status(tenantId)
              })}>
                <Download className="mr-2 h-4 w-4" /> {ui("settings.saveCertificate")}
              </Button>
              {reader.exportedCertificate && <p className="mt-1.5 text-xs text-gray-500"><UiText id="settings.savedAsFileNameOn" values={{ fileName: reader.exportedCertificate.fileName, exportedCertificateAt: day(reader.exportedCertificate.at) }} components={{ span: <span className="font-mono" /> }} /></p>}
            </li>
            <li>
              <p className="font-medium">{ui("settings.yourEntraAdministratorRunsThe")}</p>
              <p className="mt-1 text-xs">{ui("settings.aGlobalAdministratorOrPrivileged")}</p>
              <code className="mt-2 block break-words rounded-lg bg-secondary px-3 py-2 font-mono text-xs">{command}</code>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => void copyScript()}>
                  {copied === "script" ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}{copied === "script" ? ui("common.copied") : ui("common.copySetupScript")}
                </Button>
                <Button variant="outline" size="sm" disabled={!!denied || !!busy} onClick={() => void run("script", async () => {
                  const result = await bridge.backupReader.exportScript(tenantId)
                  if (result.saved) toast(ui("settings.setupScriptSaved"), "success")
                })}>
                  {busy === "script" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />} {ui("common.saveSetupScript")}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => void copy("entra-request", readerEntraRequest(command, reader.renewalPending))}>
                  {copied === "entra-request" ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}{copied === "entra-request" ? ui("common.copied") : ui("settings.copyRequestForYourEntra")}
                </Button>
              </div>
              {storageAccountName ? (
                <div className="mt-3">
                  <p className="text-xs"><UiText id="settings.backupsGoToAzureStorage" values={{ storageAccountName }} components={{ span: <span className="font-mono" /> }} /></p>
                  <code className="mt-2 block break-words rounded-lg bg-secondary px-3 py-2 font-mono text-xs">{readerStorageCommand(storageAccountName, reader.clientId || appId)}</code>
                  <Button className="mt-2" variant="ghost" size="sm" onClick={() => void copy("azure-request", readerAzureRequest(readerStorageCommand(storageAccountName, reader.clientId || appId), storageAccountName))}>
                    {copied === "azure-request" ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}{copied === "azure-request" ? ui("common.copied") : ui("settings.copyRequestForYourAzure")}
                  </Button>
                  <p className="mt-1 text-xs text-gray-500">{ui("settings.itLetsTheReaderWrite")}</p>
                </div>
              ) : (
                <p className="mt-2 text-xs">{ui("settings.backupsForThisTenantStay")}</p>
              )}
            </li>
            <li>
              <p className="font-medium">{ui("settings.verify")}</p>
              {reader.renewalPending ? (
                <p className="mt-1 text-xs">{ui("settings.tenuvaultChecksTheRenewalCertificate")}</p>
              ) : (
                <div className="mt-2 space-y-1.5">
                  <label htmlFor={ids.appId} className="text-xs font-medium text-gray-500">{ui("settings.applicationClientIdTheScript")}</label>
                  <Input id={ids.appId} value={appId} disabled={!!busy} placeholder="00000000-0000-0000-0000-000000000000" onChange={(event) => setAppId(event.target.value.trim())} />
                </div>
              )}
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" disabled={disabled || !isGuid(reader.renewalPending ? reader.clientId : appId)} onClick={() => void run("verify", () => bridge.backupReader.verify(tenantId, reader.renewalPending ? reader.clientId : appId, reader.renewalPending))}>
                  {busy === "verify" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Check className="mr-2 h-4 w-4" />} {ui("settings.verify")}
                </Button>
                {reader.renewalPending && (
                  <Button variant="ghost" size="sm" disabled={!!denied || !!busy} onClick={() => void run("remove", () => bridge.backupReader.cancelRenewal(tenantId))}>
                    <Trash2 className="mr-2 h-4 w-4" /> {ui("settings.cancelRenewal")}
                  </Button>
                )}
                {!verified && (
                  <Button variant="ghost" size="sm" disabled={!!denied || !!busy} onClick={() => void remove()}>
                    <Trash2 className="mr-2 h-4 w-4" /> {ui("settings.cancelSetup")}
                  </Button>
                )}
              </div>
              <p className="mt-2 text-xs">{ui("settings.newCertificatesAndPermissionsCan")}</p>
            </li>
          </ol>
        )}

        {state?.warning && !error && <ReaderGuidance message={state.warning} tone="warning" />}
        {error && <ReaderGuidance message={error} tone="error" />}
        {confirmDialog}
      </CardContent>
    </Card>
  )
}
