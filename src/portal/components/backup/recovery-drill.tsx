"use client"

import { useTenantAccess } from "@desktop/lib/tenant-access"
import { type UiKey, UiText, uiKnown, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { AlertTriangle, CheckCircle, ChevronDown, ChevronRight, FileDown, Loader2, Play, Search, Timer, Trash2, XCircle } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Checkbox } from "~/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { cn } from "~/lib/utils"
import { FeatureApiError } from "@desktop/lib/feature-api"
import { showFeaturePlanError } from "@desktop/lib/plan-dialog"
import { LockedPreview } from "@desktop/components/PlanGate"
import { UpgradeNote } from "@desktop/components/UpgradeNote"
import { RestoreAccess, RestoreTargetAccess, useRestoreAccess } from "@desktop/components/RestoreAccess"
import { NoticeCard } from "@desktop/components/NoticeCard"
import { saveFile } from "@desktop/components/oib/notices"
import { allows, type Feature, type Plan } from "../../../shared/plans"
import {
  BACKUP_WARNINGS_NOTE,
  DELETE_LABELS,
  DRILL_LIMITS,
  DRILL_PREFIX,
  MAX_DRILL_ITEMS,
  RESTORE_LABELS,
  VERIFY_LABELS,
  drillBackupState,
  drillBlocker,
  formatAge,
  formatSeconds,
  pendingCopies,
  type DrillItem,
  type DrillRecord,
  type DrillSummary,
  type DrillVerifyOutcome,
} from "../../../shared/intune/drill"
import { backupDate } from "~/lib/backup-job-display"
import { type BackupSummary, type BackupTenant } from "./types"

type Drill = DrillRecord & { id: string; summary: DrillSummary }
type Listed = Pick<Drill, "id" | "status" | "startedAt" | "backupId" | "targetTenantId" | "sourceTenantId" | "restoreSeconds" | "verifySeconds" | "totalSeconds" | "error" | "summary">

interface Target { tenantId: string; appId: string; name: string }
interface Candidate { path: string; folder: string; label: string; name: string; blocker?: string }

type Step = "setup" | "items" | "run" | "result"
const STEPS: Array<{ id: Step; title: UiKey; hint: UiKey }> = [
  { id: "setup", title: uiSource("recoveryDrill.backupAndTarget"), hint: uiSource("recoveryDrill.chooseTheBackupToRecover") },
  { id: "items", title: uiSource("common.items"), hint: uiSource("recoveryDrill.pickUpToMaxIntune") },
  { id: "run", title: uiSource("recoveryDrill.timedRestore"), hint: uiSource("recoveryDrill.theAppRestoresTheCopies") },
  { id: "result", title: uiSource("recoveryDrill.resultAndEvidence"), hint: uiSource("recoveryDrill.measuredTimesTheComparisonAnd") },
]

