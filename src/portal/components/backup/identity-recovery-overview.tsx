// i18n-ignore-file: lab builds only
"use client"

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react"
import { Loader2 } from "lucide-react"
import { canUse, GatedButton } from "@desktop/components/PlanGate"
import { cn } from "~/lib/utils"
import type { Plan } from "../../../shared/plans"
import { IDENTITY_RECOVERY_CAP, RECOVERY_FOLDERS, type IdentityRecovery, type RecoveryItem, type RecoveryList, type RecoveryStatus } from "../../../shared/intune/identity-recovery"
import type { BackupTenant } from "./types"
import { DirectoryRestore } from "./directory-restore"

type Row = RecoveryItem & { source: string }
const TABS: Array<{ list: RecoveryList; label: string }> = [{ list: "users", label: "Users" }, { list: "groups", label: "Groups" }, { list: "devices", label: "Devices" }]
const CHIPS: Record<RecoveryStatus, string> = { live: "Live", recycle: "In recycle bin", recreate: "Missing", mapped: "Mapped", match: "Missing", unverified: "Unverified" }
const PAGE = 100

/** One place for what can be brought back from the selected backup. Each action opens the existing guided review. */
export function IdentityRecoveryOverview({ tenant, backupIds, active = true, plan = "pro" }: { tenant: BackupTenant; backupIds: string[]; active?: boolean; plan?: Plan | null }) {
  const id = useId(), tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [data, setData] = useState<Record<RecoveryList, Row[]> | null>(null), [truncated, setTruncated] = useState(false), [error, setError] = useState("")
  const [tab, setTab] = useState<RecoveryList>("users"), [showAll, setShowAll] = useState(false), [shown, setShown] = useState(PAGE), [reviewing, setReviewing] = useState("")
  const sources = backupIds.join("\n")
  useEffect(() => {
    setData(null); setError(""); setTruncated(false); setReviewing(""); setShown(PAGE)
    if (!active) return
    const controller = new AbortController()
    void (async () => {
      try {
        const merged: Record<RecoveryList, Row[]> = { users: [], groups: [], devices: [] }
        let cut = false
        for (const source of sources.split("\n").filter(Boolean)) {
          const response = await fetch("/api/identity-recovery", { method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal, body: JSON.stringify({ ...tenant.credentials, storageAccountName: tenant.storageAccountName, backupId: source }) })
          const body = await response.json() as Partial<IdentityRecovery> & { error?: string }
          if (!response.ok) throw new Error(body.error ?? "What can be recovered could not be read.")
          for (const { list } of TABS) merged[list].push(...(body[list] ?? []).map(item => ({ ...item, source })))
          cut ||= body.truncated === true
        }
        setData(merged); setTruncated(cut)
      } catch (caught) {
        if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "What can be recovered could not be read.")
      }
    })()
    return () => controller.abort()
  }, [tenant.credentials.tenantId, tenant.credentials.appId, tenant.storageAccountName, sources, active])

  const gated = !canUse(plan, "directoryRestore")
  const needing = (list: RecoveryList) => data?.[list].filter(item => item.action).length ?? 0
  const rows = data ? data[tab].filter(item => showAll || item.status !== "live") : []
  const choose = (list: RecoveryList) => { setTab(list); setShown(PAGE); setReviewing("") }
  const onKey = (event: KeyboardEvent, index: number) => {
    const next = event.key === "ArrowRight" ? (index + 1) % TABS.length : event.key === "ArrowLeft" ? (index + TABS.length - 1) % TABS.length : event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : -1
    if (next < 0) return
    event.preventDefault(); choose(TABS[next]!.list); tabRefs.current[next]?.focus()
  }

  return <section aria-label="Identity recovery" data-no-select className="mt-4 text-[13px] text-foreground">
    <h3 className="text-base font-medium tracking-[-0.01em] text-balance">Identity recovery</h3>
    <p className="mt-1 max-w-prose text-pretty text-muted-foreground">What can be brought back from this backup. Each action opens the same guided review as the item below.</p>
    <div role="tablist" aria-label="Identity recovery" className="mt-4 flex gap-6 border-b border-border">
      {TABS.map(({ list, label }, index) => <button key={list} ref={element => { tabRefs.current[index] = element }} type="button" role="tab" id={`${id}-${list}`} aria-selected={tab === list} aria-controls={`${id}-panel`} tabIndex={tab === list ? 0 : -1}
        onClick={() => choose(list)} onKeyDown={event => onKey(event, index)}
        className={cn("-mb-px border-b px-0.5 pb-2 text-sm tracking-[-0.01em] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring", tab === list ? "border-foreground font-medium text-foreground" : "border-transparent font-normal text-muted-foreground hover:text-foreground")}>
        {label}{data && <span className="ml-1.5 font-normal text-muted-foreground">{needing(list)}</span>}
      </button>)}
    </div>
    <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} aria-busy={!data && !error} className="min-h-24">
      {!data && !error && <p className="flex items-center gap-2 py-6 text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden="true" /> Checking what can be recovered...</p>}
      {error && <p role="alert" className="py-6 text-red-800">{error}</p>}
      {data && <>
        {truncated && <p role="status" className="border-b border-border py-3 text-pretty text-muted-foreground">This backup has more items than the {IDENTITY_RECOVERY_CAP.toLocaleString()} listed for each type. Items beyond that are not shown here.</p>}
        <div className="flex items-center justify-end border-b border-border py-2">
          <label className="flex cursor-pointer items-center gap-2 text-muted-foreground"><input type="checkbox" checked={showAll} onChange={event => { setShowAll(event.target.checked); setShown(PAGE) }} />Show all</label>
        </div>
        {rows.length === 0 ? <p className="py-6 text-muted-foreground">Nothing to recover from this backup</p> : <ul className="divide-y divide-border border-b border-border">
          {rows.slice(0, shown).map(item => {
            const key = `${item.source}/${item.sourceId}`, open = reviewing === key
            return <li key={key} className="py-2.5">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span className="min-w-0 flex-[1_1_12rem] break-words font-medium tracking-[-0.01em]">{item.name}</span>
                <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
                  <span className="rounded-full border border-border px-2 py-0.5 text-xs text-foreground">{CHIPS[item.status]}</span>
                  {item.detail && <span className="break-all">{item.detail}</span>}
                </span>
                <span className="ml-auto min-w-36 whitespace-nowrap text-right">{item.action && (gated
                  ? <GatedButton feature="directoryRestore" plan={plan} size="sm" variant="ghost" className="h-7 px-2 text-[13px]">{item.action}</GatedButton>
                  : <button type="button" aria-expanded={open} aria-label={`${item.action} ${item.name}`} onClick={() => setReviewing(open ? "" : key)} className="rounded-sm text-[13px] font-medium underline underline-offset-2 hover:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{item.action}</button>)}</span>
              </div>
              {open && <div className="mt-2 [&>div]:px-0"><DirectoryRestore autoOpen tenant={tenant} backupId={item.source} path={`${item.source}/${RECOVERY_FOLDERS[tab]}/${item.sourceId}.json`} active={active} plan={plan} /></div>}
            </li>
          })}
        </ul>}
        {rows.length > shown && <button type="button" className="mt-2 rounded-sm text-[13px] text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => setShown(count => count + PAGE * 5)}>Show more ({rows.length - shown} left)</button>}
      </>}
    </div>
  </section>
}
