import { uiKnown, uiLocale, uiSource, useUiText } from "@desktop/lib/i18n"
import { useCallback, useEffect, useRef, useState } from "react"
import { ChevronDown, HardDriveDownload, Info, RefreshCw, UserRound } from "lucide-react"
import { Button } from "~/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu"
import type { AppAssignmentCheck } from "../../../shared/app-sources/types"
import { bridge } from "../../lib/bridge"

const labels = { included: uiSource("common.included"), excluded: uiSource("common.excluded"), "not-member": uiSource("appBackup.noReportedMembership"), unknown: uiSource("appBackup.needsReview") }

export function AssignmentCheckPanel({ tenant, appId, busy, onCapture }: { tenant: string; appId: string; busy: boolean; onCapture?: (appId: string) => Promise<boolean> }) {
  const ui = useUiText()
  const [check, setCheck] = useState<AppAssignmentCheck | null>(null)
  const [loading, setLoading] = useState(true), [error, setError] = useState(""), [refreshed, setRefreshed] = useState(false)
  const generation = useRef(0)
  const load = useCallback(async (selection?: string) => {
    const current = ++generation.current
    setLoading(true); setError("")
    try {
      const value = await (selection ? bridge.appSources.assignments(tenant, appId, selection) : bridge.appSources.assignments(tenant, appId))
      if (current === generation.current) {
        if (value.appId !== appId) throw new Error(ui("appBackup.theAssignmentResultDidNot"))
        setCheck(value)
      }
    } catch (error) {
      if (current === generation.current) {
        setCheck(null)
        setError(error instanceof Error ? uiKnown(error.message) : ui("appBackup.assignmentsCouldNotBeChecked"))
      }
    }
    finally { if (current === generation.current) setLoading(false) }
  }, [tenant, appId])
  useEffect(() => { void load(); return () => { generation.current++ } }, [load])
  const context = check?.userContext ?? null
  const selection = context?.selection ?? undefined
  const notes = check?.notes ?? []
  const steps = check?.steps ?? []
  const warnings = check?.warnings ?? []
  const assignments = check?.assignments ?? []
  async function start() {
    if (busy || loading) return
    if (check && (!Number.isFinite(Date.parse(check.checkedAt)) || Date.now() - Date.parse(check.checkedAt) > 60_000)) {
      setRefreshed(true); await load(selection); return
    }
    void onCapture?.(appId)
  }
  return <div className="mt-5 space-y-4">
    <section className="rounded-xl border bg-card p-4" aria-label={ui("appBackup.assignmentCheck")}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h4 className="font-semibold">{ui("appBackup.assignmentCheck")}</h4>
        <Button variant="outline" size="sm" disabled={loading || busy} onClick={() => { setRefreshed(false); void load(selection) }}><RefreshCw className="mr-2 size-4" aria-hidden="true"/>{ui("appBackup.recheckAssignments")}</Button>
      </div>
      {context && <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-secondary/50 px-3 py-2 text-sm">
        <span className="inline-flex items-center gap-2 text-muted-foreground"><UserRound className="size-4" aria-hidden="true"/>{ui("appBackup.assignmentsCheckedFor")}</span>
        {selection ? <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className="min-w-0 max-w-full gap-2" disabled={loading || busy} aria-label={ui("appBackup.assignmentsCheckedForContextLabel", { contextLabel: context.label })}>
              <span className="truncate">{context.label}</span><ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true"/>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-[min(20rem,var(--radix-dropdown-menu-content-available-height))] max-w-xs overflow-y-auto motion-reduce:animate-none">
            <DropdownMenuRadioGroup value={selection} onValueChange={value => { if (value !== selection) { setRefreshed(false); void load(value) } }}>
              {(context.candidates ?? []).map(candidate => <DropdownMenuRadioItem key={candidate.key} value={candidate.key} className="gap-2 rounded-md [overflow-wrap:anywhere]">
                <span className="min-w-0">{candidate.label}</span>{candidate.primary && <span className="ml-auto shrink-0 text-xs text-muted-foreground">{ui("appBackup.primaryUser")}</span>}
              </DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu> : <span className="min-w-0 break-all font-medium">{context.label}</span>}
      </div>}
      <div role="status" className="mt-3 space-y-2 text-sm">
        {loading ? <p>{ui("appBackup.checkingIntuneAssignments")}</p> : error ? <p>{ui("appBackup.errorYouCanReviewAssignments", { error })}</p> : check ? <>
          <p className="font-medium">{uiKnown(check.summary)}</p>
          {notes.map(note => <p key={note} className="flex items-start gap-2 text-muted-foreground"><Info className="mt-0.5 size-4 shrink-0" aria-hidden="true"/>{uiKnown(note)}</p>)}
          {refreshed && <p>{ui("appBackup.theCheckWasRefreshedReview")}</p>}
          {steps.length > 0 && <ul className="list-disc space-y-2 pl-5">{steps.map(step => <li key={step}>{uiKnown(step)}</li>)}</ul>}
          {warnings.map(warning => <p key={warning} className="text-muted-foreground">{uiKnown(warning)}</p>)}
          {assignments.length > 0 && <details className="pt-2"><summary className="cursor-pointer rounded font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">{ui("appBackup.viewCountAssignments", { count: assignments.length })}</summary>
            <ul className="mt-3 divide-y">{assignments.map(row => <li key={row.id} className="space-y-1 py-3 [overflow-wrap:anywhere]">
              <p className="font-medium">{uiKnown(row.intent)} · {row.targetNamed ? row.target : uiKnown(row.target)}</p><p>{ui(labels[row.match])}. {uiKnown(row.detail)}</p>
              {row.filter && <><p>{ui("appBackup.filterFilterNameMode", { filterName: row.filter.name, mode: uiKnown(row.filter.mode) })}</p>{row.filter.rule && <pre className="whitespace-pre-wrap rounded bg-secondary p-2 text-xs">{row.filter.rule}</pre>}</>}
            </li>)}</ul>
          </details>}
          <p className="pt-2 text-xs text-muted-foreground">{ui("appBackup.checkedCheckedAtIntuneConfirms", { checkedAt: new Date(check.checkedAt).toLocaleTimeString(uiLocale()) })}</p>
        </> : null}
      </div>
      <p className="mt-3 text-xs text-muted-foreground">{ui("appBackup.noAssignmentsAreChangedHere")}</p>
    </section>
    <Button disabled={busy || loading || !onCapture} onClick={() => void start()}><HardDriveDownload className="mr-2 size-4" aria-hidden="true"/>{busy ? ui("appBackup.backingUp") : ui("common.startBackup")}</Button>
  </div>
}
