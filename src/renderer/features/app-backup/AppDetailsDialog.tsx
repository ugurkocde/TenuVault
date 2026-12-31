import { useTenantAccess } from "@desktop/lib/tenant-access"
import { installers, isMacInstaller } from "../../../shared/app-sources/installers"
import { type UiKey, uiKnown, uiLocale, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { useEffect, useId, useRef, useState } from "react"
import { Printer, ExternalLink, Package, Download } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { bridge } from "../../lib/bridge"
import { adminCenterLink } from "../../../shared/intune/admin-links"
import type { IntuneAppDetails, IntuneBackupApp, MacAppSettings } from "../../../shared/app-sources/types"

export function AppIcon({ app }: {app: IntuneBackupApp}) {
  return <span className="relative flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-xl border bg-secondary text-sm font-semibold text-muted-foreground" aria-hidden="true">
    {app.name.slice(0,1).toUpperCase() || <Package className="size-5" />}
    {app.icon && <img src={app.icon} width={36} height={36} alt="" loading="lazy" decoding="async" className="absolute size-9 object-contain" onError={event => {event.currentTarget.hidden=true}} />}
  </span>
}
const friendly = (value: string) => value.replace(/([a-z])([A-Z])/g,"$1 $2").replace(/Rule$/,"rule")
const targets:Record<string,UiKey>={allDevicesAssignmentTarget:uiSource("common.allDevices"),allLicensedUsersAssignmentTarget:uiSource("common.allUsers"),groupAssignmentTarget:uiSource("appBackup.includedGroup"),exclusionGroupAssignmentTarget:uiSource("appBackup.excludedGroup")}
const date = (value: string | null | undefined) => value ? new Date(value).toLocaleString(uiLocale()) : uiText("appBackup.notSpecified")
function Fields({items}: {items: Array<[string, string | number | null | undefined]>}) {
  const ui = useUiText()
  return <dl className="grid gap-x-8 gap-y-4 text-sm sm:grid-cols-2">{items.map(([label,value])=><div key={label} className="min-w-0"><dt className="text-muted-foreground">{label}</dt><dd className="mt-1 break-words font-medium">{value ?? ui("appBackup.notSpecified")}</dd></div>)}</dl>
}

export function AppDetailsDialog({tenant,app,onClose,onBackup,returnFocus,macCapture}: {macCapture?:boolean;tenant:string;app:IntuneBackupApp|null;onClose:()=>void;onBackup:(app:IntuneBackupApp)=>void;returnFocus:()=>void}) {
  const ui = useUiText()
  const [section,setSection] = useState("overview")
  const tabsId = useId()
  const [details,setDetails] = useState<IntuneAppDetails|null>(null), [error,setError] = useState(""), [loading,setLoading] = useState(false)
  const [printing,setPrinting] = useState(false), [printNotice,setPrintNotice] = useState("")
  const [downloading,setDownloading] = useState<number|null>(null), [downloadNotice,setDownloadNotice] = useState("")
  const sequence=useRef(0), alive=useRef(true)
  async function load() {
    if(!app)return
    const generation=++sequence.current;setLoading(true);setDetails(null);setError("");setPrintNotice("")
    try {const result=await bridge.appSources.details(tenant,app.id);if(alive.current&&sequence.current===generation)setDetails(result)}
    catch(e){if(alive.current&&sequence.current===generation)setError(e instanceof Error ? uiKnown(e.message) :ui("appBackup.appDetailsCouldNotBe"))}
    finally{if(alive.current&&sequence.current===generation)setLoading(false)}
  }
  useEffect(()=>{alive.current=true;void load();return()=>{alive.current=false;sequence.current++}},[tenant,app?.id])
  async function print() {
    if(!app)return
    const generation=sequence.current;setPrinting(true);setPrintNotice("")
    try {const done=await bridge.appSources.printDetails(tenant,app.id);if(alive.current&&generation===sequence.current)setPrintNotice(done?ui("appBackup.appDetailsSentToThe"):ui("appBackup.printCancelled"))}
    catch(e){if(alive.current&&generation===sequence.current)setPrintNotice(e instanceof Error ? uiKnown(e.message) :ui("appBackup.printingFailedCheckThePrinter"))}
    finally{if(alive.current&&generation===sequence.current)setPrinting(false)}
  }
  const { reason } = useTenantAccess(tenant)
  async function download(index: number) {
    if (!app) return
    const generation=sequence.current;setDownloading(index);setDownloadNotice("")
    try {const done=await bridge.appSources.downloadScript(tenant,app.id,details!.scripts[index]!.id);if(alive.current&&generation===sequence.current)setDownloadNotice(done?ui("appBackup.scriptSavedItHasNot"):ui("appBackup.downloadCancelled"))}
    catch(e){if(alive.current&&generation===sequence.current)setDownloadNotice(e instanceof Error ? uiKnown(e.message) :ui("appBackup.scriptCouldNotBeSaved"))}
    finally{if(alive.current&&generation===sequence.current)setDownloading(null)}
  }
  const appType = details?.appType ?? app?.appType
  return <Dialog open={!!app} onOpenChange={open=>{if(!open)onClose()}}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-[920px]" onCloseAutoFocus={event=>{event.preventDefault();returnFocus()}}>
      <DialogHeader><div className="flex items-start gap-4"><AppIcon app={details??app??{id:"",name:"App",publisher:""}}/><div className="min-w-0"><DialogTitle className="break-words text-2xl">{app?.name}</DialogTitle><DialogDescription className="mt-1">{app?.publisher || ui("appBackup.publisherNotSpecified")} · {isMacInstaller(appType) ? installers[appType].label : ui("appBackup.win32AppDetailsFromIntune")}</DialogDescription></div></div></DialogHeader>
      {loading&&<p role="status" className="py-8 text-sm text-muted-foreground">{ui("appBackup.loadingAppDetailsFromThe")}</p>}
      {error&&<div role="alert" className="rounded-xl bg-secondary p-4 text-sm"><p>{error}</p><Button variant="outline" className="mt-3" onClick={()=>void load()}>{ui("appBackup.retryDetails")}</Button></div>}
      {details&&<div className="min-w-0">
        <div role="tablist" aria-label={ui("appBackup.appDetailsSections")} className="flex flex-wrap gap-1 rounded-xl bg-secondary p-1">{[["overview",ui("common.overview")],["program",ui("appBackup.installation")],["scripts",ui("appBackup.scriptsCount", { count: details.scripts.length })],["rules",ui("appBackup.detectionRequirements")],["assignments",ui("common.assignments")]].map(([id,label])=><Button key={id} variant={section===id?"default":"ghost"} size="sm" role="tab" id={`${tabsId}-${id}-tab`} aria-selected={section===id} aria-controls={`${tabsId}-${id}-panel`} tabIndex={section===id?0:-1} onClick={()=>setSection(id!)} onKeyDown={event=>{
          const order=["overview","program","scripts","rules","assignments"], at=order.indexOf(id!)
          const next=event.key==="ArrowRight"?order[(at+1)%order.length]:event.key==="ArrowLeft"?order[(at+order.length-1)%order.length]:event.key==="Home"?order[0]:event.key==="End"?order[order.length-1]:null
          if(next){event.preventDefault();setSection(next);document.getElementById(`${tabsId}-${next}-tab`)?.focus()}
        }}>{label}</Button>)}</div>
        <section hidden={section!=="overview"} role="tabpanel" id={`${tabsId}-overview-panel`} aria-labelledby={`${tabsId}-overview-tab`} tabIndex={0} aria-label={ui("appBackup.overview")} className="space-y-6 pt-4">
          <Fields items={[[ui("common.version"),details.version],[ui("appBackup.publisher"),details.publisher],[ui("appBackup.lastModified"),date(details.modifiedAt)],[ui("common.created"),date(details.createdAt)],[ui("appBackup.installerFilename"),details.fileName],[ui("appBackup.packageSize"),details.packageBytes===null?null:new Intl.NumberFormat(uiLocale(), {style:"unit",unit:"megabyte",maximumFractionDigits:1}).format(details.packageBytes/1024**2)]]}/>
          {details.mac && <Fields items={[[ui("appBackup.macContentVersion"), details.macContentVersion ?? ui("appBackup.couldNotBeConfirmed")]]}/>}
          <div><h3 className="font-medium">{ui("appBackup.description")}</h3><p className="mt-2 whitespace-pre-wrap break-words text-sm text-muted-foreground">{details.description||ui("appBackup.noDescriptionProvidedInIntune")}</p></div>
          <div><h3 className="font-medium">{ui("appBackup.intuneAppId")}</h3><p className="mt-2 break-all font-mono text-xs text-muted-foreground">{details.id}</p></div>
        </section>
        <section hidden={section!=="program"} role="tabpanel" id={`${tabsId}-program-panel`} aria-labelledby={`${tabsId}-program-tab`} tabIndex={0} aria-label={ui("appBackup.program")} className="space-y-5 pt-4">
          {details.mac ? <Fields items={[[ui("appBackup.primaryBundle"), details.mac.primaryBundleId], [ui("appBackup.minimumMacOS"), details.mac.minimumOS]]}/> : <>
          <Fields items={[[ui("appBackup.installContext"),uiKnown(details.installContext)],[ui("appBackup.restartBehavior"),uiKnown(details.restartBehavior)],[ui("appBackup.maximumRuntimeMinutes"),details.maxRunTimeMinutes]]}/>
          {[[ui("appBackup.installCommand"),details.installCommand],[ui("appBackup.uninstallCommand"),details.uninstallCommand]].map(([label,value])=><div key={label}><h3 className="font-medium">{label}</h3><pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-secondary p-4 text-xs">{value||ui("appBackup.noCommandLineProvidedCheck")}</pre></div>)}
          <p className="text-xs text-muted-foreground">{ui("appBackup.installationInformationIsReadOnly")}</p>
          </>}
        </section>
        <section hidden={section!=="scripts"} role="tabpanel" id={`${tabsId}-scripts-panel`} aria-labelledby={`${tabsId}-scripts-tab`} tabIndex={0} aria-label={ui("appBackup.scripts")} className="space-y-4 pt-4">
          {details.scriptWarning&&<p role="status" className="rounded-xl bg-secondary p-4 text-sm">{uiKnown(details.scriptWarning)}</p>}
          {!details.scripts.length&&<p className="text-sm text-muted-foreground">{details.mac ? ui("appBackup.noShellScripts") : ui("appBackup.noInstallUninstallDetectionOr")}</p>}
          {details.scripts.map((script,index)=><section key={`${script.kind}-${index}`}><div className="flex items-center justify-between gap-3"><h3 className="min-w-0 break-words font-medium">{script.name}</h3><Button variant="outline" size="sm" title={reason("raw.export", ["intune"])} disabled={!!reason("raw.export", ["intune"]) || script.content===null||downloading!==null} aria-label={ui("appBackup.downloadScriptName", { scriptName: script.name })} onClick={()=>void download(index)}><Download className="mr-2 size-4" aria-hidden="true"/>{downloading===index?ui("appBackup.saving"):ui("common.download")}</Button></div>{!details.mac && <p className="mt-1 text-xs text-muted-foreground">{uiKnown(script.kind)} · {ui("appBackup.signatureCheckValue", { value: script.signatureCheck===null?ui("appBackup.notSpecified"):script.signatureCheck?ui("common.required"):ui("appBackup.notRequired") })} · {ui("appBackup.32BitValue", { value: script.runAs32Bit===null?ui("appBackup.notSpecified"):script.runAs32Bit?ui("common.yes"):ui("common.no") })}</p>}<pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-secondary p-4 text-xs">{script.content===null?ui("appBackup.scriptContentIsUnavailable"):script.content||ui("appBackup.emptyScript")}</pre></section>)}
          <p className="text-xs text-muted-foreground">{details.mac ? ui("appBackup.macShellScripts") : ui("appBackup.scriptsAreDisplayedAsText")}</p>{downloadNotice&&<p role="status" className="rounded-xl bg-secondary p-3 text-sm">{downloadNotice}</p>}
        </section>
        <section hidden={section!=="rules"} role="tabpanel" id={`${tabsId}-rules-panel`} aria-labelledby={`${tabsId}-rules-tab`} tabIndex={0} aria-label={ui("appBackup.rules")} className="space-y-4 pt-4">
          {details.mac && <MacDetection mac={details.mac}/>}
          {!details.mac && !details.rules.length&&<p className="text-sm text-muted-foreground">{ui("appBackup.noDetectionOrRequirementRules")}</p>}
          {details.rules.map((rule,index)=><section key={index} className="rounded-xl border p-4"><h3 className="font-medium">{uiKnown(rule.purpose)||ui("common.rule")} · {uiKnown(friendly(rule.type))}</h3><dl className="mt-3 grid gap-2 text-xs">{Object.entries(rule.properties).map(([key,value])=><div key={key} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3"><dt className="break-words text-muted-foreground">{friendly(key)}</dt><dd className="break-all">{typeof value==="boolean"?(value?ui("common.yes"):ui("common.no")):String(value??ui("appBackup.notSpecified"))}</dd></div>)}</dl></section>)}
        </section>
        <section hidden={section!=="assignments"} role="tabpanel" id={`${tabsId}-assignments-panel`} aria-labelledby={`${tabsId}-assignments-tab`} tabIndex={0} aria-label={ui("appBackup.assignments")} className="space-y-4 pt-4">
          <p className="text-sm text-muted-foreground">{ui("appBackup.assignmentsAreReadOnlyGroup")}</p>
          {details.assignmentWarning&&<p role="status" className="rounded-xl bg-secondary p-4 text-sm">{uiKnown(details.assignmentWarning)}</p>}
          {details.assignments?.length===0&&<p className="text-sm text-muted-foreground">{ui("appBackup.noAssignmentsReturnedForThis")}</p>}
          {details.assignments?.map((assignment,index)=><div key={index} className="rounded-xl border p-4 text-sm"><p className="font-medium">{uiKnown(assignment.intent.slice(0,1).toUpperCase()+assignment.intent.slice(1))} · {uiKnown(targets[assignment.target]??friendly(assignment.target))}</p>{assignment.groupId&&<p className="mt-2 break-all font-mono text-xs">{ui("appBackup.groupGroupId", { groupId: assignment.groupId })}</p>}{assignment.filterId&&<p className="mt-2 break-all text-xs">{ui("appBackup.filterFilterIdFilterType", { filterId: assignment.filterId, filterType: uiKnown(assignment.filterType) })}</p>}</div>)}
        </section>
      </div>}
      {printing&&<p role="status" className="text-sm text-muted-foreground">{ui("appBackup.preparingAppDetails")}</p>}
      {printNotice&&<p role="status" className="rounded-xl bg-secondary p-3 text-sm">{printNotice}</p>}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t pt-4">
        <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={!details||printing} onClick={()=>void print()}><Printer className="mr-2 size-4" aria-hidden="true"/>{ui("appBackup.print")}</Button><Button variant="ghost" onClick={()=>{if(app){const link=adminCenterLink("Apps",app.id);if(link)void bridge.app.openExternal(link.url)}}}><ExternalLink className="mr-2 size-4" aria-hidden="true"/>{ui("common.intune")}</Button></div>
        {isMacInstaller(appType) && !macCapture ? <span className="text-xs text-muted-foreground">{ui("appBackup.macReadOnly")}</span>
          : <Button title={reason("backup.run", ["intune"])} disabled={!!reason("backup.run", ["intune"]) || printing} onClick={()=>{if(app)onBackup(app)}}>{ui("common.backup")}</Button>}
      </div>
    </DialogContent>
  </Dialog>
}

export function MacDetection({ mac }: { mac: MacAppSettings }) {
  const ui = useUiText()
  return <Fields items={[
    [ui("appBackup.ignoreBundleVersion"), mac.ignoreVersionDetection === null ? null : mac.ignoreVersionDetection ? ui("common.yes") : ui("common.no")],
    [ui("appBackup.includedApps"), mac.includedApps.map(item => `${item.bundleId} (${item.bundleVersion})`).join(", ") || null],
  ]}/>
}
