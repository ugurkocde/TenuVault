import { useTenantAccess } from "@desktop/lib/tenant-access"
import { installers, isMacInstaller, WIN32 } from "../../../shared/app-sources/installers"
import { UiText, uiKnown, uiLocale, useUiText } from "@desktop/lib/i18n"
import { useEffect, useRef, useState } from "react"
import { ChevronLeft, ChevronRight, HardDriveDownload, Info, RefreshCw } from "lucide-react"
import { AppDetailsDialog, AppIcon } from "./AppDetailsDialog"
import { AssignmentCheckPanel } from "./AssignmentCheckPanel"
import { Fragment } from "react"
import { Link } from "react-router-dom"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import { bridge } from "../../lib/bridge"
import { adminCenterLink } from "../../../shared/intune/admin-links"
import type { IntuneBackupApp } from "../../../shared/app-sources/types"

interface Props {
  tenant: string
  devicePanel: React.ReactNode
  busy: boolean
  platform?: string
  onCapture?: (appId: string) => Promise<boolean>
  feedback?: React.ReactNode
  active?: boolean
}

export function IntuneAppsView({ tenant, devicePanel, busy, feedback, platform, onCapture, active = true }: Props) {
  const ui = useUiText()
  const [apps, setApps] = useState<IntuneBackupApp[]>([])
  const [detailsApp, setDetailsApp] = useState<IntuneBackupApp | null>(null)
  const [page,setPage] = useState(0)
  const detailsTrigger = useRef<HTMLButtonElement | null>(null), focusBackupOnClose = useRef(false)
  const denied = useTenantAccess(tenant).reason("backup.run", ["intune"])
  const [selected, setSelected] = useState<IntuneBackupApp | null>(null)
  const [loading, setLoading] = useState(false), [error, setError] = useState("")
  const [fetchedAt, setFetchedAt] = useState(""), [search, setSearch] = useState("")
  const generation = useRef(0), alive = useRef(true)
  const panel = useRef<HTMLHeadingElement>(null), trigger = useRef<HTMLButtonElement | null>(null)
  async function load(signIn = false) {
    const current = ++generation.current
    setLoading(true); setError("")
    try {
      if (signIn) await bridge.appSources.signIn(tenant)
      const accounts = await bridge.auth.accounts()
      if (!alive.current || generation.current !== current) return
      if (!accounts.some(account => !account.app && account.tenantId.toLowerCase() === tenant.toLowerCase())) {
        setApps([]); setFetchedAt(""); setSelected(null)
        return
      }
      const result = await bridge.appSources.apps(tenant)
      if (alive.current && generation.current === current) {
        setApps(result.apps); setFetchedAt(result.fetchedAt); setSelected(null); setPage(0)
      }
    } catch (e) {
      if (alive.current && generation.current === current) {
        setApps([]); setFetchedAt(""); setSelected(null)
        setError(e instanceof Error ? uiKnown(e.message) : ui("appBackup.theAppListCouldNot"))
      }
    } finally { if (alive.current && generation.current === current) setLoading(false) }
  }
  useEffect(() => { if (!active) setDetailsApp(null) }, [active])
  useEffect(() => {
    alive.current = true; void load()
    return () => { alive.current = false; generation.current++ }
  }, [tenant])
  const names=new Set<string>(), duplicateNames=new Set<string>()
  for(const app of apps){const name=app.name.toLowerCase();if(names.has(name))duplicateNames.add(name);names.add(name)}
  const filtered = apps.filter(app => `${app.name} ${app.publisher} ${app.version ?? ""} ${installers[app.appType ?? WIN32].label}`.toLowerCase().includes(search.toLowerCase()))
  const pages = Math.max(1,Math.ceil(filtered.length/25)), currentPage = Math.min(page,pages-1)
  const visible = filtered.slice(currentPage*25,(currentPage+1)*25)
  function backup(app: IntuneBackupApp, button?: HTMLButtonElement) {
    if (isMacInstaller(app.appType) && platform !== "darwin") return
    trigger.current = button ?? document.getElementById(`backup-app-${app.id}`) as HTMLButtonElement | null
    setSelected(app)
    requestAnimationFrame(() => {panel.current?.focus();panel.current?.scrollIntoView({block:"nearest"})})
  }
  const selection = selected && <section className="rounded-2xl bg-secondary/40 p-5" aria-label={ui("appBackup.backupSelectedName", { selectedName: selected.name })}>
      <div className="flex items-start justify-between gap-3">
        <h3 ref={panel} tabIndex={-1} className="min-w-0 rounded break-words text-lg font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">{ui("appBackup.backUpSelectedName", { selectedName: selected.name })}</h3>
        <Button variant="ghost" disabled={busy} onClick={() => { setSelected(null); if (trigger.current?.isConnected) trigger.current.focus() }}>{ui("common.close")}</Button>
      </div>
      {isMacInstaller(selected.appType) && platform === "darwin" ? <>
        <p className="mt-3 max-w-prose text-sm text-gray-600">{ui("appBackup.macDeliveryGuide")}</p>
        <Button className="mt-4" title={denied} disabled={!!denied || busy || !onCapture} onClick={() => void onCapture?.(selected.id)}>
          <HardDriveDownload className="mr-2 size-4" aria-hidden="true"/>{busy ? ui("appBackup.backingUp") : ui("common.startBackup")}
        </Button>
      </> : platform === "win32" ? <>
        <p className="mt-3 max-w-prose text-sm text-gray-600">{ui("appBackup.retrieveThisAppsOriginalInstaller")}</p>
        <ol className="mt-4 max-w-prose list-decimal space-y-2 pl-5 text-sm text-gray-600">
          <li>{ui("appBackup.useAPcEnrolledIn")}</li>
          <li>{ui("appBackup.reviewTheAutomaticAssignmentCheck")}</li>
          <li>{ui("appBackup.startBackupAndApproveThe")}</li>
        </ol>
        {selected.installContext && selected.installContext !== "system" ? <p className="mt-4 text-sm text-gray-600">{ui("appBackup.thisPreviewSupportsSystemContext")}</p> : <AssignmentCheckPanel key={`${tenant}/${selected.id}`} tenant={tenant} appId={selected.id} busy={busy} onCapture={onCapture} />}
        <p className="mt-3 max-w-prose text-xs text-gray-600">{ui("appBackup.windowsPreviewUpTo2")}</p>
      </> : <p className="mt-3 max-w-prose text-sm text-gray-600">{ui("appBackup.toBackUpThisWin32")}</p>}
      {feedback}
      {platform === "win32" && <details className="mt-6 border-t pt-4">
        <summary className="cursor-pointer rounded text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">{ui("appBackup.checkThisPcsEnrollment")}</summary>
        <p className="mt-3 max-w-prose text-sm text-gray-600">{ui("appBackup.thisOptionalCheckReadsEnrollment")}</p>
        <div className="mt-4">{devicePanel}</div>
      </details>}
      <Button className="mt-4" variant="outline" onClick={() => { const link = adminCenterLink("Apps", selected.id); if (link) void bridge.app.openExternal(link.url) }}>{ui("appBackup.viewAppInIntune")}</Button>
    </section>
  return <>
    <section className="min-w-0 rounded-3xl border bg-card" aria-labelledby="intune-apps-heading">
      <div className="space-y-5 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div><h2 id="intune-apps-heading" className="text-xl font-semibold text-gray-900">{ui("appBackup.installerApps")}</h2>
            <p className="mt-1 text-sm text-gray-600">{fetchedAt ? ui("appBackup.appsCountAppsUpdatedFetched", { appsCount: apps.length, fetchedAt: new Date(fetchedAt).toLocaleString(uiLocale()) }) : ui("appBackup.yourExistingMicrosoftSessionIs")}</p></div>
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline"><Link to="/portal/app-backup/versions">{ui("appBackup.viewBackups")}</Link></Button>
            <Button variant="outline" disabled={loading || busy || !fetchedAt} onClick={() => void load()}><RefreshCw className="mr-2 size-4" aria-hidden="true"/>{ui("appBackup.refreshApps")}</Button>
          </div>
        </div>
        {!fetchedAt&&!loading&&<div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-secondary/50 p-4 text-sm">
          <p className="max-w-prose">{error ? ui("appBackup.theAppListCouldNotBe") : ui("appBackup.noMicrosoftSessionIsAvailable")}</p>
          <Button disabled={busy} onClick={()=>void load(true)}>{ui("appBackup.reconnectMicrosoft")}</Button>
        </div>}
        {error&&<p role="alert" className="rounded-xl bg-amber-50 p-4 text-sm text-amber-900">{error}</p>}
        <div className="max-w-lg"><label className="mb-2 block text-sm font-medium" htmlFor="intune-app-search">{ui("appBackup.searchApps")}</label><Input id="intune-app-search" name="intuneAppSearch" autoComplete="off" disabled={!apps.length||busy} value={search} onChange={event=>{setSearch(event.target.value);setPage(0);setSelected(null)}} placeholder={ui("appBackup.namePublisherOrVersion")}/></div>
        {platform === "darwin" && apps.some(app => isMacInstaller(app.appType)) && devicePanel}
        {!selected&&feedback}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[600px] text-left text-sm">
          <caption className="sr-only">{ui("appBackup.installerApps")}</caption>
          <thead className="border-y bg-secondary/40 text-xs text-muted-foreground"><tr><th scope="col" className="px-6 py-3 font-medium">{ui("appBackup.application")}</th><th scope="col" className="px-3 py-3 font-medium">{ui("common.version")}</th><th scope="col" className="px-3 py-3 font-medium">{ui("appBackup.lastModified")}</th><th scope="col" className="px-6 py-3 text-right font-medium">{ui("common.actions")}</th></tr></thead>
          <tbody>{visible.map(app=><Fragment key={app.id}>
            <tr className="border-b align-middle transition-colors hover:bg-secondary/25">
              <td className="max-w-sm px-6 py-4"><div className="flex min-w-0 items-center gap-3"><AppIcon app={app}/><div className="min-w-0"><button type="button" disabled={busy} className="rounded text-left font-medium [overflow-wrap:anywhere] text-foreground hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" onClick={event=>{detailsTrigger.current=event.currentTarget;setDetailsApp(app)}}>{app.name}</button><p className="mt-1 break-words text-xs text-muted-foreground">{installers[app.appType ?? WIN32].label} · {app.publisher||ui("appBackup.publisherNotSpecified")}</p>{duplicateNames.has(app.name.toLowerCase())&&<p className="mt-1 break-all font-mono text-xs text-muted-foreground">{app.id}</p>}</div></div></td>
              <td className="max-w-36 break-words px-3 py-4 font-mono text-xs">{app.version||ui("appBackup.notSpecified")}</td>
              <td className="whitespace-nowrap px-3 py-4 text-xs text-muted-foreground">{app.modifiedAt?new Date(app.modifiedAt).toLocaleDateString(uiLocale()):ui("appBackup.notSpecified")}</td>
              <td className="px-6 py-4"><div className="flex items-center justify-end gap-2"><Button variant="ghost" size="sm" disabled={busy} onClick={event=>{detailsTrigger.current=event.currentTarget;setDetailsApp(app)}}><Info className="mr-1.5 size-4" aria-hidden="true"/><UiText id="appBackup.detailsForAppName" values={{ appName: app.name }} components={{ span: <span className="sr-only" /> }} /></Button>{isMacInstaller(app.appType) && platform !== "darwin"
                ? <span className="max-w-44 text-xs text-muted-foreground">{ui("appBackup.macReadOnly")}</span>
                : <Button id={`backup-app-${app.id}`} size="sm" disabled={busy} onClick={event=>backup(app,event.currentTarget)}><HardDriveDownload className="mr-1.5 size-4" aria-hidden="true"/><UiText id="appBackup.backupForAppName" values={{ appName: app.name }} components={{ span: <span className="sr-only" /> }} /></Button>}</div></td>
            </tr>
            {selected?.id===app.id&&<tr className="border-b"><td colSpan={4} className="p-4">{selection}</td></tr>}
          </Fragment>)}</tbody>
        </table>
      </div>
      {loading?<p role="status" className="p-8 text-sm text-muted-foreground">{ui("appBackup.loadingYourIntuneApps")}</p>:!visible.length&&<p className="p-8 text-sm text-muted-foreground">{fetchedAt?(search?ui("appBackup.noAppsMatchYourSearch"):ui("appBackup.noInstallerApps")):ui("appBackup.connectTheTenantsMicrosoftSession")}</p>}
      <div className="flex flex-wrap items-center justify-between gap-3 p-6 text-xs text-muted-foreground"><p>{ui("appBackup.appBackupIsFreeOn")}</p>{pages>1&&<div className="flex items-center gap-2"><Button variant="outline" size="sm" disabled={!currentPage||busy} onClick={()=>{setPage(currentPage-1);setSelected(null)}}><ChevronLeft className="size-4" aria-hidden="true"/><span className="sr-only">{ui("common.previousPage")}</span></Button><span>{ui("appBackup.pageCurrentPageOfPages", { currentPage: currentPage+1, pages })}</span><Button variant="outline" size="sm" disabled={currentPage>=pages-1||busy} onClick={()=>{setPage(currentPage+1);setSelected(null)}}><ChevronRight className="size-4" aria-hidden="true"/><span className="sr-only">{ui("common.nextPage")}</span></Button></div>}</div>
    </section>
    {active&&detailsApp&&<AppDetailsDialog macCapture={platform === "darwin"} key={`${tenant}/${detailsApp.id}`} tenant={tenant} app={detailsApp} onClose={()=>setDetailsApp(null)} returnFocus={()=>{if(focusBackupOnClose.current){focusBackupOnClose.current=false;requestAnimationFrame(()=>panel.current?.focus())}else if(detailsTrigger.current?.isConnected)detailsTrigger.current.focus()}} onBackup={app=>{focusBackupOnClose.current=true;setDetailsApp(null);backup(app)}}/>}
  </>
}
