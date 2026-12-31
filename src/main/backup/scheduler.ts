import { say } from "../../shared/localize"
import { CommunityChoicePendingError } from "../../shared/plan-errors"
import type { Plan } from "../../shared/plans"
import type { BackupSchedule, ScheduleInput } from "../../shared/ipc"
import { blackoutEnd, effectiveSchedule, inBlackout, isCommunitySchedule, nextSlot, normalizeSchedule, previousSlot, sameRecurrence, validWeekday } from "../../shared/schedule-slots"
import { isGuid } from "../../shared/security"
import type { KeyValueStore, SecureStore } from "../storage/secure-store"
import type { BackupEngine, BackupJob, BackupRequest } from "./engine"

const KEY = "backup.schedules"
const TICK_MS = 60 * 1000
const RETRY_MS = 15 * 60 * 1000
const MAX_ATTEMPTS = 3

/** Retire nightly sharing records before any desktop or background schedule can run. */
export function retireSharedSchedules(store: Pick<SecureStore, "get" | "keys" | "setMany">): boolean {
  const prefix = "hostedSettings."
  try {
    const keys = store.keys().filter(key => key.startsWith(prefix))
    if (!keys.length) return true
    const raw = store.get(KEY)
    let schedules: Record<string, BackupSchedule> = {}
    try {
      const parsed = JSON.parse(raw ?? "null")
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) schedules = parsed
    } catch { /* As in read(), an unreadable schedule map contains no runnable schedules. */ }
    const installId = store.get("license.installId")
    let changed = false
    for (const [tenant, schedule] of Object.entries(schedules)) {
      if (!schedule?.enabled) continue
      const mode = store.get(prefix + "mode." + tenant)
      if ((mode !== "enabled" && mode !== "paused") || store.get(prefix + "alternate." + tenant) === "yes") continue
      try {
        const owner = JSON.parse(store.get(prefix + "ownership." + tenant) ?? "null")
        if (!store.get(prefix + "otherScheduleOwnerSince." + tenant)) {
          if (mode === "paused" && owner?.ownerInstallId === null) continue
          if (isGuid(installId) && owner?.ownerInstallId === installId.toLowerCase() &&
            (mode === "paused" || (owner.enabled === true && owner.linked === false))) continue
        }
      } catch { /* An unreadable record cannot confirm ownership. */ }
      schedule.enabled = false
      schedule.pausedAfterSyncRemoval = true
      changed = true
    }
    store.setMany(changed ? { [KEY]: JSON.stringify(schedules) } : {}, keys)
    return true
  } catch {
    console.warn("[backup-scheduler] Could not upgrade saved schedules. Automatic backups will wait until the upgrade succeeds.")
    return false
  }
}

export interface ScheduledRunResult {
  status: "Completed" | "Failed" | "Cancelled"
  message: string
  /** Failed only: Microsoft or the storage account could not be reached, so the attempt is not counted. */
  unreachable?: boolean
  /** Failed only: the Backup Reader could not be used. Retrying cannot fix it, so the slot is not retried. */
  credential?: boolean
}

/**
 * The outcome a finished backup job counts as for its scheduled slot. A backup that saved some
 * policies but could not read others stays on disk, yet it does not satisfy the slot: the slot
 * keeps its attempt and is retried instead of being recorded as a success.
 */
export function scheduledResult(job: BackupJob): ScheduledRunResult {
  const message = job.exception ?? job.progressMessage
  if (job.status === "Cancelled") return { status: "Cancelled", message }
  if (job.status === "Completed" && !job.failures) return { status: "Completed", message }
  if (job.credentialError) return { status: "Failed", message, credential: true }
  return job.unreachable ? { status: "Failed", message, unreachable: true } : { status: "Failed", message }
}

/**
 * The status a finished backup is notified with. Like the scheduled result, it follows the job's
 * status, its failures and its warnings, never its coverage: a type the sign-in may not read is
 * left out of a backup that still completed.
 */
