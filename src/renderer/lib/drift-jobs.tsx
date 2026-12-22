import { uiKnown, uiText, useUiText } from "@desktop/lib/i18n"
import { useEffect, useSyncExternalStore } from "react"
import { useLocation } from "react-router-dom"
import { LoaderCircle } from "lucide-react"
import type { DriftJobSummary, SavedDriftResult } from "../../main/drift/jobs"
import { useSelectedTenant, useTenants } from "~/contexts/TenantContext"
import { createJobPoller } from "./job-store"
import { toast } from "./toast"

export type DriftJob = DriftJobSummary
export type { SavedDriftResult }

/**
 * Drift scans run in the main process. This store mirrors their progress and each tenant's
 * last saved result for every page, so a scan keeps going (and shows in the sidebar) while the
 * admin works elsewhere, the drift page shows the saved result at once when it opens again, and
 * a toast says when a scan is done.
 */
interface State {
  jobs: DriftJob[]
  /** Last saved result per tenant; null when the tenant has none, missing until loaded. */
  results: Record<string, SavedDriftResult | null>
  /** Per tenant, the completed scan whose saved result could not be read, until a result is read. */
  failures: Record<string, string>
}

let state: State = { jobs: [], results: {}, failures: {} }
const listeners = new Set<() => void>()
/** How a saved-result read ended: applied, failed (cached result kept), or superseded by a newer read. */
export type DriftResultLoad = "loaded" | "failed" | "superseded"
/** Called when a scan this window saw running ends; for a completed scan, how its result read ended. */
const finishListeners = new Set<(job: DriftJob, result: DriftResultLoad) => void>()
const loadingResults = new Set<string>()
// Newest result read per tenant. A read sent before a newer scan saved its result (for
// example a slow Retry) must not overwrite that newer result when its response lands.
const resultGenerations = new Map<string, number>()
let loaded = false
// Responses to polls sent before a local change are stale and must not undo it.
let revision = 0

function emit() {
  for (const listener of listeners) listener()
}

