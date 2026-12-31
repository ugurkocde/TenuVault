import { useTenantAccess } from "@desktop/lib/tenant-access"
import { type UiKey, uiKnown, uiLocale, uiSource, useUiText } from "@desktop/lib/i18n"
import { TenantPrompt } from "../components/TenantPrompt"
import { useEffect, useRef, useState } from "react"
import { Link, useParams, useSearchParams } from "react-router-dom"
import { ArrowDownToLine, CheckCircle2, FolderOpen, Package, RefreshCw, Shield } from "lucide-react"
import { useSelectedTenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import { cn } from "~/lib/utils"
import { RestoreAppDialog } from "../features/app-backup/RestoreAppDialog"
import { IntuneAppsView } from "../features/app-backup/IntuneAppsView"
import { bridge } from "../lib/bridge"
import { installers } from "../../shared/app-sources/installers"
import type { AppCaptureProgress, AppSourceState, CapturedAppSource, RecoveryDeviceStatus } from "../../shared/app-sources/types"

const formatMismatch = (source: CapturedAppSource) => source.receipt.schema === 2 && installers[source.receipt.appType].format !== source.format
const size = (bytes: number) => new Intl.NumberFormat(uiLocale(), { style: "unit", unit: bytes >= 1024 ** 2 ? "megabyte" : "kilobyte", maximumFractionDigits: 1 }).format(bytes / (bytes >= 1024 ** 2 ? 1024 ** 2 : 1024))
const enrollmentLabels: Record<RecoveryDeviceStatus["enrollment"], UiKey> = { matched: uiSource("appBackup.matchesSelectedTenant"), "different-tenant": uiSource("appBackup.enrolledInAnotherTenant"), "not-enrolled": uiSource("appBackup.noMatchingEnrollmentFound"), unknown: uiSource("appBackup.couldNotBeConfirmed") }
const certificateLabels: Record<RecoveryDeviceStatus["certificate"], UiKey> = { matched: uiSource("appBackup.matchingCertificateFound"), missing: uiSource("appBackup.noMatchingCertificateFound"), ambiguous: uiSource("appBackup.multipleMatchesFound"), "access-denied": uiSource("appBackup.windowsDeniedMetadataAccess"), unknown: uiSource("appBackup.couldNotBeConfirmed") }

export default function AppBackupPage() {
  const ui = useUiText()
  const { selectedTenant } = useSelectedTenant()
  const tenant = selectedTenant?.credentials?.tenantId
  useEffect(() => { window.scrollTo(0, 0) }, [tenant])
  // A tenant switch unmounts its operation view. Its cancellation stays bound to the old tenant.
  return <div className="mx-auto max-w-[1600px] space-y-6 p-6 lg:p-8">
    <header><h1 className="text-4xl font-light tracking-tight text-gray-900">{ui("common.appBackup")}</h1><p className="mt-2 text-sm text-gray-600">{ui("appBackup.installerBackupsFromIntuneFree")}{" "}{selectedTenant ? ui("appBackup.tenantSelectedTenantName", { selectedTenantName: selectedTenant.name }) : ""}</p></header>
    {tenant ? <SourceWorkspace key={tenant} tenant={tenant} /> : <TenantPrompt />}
  </div>
}

export function SourceWorkspace({ tenant }: { tenant: string }) {
  const ui = useUiText()
  const { reason } = useTenantAccess(tenant)
  const raw = reason("raw.export", ["intune"])
  const { tabId } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const selectedSource = searchParams.get("source")
  const tab = tabId === "versions" ? "versions" : "apps"
  const [state, setState] = useState<AppSourceState | null>(null)
  const [error, setError] = useState("")
  const [catalogError, setCatalogError] = useState("")
  const [notice, setNotice] = useState("")
  const [completedBackup, setCompletedBackup] = useState<Pick<CapturedAppSource, "id" | "appName"> | null>(null)
  const [restoringSource, setRestoringSource] = useState<CapturedAppSource | null>(null)
  const [openingFolder, setOpeningFolder] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [capturing, setCapturing] = useState(false)
  const [progress, setProgress] = useState<AppCaptureProgress | null>(null)
  const [feedbackSource, setFeedbackSource] = useState<string | null>(null)
  const [platform, setPlatform] = useState<string>("")
  const [cancelling, setCancelling] = useState(false)
  const [appsVisited, setAppsVisited] = useState(tab === "apps")
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState("")
  const [device, setDevice] = useState<RecoveryDeviceStatus | null>(null)
  const [deviceBusy, setDeviceBusy] = useState(false)
  const [deviceError, setDeviceError] = useState("")
  const operation = useRef<string | null>(null)
  const listGeneration = useRef(0)
  const alive = useRef(true)
  const selectedHeading = useRef<HTMLHeadingElement | null>(null)
  const selectedSourceExists = !!state?.sources.some(source => source.id === selectedSource)
  useEffect(() => {
    if (tab === "versions" && selectedSource && selectedSourceExists && !loading) {
      selectedHeading.current?.focus()
      selectedHeading.current?.scrollIntoView({ block: "center" })
    }
  }, [tab, selectedSource, selectedSourceExists, loading])
  async function reload() {
    const generation = ++listGeneration.current
    setLoading(true)
    try { const value = await bridge.appSources.list(tenant); if (alive.current && generation === listGeneration.current) { setState(value); setCatalogError("") } }
    catch (e) { if (alive.current && generation === listGeneration.current) { setState(null); setCatalogError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.theInstallerFolderCouldNot")) } }
    finally { if (alive.current && generation === listGeneration.current) setLoading(false) }
  }
  useEffect(() => {
    alive.current = true
    void reload()
    void bridge.app.info().then(info => { if (alive.current) setPlatform(info.platform) }).catch(() => {})
    return () => { alive.current = false; listGeneration.current++; if (operation.current) void bridge.appSources.cancel(tenant, operation.current).catch(() => {}) }
  }, [tenant])
  useEffect(() => { if (tab === "apps") setAppsVisited(true) }, [tab])
  useEffect(() => {
    if (!busy) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = "" }
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [busy])
  useEffect(() => {
    if (!busy || !capturing) return
    let disposed = false, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const id = operation.current
      if (!id || disposed) return
      try { const value = await bridge.appSources.captureProgress(tenant, id); if (!disposed && operation.current === id) setProgress(value) } catch { /* The capture result reports errors. */ }
      if (!disposed) timer = setTimeout(() => void poll(), 500)
    }
    void poll()
    return () => { disposed = true; clearTimeout(timer) }
  }, [busy, capturing, tenant])
  async function run(action: (id: string) => Promise<boolean | CapturedAppSource>, success: string, sourceId: string | null = null, capture = false) {
    if (operation.current) return false
    setCapturing(capture); setProgress(null)
    const id = crypto.randomUUID(); operation.current = id
    setBusy(true); setFeedbackSource(sourceId); setCancelling(false); setError(""); setNotice(""); setCompletedBackup(null)
    const cancelled = capture ? ui("appBackup.backupCancelledNoInstallerBackup") : ui("appBackup.exportCancelledNoDestinationFile")
    try {
      const done = await action(id)
      if (alive.current) {
        if (done) {
          if (typeof done === "object") {
            setCompletedBackup({ id: done.id, appName: done.appName })
            setNotice(ui("appBackup.appBackedUpFromIntune", { app: done.appName }))
          } else setNotice(success)
          void reload()
        }
        else setNotice(cancelled)
      }
      return !!done
    } catch (e) {
      if (alive.current) {
        const message = e instanceof Error ? e.message : ui("appBackup.theInstallerOperationFailed")
        if (message.endsWith("Source operation cancelled.")) setNotice(cancelled) // i18n-ignore: compared error text
        else if (message.includes("Windows approval was cancelled")) setNotice(cancelled) // i18n-ignore: compared error text
        else setError(uiKnown(message))
      }
      return false
    } finally { operation.current = null; if (alive.current) { setBusy(false); setCancelling(false) } }
  }
  async function cancel() {
    if (!operation.current || cancelling) return
    setCancelling(true)
    try { await bridge.appSources.cancel(tenant, operation.current) }
    catch (e) { if (alive.current) { setCancelling(false); setError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.cancellationFailedRetry")) } }
  }
  async function reconnect() {
    setError(""); setNotice(""); setCompletedBackup(null)
    try { if (await bridge.appSources.chooseStore(tenant) && alive.current) { setSearchParams({}); await reload() } }
    catch (e) { if (alive.current) setError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.theFolderCouldNotBe")) }
  }
  async function openFolder(sourceId: string) {
    setOpeningFolder(sourceId); setFeedbackSource(sourceId); setError("")
    try { await bridge.appSources.openFolder(tenant, sourceId) }
    catch (e) { if (alive.current) setError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.theLocalBackupFolderCould")) }
    finally { if (alive.current) setOpeningFolder(null) }
  }
  async function checkDevice(signIn = false) {
    setDeviceBusy(true); setDevice(null); setDeviceError("")
    try {
      if (platform !== "win32" && platform !== "darwin") return
      if (signIn && !(await bridge.auth.accounts()).some(account => !account.app && account.tenantId.toLowerCase() === tenant.toLowerCase())) await bridge.appSources.signIn(tenant)
      if (!alive.current) return
      const value = await bridge.appSources.deviceStatus(tenant)
      if (alive.current) setDevice(value)
    } catch (e) { if (alive.current) setDeviceError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.theDeviceCouldNotBe")) }
    finally { if (alive.current) setDeviceBusy(false) }
  }
  const sources = (state?.sources ?? []).filter(source => selectedSource ? source.id === selectedSource : `${source.appName} ${source.fileName}`.toLowerCase().includes(search.toLowerCase()))
  const devicePanel = platform === "darwin" ? (
    <div className="space-y-2 text-sm text-muted-foreground">
      <Button variant="outline" disabled={deviceBusy || busy} onClick={() => void checkDevice()}>
        {deviceBusy ? ui("appBackup.checking") : ui("appBackup.checkMac")}
      </Button>
      {device?.mac && <div role="status" className="space-y-1">
        <p>{device.mac.mdm === "enrolled" ? ui("appBackup.macEnrolled") : device.mac.mdm === "not-enrolled" ? ui("appBackup.macUnenrolled") : ui("appBackup.macUnknown")}</p>
        <p>{device.mac.agentVerified ? ui("appBackup.agentVerified") : ui("appBackup.agentUnverified")}</p>
        <p>{ui("appBackup.macLocalOnly")}</p>
      </div>}
      {deviceError && <p role="alert" className="text-red-800">{deviceError}</p>}
    </div>
  ) : (
    <section aria-labelledby="device-heading" className="border-l-2 pl-4">
      <div className="flex flex-wrap items-start justify-between gap-4"><div className="flex items-start gap-3"><Shield className="mt-1 size-5 text-gray-600" aria-hidden="true" /><div><h4 id="device-heading" className="text-base font-semibold text-gray-900">{ui("appBackup.checkThisPc")}</h4><p className="mt-1 max-w-3xl text-sm text-gray-600">{ui("appBackup.checkWindowsEnrollmentForThe")}</p></div></div><div className="flex flex-wrap gap-2"><Button variant="outline" disabled={deviceBusy || platform !== "win32"} onClick={() => void checkDevice(true)}>{deviceBusy ? ui("appBackup.checking") : ui("appBackup.checkWindowsEnrollment")}</Button></div></div>
      {device ? <div role="status" className="mt-4 space-y-2 rounded-2xl bg-secondary/50 p-4 text-sm text-gray-700"><p>{ui("appBackup.enrollmentEnrollmentCertificateCertificate", { enrollment: ui(enrollmentLabels[device.enrollment]), certificate: ui(certificateLabels[device.certificate]) })}</p><p>{uiKnown(device.reason)}</p></div> : <p className="mt-4 text-sm text-gray-600">{deviceBusy ? ui("appBackup.checkingDeviceMetadata") : platform && platform !== "win32" ? ui("appBackup.windowsOnlyInstallerCaptureIs") : ui("appBackup.deviceNotChecked")}</p>}
      {deviceError && <p role="alert" className="mt-4 text-sm text-red-800">{deviceError}</p>}
    </section>
  )
  const feedback = restoringSource ? null : <>
    {busy && <div role="status" className="mt-4 space-y-2 rounded-2xl bg-secondary p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3"><span>{capturing ? cancelling ? platform === "darwin" ? ui("common.cancelling") : ui("appBackup.cancellationRequestedDismissAnyWindows") : progress?.phase === "mac-approval" ? ui("appBackup.macApproval") : progress?.phase === "mac-waiting" ? ui("appBackup.macWaiting") : progress?.phase === "downloading" ? progress.totalBytes ? ui("appBackup.downloadingInstallerReceivedOfTotal", { received: size(progress.receivedBytes), total: size(progress.totalBytes) }) : ui("appBackup.downloadingInstallerReceived", { received: size(progress.receivedBytes) }) : progress?.phase === "verifying" ? ui("appBackup.verifyingAndSavingEncryptedBackup") : progress?.phase === "windows-approval" ? ui("appBackup.approveWindowsAccessThenChecking") : ui("appBackup.checkingMicrosoftAuthorization") : ui("appBackup.exportingInstaller")}</span><Button variant="outline" disabled={cancelling} onClick={() => void cancel()}>{cancelling ? ui("common.cancelling") : ui("appBackup.cancelOperation")}</Button></div>
      <p>{ui("appBackup.leavingAppBackupOrChanging")}</p>
    </div>}
    {(error || catalogError) && <div role="alert" className="mt-4 rounded-2xl bg-red-50 p-4 text-sm text-red-900">
      {error && <p>{error}</p>}{catalogError && <p>{catalogError}</p>}
      {(catalogError || state?.unreadableSources) && <p className="mt-2">{ui("appBackup.reconnectTheInstallerFolderAnd")}</p>}
    </div>}
    {notice && <div role="status" className="mt-4 rounded-2xl border bg-secondary p-4 text-sm text-gray-700">
      <div className="flex items-start justify-between gap-3"><div className="flex items-start gap-2">{completedBackup && <CheckCircle2 className="mt-0.5 size-5 shrink-0" aria-hidden="true" />}<p className={completedBackup ? "font-medium" : undefined}>{notice}</p></div><Button variant="ghost" size="sm" onClick={() => { setNotice(""); setCompletedBackup(null) }}>{ui("common.dismiss")}</Button></div>
      {completedBackup && <>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button asChild><Link to={`/portal/app-backup/versions?source=${encodeURIComponent(completedBackup.id)}`} onClick={() => { setSearch(""); setNotice(""); setCompletedBackup(null) }}><Package className="mr-2 size-4" aria-hidden="true" />{ui("appBackup.viewThisBackup")}</Link></Button>
          <Button variant="outline" title={raw} disabled={!!raw || openingFolder !== null} onClick={() => void openFolder(completedBackup.id)}><FolderOpen className="mr-2 size-4" aria-hidden="true" />{openingFolder === completedBackup.id ? ui("appBackup.openingFolder") : ui("appBackup.openLocalFolder")}</Button>
        </div>
        <p className="mt-3 max-w-prose text-xs">{ui("appBackup.theLocalFolderContainsEncrypted")}</p>
      </>}
    </div>}
  </>
  return <>
    <nav aria-label={ui("appBackup.appBackupSections")} className="flex flex-wrap gap-2">
      {[{ id: "apps", label: ui("appBackup.intuneApps") }, { id: "versions", label: ui("common.backups") }].map(item => <Link key={item.id} to={item.id === "apps" ? "/portal/app-backup" : "/portal/app-backup/versions"} aria-current={tab === item.id ? "page" : undefined} className={cn("flex h-10 items-center rounded-full px-4 text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring", tab === item.id ? "bg-primary text-primary-foreground" : "bg-card text-gray-700 hover:bg-secondary")}>{item.label}</Link>)}
    </nav>
    {appsVisited && <div hidden={tab !== "apps"} className="space-y-6"><IntuneAppsView active={tab === "apps"} tenant={tenant} devicePanel={devicePanel} busy={busy} platform={platform} feedback={tab === "apps" ? feedback : null} onCapture={appId => run(id => bridge.appSources.capture(tenant, id, appId), ui("appBackup.installerBackedUpFromIntune"), null, true)} /></div>}
    {tab === "versions" && <section aria-labelledby="stored-sources-heading" className="rounded-3xl border bg-card p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div><h2 id="stored-sources-heading" className="text-lg font-semibold text-gray-900">{ui("appBackup.installerBackups")}</h2><p className="mt-1 text-sm text-gray-600">{state ? `${selectedSource ? ui("appBackup.countSelectedBackup", { count: sources.length }) : ui("appBackup.countIntuneCaptures", { count: state.sources.filter(source => source.provenance === "intune-capture").length })} · ${ui("appBackup.folderFolder", { folder: state.storeName })}` : ui("appBackup.connectTheSourceFolderThat")}</p></div>
        <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy || loading} onClick={() => { setNotice(""); setCompletedBackup(null); void reload() }}><RefreshCw className="mr-2 size-4" aria-hidden="true" />{ui("common.refresh")}</Button><Button variant="outline" disabled={busy} onClick={() => void reconnect()}><FolderOpen className="mr-2 size-4" aria-hidden="true" />{ui("appBackup.chooseInstallerFolder")}</Button></div>
      </div>
      <p className="mt-5 max-w-prose text-sm text-gray-600">{ui("appBackup.backupsContainInstallerContentRetrieved")}</p>
      {(loading || !feedbackSource || !sources.some(source => source.id === feedbackSource)) && feedback}
      {state?.warnings.map(warning => <p role="status" key={warning} className="mt-4 rounded-2xl bg-amber-50 p-4 text-sm text-amber-900">{uiKnown(warning)}</p>)}
      <p className="mt-4 text-xs text-gray-600">{ui("appBackup.exportNeedsADestinationWith")}</p>
      {selectedSource ? <Link to="/portal/app-backup/versions" className="mt-6 inline-block text-sm underline underline-offset-4" onClick={() => setSearch("")}>{ui("appBackup.viewAllBackups")}</Link> : <div className="mt-6"><label htmlFor="source-search" className="mb-2 block text-sm font-medium text-gray-900">{ui("appBackup.searchBackupsAndArchives")}</label><Input id="source-search" name="sourceSearch" autoComplete="off" disabled={!state || !state.sources.length || busy} value={search} onChange={event => setSearch(event.target.value)} placeholder={ui("appBackup.appLabelOrFileName")} /></div>}
      {loading ? <p role="status" className="py-8 text-sm text-gray-600">{ui("appBackup.readingTheSourceStore")}</p> : sources.length ? <ul className="mt-4 divide-y">{sources.map(source => <li key={source.id} style={{ contentVisibility: selectedSource === source.id ? "visible" : "auto", containIntrinsicSize: "auto 140px" }} className="flex flex-wrap items-start gap-4 py-5">
        <Package className="mt-1 size-5 shrink-0 text-gray-500" aria-hidden="true" />
        <div className="min-w-0 flex-1 basis-64">
          <h3 ref={selectedSource === source.id ? selectedHeading : undefined} tabIndex={selectedSource === source.id ? -1 : undefined} className="break-words font-medium text-gray-900">{source.appName}</h3>
          <p className="mt-1 break-all text-sm text-gray-600">{source.fileName}</p>
          <p className="mt-2 text-xs text-gray-600">{source.provenance === "intune-capture" ? ui("appBackup.capturedFromIntune") : ui("appBackup.legacyLocalArchive")} · {size(source.bytes)} · {new Date(source.createdAt).toLocaleString(uiLocale())}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {source.provenance === "intune-capture" && !formatMismatch(source) && <Button title={reason("restore", ["intune"])} disabled={!!reason("restore", ["intune"]) || busy} onClick={() => setRestoringSource(source)}>{ui("appBackup.restoreToTenant2")}</Button>}
          <Button variant="outline" title={raw} disabled={!!raw || busy} onClick={() => void run(id => bridge.appSources.export(tenant, id, source.id), ui("appBackup.installerExported"), source.id)}><ArrowDownToLine className="mr-2 size-4" aria-hidden="true" />{source.provenance === "intune-capture" ? ui("appBackup.exportInstaller") : ui("appBackup.exportArchive")}</Button>
          <Button variant="outline" title={raw} disabled={!!raw || busy || openingFolder !== null} onClick={() => void openFolder(source.id)}><FolderOpen className="mr-2 size-4" aria-hidden="true" />{openingFolder === source.id ? ui("appBackup.openingFolder") : ui("appBackup.openLocalFolder")}</Button>
        </div>
        <details open={selectedSource === source.id || undefined} className="min-w-0 basis-full text-xs text-gray-600">
          <summary className="cursor-pointer rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">{ui("appBackup.fileDetails")}</summary>
          <p className="mt-2 break-all font-mono">{ui("appBackup.sha256Sha256", { sha256: source.sha256 })}</p>
          <p className="mt-1">{source.provenance === "intune-capture" ? formatMismatch(source) ? ui("appBackup.macFormatMismatch") : ui("appBackup.contentVersionContentVersionCaptured", { contentVersion: source.receipt.contentVersion }) : ui("appBackup.previouslySelectedLocalFileNot")}</p>
        </details>
        {feedbackSource === source.id && <div className="min-w-0 basis-full">{feedback}</div>}
      </li>)}</ul> : <p className="py-8 text-sm text-gray-600">{!state ? ui("appBackup.theSourceStoreIsUnavailable") : selectedSource ? ui("appBackup.thisBackupIsUnavailableIn") : search ? ui("appBackup.noStoredPackagesMatchYour") : ui("appBackup.noIntuneBackupsYetChoose")}</p>}
    </section>}
    {restoringSource && <RestoreAppDialog tenant={tenant} source={restoringSource} onClose={() => setRestoringSource(null)} onBusy={setBusy} />}
  </>
}