export function notifiedStatus(job: Pick<BackupJob, "status" | "failures" | "progressMessage" | "results">): "Success" | "CompletedWithWarnings" | "Failed" {
  const warnings = job.results?.warnings ?? /completed with \d+ warnings?/i.test(job.progressMessage)
  return job.status === "Failed" ? "Failed" : job.failures || warnings ? "CompletedWithWarnings" : "Success"
}

/**
 * Starts an unattended (scheduled or tray) backup and waits for it to end. A run that joins a
 * backup already running for the tenant adopts its outcome, but a cancellation of that backup was
 * not a cancellation of this run, so the run then starts a backup of its own. `wait` sees every
 * job the run waits for.
 */
export async function runUnattended(engine: Pick<BackupEngine, "start" | "liveRuns">, request: BackupRequest, wait: (job: BackupJob) => Promise<unknown>, canRestart = () => true): Promise<BackupJob> {
  for (;;) {
    const running = engine.liveRuns(request.tenantId)
    const job = engine.start(request)
    await wait(job)
    if (job.status !== "Cancelled" || !running.includes(job.id) || !canRestart()) return job
  }
}

/**
 * Whether a scheduled result is notified and written to the audit log. A sleeping computer that
 * wakes briefly fails with the same connection error every 15 minutes, so such a failure is
 * reported only when the previous attempt of the same slot did not already fail (`afterFailure`).
 * Any Failed result counts as already failed: a counted failure, a license refusal or an earlier
 * connection failure, each of which was reported when it happened.
 */
export function reportsResult(afterFailure: boolean, result: ScheduledRunResult): boolean {
  return !(afterFailure && result.status === "Failed" && result.unreachable)
}

/**
 * Runs backups on a schedule while TenuVault is running (in the window or the tray).
 * No Azure resources are involved: backups run in the app as the signed-in admin.
 *
 * A schedule is due when its most recent slot (for example today 02:00) has passed and
 * the backup has not run since that slot. Slots missed while the app was closed are
 * caught up when it starts. Failed slots have up to three attempts, 15 minutes apart.
 * Backups run one at a time.
 *
 * A failure because Microsoft or the storage account could not be reached is retried 15 minutes
 * later without counting toward the three attempts: a sleeping Mac wakes for a few seconds at a
 * time for network upkeep, runs timers then, and its requests time out.
 */
export class BackupScheduler {
  private timer: NodeJS.Timeout | null = null
  private startupTimer: NodeJS.Timeout | null = null
  private running: Promise<void> | null = null
  private reconciliationFailed = false
  private readonly largeRuns = new Map<string, Promise<void>>()

  constructor(
    private readonly store: KeyValueStore,
    /**
     * `afterFailure`: the previous attempt of this slot ended as Failed, read from the stored schedule before this attempt.
     * `slot`: the slot this attempt runs for, as an ISO timestamp; every retry of the slot gets the same one.
     */
    private readonly run: (tenantId: string, afterFailure: boolean, slot: string) => Promise<ScheduledRunResult>,
    private readonly onChange: () => void = () => undefined,
    private readonly now: () => Date = () => new Date(),
    private readonly coverage?: (tenantId: string) => { plan: Plan | null; azure: boolean; endedAt?: number; pendingChoice?: boolean; needsSignInMethod?: boolean } | undefined,
    private readonly prepare: (() => Promise<void>) | undefined = undefined,
    private readonly onFallback: (tenantId: string) => void = () => undefined,
    private readonly onPaused: (tenantId: string, reason: "azure" | "choice" | "signInMethod") => void = () => undefined,
    /** Streaming tenants release the scheduler tick while their engine job yields between pages. */
    private readonly largeTenant: (tenantId: string) => boolean = () => false,
    private pendingUpgrade?: () => boolean,
  ) {}

  /** The saved schedules as stored, without reconciling plan fallbacks, so reading has no side effect. */
  stored(): BackupSchedule[] {
    return Object.values(this.read())
  }

  list(): BackupSchedule[] {
    return Object.values(this.reconcile()).map((schedule) => ({ ...schedule, nextRunAt: this.nextRun(schedule)?.toISOString() ?? null }))
  }