async function request<T>(body: object): Promise<T> {
  const response = await fetch("/api/drift-scan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  const value = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(value.error ?? uiText("driftJobs.driftScanRequestFailed"))
  return value
}

function apply(next: DriftJob[]) {
  revision++
  const previous = new Map(state.jobs.map((job) => [job.jobId, job]))
  state = { ...state, jobs: next }
  emit()
  for (const job of next) {
    if (job.status === "running" || previous.get(job.jobId)?.status !== "running") continue
    // Only jobs this window saw running announce their end, not ones finished before a reload.
    if (job.status === "completed") void loadDriftResult(job.tenantId, true).then((result) => {
      if (result === "failed") {
        state = { ...state, failures: { ...state.failures, [job.tenantId]: job.jobId } }
        emit()
      }
      finishListeners.forEach((listener) => listener(job, result))
    })
    else for (const listener of finishListeners) listener(job, "superseded")
  }
  schedule()
}

const poller = createJobPoller<string>({ intervalMs: 1000, poll: async () => { await refreshDriftJobs() } })

function schedule() {
  if (state.jobs.some((job) => job.status === "running")) poller.track("jobs", { immediate: false })
  else poller.untrack("jobs")
}

export async function refreshDriftJobs(): Promise<void> {
  const sent = revision
  try {
    const { jobs } = await request<{ jobs: DriftJob[] }>({ action: "jobs" })
    if (sent === revision) apply(jobs)
    else schedule()
  } catch {
    loaded = false
    schedule()
  }
}

/** Starts a scan of the tenant; without a pair, the two newest complete backups are compared. */
export async function startDriftScan(tenantId: string, pair?: { baseline: string; comparison: string }): Promise<DriftJob> {
  const { job } = await request<{ job: DriftJob }>({ action: "start", tenantId, ...pair })
  apply([job, ...state.jobs.filter((item) => item.jobId !== job.jobId)])
  return job
}

export async function cancelDriftScan(job: DriftJob): Promise<void> {
  await request({ action: "cancel", tenantId: job.tenantId, jobId: job.jobId })
  await refreshDriftJobs()
}

/**
 * Reads the tenant's saved result from the main process, once unless `force`. Reports whether
 * the read succeeded: a failed read keeps the cached result, so callers that uncover it (the
 * drift page after a scan) must not present it as the new one.
 */
export async function loadDriftResult(tenantId: string, force = false): Promise<DriftResultLoad> {
  const tenant = tenantId.toLowerCase()
  if (!force && (tenant in state.results || loadingResults.has(tenant))) return "loaded"
  const generation = (resultGenerations.get(tenant) ?? 0) + 1
  resultGenerations.set(tenant, generation)
  loadingResults.add(tenant)
  try {
    const { result } = await request<{ result: SavedDriftResult | null }>({ action: "result", tenantId: tenant })
    if (resultGenerations.get(tenant) !== generation) return "superseded"
    state = { ...state, results: { ...state.results, [tenant]: result } }
    if (result && state.failures[tenant]) {
      const failures = { ...state.failures }
      delete failures[tenant]
      state = { ...state, failures }
    }
    return "loaded"
  } catch {
    // A superseded read that rejects is not a failure of the current result: reporting it
    // as one would overwrite the newer scan's failure state (or recreate a cleared one).
    if (resultGenerations.get(tenant) !== generation) return "superseded"
    // Reported as no saved result; the page can still start a scan.
    if (!(tenant in state.results)) state = { ...state, results: { ...state.results, [tenant]: null } }
    return "failed"
  } finally {
    loadingResults.delete(tenant)
    emit()
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (!loaded) {
    loaded = true
    void refreshDriftJobs()
  }
  return () => void listeners.delete(listener)
}

export function useDriftJobs(): DriftJob[] {
  return useSyncExternalStore(subscribe, () => state.jobs)
}

/** The newest scan of one tenant, running or recently finished. */
export function useDriftJob(tenantId: string | undefined): DriftJob | undefined {
  const all = useDriftJobs()
  if (!tenantId) return undefined
  return all.filter((job) => job.tenantId === tenantId.toLowerCase()).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]
}

/** The tenant's saved result; `loaded` is false until the main process answered. */
export function useDriftResult(tenantId: string | undefined): { result: SavedDriftResult | null; loaded: boolean } {
  const results = useSyncExternalStore(subscribe, () => state.results)
  const tenant = tenantId?.toLowerCase()
  useEffect(() => {
    if (tenant) void loadDriftResult(tenant)
  }, [tenant])
  if (!tenant) return { result: null, loaded: true }
  return { result: results[tenant] ?? null, loaded: tenant in results }
}

/** The completed scan of this tenant whose saved result could not be read, if any is unresolved. */
export function useDriftResultFailure(tenantId: string | undefined): string | null {
  const failures = useSyncExternalStore(subscribe, () => state.failures)
  return tenantId ? failures[tenantId.toLowerCase()] ?? null : null
}

export function onDriftScanFinished(listener: (job: DriftJob, result: DriftResultLoad) => void): () => void {
  finishListeners.add(listener)
  return () => void finishListeners.delete(listener)
}

/** In the sidebar's Drift Detection entry while a scan runs. */
export function DriftScanIndicator() {
  const ui = useUiText()
  const running = useDriftJobs().filter((job) => job.status === "running")
  if (!running.length) return null
  return <LoaderCircle className="ml-auto h-4 w-4 shrink-0 motion-safe:animate-spin" aria-label={ui("driftJobs.countDriftScansRunning", { count: running.length })} />
}

/** Mounted once in the layout: announces finished drift scans on whichever page is open. */
export function DriftScanNotifier() {
  const ui = useUiText()
  const { pathname } = useLocation()
  const { selectedTenant } = useSelectedTenant()
  const tenants = useTenants()
  const selected = selectedTenant?.credentials?.tenantId.toLowerCase()
  useDriftJobs()
  useEffect(() => onDriftScanFinished((job) => {
    // The drift page of that tenant shows its own result, so a toast there would only repeat it.
    if (pathname.replace(/\/$/, "") === "/portal/drift" && selected === job.tenantId) return
    const name = tenants.find((tenant) => tenant.credentials?.tenantId.toLowerCase() === job.tenantId)?.name
    // The route selects the tenant the scan ran for, which may not be the one on screen.
    const route = `/portal/drift?tenant=${job.tenantId}`
    if (job.status === "completed") toast(name
      ? ui("driftJobs.driftScanOfNameIs", { count: job.summary?.total ?? 0, name })
      : ui("driftJobs.driftScanOfThisTenantIs", { count: job.summary?.total ?? 0 }), "success", { label: ui("common.viewResults"), href: route })
    else if (job.status === "failed") {
      const failed = name ? ui("driftJobs.driftScanOfNameFailed", { name }) : ui("driftJobs.driftScanOfThisTenant")
      toast(`${failed} ${uiKnown(job.error) ?? ""}`.trim(), "error", { label: ui("common.open"), href: route })
    }
  }), [pathname, selected, tenants])
  return null
}
