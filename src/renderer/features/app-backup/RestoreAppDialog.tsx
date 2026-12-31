import { useTenantAccess } from "@desktop/lib/tenant-access"
import { MacDetection } from "./AppDetailsDialog"
import { UiText, uiKnown, uiLocale, useUiText } from "@desktop/lib/i18n"
import { useEffect, useRef, useState } from "react"
import { CheckCircle2, ExternalLink } from "lucide-react"
import { useTenants } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { bridge } from "../../lib/bridge"
import { requestAcknowledgement } from "../../lib/disclaimer"
import { isAcknowledgementRequired } from "../../../shared/disclaimer"
import { FEATURE_PLAN, planLabel } from "../../../shared/plans"
import { UpgradeNote } from "../../components/UpgradeNote"
import { UpgradeDialog } from "../../components/PlanGate"
import { FeatureApiError } from "../../lib/feature-api"
import { useLicense } from "../../lib/license"
import { restoreDestinationPlan } from "../../lib/app-restore-plan"
import type { AppDeviceCode, AppRestoreProgress, AppRestoreResult, AppRestoreReview, CapturedAppSource } from "../../../shared/app-sources/types"

export function RestoreAppDialog({ tenant: sourceTenantId, source, onClose, onBusy }: { tenant: string; source: CapturedAppSource; onClose: () => void; onBusy: (busy: boolean) => void }) {
  const ui = useUiText()
  // Stored tenant IDs can be upper case; every comparison below uses this lower-case source ID.
  const tenant = sourceTenantId.toLowerCase()
  const tenants = useTenants()
  const { status } = useLicense()
  const connected = tenants.filter(t => t.credentials?.tenantId)
  const sourceConnected = connected.some(t => t.credentials!.tenantId.toLowerCase() === tenant)
  const [review, setReview] = useState<AppRestoreReview | null>(null)
  // The tenant the installer was captured from is the default destination; restoring there is free on every plan.
  const [target, setTarget] = useState(sourceConnected ? tenant : "")
  const [planDialog, setPlanDialog] = useState(false)
  const [name, setName] = useState(`${source.appName} (restored)`.slice(0, 200))
  const [confirmed, setConfirmed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [running, setRunning] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  const [deviceCode, setDeviceCode] = useState<AppDeviceCode | null>(null)
  const [deviceStarting, setDeviceStarting] = useState(false)
  const deviceTenant = useRef<string | null>(null), signInGeneration = useRef(0)
  const [signedIn, setSignedIn] = useState<string[]>([])
  const [error, setError] = useState("")
  const [progress, setProgress] = useState<AppRestoreProgress | null>(null)
  const [result, setResult] = useState<AppRestoreResult | null>(null)
  const alive = useRef(true), operation = useRef<string | null>(null)
  const stopped = useRef(false)
  const denied = useTenantAccess([tenant, target]).reason("restore", ["intune"])
  const destination = tenants.find(t => t.credentials?.tenantId.toLowerCase() === target)
  const authenticated = signedIn.includes(target)
  const targetPlan = target ? restoreDestinationPlan(status, tenant, target) : "unknown"
  const planNote = targetPlan === "excluded"
  const refreshAccounts = async () => {
    const accounts = await bridge.auth.accounts()
    if (alive.current) setSignedIn(accounts.filter(a => !a.app).map(a => a.tenantId.toLowerCase()))
  }
  useEffect(() => {
    alive.current = true
    void bridge.appSources.restoreReview(tenant, source.id).then(value => { if (alive.current) setReview(value) }).catch(e => { if (alive.current) setError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.theBackupCouldNotBe")) }).finally(() => { if (alive.current) setLoading(false) })
    void refreshAccounts().catch(() => {})
    return () => { alive.current = false; if (deviceTenant.current) void bridge.appSources.cancelDeviceSignIn(deviceTenant.current).catch(() => {}); if (operation.current) void bridge.appSources.cancel(tenant, operation.current).catch(() => {}); onBusy(false) }
  }, [tenant, source.id])
  useEffect(() => {
    if (!running) return
    let disposed = false, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      if (!operation.current || disposed) return
      try { const value = await bridge.appSources.restoreProgress(tenant, operation.current); if (!disposed) setProgress(value) } catch { /* Final result reports failures. */ }
      if (!disposed) timer = setTimeout(() => void poll(), 500)
    }
    void poll()
    return () => { disposed = true; clearTimeout(timer) }
  }, [running, tenant])
  useEffect(() => {
    if (!deviceCode || !deviceTenant.current) return
    let disposed = false, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const value = await bridge.appSources.deviceSignInStatus(deviceTenant.current!)
        if (disposed) return
        if (value?.status === "completed") { await refreshAccounts(); if (!disposed) { setDeviceCode(null); deviceTenant.current = null }; return }
        if (value?.status === "failed") { setError(uiKnown(value.error) || ui("appBackup.microsoftDeviceSignInFailed")); setDeviceCode(null); deviceTenant.current = null; return }
      } catch (e) { if (!disposed) setError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.microsoftSignInStatusIs")) }
      if (!disposed) timer = setTimeout(() => void poll(), 2000)
    }
    void poll()
    return () => { disposed = true; clearTimeout(timer) }
  }, [deviceCode])
  async function startDeviceCode() {
    if (!target || deviceStarting) return
    signInGeneration.current++; setSigningIn(false); setDeviceStarting(true); setError("")
    deviceTenant.current = target
    try { const code = await bridge.appSources.deviceSignIn(target); if (alive.current) setDeviceCode(code) }
    catch (e) { if (alive.current) { setError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.aMicrosoftDeviceCodeCould")); deviceTenant.current = null } }
    finally { if (alive.current) setDeviceStarting(false) }
  }
  async function cancelCode() {
    const active = deviceTenant.current
    if (active) await bridge.appSources.cancelDeviceSignIn(active)
    if (alive.current) { setDeviceCode(null); deviceTenant.current = null }
  }
  async function loadSettings(reconnect = false) {
    setLoading(true); setError("")
    try {
      if (reconnect) { await bridge.appSources.signIn(tenant); await refreshAccounts() }
      if (!alive.current) return
      const value = await bridge.appSources.loadRestoreSettings(tenant, source.id); if (alive.current) setReview(value)
    }
    catch (e) { if (alive.current) setError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.sourceSettingsCouldNotBe")) }
    finally { if (alive.current) setLoading(false) }
  }
  async function signIn() {
    const generation = ++signInGeneration.current
    setSigningIn(true); setError("")
    try { await bridge.appSources.signIn(target); await refreshAccounts() }
    catch (e) { if (alive.current && generation === signInGeneration.current) setError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.microsoftSignInFailed")) }
    finally { if (alive.current && generation === signInGeneration.current) setSigningIn(false) }
  }
  async function restore() {
    if (operation.current || !review?.settingsHash || !confirmed || !target || targetPlan === "excluded") return
    const id = crypto.randomUUID(); operation.current = id
    stopped.current = false
    setRunning(true); onBusy(true); setError(""); setProgress(null)
    try {
      let value = await bridge.appSources.restore(tenant, id, source.id, target, name, review.settingsHash)
      if (isAcknowledgementRequired(value)) {
        if (!await requestAcknowledgement(value.acknowledgement.tenantIds)) throw new Error(ui("appBackup.restoreCancelledNoChangesWere"))
        if (!alive.current || stopped.current) return
        value = await bridge.appSources.restore(tenant, id, source.id, target, name, review.settingsHash)
      }
      if (isAcknowledgementRequired(value)) throw new Error(value.error)
      if (alive.current) setResult(value)
    } catch (e) {
      if (alive.current && e instanceof FeatureApiError && e.status === 402 && e.upgrade === "appRestoreOtherTenant") { setError(uiKnown(e.message)); setPlanDialog(true); return }
      if (alive.current) {
        const message = e instanceof Error ? e.message : ui("appBackup.restoreFailed")
        setError(message.endsWith("Source operation cancelled." /* i18n-ignore: compared error text */) ? ui("appBackup.restoreStoppedAnUnassignedApp") : uiKnown(message))
      }
    } finally { operation.current = null; onBusy(false); if (alive.current) setRunning(false) }
  }
  const phase = progress?.phase === "uploading" ? ui("appBackup.uploadingInstallerUploadedOfTotal", { uploaded: Math.floor(progress.uploadedBytes / 1024 ** 2), total: Math.ceil(progress.totalBytes / 1024 ** 2) }) : progress?.phase === "creating" ? ui("appBackup.creatingTheUnassignedApp") : progress?.phase === "committing" ? ui("appBackup.intuneIsVerifyingTheUploaded") : progress?.phase === "publishing" ? ui("appBackup.verifyingThePublishedApp") : ui("appBackup.verifyingBackupAndDestinationAccess")
  return <Dialog open onOpenChange={open => { if (!open && !running && !loading && !signingIn) onClose() }}>
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl" onInteractOutside={event => { if (running) event.preventDefault() }}>
      <DialogHeader><DialogTitle>{ui("appBackup.restoreToTenant")}</DialogTitle><DialogDescription>{(source.format === "macos-pkg" || source.format === "macos-dmg") ? ui("appBackup.createMacApp", { appName: source.appName }) : ui("appBackup.createANewWin32App", { appName: source.appName })}</DialogDescription></DialogHeader>
      {result ? <div className="space-y-4 py-4">
        <div role="status" className="flex items-start gap-3 rounded-2xl border p-4"><CheckCircle2 aria-hidden="true" className="size-6 shrink-0" /><div><p className="font-medium">{ui("appBackup.appRestoredToTenant", { app: result.name, tenant: destination?.name || ui("appBackup.theDestinationTenant") })}</p><p className="mt-2 text-sm text-muted-foreground">{ui("appBackup.intuneConfirmedTheInstallerAnd")}</p></div></div>
        <Button onClick={() => void bridge.app.openExternal(`https://intune.microsoft.com/#@${result.tenantId}/view/Microsoft_Intune_Apps/SettingsMenu/~/0/appId/${result.appId}`)}><ExternalLink className="mr-2 size-4" aria-hidden="true" />{ui("appBackup.openRestoredApp")}</Button>
      </div> : <div className="space-y-5 py-3">
        {loading ? <p role="status">{ui("appBackup.readingBackupSettings")}</p> : review && !review.settingsHash ? <div className="space-y-3 rounded-2xl border p-4"><p className="font-medium">{ui("appBackup.thisEarlierBackupContainsThe")}</p><p className="text-sm text-muted-foreground">{ui("appBackup.loadTheAppsCurrentSettings")}</p><Button onClick={() => void loadSettings()}>{ui("appBackup.loadCurrentAppSettings")}</Button>{(!!error || !signedIn.includes(tenant)) && <Button variant="outline" onClick={() => void loadSettings(true)}>{ui("appBackup.reconnectSourceAndLoadSettings")}</Button>}</div> : review && <>
          <section aria-label={ui("appBackup.appSettings")} className="space-y-3 rounded-2xl border p-4">
            <p className="font-medium">{review.name} · {review.version || ui("appBackup.versionNotSpecified")}</p>
            {review.mac ? <>
              <p className="break-all text-sm">{review.publisher} · {review.mac.primaryBundleId} · {ui("appBackup.minimumMacOS")} {review.mac.minimumOS}</p>
              <MacDetection mac={review.mac}/>
              {review.mac.scripts.map(script => <details key={script.kind}>
                <summary className="cursor-pointer text-sm">{script.name}</summary>
                <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-secondary p-3 text-xs">{script.content ?? ui("appBackup.scriptContentIsUnavailable")}</pre>
              </details>)}
            </> : <>
            <p className="text-sm text-muted-foreground">{review.publisher} · {ui("appBackup.installAsContext", { context: uiKnown(review.runAs) || ui("appBackup.unspecified") })} · {ui("appBackup.detectionDetectionAndRequirementRequirement", { detection: review.detectionRules, requirement: review.requirementRules })}</p>
            <details><summary className="cursor-pointer text-sm">{ui("appBackup.reviewInstallAndUninstallCommands")}</summary><pre className="mt-3 whitespace-pre-wrap break-all rounded-xl bg-secondary p-3 text-xs">{review.installCommand}{"\n\n"}{review.uninstallCommand}</pre></details>
            </>}
            <p className="text-xs text-muted-foreground">{review.currentSettings ? ui("appBackup.currentSourceSettingsLoaded") : ui("appBackup.settingsCapturedWithThisBackup")} {review.observedAt ? new Date(review.observedAt).toLocaleString(uiLocale()) : ""}.</p>
          </section>
          {review.blocker ? <p role="alert" className="rounded-xl bg-secondary p-4 text-sm">{uiKnown(review.blocker)}</p> : <>
            <div><label htmlFor="restore-target" className="mb-2 block text-sm font-medium">{ui("appBackup.destinationTenant")}</label><select id="restore-target" name="restoreTarget" disabled={running || signingIn || deviceStarting || !!deviceCode} value={target} onChange={e => { setTarget(e.target.value); setConfirmed(false); setError("") }} className="h-11 w-full rounded-xl border bg-background px-3 text-sm"><option value="">{ui("appBackup.chooseAConnectedTenant")}</option>{[...connected].sort((a, b) => Number(b.credentials!.tenantId.toLowerCase() === tenant) - Number(a.credentials!.tenantId.toLowerCase() === tenant)).map(t => { const id = t.credentials!.tenantId.toLowerCase(), plan = restoreDestinationPlan(status, tenant, id); return <option key={t.id} value={id}>{id === tenant ? ui("appBackup.tenantSourceTenant", { tenant: t.name }) : plan === "excluded" ? ui("appBackup.tenantRequiresPlan", { tenant: t.name, plan: planLabel(FEATURE_PLAN.appRestoreOtherTenant) }) : t.name}</option> })}</select></div>
            {planNote && <UpgradeNote feature="appRestoreOtherTenant" message={ui("appBackup.restoringIntoTheSourceTenant")} tenantId={target} />}
            {target && (!authenticated || !!error) && <div className="space-y-2"><p className="text-sm text-muted-foreground">{ui("appBackup.useADestinationAccountWith")}</p><Button variant="outline" disabled={signingIn || running || deviceStarting || !!deviceCode} onClick={() => void signIn()}>{signingIn ? ui("appBackup.signingIn") : authenticated ? ui("appBackup.reconnectDestination") : ui("appBackup.signInToDestination")}</Button><Button variant="ghost" disabled={running || deviceStarting || !!deviceCode} onClick={() => void startDeviceCode()}>{deviceStarting ? ui("appBackup.gettingMicrosoftCode") : ui("appBackup.useADeviceCode")}</Button></div>}
            {deviceCode && <div role="status" className="space-y-3 rounded-xl border p-4 text-sm"><p><UiText id="appBackup.onYourMacOrAnother" values={{ verificationUri: deviceCode.verificationUri }} components={{ button: <button type="button" className="underline underline-offset-4" onClick={() => void bridge.app.openExternal(deviceCode.verificationUri)} /> }} /></p><p className="font-mono text-2xl font-semibold tracking-widest select-all">{deviceCode.userCode}</p><p>{ui("appBackup.signInToDestinationName", { destinationName: destination?.name, expiresAt: new Date(deviceCode.expiresAt).toLocaleTimeString(uiLocale()) })}</p><p className="text-xs text-muted-foreground">{ui("appBackup.microsoftMfaAndConditionalAccess")}</p><Button variant="outline" onClick={() => void cancelCode().catch(e => setError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.signInCancellationFailed")))}>{ui("appBackup.cancelDeviceSignIn")}</Button></div>}
            <div><label htmlFor="restore-name" className="mb-2 block text-sm font-medium">{ui("appBackup.newAppName")}</label><Input id="restore-name" name="restoreName" autoComplete="off" maxLength={200} value={name} disabled={running} onChange={e => { setName(e.target.value); setConfirmed(false) }} /></div>
            <div className="rounded-xl bg-secondary p-4 text-sm"><p>{review.mac ? ui("appBackup.macUnassigned") : ui("appBackup.theAppWillBeUnassigned")}</p></div>
            <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-1" checked={confirmed} disabled={running || !target || targetPlan === "excluded"} onChange={e => setConfirmed(e.target.checked)} /><span><UiText id="appBackup.createThisAppInTenant" values={{ tenant: destination?.name || ui("appBackup.theSelectedTenant") }} components={{ strong: <strong /> }} /></span></label>
          </>}
        </>}
        {running && <div role="status" className="space-y-3 rounded-xl bg-secondary p-4 text-sm"><p>{phase}</p><p>{ui("appBackup.leavingThisPageStopsThe")}</p><Button variant="outline" onClick={() => { stopped.current = true; if (operation.current) void bridge.appSources.cancel(tenant, operation.current).catch(() => {}) }}>{ui("appBackup.stopRestore")}</Button></div>}
        {error && <p role="alert" className="rounded-xl border p-4 text-sm">{error}</p>}
      </div>}
      <div className="flex flex-wrap justify-end gap-2 border-t pt-4"><Button variant="outline" disabled={running || loading || signingIn} onClick={onClose}>{result ? ui("common.done") : ui("common.close")}</Button>{!result && <Button title={denied} disabled={!!denied || running || loading || signingIn || deviceStarting || !!deviceCode || !authenticated || !confirmed || targetPlan === "excluded" || !review?.settingsHash || !!review.blocker || !name.trim()} onClick={() => void restore()}>{running ? ui("appBackup.restoring") : ui("appBackup.restoreUnassignedApp")}</Button>}</div>
      <UpgradeDialog feature="appRestoreOtherTenant" open={planDialog} onOpenChange={setPlanDialog} tenantId={target || null} />
    </DialogContent>
  </Dialog>
}