  set(input: ScheduleInput): BackupSchedule {
    if (!this.finishUpgrade()) throw new Error(say("Could not upgrade saved schedules. Check that you can save settings on this computer and try again."))
    const normalized = normalizeSchedule(input)
    const all = this.read()
    const id = normalized.tenantId.toLowerCase()
    const previous = all[id]
    const enablingAfterSyncRemoval = previous?.pausedAfterSyncRemoval && normalized.enabled
    if (previous) delete previous.pausedAfterSyncRemoval
    if (previous && !enablingAfterSyncRemoval && previous.enabled !== normalized.enabled && sameRecurrence(previous, normalized)) {
      this.write({ ...all, [id]: { ...previous, enabled: normalized.enabled } })
      return this.list().find(schedule => schedule.tenantId === id)!
    }
    const keepFallback = !isCommunitySchedule(normalized)
    all[id] = {
      ...previous,
      ...normalized,
      tenantId: id,
      fallbackWeekday: keepFallback ? previous?.fallbackWeekday : undefined,
      fallbackStartsAt: keepFallback ? previous?.fallbackStartsAt : undefined,
      // Changing a schedule does not trigger a catch-up run for slots before the change.
      since: this.now().toISOString(),
      attempts: 0,
      nextRunAt: null,
    }
    this.write(all)
    return this.list().find((s) => s.tenantId === id)!
  }

  remove(tenantId: string): void {
    const all = this.read()
    delete all[tenantId.toLowerCase()]
    this.write(all)
  }

  hasEnabled(): boolean {
    return Object.values(this.read()).some((s) => s.enabled)
  }

  /** The next scheduled backup across all tenants. */
  next(): { tenantId: string; at: Date; timeZone?: string } | null {
    if (this.pendingUpgrade) return null
    let best: { tenantId: string; at: Date; timeZone?: string } | null = null
    for (const schedule of Object.values(this.reconcile())) {
      const at = this.nextRun(schedule)
      if (at && (!best || at < best.at)) best = { tenantId: schedule.tenantId, at, timeZone: effectiveSchedule(schedule).timeZone }
    }
    return best
  }

