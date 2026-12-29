import { useLayoutEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { ArrowRight, Check, FileText, Fingerprint, MonitorSmartphone, RefreshCw, ShieldCheck } from "lucide-react"
import { Tile } from "~/components/dashboard/tiles"
import { Button } from "~/components/ui/button"
import type { DocumentFormat, LivePreview, Workload } from "../../../shared/documentation"
import { isGuid } from "../../../shared/security"
import { bridge } from "../../lib/bridge"
import { uiKnown, uiLocale, useUiText } from "../../lib/i18n"
import type { FeatureTabProps } from "../types"
import { DocumentationProgress } from "./DocumentationProgress"
import { SavedDocument } from "./SavedDocument"
import { ConfigurationPicker, services, productName, useConfigurationSearch } from "./ConfigurationPicker"

const release = (id: string) => { void bridge.documentation.cancel(id).catch(() => undefined) }
const action = "h-auto min-h-10 max-w-full shrink whitespace-normal"

export default function DocumentationTab({ tenant, allowed }: FeatureTabProps) {
  const ui = useUiText()
  const tenantId = tenant.credentials?.tenantId
  if (!allowed || !tenantId) return <Tile><Link className="underline" to="/portal/tenants">{ui("common.signInRequired")}</Link></Tile>
  return <Workspace key={tenantId} tenantId={tenantId} />
}

function Workspace({ tenantId }: { tenantId: string }) {
  const ui = useUiText()
  const [scope, setScope] = useState<Workload[]>([...services])
  const [preview, setPreview] = useState<LivePreview>()
  const [selected, setSelected] = useState(new Set<number>())
  const filter = useConfigurationSearch(preview, selected)
  const [busy, setBusy] = useState<{ operation: "load" | DocumentFormat; job: string; cancelling?: boolean }>()
  const [error, setError] = useState("")
  const [saved, setSaved] = useState<{ job: string; format: DocumentFormat }>()
  const pending = useRef<typeof busy>(undefined)
  const active = useRef<string | null>(null)
  const reset = () => {
    if (pending.current) release(pending.current.job)
    if (active.current) release(active.current)
    pending.current = undefined
    active.current = null
  }
  useLayoutEffect(() => {
    const accounts = bridge.auth.onAccountsChanged(changedTenant => {
      if (isGuid(changedTenant) && changedTenant.toLowerCase() !== tenantId.toLowerCase()) return
      reset()
      setPreview(undefined)
      setSelected(new Set())
      setBusy(undefined)
      setSaved(undefined)
      setError("")
    })
    return () => { accounts(); reset() }
  }, [tenantId])
  useLayoutEffect(() => {
    if (!preview) return
    const timer = setTimeout(() => {
      release(preview.handle)
      active.current = null
      setPreview(undefined)
      setSelected(new Set())
      setSaved(undefined)
      setError(ui("documentation.expired"))
    }, 30 * 60_000)
    return () => clearTimeout(timer)
  }, [preview])
  const run = async (operation: "load" | DocumentFormat) => {
    if (pending.current) return
    const job = crypto.randomUUID()
    pending.current = { operation, job }
    setBusy(pending.current)
    setError("")
    try {
      if (operation === "load") {
        const result = await bridge.documentation.collect(tenantId, scope, job)
        if (pending.current?.job !== job) { release(result.handle); return }
        active.current = result.handle
        setSaved(undefined)
        setPreview(result)
        setError("")
        setSelected(new Set(result.sections.flatMap(section => section.items.map(item => item.index))))
      } else if (preview) {
        const result = await bridge.documentation.exportLive(preview.handle, [...selected], operation, job)
        if (pending.current?.job === job && result.saved) setSaved({ job, format: operation })
      }
    } catch (reason) {
      if (pending.current?.job === job && !pending.current.cancelling) {
        setError(reason instanceof Error ? uiKnown(reason.message) : ui("documentation.liveFailed"))
      }
    } finally {
      if (pending.current?.job === job) {
        pending.current = undefined
        setBusy(undefined)
      }
    }
  }
  const overlay = busy && <DocumentationProgress key={busy.job} {...busy} scope={scope} cancel={() => {
    if (pending.current?.job !== busy.job || pending.current.cancelling) return
    release(busy.job)
    // With an existing list, main may already have replaced the collection
    // or published a file. Keep its successful result if it won the race.
    // An initial read has no previous handle to preserve and can be dropped.
    pending.current = preview ? { ...busy, cancelling: true } : undefined
    setBusy(pending.current)
  }} />
  const status = error && <p role="alert" className="text-red-700">{error}</p>

  if (!preview) return <>
    {overlay}
    <Tile inert={!!busy} className="@container gap-5 p-5 text-sm sm:p-7">
      <fieldset className="min-w-0" disabled={!!busy}>
        <legend className="mb-4 text-xl font-medium tracking-tight">{ui("documentation.products")}</legend>
        <div className="grid gap-3 @2xl:grid-cols-2">
          {services.map(workload => {
            const Icon = workload === "intune" ? MonitorSmartphone : Fingerprint
            const checked = scope.includes(workload)
            return <label key={workload} className="relative flex min-w-0 cursor-pointer items-start gap-3 rounded-2xl border border-border p-4 @lg:gap-4 @lg:p-5 transition-colors hover:bg-secondary/60 has-checked:border-foreground/60 has-checked:bg-secondary/50 has-focus-visible:ring-2 has-focus-visible:ring-ring">
              <input type="checkbox" className="peer sr-only" checked={checked} onChange={() => {
                setScope(checked ? scope.filter(item => item !== workload) : [...scope, workload])
                setError("")
              }} />
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-secondary peer-checked:bg-primary peer-checked:text-primary-foreground">
                <Icon aria-hidden className="size-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-base font-medium">{ui(productName[workload])}</span>
                <span className="mt-1 block leading-relaxed text-muted-foreground">{ui(workload === "intune" ? "documentation.intuneSummary" : "documentation.entraSummary")}</span>
              </span>
              <span aria-hidden className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-md border border-foreground/50 peer-checked:bg-primary peer-checked:text-primary-foreground">
                {checked && <Check className="size-4" />}
              </span>
            </label>
          })}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-4 border-t pt-5">
        <p className="flex min-w-0 max-w-2xl flex-[1_1_18rem] items-start gap-2 leading-relaxed text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0" />{ui("documentation.readOnly")}
        </p>
        <Button data-documentation-focus className={action + " w-full @2xl:w-auto"} disabled={!scope.length} onClick={() => void run("load")}>{ui("documentation.load")}<ArrowRight /></Button>
      </div>
      {status}
    </Tile>
  </>

  const total = preview.sections.reduce((sum, section) => sum + section.items.length, 0)
  return <>
    {overlay}
    <div inert={!!busy} className="@container min-w-0 space-y-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-muted-foreground">{ui("documentation.collected", { date: new Date(preview.collectedAt).toLocaleString(uiLocale()) })}</span>
        <div className="flex flex-wrap gap-2">
          <Button className={action} variant="ghost" disabled={!!busy} onClick={() => {
            reset()
            setPreview(undefined)
            setSaved(undefined)
            setError("")
          }}>{ui("documentation.changeScope")}</Button>
          <Button data-documentation-focus className={action} variant="outline" disabled={!!busy} onClick={() => void run("load")}><RefreshCw />{ui("documentation.refreshLive")}</Button>
        </div>
      </div>
      <div className="grid min-w-0 items-start gap-4 @3xl:grid-cols-[minmax(0,1fr)_17rem] @5xl:grid-cols-[minmax(0,1fr)_20rem]">
        <Tile className="order-first gap-2 p-4 @3xl:sticky @3xl:top-4 @3xl:order-last @3xl:gap-4 @3xl:p-5">
          <h2 className="hidden items-center gap-2 text-lg font-medium @3xl:flex"><FileText className="size-5 shrink-0" />{ui("documentation.exportTitle")}</h2>
          <p className="tabular-nums">{ui("documentation.selection", { selected: selected.size, total })}</p>
          {!!filter.hidden && <p role="status" className="rounded-xl bg-amber-500/10 p-3 text-sm">
            {ui("documentation.outsideResults", { hidden: filter.hidden })}
          </p>}
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs @3xl:grid @3xl:gap-y-2 @3xl:border-y @3xl:py-3 @3xl:text-sm">
            {scope.map(workload => <div key={workload} className="flex items-start justify-between gap-1.5 text-muted-foreground">
              <span>{ui(productName[workload])}</span>
              <span className="shrink-0 tabular-nums">{preview.sections.reduce((sum, s) => sum + (s.workload === workload ? s.items.filter(item => selected.has(item.index)).length : 0), 0)}</span>
            </div>)}
          </div>
          <div className="mt-1 flex flex-wrap gap-2">
            {(["pdf", "docx"] as const).map(format =>
              <Button className={action + " flex-[1_1_12rem]"} key={format} data-document-export={format} variant={format === "pdf" ? "default" : "outline"}
                disabled={!!busy || filter.blocked} onClick={() => void run(format)}>
                {ui(format === "pdf" ? "documentation.createPdf" : "documentation.createWord")}
              </Button>)}
          </div>
          {status}
          {saved && <SavedDocument key={saved.job} handle={preview.handle} {...saved} />}
          <p className="text-xs leading-relaxed text-muted-foreground">{ui("documentation.redaction")}</p>
        </Tile>
        <ConfigurationPicker key={preview.handle} preview={preview} filter={filter} selected={selected} disabled={!!busy} onChange={next => {
          setSelected(next)
          setSaved(undefined)
          setError("")
        }} />
      </div>
    </div>
  </>
}
