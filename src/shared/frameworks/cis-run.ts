import { parsePackReference } from "./cis-certification"
import { kitLevelForPolicy } from "./cis-flow"
import type { Assessment, BaselinePolicy, Finding } from "./policies"
import type { KitLevel } from "./cis-kit"

export type CisRunPhase = "connecting" | "reading" | "comparing" | "saving" | "done" | "failed"

export interface CisRunAccumulation {
  findings: Finding[]
  since: number
}

export function emptyCisRunAccumulation(): CisRunAccumulation {
  return { findings: [], since: 0 }
}

/**
 * Appends one incremental slice from assess-status to the findings received so
 * far. Slices are disjoint when the caller passes nextSince back as since, but
 * a repeated poll must not duplicate a finding, so keys already seen are
 * dropped. The cursor always advances to nextSince.
 */
export function accumulateCisFindings(current: CisRunAccumulation, slice: Finding[], nextSince: number): CisRunAccumulation {
  const seen = new Set(current.findings.map(finding => finding.key))
  const added = slice.filter(finding => !seen.has(finding.key))
  return {
    findings: added.length ? [...current.findings, ...added] : current.findings,
    since: Math.max(current.since, nextSince),
  }
}

export interface CisRunTallies {
  Present: number
  Different: number
  Missing: number
  Review: number
}

export function cisRunTallies(findings: Finding[]): CisRunTallies {
  const tallies: CisRunTallies = { Present: 0, Different: 0, Missing: 0, Review: 0 }
  for (const finding of findings) tallies[finding.status] += 1
  return tallies
}

export type CisRunStepState = "done" | "current" | "waiting"

export interface CisRunStep {
  label: string
  state: CisRunStepState
}

const STEP_LABELS = ["Connect to tenant", "Read tenant policies", "Compare with the benchmark", "Save assessment"] as const

const CURRENT_STEP: Record<CisRunPhase, number> = {
  connecting: 0,
  reading: 1,
  comparing: 2,
  saving: 3,
  done: STEP_LABELS.length,
  failed: 0,
}

export interface CisRunPack {
  policies: BaselinePolicy[]
  reference: string
}

/**
 * Returns the captured pack when the completed job assessed that same pack,
 * and null when it did not. The completed assessment carries the reference
 * the job was started with, and the snapshot carries the number of pack
 * policies the job compared. Both must match the captured pack before its
 * assessment may be installed against the captured policies.
 */
export function resolveCisRunCompletion(captured: CisRunPack, completed: { reference: string; packPolicies: number }): CisRunPack | null {
  if (completed.reference !== captured.reference) return null
  if (completed.packPolicies !== captured.policies.length) return null
  return captured
}

export function cisRunReceivedLabel(count: number): string {
  return `${count} ${count === 1 ? "finding" : "findings"} received so far (partial results)`
}

/**
 * The phase a run screen shows. Main reports reading as soon as the job starts, but until the
 * tenant policy list arrives there is nothing to count, so the run still shows as connecting
 * instead of "0 of 0 policies read".
 */
export function cisRunDisplayPhase(run: { phase: CisRunPhase; total: number }): CisRunPhase {
  return run.phase === "reading" && run.total === 0 ? "connecting" : run.phase
}

const PHASE_HEADINGS: Record<CisRunPhase, string> = {
  connecting: "Connecting to the tenant",
  reading: "Reading tenant policies",
  comparing: "Comparing with the benchmark",
  saving: "Saving the assessment",
  done: "Assessment complete",
  failed: "Assessment failed",
}

/**
 * Overall progress of a run as a whole-percent for the single progress bar, or
 * null while the run is indeterminate (connecting, or already failed). Reading
 * tenant policies fills the first 45 percent, comparing pack policies the next
 * 45, and saving sits at 94 until the run is done, so the bar only moves forward
 * across a normal connecting, reading, comparing, saving, done sequence.
 */
export function cisRunProgress(run: { phase: CisRunPhase; total: number; read: number; packPolicies: number; comparedPolicies: number }): number | null {
  const fraction = (part: number, whole: number) => whole > 0 ? Math.min(Math.max(part, 0) / whole, 1) : 0
  switch (cisRunDisplayPhase(run)) {
    case "reading": return Math.round(2 + 43 * fraction(run.read, run.total))
    case "comparing": return Math.round(45 + 45 * fraction(run.comparedPolicies, run.packPolicies))
    case "saving": return 94
    case "done": return 100
    default: return null
  }
}

/** The run screen heading for a phase. A re-run over shown results says so. */
export function cisRunHeading(phase: CisRunPhase, rerun = false): string {
  const heading = PHASE_HEADINGS[phase]
  return rerun ? `Re-running assessment: ${heading.charAt(0).toLowerCase()}${heading.slice(1)}` : heading
}

/** Waits before each re-poll after a failed assess-status request: the job keeps running in the main process. */
export const CIS_STATUS_RETRY_DELAYS_MS = [1000, 2000, 4000] as const