  start(): void {
    if (this.timer) return
    // Give sign-in caches and the window a moment before catching up missed backups.
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null
      void this.tick()
    }, 30 * 1000)
    this.timer = setInterval(() => void this.tick(), TICK_MS)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.startupTimer) clearTimeout(this.startupTimer)
    this.timer = null
    this.startupTimer = null
  }

  /** Wait for streaming jobs, including recording their final schedule state. */
  async drain(): Promise<void> {
    await Promise.all(this.largeRuns.values())
  }

  private finishUpgrade(): boolean {
    if (!this.pendingUpgrade) return true
    if (!this.pendingUpgrade()) return false
    this.pendingUpgrade = undefined
    this.onChange()
    return true
  }

  /** Checks every due slot. Streaming jobs can outlive the tick. */
  tick(): Promise<void> {
    if (this.running) return this.running
    this.running = (async () => {
      if (!this.finishUpgrade()) return
      if (this.prepare) await this.prepare()
      const reconciled = this.reconcile()
      if (this.reconciliationFailed) return
      for (const tenantId of Object.keys(reconciled)) {
        const schedule = this.read()[tenantId]
        if (!schedule || this.largeRuns.has(tenantId)) continue
        const slot = this.dueSlot(schedule, this.now())
        if (!slot) continue
        const attempts = this.slotAttempts(schedule, slot) + 1
        const afterFailure = this.attempted(schedule, slot) && schedule.lastStatus === "Failed"
        // A cancellation belongs to its finished slot, and so does any result of an earlier slot: neither
        // describes the new unfinished attempt, including after a restart during it.
        const keepStatus = schedule.lastStatus !== "Cancelled" && this.attempted(schedule, slot)
        // Reserve the attempt before starting work, so quitting during a request cannot reset the budget.
        this.write({
          ...this.read(),
          [tenantId]: {
            ...schedule,
            lastAttemptAt: this.now().toISOString(),
            attemptSlot: slot.toISOString(),
            attempts,
            lastStatus: keepStatus ? schedule.lastStatus : undefined,
            lastMessage: keepStatus ? schedule.lastMessage : undefined,
          },
        })
        const finish = async () => {
        const result: ScheduledRunResult | null = await this.run(schedule.tenantId, afterFailure, slot.toISOString()).catch((error: unknown) => error instanceof CommunityChoicePendingError ? null : ({
          status: "Failed" as const,
          message: error instanceof Error ? error.message : String(error),
        }))
        const all = this.read()
        const current = all[schedule.tenantId]
        if (!result) {
          if (current && current.since === schedule.since) this.write({ ...all, [tenantId]: { ...current, lastAttemptAt: schedule.lastAttemptAt, attemptSlot: schedule.attemptSlot, attempts: schedule.attempts, lastStatus: schedule.lastStatus, lastMessage: schedule.lastMessage } })
          return
        }
        if (current) {
          const at = this.now().toISOString()
          all[schedule.tenantId] = {
            ...current,
            lastRunAt: result.status === "Completed" ? at : current.lastRunAt,
            lastAttemptAt: at,
            attemptSlot: current.since === schedule.since ? slot.toISOString() : current.attemptSlot,
            // Edits made during a backup start a new schedule with a fresh attempt budget.
            attempts: result.status === "Completed" || current.since !== schedule.since ? 0
              : result.status === "Cancelled" || (result.status === "Failed" && result.unreachable) ? attempts - 1
              // A Backup Reader that cannot be used fails every retry the same way; the next slot tries again.
              : result.status === "Failed" && result.credential ? MAX_ATTEMPTS : attempts,
            lastStatus: result.status,
            lastMessage: result.message,
          }
          this.write(all)
        }
        }
        if (this.largeTenant(tenantId)) {
          const pending = finish()
            .catch(error => console.warn("[backup-scheduler] Could not record a large run:", error))
            .finally(() => { this.largeRuns.delete(tenantId) })
          this.largeRuns.set(tenantId, pending)
        } else await finish()
      }
    })().finally(() => {
      this.running = null
    })
    return this.running
  }

  isDue(schedule: BackupSchedule): boolean {
    return this.dueSlot(schedule, this.now()) !== null
  }

  private dueSlot(schedule: BackupSchedule, now: Date): Date | null {
    if (!schedule.enabled || schedule.pausedReason) return null
    const recurrence = effectiveSchedule(schedule)
    if (inBlackout(recurrence, now)) return null
    const slot = previousSlot(recurrence, now)
    const ready = slot && this.readyAt(schedule, slot, now)
    return ready && ready <= now ? slot : null
  }

  nextRun(schedule: BackupSchedule): Date | null {
    if (this.pendingUpgrade || !schedule.enabled || schedule.pausedReason) return null
    const now = this.now()
    const recurrence = effectiveSchedule(schedule)
    const slot = previousSlot(recurrence, now)
    const pending = slot && this.readyAt(schedule, slot, now)
    const next = nextSlot(recurrence, now)
    const allowed = next && blackoutEnd(recurrence, next)
    return pending && (!allowed || pending < allowed) ? pending : allowed
  }

  private readyAt(schedule: BackupSchedule, slot: Date, now: Date): Date | null {
    if (!this.owed(schedule, slot) || this.slotAttempts(schedule, slot) >= MAX_ATTEMPTS) return null
    if (schedule.lastStatus === "Cancelled" && schedule.attemptSlot === slot.toISOString()) return null
    const retry = this.waitsForRetry(schedule, slot) ? Date.parse(schedule.lastAttemptAt!) + RETRY_MS : 0
    return blackoutEnd(effectiveSchedule(schedule), new Date(Math.max(now.getTime(), retry)))
  }

  /** Whether `slot` still needs a backup: it is after the last change to the schedule and the last successful run. */
  private owed(schedule: BackupSchedule, slot: Date): boolean {
    const lastRun = schedule.lastRunAt ? Date.parse(schedule.lastRunAt) : 0
    return (!schedule.fallbackStartsAt || slot.getTime() >= Date.parse(schedule.fallbackStartsAt)) && slot.getTime() > Date.parse(schedule.since) && slot.getTime() > lastRun
  }

  /** Whether the latest attempt, since the schedule was last changed, belongs to `slot`. */
  private attempted(schedule: BackupSchedule, slot: Date): boolean {
    const lastAttempt = schedule.lastAttemptAt ? Date.parse(schedule.lastAttemptAt) : 0
    return schedule.attemptSlot === slot.toISOString() && lastAttempt > Date.parse(schedule.since)
  }

  private slotAttempts(schedule: BackupSchedule, slot: Date): number {
    return this.attempted(schedule, slot) ? schedule.attempts : 0
  }

  /** A retry waits 15 minutes after a counted attempt, and after a failure that was not counted. */
  private waitsForRetry(schedule: BackupSchedule, slot: Date): boolean {
    return this.slotAttempts(schedule, slot) > 0 || (this.attempted(schedule, slot) && schedule.lastStatus === "Failed")
  }

  private firstFallbackSlot(schedule: BackupSchedule, endedAt?: number): Date {
    const now = this.now().getTime()
    const reference = new Date(Math.max(Math.min(endedAt ?? now, now), Date.parse(schedule.since)))
    return nextSlot({ frequency: "daily", time: schedule.time }, reference)!
  }

  private reconcile(): Record<string, BackupSchedule> {
    this.reconciliationFailed = false
    const all = this.read()
    let changed = false
    const notices: (() => void)[] = []
    let choiceNotified = Object.values(all).some((schedule) => schedule.choicePauseNotified)
    for (const schedule of Object.values(all)) {
      const coverage = this.coverage?.(schedule.tenantId)
      if (!coverage) continue
      const before = JSON.stringify(schedule)
      const pausedReason = coverage.needsSignInMethod ? "Paused: Start now was removed in 0.6. Choose a sign-in method"
        : coverage.plan === "community" && coverage.azure ? "Paused: Azure storage needs Pro"
        : coverage.plan === null && coverage.pendingChoice ? "Paused: choose a Community tenant or add a license" : undefined
      const fallback = coverage.plan === "community" && !isCommunitySchedule(schedule)
        ? schedule.fallbackWeekday ?? this.firstFallbackSlot(schedule, coverage.endedAt).getDay() : undefined
      schedule.pausedReason = pausedReason
      schedule.fallbackStartsAt = fallback === undefined ? undefined : schedule.fallbackStartsAt ?? this.firstFallbackSlot(schedule, coverage.endedAt).toISOString()
      schedule.fallbackWeekday = fallback
      const noticeFor = String(coverage.endedAt ?? schedule.fallbackStartsAt)
      if (schedule.enabled && fallback !== undefined && !pausedReason && schedule.fallbackNoticeFor !== noticeFor) {
        schedule.fallbackNoticeFor = noticeFor
        notices.push(() => this.onFallback(schedule.tenantId))
      }
      if (coverage.needsSignInMethod) {
        if (schedule.enabled && !schedule.signInMethodPauseNotified) {
          schedule.signInMethodPauseNotified = true
          notices.push(() => this.onPaused(schedule.tenantId, "signInMethod"))
        }
      } else schedule.signInMethodPauseNotified = undefined
      if (pausedReason && !coverage.needsSignInMethod && coverage.azure && coverage.plan === "community") {
        if (schedule.enabled && !schedule.azurePauseNotified) {
          schedule.azurePauseNotified = true
          notices.push(() => this.onPaused(schedule.tenantId, "azure"))
        }
      } else schedule.azurePauseNotified = undefined
      if (!coverage.needsSignInMethod && coverage.pendingChoice) {
        if (schedule.enabled && !schedule.choicePauseNotified) {
          schedule.choicePauseNotified = true
          if (!choiceNotified) notices.push(() => this.onPaused(schedule.tenantId, "choice"))
          choiceNotified = true
        }
      } else schedule.choicePauseNotified = undefined
      changed ||= before !== JSON.stringify(schedule)
    }
    // Persist before broadcasting or notifying: either callback may list schedules again.
    if (changed) {
      try { this.store.set(KEY, JSON.stringify(all)) }
      catch {
        this.reconciliationFailed = true
        console.warn("[backup-scheduler] Could not save reconciled schedules.")
        return all
      }
      this.onChange()
    }
    for (const notify of notices) notify()
    return all
  }

  private read(): Record<string, BackupSchedule> {
    try {
      const parsed: unknown = JSON.parse(this.store.get(KEY) ?? "{}")
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid schedule store")
      const schedules: Record<string, BackupSchedule> = {}
      for (const [id, value] of Object.entries(parsed)) {
        const schedule = parseSchedule(id, value)
        if (schedule) {
          // Records without a slot predate slot tracking; infer it once from their attempt timestamp.
          if (!schedule.attemptSlot && schedule.lastAttemptAt) schedule.attemptSlot = previousSlot(effectiveSchedule(schedule), new Date(schedule.lastAttemptAt))?.toISOString()
          schedules[id] = schedule
        }
        else console.warn(`[backup-scheduler] Skipping malformed schedule: ${id}`)
      }
      return schedules
    } catch {
      console.warn("[backup-scheduler] Could not read stored schedules.")
      return {}
    }
  }

  private write(all: Record<string, BackupSchedule>): void {
    this.store.set(KEY, JSON.stringify(all))
    this.onChange()
  }
}