const PREVIEW_CHUNK = 50

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const response = await fetch("/api/recovery-drill", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  const data = (await response.json().catch(() => ({}))) as { error?: string; upgrade?: Feature }
  if (!response.ok) throw new FeatureApiError(data.error ?? uiText("common.requestFailedStatus", { status: response.status }), response.status, data.upgrade)
  return data as T
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  const data = (await response.json().catch(() => ({}))) as { error?: string }
  if (!response.ok) throw new Error(data.error ?? uiText("common.requestFailedStatus", { status: response.status }))
  return data as T
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

const VERIFY_TONE: Record<DrillVerifyOutcome, string> = {
  match: "bg-green-50 text-green-700",
  differs: "bg-amber-50 text-amber-800",
  missing: "bg-red-50 text-red-700",
  unreadable: "bg-gray-100 text-gray-700",
  notRestored: "bg-red-50 text-red-700",
}

export function RecoveryDrill({ tenant, backups, plan, active, copyTargets }: {
  tenant: BackupTenant
  backups: BackupSummary[]
  plan: Plan | null
  active: boolean
  /** Other connected tenants a drill may restore into (MSP). */
  copyTargets: Target[]
}) {
  const ui = useUiText()
  const tenantId = tenant.credentials.tenantId
  const licensed = plan !== null && allows(plan, "recoveryDrill")
  const otherTenants = plan !== null && allows(plan, "bulkActions")
  const [drills, setDrills] = useState<Listed[] | null>(null)
  const [listError, setListError] = useState("")
  const [step, setStep] = useState<Step>("setup")
  const usable = useMemo(() => backups.filter((backup) => drillBackupState(backup.status) !== "refused" && !backup.largeInventory), [backups])
  const [backupId, setBackupId] = useState<string>("")
  const [target, setTarget] = useState<string>(tenantId)
  const [candidates, setCandidates] = useState<Candidate[] | null>(null)
  const [itemsError, setItemsError] = useState("")
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState("")
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [elapsed, setElapsed] = useState(0)
  const [runError, setRunError] = useState("")
  const [drill, setDrill] = useState<Drill | null>(null)
  const [confirming, setConfirming] = useState<Drill | null>(null)
  const runDenied = useTenantAccess([tenantId, target]).reason("restore", ["intune"])
  const deleteDenied = useTenantAccess([tenantId, confirming?.targetTenantId ?? tenantId]).reason("restore", ["intune"])
  const [deleting, setDeleting] = useState(false)
  const [notice, setNotice] = useState("")
  // Restore access is checked where the copies are written: this tenant, or the drill's other tenant.
  const access = useRestoreAccess(tenant.credentials, active && licensed && step === "items" && target === tenantId)

  const tenantLabel = (id: string) => id === tenantId.toLowerCase() ? ui("recoveryDrill.tenantNameSameTenant", { tenantName: tenant.name }) : copyTargets.find((entry) => entry.tenantId.toLowerCase() === id)?.name
  const refresh = useCallback(async () => {
    try {
      const status = await call<{ drills: Listed[] }>({ tenantId, action: "get-status" })
      setDrills(status.drills)
      setListError("")
    } catch (error) {
      setListError(errorText(error))
    }
  }, [tenantId])
  useEffect(() => { if (active) void refresh() }, [active, refresh])
  useEffect(() => { if (!backupId && usable[0]) setBackupId(usable[0].id) }, [usable, backupId])

  // The items of the chosen backup that a drill can restore, with their names from the snapshots.
  const loads = useRef(0)
  const loadItems = async () => {
    const load = ++loads.current
    setCandidates(null)
    setItemsError("")
    setSelected(new Set())
    const credentials = { ...tenant.credentials, storageAccountName: tenant.storageAccountName, subscriptionId: "local", resourceGroupName: "local" }
    try {
      const contents = await post<{ content: { groups: Array<{ folder: string; label: string; policies: Array<{ path: string; displayName?: string }> }> } }>("/api/list-backup-contents", { ...credentials, backupId })
      const listed: Candidate[] = contents.content.groups.flatMap((group) => {
        const blocker = drillBlocker(group.folder) ?? undefined
        return group.policies.map((policy) => ({ path: policy.path, folder: group.folder, label: group.label, name: policy.displayName ?? policy.path.split("/")[2]?.replace(/\.json$/, "") ?? policy.path, blocker }))
      })
      const drillable = listed.filter((item) => !item.blocker)
      for (let start = 0; start < drillable.length; start += PREVIEW_CHUNK) {
        const preview = await post<{ items: Array<{ path: string; name: string; blocker?: string }> }>("/api/restore-preview", { ...credentials, backupId, paths: drillable.slice(start, start + PREVIEW_CHUNK).map((item) => item.path) })
        for (const entry of preview.items) {
          const item = drillable.find((candidate) => candidate.path === entry.path)
          if (item) Object.assign(item, { name: entry.name || item.name, blocker: entry.blocker })
        }
      }
      if (load === loads.current) setCandidates(listed)
    } catch (error) {
      if (load !== loads.current) return
      setItemsError(errorText(error))
      setCandidates([])
    }
  }

  const toggle = (path: string) => setSelected((current) => {
    const next = new Set(current)
    if (next.has(path)) next.delete(path)
    else if (next.size < MAX_DRILL_ITEMS) next.add(path)
    return next
  })

  const run = async () => {
    setRunning(true)
    setRunError("")
    setStep("run")
    setElapsed(0)
    const progressId = crypto.randomUUID()
    const started = Date.now()
    const timer = setInterval(() => setElapsed((Date.now() - started) / 1000), 200)
    const poll = setInterval(() => {
      void post<{ done: number; total: number }>("/api/restore-backup/progress", { progressId }).then((value) => setProgress({ done: value.done, total: value.total })).catch(() => undefined)
    }, 700)
    try {
      const answer = await call<{ drill: Drill }>({ tenantId, action: "run", backupId, paths: [...selected], progressId, ...(target !== tenantId ? { targetTenants: [{ tenantId: target }] } : {}) })
      setDrill(answer.drill)
      setStep("result")
    } catch (error) {
      if (!showFeaturePlanError(error)) setRunError(errorText(error))
      setStep("items")
    } finally {
      void refresh()
      clearInterval(timer)
      clearInterval(poll)
      setRunning(false)
      setProgress(null)
    }
  }

  const open = async (id: string) => {
    try {
      const answer = await call<{ drill: Drill }>({ tenantId, action: "get-drill", drillId: id })
      setDrill(answer.drill)
      setStep("result")
    } catch (error) {
      setNotice(errorText(error))
    }
  }

  const savePdf = async (id: string) => {
    setNotice("")
    try {
      const file = await call<{ fileName: string; data: string }>({ tenantId, action: "get-pdf", drillId: id })
      const result = await saveFile(file.data, file.fileName, "base64")
      if (result.error) setNotice(result.error)
      else if (result.saved) setNotice(ui("recoveryDrill.savedFileName", { fileName: result.fileName }))
    } catch (error) {
      setNotice(errorText(error))
    }
  }

  const askDelete = async (id: string) => {
    try {
      const answer = await call<{ drill: Drill }>({ tenantId, action: "get-drill", drillId: id })
      setConfirming(answer.drill)
    } catch (error) {
      setNotice(errorText(error))
    }
  }

  const deleteCopies = async () => {
    if (!confirming) return
    setDeleting(true)
    try {
      const answer = await call<{ drill: Drill }>({
        tenantId, action: "delete-copies", drillId: confirming.id, confirm: confirming.id,
        ...(confirming.targetTenantId !== tenantId.toLowerCase() ? { targetTenants: [{ tenantId: confirming.targetTenantId }] } : {}),
      })
      if (drill?.id === answer.drill.id) setDrill(answer.drill)
      const left = pendingCopies(answer.drill.items).length
      setNotice(left ? ui("recoveryDrill.deletedCopiesDeletedLeftKept", { deleted: answer.drill.summary.deleted, left }) : ui("recoveryDrill.deletedDrillCopiesDeleted", { deleted: answer.drill.summary.deleted }))
      setConfirming(null)
      void refresh()
    } catch (error) {
      if (!showFeaturePlanError(error)) setNotice(errorText(error))
      setConfirming(null)
    } finally {
      setDeleting(false)
    }
  }

  const confirmDialog = (
      <Dialog open={!!confirming} onOpenChange={(value) => { if (!value && !deleting) setConfirming(null) }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{ui("recoveryDrill.deleteDrillCopies")}</DialogTitle>
            <DialogDescription>{ui("recoveryDrill.theseObjectsWereCreatedBy", { prefix: DRILL_PREFIX })}</DialogDescription>
          </DialogHeader>
          <ul className="max-h-64 space-y-2 overflow-y-auto text-sm">
            {confirming && pendingCopies(confirming.items).map((item) => (
              <li key={item.path} className="rounded-xl bg-secondary/60 px-3 py-2">
                <span className="block truncate text-gray-900">{item.copyName ?? `${DRILL_PREFIX} ${item.name}`}</span>
                <span className="block truncate text-xs text-gray-500">{uiKnown(item.typeLabel)} <span className="font-mono">{item.newId}</span></span>
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="outline" disabled={deleting} onClick={() => setConfirming(null)}>{ui("common.cancel")}</Button>
            <Button className="bg-red-600 text-white hover:bg-red-700" title={deleteDenied} disabled={!!deleteDenied || deleting || !confirming || !pendingCopies(confirming.items).length} onClick={() => void deleteCopies()}>
              {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
              {ui("recoveryDrill.deleteCountCopies", { count: confirming ? pendingCopies(confirming.items).length : 0 })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
  )

  if (!licensed) {
    return (
      <div className="space-y-6">
        <LockedPreview feature="recoveryDrill" summary={ui("recoveryDrill.rehearseAnIntuneRecoveryAnd")} points={[
          ui("recoveryDrill.measuredRestoreAndCheckTimes"),
          ui("recoveryDrill.copiesAreNamedPrefixAnd", { prefix: DRILL_PREFIX }),
          ui("recoveryDrill.oneConfirmedActionDeletesExactly"),
        ]} />
        {drill && <section aria-label={ui("recoveryDrill.drillResult")} className="rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]"><Result drill={drill} targetName={tenantLabel(drill.targetTenantId)} onPdf={() => void savePdf(drill.id)} onDelete={() => setConfirming(drill)} /></section>}
        {notice && <p role="status" className="text-sm text-gray-600">{uiKnown(notice)}</p>}
        {drills && drills.length > 0 && <History drills={drills} onOpen={open} onPdf={savePdf} onDelete={(id) => void askDelete(id)} />}
        {confirmDialog}
      </div>
    )
  }

  const backup = usable.find((entry) => entry.id === backupId)
  const shown = (candidates ?? []).filter((item) => !filter || `${item.name} ${item.label} ${uiKnown(item.label)}`.toLowerCase().includes(filter.toLowerCase()))
  const groups = [...new Set(shown.map((item) => item.label))].map((label) => ({ label, items: shown.filter((item) => item.label === label) }))
  const blockedCount = (candidates ?? []).filter((item) => item.blocker).length
  const targetName = target === tenantId ? ui("recoveryDrill.tenantNameSameTenant", { tenantName: tenant.name }) : copyTargets.find((entry) => entry.tenantId === target)?.name ?? target
  const selectedFolders = [...selected].map((path) => path.split("/")[1] ?? "")
  const issues = target === tenantId ? access.issuesFor(selectedFolders) : []
  const otherTarget = target === tenantId ? undefined : copyTargets.find((entry) => entry.tenantId === target)
  const index = STEPS.findIndex((entry) => entry.id === step)

  return (
    <div className="space-y-6">
      <section aria-label={ui("common.recoveryDrill")} className="rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-medium text-gray-900">{ui("common.recoveryDrill")}</h2>
            <p className="mt-1 max-w-2xl text-pretty text-sm text-gray-600">{ui("recoveryDrill.rehearseARecoveryFromA")}</p>
          </div>
          {step === "result" && !running && <Button variant="outline" onClick={() => { setDrill(null); setStep("setup") }}>{ui("recoveryDrill.newDrill")}</Button>}
        </div>

        <ol className="mt-6 border-t border-dashed border-gray-200">
          {STEPS.map((entry, position) => {
            const current = entry.id === step
            const done = position < index
            return (
              <li key={entry.id} className="border-b border-dashed border-gray-200 py-4" aria-current={current ? "step" : undefined}>
                <div className="flex items-baseline gap-4">
                  <span className={cn("w-5 shrink-0 text-sm tabular-nums", current ? "font-medium text-gray-900" : "text-gray-400")}>{position + 1}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <h3 className={cn("text-balance text-base", current ? "font-medium text-gray-900" : done ? "text-gray-700" : "text-gray-400")}>{ui(entry.title)}</h3>
                      {done && !running && entry.id !== "run" && <button type="button" className="text-sm text-gray-500 underline-offset-2 hover:text-gray-900 hover:underline" onClick={() => setStep(entry.id)}>{ui("common.change")}</button>}
                    </div>
                    {done && entry.id === "setup" && <p className="mt-1 text-sm text-gray-500">{ui("recoveryDrill.backupIntoTarget", { backup: backup ? backupDate(backup.timestamp) : backupId, target: targetName })}</p>}
                    {done && entry.id === "items" && <p className="mt-1 text-sm text-gray-500">{ui("recoveryDrill.countItems", { count: selected.size })}</p>}
                    {current && <p className="mt-1 max-w-2xl text-pretty text-sm text-gray-600">{ui(entry.hint, { max: MAX_DRILL_ITEMS, prefix: DRILL_PREFIX })}</p>}
                    {current && entry.id === "setup" && (
                      <div className="mt-4 grid max-w-2xl gap-4 sm:grid-cols-2">
                        <label className="text-sm font-medium text-gray-700">{ui("common.backup")}
                          <select value={backupId} onChange={(event) => setBackupId(event.target.value)} className="mt-1.5 h-11 w-full rounded-xl border border-border bg-background px-3 text-sm font-normal">
                            {usable.length === 0 && <option value="">{ui("recoveryDrill.noUsableBackupYet")}</option>}
                            {usable.map((entry) => <option key={entry.id} value={entry.id}>{drillBackupState(entry.status) === "warnings" ? ui("recoveryDrill.dateWarningsItemsItems", { date: backupDate(entry.timestamp), items: entry.totalPolicies }) : ui("recoveryDrill.dateItemsItems", { date: backupDate(entry.timestamp), items: entry.totalPolicies })}</option>)}
                          </select>
                        </label>
                        <label className="text-sm font-medium text-gray-700">{ui("recoveryDrill.restoreInto")}
                          <select value={target} onChange={(event) => setTarget(event.target.value)} className="mt-1.5 h-11 w-full rounded-xl border border-border bg-background px-3 text-sm font-normal">
                            <option value={tenantId}>{ui("recoveryDrill.tenantNameSameTenant", { tenantName: tenant.name })}</option>
                            {otherTenants && copyTargets.map((entry) => <option key={entry.tenantId} value={entry.tenantId}>{entry.name}</option>)}
                          </select>
                        </label>
                        {backup && drillBackupState(backup.status) === "warnings" && <NoticeCard className="sm:col-span-2" tone="neutral" summary={uiKnown(BACKUP_WARNINGS_NOTE)} />}
                        {!otherTenants && copyTargets.length > 0 && <UpgradeNote className="sm:col-span-2" feature="bulkActions" message={ui("recoveryDrill.aDrillIntoAnotherTenant")} tenantId={tenantId} />}
                        <div className="sm:col-span-2"><Button disabled={!backupId} onClick={() => { setStep("items"); void loadItems() }}>{ui("recoveryDrill.chooseItems")}</Button></div>
                      </div>
                    )}
                    {current && entry.id === "items" && (
                      <div className="mt-4 space-y-3">
                        {runError && <p role="alert" className="flex items-start gap-2 rounded-xl bg-red-50 p-3 text-sm text-red-700"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />{uiKnown(runError)}</p>}
                        {issues.length > 0 && <RestoreAccess credentials={tenant.credentials} issues={issues} checking={access.checking} error={access.error} onCheck={() => access.refresh(true)} />}
                        {otherTarget && <RestoreTargetAccess key={otherTarget.tenantId} credentials={otherTarget} name={otherTarget.name} folders={selectedFolders} />}
                        {candidates === null ? <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" />{ui("common.readingTheBackup")}</p> : (
                          <>
                            {itemsError && <p role="alert" className="text-sm text-red-700">{uiKnown(itemsError)}</p>}
                            <div className="flex flex-wrap items-center gap-3">
                              <div className="relative w-full max-w-sm">
                                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" aria-hidden="true" />
                                <input aria-label={ui("recoveryDrill.filterItems")} value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={ui("recoveryDrill.filterByNameOrType")} className="h-10 w-full rounded-full border border-border bg-background pl-9 pr-4 text-sm" />
                              </div>
                              <span className="text-sm text-gray-500">{ui("recoveryDrill.selectedOfMaxSelected", { selected: selected.size, max: MAX_DRILL_ITEMS })}{blockedCount ? `, ${ui("recoveryDrill.blockedItemsCannotBeDrilled", { blocked: blockedCount })}` : ""}</span>
                            </div>
                            <div className="max-h-[420px] overflow-y-auto rounded-2xl border border-border">
                              {groups.length === 0 && <p className="p-4 text-sm text-gray-500">{ui("recoveryDrill.noItemsMatch")}</p>}
                              {groups.map((group) => (
                                <fieldset key={group.label} className="border-b border-border last:border-b-0">
                                  <legend className="sr-only">{uiKnown(group.label)}</legend>
                                  <p className="bg-secondary/60 px-4 py-2 text-xs font-medium text-gray-600">{uiKnown(group.label)}</p>
                                  {group.items.map((item) => (
                                    <label key={item.path} className={cn("flex items-start gap-3 px-4 py-2.5 text-sm", item.blocker ? "text-gray-400" : "cursor-pointer hover:bg-gray-50")}>
                                      <Checkbox checked={selected.has(item.path)} disabled={!!item.blocker || (!selected.has(item.path) && selected.size >= MAX_DRILL_ITEMS)} onCheckedChange={() => toggle(item.path)} className="mt-0.5" />
                                      <span className="min-w-0">
                                        <span className="block truncate text-gray-900">{item.name}</span>
                                        {item.blocker && <span className="block text-xs">{uiKnown(item.blocker)}</span>}
                                      </span>
                                    </label>
                                  ))}
                                </fieldset>
                              ))}
                            </div>
                            <div className="flex flex-wrap items-center gap-3">
                              <Button title={runDenied} disabled={!!runDenied || !selected.size || running} onClick={() => void run()}><Play className="h-4 w-4" />{ui("recoveryDrill.startTimedDrill")}</Button>
                              <span className="text-sm text-gray-500">{selected.size ? ui("recoveryDrill.createsCountUnassignedCopiesIn", { count: selected.size, target: targetName }) : ui("recoveryDrill.createsTheUnassignedCopiesIn", { target: targetName })}</span>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                    {current && entry.id === "run" && (
                      <div className="mt-4 max-w-2xl space-y-3">
                        <div className="flex items-center gap-3">
                          <Timer className="h-5 w-5 text-gray-500" aria-hidden="true" />
                          <span className="text-3xl font-medium tabular-nums text-gray-900" role="timer" aria-label={ui("recoveryDrill.elapsedTime")}>{formatSeconds(elapsed)}</span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-100" role="progressbar" aria-label={ui("recoveryDrill.restoreProgress")} aria-valuemin={0} aria-valuemax={progress?.total || 1} aria-valuenow={progress?.done ?? 0}>
                          <div className="h-full rounded-full bg-primary transition-[width] duration-500" style={{ width: `${progress?.total ? Math.round((progress.done / progress.total) * 100) : 4}%` }} />
                        </div>
                        <p className="text-sm text-gray-600" aria-live="polite">{progress && progress.done < progress.total ? ui("recoveryDrill.restoringDoneOfTotal", { done: progress.done + 1, total: progress.total }) : progress ? ui("recoveryDrill.checkingEachCopyAgainstThe") : ui("recoveryDrill.startingTheRestore")}</p>
                      </div>
                    )}
                    {current && entry.id === "result" && drill && <Result drill={drill} targetName={tenantLabel(drill.targetTenantId)} onPdf={() => void savePdf(drill.id)} onDelete={() => setConfirming(drill)} />}
                  </div>
                </div>
              </li>
            )
          })}
        </ol>
        {notice && <p role="status" className="mt-4 text-sm text-gray-600">{uiKnown(notice)}</p>}
      </section>

      {listError && <p role="alert" className="text-sm text-red-700">{uiKnown(listError)}</p>}
      {drills && drills.length > 0 && <History drills={drills} onOpen={open} onPdf={savePdf} onDelete={(id) => void askDelete(id)} />}

      {confirmDialog}
    </div>
  )
}

function Kpi({ label, value, caption }: { label: string; value: string; caption: string }) {
  return (
    <div className="rounded-2xl border border-border p-4">
      <p className="text-xs text-gray-500">{label}</p>
      <p className="mt-1 text-2xl font-medium tabular-nums text-gray-900">{value}</p>
      <p className="mt-0.5 text-xs text-gray-500">{caption}</p>
    </div>
  )
}

/** What a drill covered, in one line: the items, the recovery point and the tenant the copies went to. */
function scopeText(drill: Drill, targetName: string | undefined): string {
  const count = drill.items.length
  const target = targetName ?? drill.targetTenantId
  return drill.backupTakenAt
    ? uiText("recoveryDrill.countIntuneItemsFromThe", { count, date: backupDate(drill.backupTakenAt), target })
    : uiText("recoveryDrill.countIntuneItemsFromBackup", { count, backupId: drill.backupId, target })
}

function Result({ drill, targetName, onPdf, onDelete }: { drill: Drill; targetName?: string; onPdf: () => void; onDelete: () => void }) {
  const ui = useUiText()
  const { summary } = drill
  const [openItem, setOpenItem] = useState<string | null>(null)
  const left = pendingCopies(drill.items).length
  return (
    <div className="mt-4 space-y-4">
      {drill.status === "failed" && <p role="alert" className="flex items-start gap-2 rounded-xl bg-red-50 p-3 text-sm text-red-700"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />{ui("recoveryDrill.theDrillDidNotFinish", { error: uiKnown(drill.error) })}</p>}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi label={ui("recoveryDrill.restoreTime")} value={uiKnown(formatSeconds(drill.restoreSeconds))} caption={summary.itemsPerMinute ? ui("recoveryDrill.itemsPerMinuteCopiesPer", { itemsPerMinute: summary.itemsPerMinute }) : ui("recoveryDrill.noCopiesCreated")} />
        <Kpi label={ui("recoveryDrill.checkTime")} value={uiKnown(formatSeconds(drill.verifySeconds))} caption={ui("recoveryDrill.readingEveryCopyBack")} />
        <Kpi label={ui("recoveryDrill.total")} value={uiKnown(formatSeconds(drill.totalSeconds))} caption={ui("recoveryDrill.measuredInThisDrill")} />
        <Kpi label={ui("recoveryDrill.backupAge")} value={uiKnown(formatAge(summary.backupAgeHours))} caption={ui("recoveryDrill.theRecoveryPointUsed")} />
      </div>
      {drill.backupHadWarnings && <NoticeCard tone="neutral" summary={uiKnown(BACKUP_WARNINGS_NOTE)} />}
      <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-700">
        <span className="inline-flex items-center gap-1.5"><CheckCircle className="h-4 w-4 text-green-700" />{ui("recoveryDrill.matchedOfItemsMatchThe", { matched: summary.matched, items: summary.items })}</span>
        {summary.differs > 0 && <span className="inline-flex items-center gap-1.5"><AlertTriangle className="h-4 w-4 text-amber-700" />{ui("recoveryDrill.differsDiffer", { differs: summary.differs })}</span>}
        {summary.failed > 0 && <span className="inline-flex items-center gap-1.5"><XCircle className="h-4 w-4 text-red-600" />{ui("recoveryDrill.failedNotRestored", { failed: summary.failed })}</span>}
      </p>
      <div className="overflow-hidden rounded-2xl border border-border">
        <table className="w-full text-left text-sm">
          <thead className="bg-secondary/60 text-xs text-gray-600"><tr><th className="px-4 py-2 font-medium">{ui("recoveryDrill.item")}</th><th className="hidden px-4 py-2 font-medium md:table-cell">{ui("recoveryDrill.copyId")}</th><th className="px-4 py-2 font-medium">{ui("recoveryDrill.restoreColumn")}</th><th className="px-4 py-2 font-medium">{ui("recoveryDrill.checkColumn")}</th></tr></thead>
          <tbody>
            {drill.items.map((item) => <ItemRow key={item.path} item={item} open={openItem === item.path} onToggle={() => setOpenItem(openItem === item.path ? null : item.path)} />)}
          </tbody>
        </table>
      </div>
      <div className="rounded-2xl bg-amber-50 p-4 text-sm text-amber-900">
        <p className="font-medium">{ui("recoveryDrill.whatThisDrillDoesNot")}</p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-pretty">{DRILL_LIMITS.map((line) => <li key={line}>{uiKnown(line)}</li>)}</ul>
      </div>
      <p className="border-t border-border pt-3 text-sm text-gray-700"><span className="mr-2 text-gray-500">{ui("recoveryDrill.scope")}</span>{scopeText(drill, targetName)}</p>
      <div className="flex flex-wrap gap-3">
        <Button onClick={onPdf}><FileDown className="h-4 w-4" />{ui("recoveryDrill.savePdfLog")}</Button>
        <Button variant="outline" disabled={!left} onClick={onDelete}><Trash2 className="h-4 w-4" />{left ? ui("recoveryDrill.deleteDrillCopiesLeft", { left }) : ui("recoveryDrill.noDrillCopiesLeft")}</Button>
      </div>
    </div>
  )
}

function ItemRow({ item, open, onToggle }: { item: DrillItem; open: boolean; onToggle: () => void }) {
  const ui = useUiText()
  const detail = item.restoreError || item.verifyError || item.differences.length > 0
  return (
    <>
      <tr className="border-t border-border align-top">
        <td className="px-4 py-2.5">
          <button type="button" disabled={!detail} onClick={onToggle} className="flex items-start gap-1.5 text-left disabled:cursor-default" aria-expanded={detail ? open : undefined}>
            {detail ? (open ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-gray-500" /> : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-gray-500" />) : <span className="w-4 shrink-0" />}
            <span className="min-w-0"><span className="block text-gray-900">{item.name}</span><span className="block text-xs text-gray-500">{uiKnown(item.typeLabel)}</span></span>
          </button>
        </td>
        <td className="hidden px-4 py-2.5 font-mono text-xs text-gray-500 md:table-cell">{item.newId ?? ui("common.none")}{item.deleteOutcome && <span className="mt-0.5 block font-sans">{uiKnown(DELETE_LABELS[item.deleteOutcome])}</span>}</td>
        <td className="px-4 py-2.5 text-gray-700">{uiKnown(RESTORE_LABELS[item.restoreOutcome])}</td>
        <td className="px-4 py-2.5"><span className={cn("inline-flex rounded-full px-2 py-0.5 text-xs font-medium", VERIFY_TONE[item.verifyOutcome])}>{uiKnown(VERIFY_LABELS[item.verifyOutcome])}</span></td>
      </tr>
      {open && detail && (
        <tr className="bg-secondary/60"><td colSpan={4} className="px-4 py-3 text-sm text-gray-700">
          {item.restoreError && <p>{ui("recoveryDrill.restoreRestoreError", { restoreError: uiKnown(item.restoreError) })}</p>}
          {item.verifyError && <p>{ui("recoveryDrill.checkVerifyError", { verifyError: uiKnown(item.verifyError) })}</p>}
          {item.differences.length > 0 && (
            <ul className="mt-1 space-y-1">
              {item.differences.map((difference, position) => <li key={position} className="break-words"><UiText id="recoveryDrill.fieldBackupBackupCopyCopy" values={{ field: difference.field, backup: difference.backup, copy: difference.copy }} components={{ span: <span className="font-medium" />, code: <code className="text-xs" />, code1: <code className="text-xs" /> }} /></li>)}
              {item.moreDifferences > 0 && <li className="text-gray-500">{ui("recoveryDrill.moreDifferencesMoreDifferencesNot", { moreDifferences: item.moreDifferences })}</li>}
            </ul>
          )}
        </td></tr>
      )}
    </>
  )
}

function History({ drills, onOpen, onPdf, onDelete }: { drills: Listed[]; onOpen: (id: string) => void; onPdf: (id: string) => void; onDelete: ((id: string) => void) | null }) {
  const ui = useUiText()
  return (
    <section aria-label={ui("recoveryDrill.drillHistory")} className="rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      <h2 className="text-lg font-medium text-gray-900">{ui("recoveryDrill.drillHistory")}</h2>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[640px] text-left text-sm">
          <thead className="text-xs text-gray-500"><tr><th className="py-2 pr-4 font-medium">{ui("recoveryDrill.run")}</th><th className="py-2 pr-4 font-medium">{ui("common.items")}</th><th className="py-2 pr-4 font-medium">{ui("recoveryDrill.match")}</th><th className="py-2 pr-4 font-medium">{ui("recoveryDrill.restoreColumn")}</th><th className="py-2 pr-4 font-medium">{ui("recoveryDrill.total")}</th><th className="py-2 pr-4 font-medium">{ui("recoveryDrill.copiesLeft")}</th><th className="py-2 font-medium"><span className="sr-only">{ui("common.actions")}</span></th></tr></thead>
          <tbody>
            {drills.map((drill) => (
              <tr key={drill.id} className="border-t border-border">
                <td className="py-2.5 pr-4"><button type="button" className="text-left text-gray-900 hover:underline" onClick={() => onOpen(drill.id)}>{backupDate(drill.startedAt)}</button>{drill.status !== "completed" && <span className="ml-2 text-xs text-red-700">{drill.status === "running" ? ui("common.running") : ui("recoveryDrill.didNotFinish")}</span>}</td>
                <td className="py-2.5 pr-4 tabular-nums">{drill.summary.items}</td>
                <td className="py-2.5 pr-4 tabular-nums">{drill.summary.matched}</td>
                <td className="whitespace-nowrap py-2.5 pr-4 tabular-nums">{uiKnown(formatSeconds(drill.restoreSeconds))}</td>
                <td className="whitespace-nowrap py-2.5 pr-4 tabular-nums">{uiKnown(formatSeconds(drill.totalSeconds))}</td>
                <td className="py-2.5 pr-4 tabular-nums">{drill.summary.pendingCopies}</td>
                <td className="py-2.5 text-right">
                  <div className="inline-flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => onPdf(drill.id)}><FileDown className="h-4 w-4" />{ui("common.pdf")}</Button>
                    {onDelete && drill.summary.pendingCopies > 0 && drill.status !== "running" && <Button size="sm" variant="outline" onClick={() => onDelete(drill.id)}><Trash2 className="h-4 w-4" />{ui("recoveryDrill.deleteCopies")}</Button>}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}