/**
 * Reads one assess-status snapshot. A failed request is retried with backoff a few times
 * before the failure is reported, so one dropped poll does not end a run that is still
 * going. Errors that `retryable` rejects, such as a job that no longer exists, fail at
 * once, and `current` stops retrying once the caller no longer follows this run.
 */
export async function pollCisStatus<T>(read: () => Promise<T>, options: { retryable?: (error: unknown) => boolean; current?: () => boolean; wait?: (ms: number) => Promise<void> } = {}): Promise<T> {
  const wait = options.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read()
    } catch (error) {
      const delay = CIS_STATUS_RETRY_DELAYS_MS[attempt]
      if (delay === undefined || options.retryable?.(error) === false || options.current?.() === false) throw error
      await wait(delay)
    }
  }
}

/**
 * The saved assessment a CIS page shows as its current results when it opens: the newest
 * saved assessment, when it was run with the pack the workspace still holds. When a different
 * pack was loaded after it, the page opens on setup with that pack, and the saved assessment
 * stays available under Saved assessments.
 */
export function currentSavedAssessment(workspace: { policies: BaselinePolicy[]; reference: string; history: { assessment: Assessment; policies: BaselinePolicy[] }[] }): { assessment: Assessment; policies: BaselinePolicy[] } | null {
  const latest = workspace.history[0]
  if (!latest || latest.assessment.reference !== workspace.reference) return null
  return JSON.stringify(latest.policies) === JSON.stringify(workspace.policies) ? latest : null
}

/**
 * The saved assessment a link asks the CIS page to open on, such as a Governance CIS card: its run
 * id, and the benchmark, version and Level it was of, which only name it when it is gone.
 */
export interface CisOpenRequest {
  runId: string
  benchmark?: string
  signal?: string
  version?: string
  level?: KitLevel
}

/** The CIS page search parameters run, benchmark, version and level; null unless an exact run or the latest result was requested. */
export function cisOpenRequest(params: URLSearchParams): CisOpenRequest | null {
  const runId = params.get("run")?.trim()
  if (!runId && params.get("latest") !== "1") return null
  const signal = params.get("signal")
  const benchmark = params.get("benchmark")?.trim()
  const version = params.get("version")?.trim()
  const level = params.get("level")
  return { runId: runId ?? "", ...(signal ? { signal } : {}), ...(benchmark ? { benchmark } : {}), ...(version ? { version } : {}), ...(level === "1" || level === "2" ? { level: Number(level) as KitLevel } : {}) }
}

/** The search parameters of an open request, removed once the CIS page has read them. */
export const CIS_OPEN_PARAMS = ["run", "benchmark", "version", "level", "latest", "signal"] as const

export function cisRunSteps(phase: CisRunPhase): CisRunStep[] {
  const current = CURRENT_STEP[phase]
  return STEP_LABELS.map((label, index) => ({
    label,
    state: index < current ? "done" : index === current ? "current" : "waiting",
  }))
}

export function assessmentJobLink(job: { tenantId: string; frameworkId: string; reference: string; runId: string | null }): string {
  const params = new URLSearchParams({ tenant: job.tenantId })
  if (job.frameworkId === "cis-benchmarks") {
    const pack = parsePackReference(job.reference)
    if (job.runId) params.set("run", job.runId)
    else if (pack) {
      params.set("benchmark", pack.benchmark)
      params.set("version", pack.version)
      params.set("level", String(pack.level))
    }
  }
  return "/portal/frameworks/" + job.frameworkId + "?" + params.toString()
}

export function requestedAssessment(history: { assessment: Assessment; policies: BaselinePolicy[] }[], tenantId: string, request: CisOpenRequest) {
  const matches = history.filter(({ assessment, policies }) => {
    if (assessment.tenantId.toLowerCase() !== tenantId.toLowerCase()) return false
    if (request.runId) return assessment.runId === request.runId
    if (!request.benchmark && !request.signal) return true
    const pack = parsePackReference(assessment.reference)
    const matchesPack = (benchmark: unknown, version: unknown, level: number) => request.signal
      ? typeof benchmark === "string" && typeof version === "string" && readinessSignalKey(benchmark, version, level) === request.signal
      : benchmark === request.benchmark &&
      (!request.version || version === request.version) && (!request.level || request.level === level)
    return pack ? matchesPack(pack.benchmark, pack.version, pack.level)
      : policies.some(policy => matchesPack(policy.provenance?.benchmark, policy.provenance?.version, kitLevelForPolicy(policy)))
  })
  return matches.sort((a, b) => Date.parse(b.assessment.assessedAt) - Date.parse(a.assessment.assessedAt))[0]
}

function slug(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  return cleaned || "unknown"
}

/** Persisted health findings predate links with run IDs. */
export function readinessSignalKey(benchmark: string, version: string, level: number) {
  return `cis-readiness:${level}:${slug(benchmark)}:${slug(version)}`
}