const validDate = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value))

function parseSchedule(id: string, value: unknown): BackupSchedule | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const entry = value as Record<string, unknown>
  if (typeof entry.tenantId !== "string" || !entry.tenantId || entry.tenantId !== id || id !== id.toLowerCase()
    || !validDate(entry.since)
    || (entry.fallbackStartsAt !== undefined && !validDate(entry.fallbackStartsAt))
    || (entry.fallbackWeekday !== undefined && !validWeekday(entry.fallbackWeekday))
    || (entry.fallbackNoticeFor !== undefined && typeof entry.fallbackNoticeFor !== "string")
    || (entry.azurePauseNotified !== undefined && typeof entry.azurePauseNotified !== "boolean")
    || (entry.choicePauseNotified !== undefined && typeof entry.choicePauseNotified !== "boolean")
    || (entry.signInMethodPauseNotified !== undefined && typeof entry.signInMethodPauseNotified !== "boolean")
    || (entry.pausedAfterSyncRemoval !== undefined && typeof entry.pausedAfterSyncRemoval !== "boolean")
    || (entry.pausedReason !== undefined && typeof entry.pausedReason !== "string")
    || (entry.weekday !== undefined && !validWeekday(entry.weekday))
    || (entry.lastRunAt !== undefined && !validDate(entry.lastRunAt))
    || (entry.lastAttemptAt !== undefined && !validDate(entry.lastAttemptAt))
    || (entry.attemptSlot !== undefined && !validDate(entry.attemptSlot))
    || (entry.lastStatus !== undefined && entry.lastStatus !== "Completed" && entry.lastStatus !== "Failed" && entry.lastStatus !== "Cancelled")
    || (entry.lastMessage !== undefined && typeof entry.lastMessage !== "string")
    || (entry.attempts !== undefined && (typeof entry.attempts !== "number" || !Number.isInteger(entry.attempts) || entry.attempts < 0 || entry.attempts > MAX_ATTEMPTS))) return null

  let input: ScheduleInput
  try {
    input = normalizeSchedule(entry)
  } catch {
    return null
  }
  const schedule = { ...entry as unknown as BackupSchedule, ...input }
  // Older versions recorded failed attempts as lastRunAt. Preserve the failure without calling it a success.
  const legacyFailure = schedule.lastAttemptAt === undefined && schedule.lastStatus === "Failed"
  return {
    ...schedule,
    lastRunAt: legacyFailure ? undefined : schedule.lastRunAt,
    lastAttemptAt: schedule.lastAttemptAt ?? schedule.lastRunAt,
    attempts: schedule.attempts ?? (legacyFailure ? 1 : 0),
    nextRunAt: null,
  }
}
