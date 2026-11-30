"use client"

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
import { formatDate, type BackupSummary, type BackupTenant } from "./types"

type Drill = DrillRecord & { id: string; summary: DrillSummary }
type Listed = Pick<Drill, "id" | "status" | "startedAt" | "backupId" | "targetTenantId" | "sourceTenantId" | "restoreSeconds" | "verifySeconds" | "totalSeconds" | "error" | "summary">

interface Target { tenantId: string; appId: string; name: string }
interface Candidate { path: string; folder: string; label: string; name: string; blocker?: string }

type Step = "setup" | "items" | "run" | "result"
const STEPS: Array<{ id: Step; title: string; hint: string }> = [
  { id: "setup", title: "Backup and target", hint: "Choose the backup to recover from and where the copies go." },
  { id: "items", title: "Items", hint: `Pick up to ${MAX_DRILL_ITEMS} Intune items. Each is restored as an unassigned copy named "${DRILL_PREFIX} ...".` },
  { id: "run", title: "Timed restore", hint: "The app restores the copies, then reads each one back and compares it with the backup." },
  { id: "result", title: "Result and evidence", hint: "Measured times, the comparison and the PDF log for your recovery plan." },
]

const PREVIEW_CHUNK = 50

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const response = await fetch("/api/recovery-drill", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  const data = (await response.json().catch(() => ({}))) as { error?: string; upgrade?: Feature }
  if (!response.ok) throw new FeatureApiError(data.error ?? `Request failed (${response.status})`, response.status, data.upgrade)
  return data as T
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  const data = (await response.json().catch(() => ({}))) as { error?: string }
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`)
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
  const [deleting, setDeleting] = useState(false)
  const [notice, setNotice] = useState("")
  // Restore access is checked where the copies are written: this tenant, or the drill's other tenant.
  const access = useRestoreAccess(tenant.credentials, active && licensed && step === "items" && target === tenantId)

  const tenantLabel = (id: string) => id === tenantId.toLowerCase() ? `${tenant.name} (same tenant)` : copyTargets.find((entry) => entry.tenantId.toLowerCase() === id)?.name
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
      else if (result.saved) setNotice(`Saved ${result.fileName}.`)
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
      setNotice(left ? `${answer.drill.summary.deleted} copies deleted, ${left} kept. The drill record shows why.` : `${answer.drill.summary.deleted} drill copies deleted.`)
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
            <DialogTitle>Delete drill copies?</DialogTitle>
            <DialogDescription>These objects were created by this drill. Only these IDs are deleted, and only while their name still starts with "{DRILL_PREFIX}". Nothing else in the tenant is touched.</DialogDescription>
          </DialogHeader>
          <ul className="max-h-64 space-y-2 overflow-y-auto text-sm">
            {confirming && pendingCopies(confirming.items).map((item) => (
              <li key={item.path} className="rounded-xl bg-secondary/60 px-3 py-2">
                <span className="block truncate text-gray-900">{item.copyName ?? `${DRILL_PREFIX} ${item.name}`}</span>
                <span className="block truncate text-xs text-gray-500">{item.typeLabel} <span className="font-mono">{item.newId}</span></span>
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="outline" disabled={deleting} onClick={() => setConfirming(null)}>Cancel</Button>
            <Button className="bg-red-600 text-white hover:bg-red-700" disabled={deleting || !confirming || !pendingCopies(confirming.items).length} onClick={() => void deleteCopies()}>
              {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
              {(() => { const count = confirming ? pendingCopies(confirming.items).length : 0; return `Delete ${count} ${count === 1 ? "copy" : "copies"}` })()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
  )

  if (!licensed) {
    return (
      <div className="space-y-6">
        <LockedPreview feature="recoveryDrill" summary="Rehearse an Intune recovery and keep the evidence. A drill restores chosen items as unassigned copies, times the restore, checks every copy against the backup and writes a PDF log." points={[
          "Measured restore and check times for your recovery objectives.",
          `Copies are named "${DRILL_PREFIX} ..." and never assigned, so devices are not affected.`,
          "One confirmed action deletes exactly the copies the drill created.",
        ]} />
        {drill && <section aria-label="Drill result" className="rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]"><Result drill={drill} targetName={tenantLabel(drill.targetTenantId)} onPdf={() => void savePdf(drill.id)} onDelete={() => setConfirming(drill)} /></section>}
        {notice && <p role="status" className="text-sm text-gray-600">{notice}</p>}
        {drills && drills.length > 0 && <History drills={drills} onOpen={open} onPdf={savePdf} onDelete={(id) => void askDelete(id)} />}
        {confirmDialog}
      </div>
    )
  }

  const backup = usable.find((entry) => entry.id === backupId)
  const shown = (candidates ?? []).filter((item) => !filter || `${item.name} ${item.label}`.toLowerCase().includes(filter.toLowerCase()))
  const groups = [...new Set(shown.map((item) => item.label))].map((label) => ({ label, items: shown.filter((item) => item.label === label) }))
  const blockedCount = (candidates ?? []).filter((item) => item.blocker).length
  const targetName = target === tenantId ? `${tenant.name} (same tenant)` : copyTargets.find((entry) => entry.tenantId === target)?.name ?? target
  const selectedFolders = [...selected].map((path) => path.split("/")[1] ?? "")
  const issues = target === tenantId ? access.issuesFor(selectedFolders) : []
  const otherTarget = target === tenantId ? undefined : copyTargets.find((entry) => entry.tenantId === target)
  const index = STEPS.findIndex((entry) => entry.id === step)

  return (
    <div className="space-y-6">
      <section aria-label="Recovery drill" className="rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-medium text-gray-900">Recovery drill</h2>
            <p className="mt-1 max-w-2xl text-pretty text-sm text-gray-600">Rehearse a recovery from a backup. Copies are restored unassigned, timed and compared with the backup, and the result is kept as evidence.</p>
          </div>
          {step === "result" && !running && <Button variant="outline" onClick={() => { setDrill(null); setStep("setup") }}>New drill</Button>}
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
                      <h3 className={cn("text-balance text-base", current ? "font-medium text-gray-900" : done ? "text-gray-700" : "text-gray-400")}>{entry.title}</h3>
                      {done && !running && entry.id !== "run" && <button type="button" className="text-sm text-gray-500 underline-offset-2 hover:text-gray-900 hover:underline" onClick={() => setStep(entry.id)}>Change</button>}
                    </div>
                    {done && entry.id === "setup" && <p className="mt-1 text-sm text-gray-500">{backup ? formatDate(backup.timestamp) : backupId} into {targetName}</p>}
                    {done && entry.id === "items" && <p className="mt-1 text-sm text-gray-500">{selected.size} {selected.size === 1 ? "item" : "items"}</p>}
                    {current && <p className="mt-1 max-w-2xl text-pretty text-sm text-gray-600">{entry.hint}</p>}
                    {current && entry.id === "setup" && (
                      <div className="mt-4 grid max-w-2xl gap-4 sm:grid-cols-2">
                        <label className="text-sm font-medium text-gray-700">Backup
                          <select value={backupId} onChange={(event) => setBackupId(event.target.value)} className="mt-1.5 h-11 w-full rounded-xl border border-border bg-background px-3 text-sm font-normal">
                            {usable.length === 0 && <option value="">No usable backup yet</option>}
                            {usable.map((entry) => <option key={entry.id} value={entry.id}>{formatDate(entry.timestamp)} ({entry.totalPolicies} items{drillBackupState(entry.status) === "warnings" ? ", completed with warnings" : ""})</option>)}
                          </select>
                        </label>
                        <label className="text-sm font-medium text-gray-700">Restore into
                          <select value={target} onChange={(event) => setTarget(event.target.value)} className="mt-1.5 h-11 w-full rounded-xl border border-border bg-background px-3 text-sm font-normal">
                            <option value={tenantId}>{tenant.name} (same tenant)</option>
                            {otherTenants && copyTargets.map((entry) => <option key={entry.tenantId} value={entry.tenantId}>{entry.name}</option>)}
                          </select>
                        </label>
                        {backup && drillBackupState(backup.status) === "warnings" && <NoticeCard className="sm:col-span-2" tone="neutral" summary={BACKUP_WARNINGS_NOTE} />}
                        {!otherTenants && copyTargets.length > 0 && <UpgradeNote className="sm:col-span-2" feature="bulkActions" message="A drill into another tenant, such as a lab tenant, is included in TenuVault MSP. Pro drills run in the same tenant." tenantId={tenantId} />}
                        <div className="sm:col-span-2"><Button disabled={!backupId} onClick={() => { setStep("items"); void loadItems() }}>Choose items</Button></div>
                      </div>
                    )}
                    {current && entry.id === "items" && (
                      <div className="mt-4 space-y-3">
                        {runError && <p role="alert" className="flex items-start gap-2 rounded-xl bg-red-50 p-3 text-sm text-red-700"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />{runError}</p>}
                        {issues.length > 0 && <RestoreAccess credentials={tenant.credentials} issues={issues} checking={access.checking} error={access.error} onCheck={() => access.refresh(true)} />}
                        {otherTarget && <RestoreTargetAccess key={otherTarget.tenantId} credentials={otherTarget} name={otherTarget.name} folders={selectedFolders} />}
                        {candidates === null ? <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" />Reading the backup</p> : (
                          <>
                            {itemsError && <p role="alert" className="text-sm text-red-700">{itemsError}</p>}
                            <div className="flex flex-wrap items-center gap-3">
                              <div className="relative w-full max-w-sm">
                                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" aria-hidden="true" />
                                <input aria-label="Filter items" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter by name or type" className="h-10 w-full rounded-full border border-border bg-background pl-9 pr-4 text-sm" />
                              </div>
                              <span className="text-sm text-gray-500">{selected.size} of {MAX_DRILL_ITEMS} selected{blockedCount ? `, ${blockedCount} items cannot be drilled` : ""}</span>
                            </div>
                            <div className="max-h-[420px] overflow-y-auto rounded-2xl border border-border">
                              {groups.length === 0 && <p className="p-4 text-sm text-gray-500">No items match.</p>}
                              {groups.map((group) => (
                                <fieldset key={group.label} className="border-b border-border last:border-b-0">
                                  <legend className="sr-only">{group.label}</legend>
                                  <p className="bg-secondary/60 px-4 py-2 text-xs font-medium text-gray-600">{group.label}</p>
                                  {group.items.map((item) => (
                                    <label key={item.path} className={cn("flex items-start gap-3 px-4 py-2.5 text-sm", item.blocker ? "text-gray-400" : "cursor-pointer hover:bg-gray-50")}>
                                      <Checkbox checked={selected.has(item.path)} disabled={!!item.blocker || (!selected.has(item.path) && selected.size >= MAX_DRILL_ITEMS)} onCheckedChange={() => toggle(item.path)} className="mt-0.5" />
                                      <span className="min-w-0">
                                        <span className="block truncate text-gray-900">{item.name}</span>
                                        {item.blocker && <span className="block text-xs">{item.blocker}</span>}
                                      </span>
                                    </label>
                                  ))}
                                </fieldset>
                              ))}
                            </div>
                            <div className="flex flex-wrap items-center gap-3">
                              <Button disabled={!selected.size || running} onClick={() => void run()}><Play className="h-4 w-4" />Start timed drill</Button>
                              <span className="text-sm text-gray-500">Creates {selected.size || "the"} unassigned {selected.size === 1 ? "copy" : "copies"} in {targetName}.</span>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                    {current && entry.id === "run" && (
                      <div className="mt-4 max-w-2xl space-y-3">
                        <div className="flex items-center gap-3">
                          <Timer className="h-5 w-5 text-gray-500" aria-hidden="true" />
                          <span className="text-3xl font-medium tabular-nums text-gray-900" role="timer" aria-label="Elapsed time">{formatSeconds(elapsed)}</span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-100" role="progressbar" aria-label="Restore progress" aria-valuemin={0} aria-valuemax={progress?.total || 1} aria-valuenow={progress?.done ?? 0}>
                          <div className="h-full rounded-full bg-primary transition-[width] duration-500" style={{ width: `${progress?.total ? Math.round((progress.done / progress.total) * 100) : 4}%` }} />
                        </div>
                        <p className="text-sm text-gray-600" aria-live="polite">{progress && progress.done < progress.total ? `Restoring ${progress.done + 1} of ${progress.total}` : progress ? "Checking each copy against the backup" : "Starting the restore"}</p>
                      </div>
                    )}
                    {current && entry.id === "result" && drill && <Result drill={drill} targetName={tenantLabel(drill.targetTenantId)} onPdf={() => void savePdf(drill.id)} onDelete={() => setConfirming(drill)} />}
                  </div>
                </div>
              </li>
            )
          })}
        </ol>
        {notice && <p role="status" className="mt-4 text-sm text-gray-600">{notice}</p>}
      </section>

      {listError && <p role="alert" className="text-sm text-red-700">{listError}</p>}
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
  const count = `${drill.items.length} Intune ${drill.items.length === 1 ? "item" : "items"}`
  const point = drill.backupTakenAt ? `from the backup of ${formatDate(drill.backupTakenAt)}` : `from backup ${drill.backupId}`
  return `${count} ${point}, restored into ${targetName ?? drill.targetTenantId}`
}

function Result({ drill, targetName, onPdf, onDelete }: { drill: Drill; targetName?: string; onPdf: () => void; onDelete: () => void }) {
  const { summary } = drill
  const [openItem, setOpenItem] = useState<string | null>(null)
  const left = pendingCopies(drill.items).length
  return (
    <div className="mt-4 space-y-4">
      {drill.status === "failed" && <p role="alert" className="flex items-start gap-2 rounded-xl bg-red-50 p-3 text-sm text-red-700"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />The drill did not finish: {drill.error}</p>}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi label="Restore time" value={formatSeconds(drill.restoreSeconds)} caption={summary.itemsPerMinute ? `${summary.itemsPerMinute} copies per minute` : "no copies created"} />
        <Kpi label="Check time" value={formatSeconds(drill.verifySeconds)} caption="reading every copy back" />
        <Kpi label="Total" value={formatSeconds(drill.totalSeconds)} caption="measured in this drill" />
        <Kpi label="Backup age" value={formatAge(summary.backupAgeHours)} caption="the recovery point used" />
      </div>
      {drill.backupHadWarnings && <NoticeCard tone="neutral" summary={BACKUP_WARNINGS_NOTE} />}
      <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-700">
        <span className="inline-flex items-center gap-1.5"><CheckCircle className="h-4 w-4 text-green-700" />{summary.matched} of {summary.items} match the backup</span>
        {summary.differs > 0 && <span className="inline-flex items-center gap-1.5"><AlertTriangle className="h-4 w-4 text-amber-700" />{summary.differs} differ</span>}
        {summary.failed > 0 && <span className="inline-flex items-center gap-1.5"><XCircle className="h-4 w-4 text-red-600" />{summary.failed} not restored</span>}
      </p>
      <div className="overflow-hidden rounded-2xl border border-border">
        <table className="w-full text-left text-sm">
          <thead className="bg-secondary/60 text-xs text-gray-600"><tr><th className="px-4 py-2 font-medium">Item</th><th className="hidden px-4 py-2 font-medium md:table-cell">Copy ID</th><th className="px-4 py-2 font-medium">Restore</th><th className="px-4 py-2 font-medium">Check</th></tr></thead>
          <tbody>
            {drill.items.map((item) => <ItemRow key={item.path} item={item} open={openItem === item.path} onToggle={() => setOpenItem(openItem === item.path ? null : item.path)} />)}
          </tbody>
        </table>
      </div>
      <div className="rounded-2xl bg-amber-50 p-4 text-sm text-amber-900">
        <p className="font-medium">What this drill does not prove</p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-pretty">{DRILL_LIMITS.map((line) => <li key={line}>{line}</li>)}</ul>
      </div>
      <p className="border-t border-border pt-3 text-sm text-gray-700"><span className="mr-2 text-gray-500">Scope</span>{scopeText(drill, targetName)}</p>
      <div className="flex flex-wrap gap-3">
        <Button onClick={onPdf}><FileDown className="h-4 w-4" />Save PDF log</Button>
        <Button variant="outline" disabled={!left} onClick={onDelete}><Trash2 className="h-4 w-4" />{left ? `Delete drill copies (${left})` : "No drill copies left"}</Button>
      </div>
    </div>
  )
}

function ItemRow({ item, open, onToggle }: { item: DrillItem; open: boolean; onToggle: () => void }) {
  const detail = item.restoreError || item.verifyError || item.differences.length > 0
  return (
    <>
      <tr className="border-t border-border align-top">
        <td className="px-4 py-2.5">
          <button type="button" disabled={!detail} onClick={onToggle} className="flex items-start gap-1.5 text-left disabled:cursor-default" aria-expanded={detail ? open : undefined}>
            {detail ? (open ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-gray-500" /> : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-gray-500" />) : <span className="w-4 shrink-0" />}
            <span className="min-w-0"><span className="block text-gray-900">{item.name}</span><span className="block text-xs text-gray-500">{item.typeLabel}</span></span>
          </button>
        </td>
        <td className="hidden px-4 py-2.5 font-mono text-xs text-gray-500 md:table-cell">{item.newId ?? "None"}{item.deleteOutcome && <span className="mt-0.5 block font-sans">{DELETE_LABELS[item.deleteOutcome]}</span>}</td>
        <td className="px-4 py-2.5 text-gray-700">{RESTORE_LABELS[item.restoreOutcome]}</td>
        <td className="px-4 py-2.5"><span className={cn("inline-flex rounded-full px-2 py-0.5 text-xs font-medium", VERIFY_TONE[item.verifyOutcome])}>{VERIFY_LABELS[item.verifyOutcome]}</span></td>
      </tr>
      {open && detail && (
        <tr className="bg-secondary/60"><td colSpan={4} className="px-4 py-3 text-sm text-gray-700">
          {item.restoreError && <p>Restore: {item.restoreError}</p>}
          {item.verifyError && <p>Check: {item.verifyError}</p>}
          {item.differences.length > 0 && (
            <ul className="mt-1 space-y-1">
              {item.differences.map((difference, position) => <li key={position} className="break-words"><span className="font-medium">{difference.field}</span>: backup <code className="text-xs">{difference.backup}</code>, copy <code className="text-xs">{difference.copy}</code></li>)}
              {item.moreDifferences > 0 && <li className="text-gray-500">{item.moreDifferences} more differences not shown</li>}
            </ul>
          )}
        </td></tr>
      )}
    </>
  )
}

function History({ drills, onOpen, onPdf, onDelete }: { drills: Listed[]; onOpen: (id: string) => void; onPdf: (id: string) => void; onDelete: ((id: string) => void) | null }) {
  return (
    <section aria-label="Drill history" className="rounded-3xl bg-card p-6 shadow-[0_1px_2px_rgba(22,21,20,0.04)]">
      <h2 className="text-lg font-medium text-gray-900">Drill history</h2>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[640px] text-left text-sm">
          <thead className="text-xs text-gray-500"><tr><th className="py-2 pr-4 font-medium">Run</th><th className="py-2 pr-4 font-medium">Items</th><th className="py-2 pr-4 font-medium">Match</th><th className="py-2 pr-4 font-medium">Restore</th><th className="py-2 pr-4 font-medium">Total</th><th className="py-2 pr-4 font-medium">Copies left</th><th className="py-2 font-medium"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {drills.map((drill) => (
              <tr key={drill.id} className="border-t border-border">
                <td className="py-2.5 pr-4"><button type="button" className="text-left text-gray-900 hover:underline" onClick={() => onOpen(drill.id)}>{formatDate(drill.startedAt)}</button>{drill.status !== "completed" && <span className="ml-2 text-xs text-red-700">{drill.status === "running" ? "Running" : "Did not finish"}</span>}</td>
                <td className="py-2.5 pr-4 tabular-nums">{drill.summary.items}</td>
                <td className="py-2.5 pr-4 tabular-nums">{drill.summary.matched}</td>
                <td className="whitespace-nowrap py-2.5 pr-4 tabular-nums">{formatSeconds(drill.restoreSeconds)}</td>
                <td className="whitespace-nowrap py-2.5 pr-4 tabular-nums">{formatSeconds(drill.totalSeconds)}</td>
                <td className="py-2.5 pr-4 tabular-nums">{drill.summary.pendingCopies}</td>
                <td className="py-2.5 text-right">
                  <div className="inline-flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => onPdf(drill.id)}><FileDown className="h-4 w-4" />PDF</Button>
                    {onDelete && drill.summary.pendingCopies > 0 && drill.status !== "running" && <Button size="sm" variant="outline" onClick={() => onDelete(drill.id)}><Trash2 className="h-4 w-4" />Delete copies</Button>}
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
