import { DEFAULT_SELECTION, MODULES, type ServiceSelection } from "../../shared/services/modules"
import type { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import type { ScheduledRunResult } from "../backup/scheduler"
import { effectiveRetentionDays, type Plan } from "../../shared/plans"
import { inBlackout, normalizeSchedule, previousSlot, sameRecurrence } from "../../shared/schedule-slots"
import { isGuid } from "../../shared/security"
import { includedTypes, normalizeScope, type BackupScope } from "../../shared/intune/scope"
import type { ScheduleInput } from "../../shared/ipc"

export interface SharedPolicy {
  selection?: ServiceSelection
  schedule: ScheduleInput
  scope: BackupScope
  retentionDays: number
  // Only service-enrolled destination IDs may be referenced by an operator.
  secondaryId: string | null
}

export interface PendingCommit { account: string; folder: string; job: string }

const MAX_ATTEMPTS = 3

type Operation = "read" | "edit" | "claim"
export interface PolicyAuthority {
  // Bound by the host to the authenticated caller, never supplied by an IPC request.
  authorize(tenant: string, operation: Operation): string
  plan(tenant: string): Plan | null
  enrolled(tenant: string, destination: string): boolean
}

function canonical(id: string) {
  if (!isGuid(id)) throw new Error("Invalid tenant")
  return id.toLowerCase()
}

export class SharedPolicies {
  constructor(private db: DatabaseSync, private authority: PolicyAuthority, private clock = () => Date.now()) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS policy_history (
        tenant TEXT NOT NULL, revision INTEGER NOT NULL, actor TEXT NOT NULL,
        since INTEGER NOT NULL, saved TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, policy TEXT NOT NULL,
        PRIMARY KEY (tenant, revision)
      );
      CREATE TABLE IF NOT EXISTS schedule_claims (
        tenant TEXT NOT NULL, slot TEXT NOT NULL, revision INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, token TEXT, next_try INTEGER, PRIMARY KEY (tenant, slot)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS active_claim ON schedule_claims(tenant) WHERE token IS NOT NULL;
    `)
    if (!db.prepare("PRAGMA table_info(schedule_claims)").all().some(column => column.name === "pending_commit")) {
      db.exec("ALTER TABLE schedule_claims ADD COLUMN pending_commit TEXT")
    }
  }

  validate(tenant: string, input: SharedPolicy, editing: boolean): SharedPolicy {
    const schedule = normalizeSchedule(input.schedule)
    const scope = normalizeScope(input.scope)
    const selection = input.selection ?? DEFAULT_SELECTION
    if (!Array.isArray(selection.services) || !selection.services.length || selection.services.some(id => !MODULES.some(m => m.id === id))) throw new Error("Invalid workload")
    for (const [id, areas] of Object.entries(selection.areas ?? {})) {
      const module = MODULES.find(m => m.id === id)
      if (!module || !Array.isArray(areas) || areas.some(area => !module.areas.some(a => a.id === area && a.optIn))) throw new Error("Invalid workload area")
    }
    const { retentionDays, secondaryId } = input
    if (canonical(schedule.tenantId) !== tenant || !schedule.timeZone) throw new Error("Check tenant and time zone")
    if (!Array.isArray(input.scope?.excluded) || (editing && scope.excluded.length !== input.scope.excluded.length) || !includedTypes(scope, selection).length) throw new Error("Invalid backup scope")
    if (!Number.isInteger(retentionDays) || retentionDays < 0 || retentionDays > 3650) throw new Error("Invalid retention")
    if (secondaryId !== null && (!isGuid(secondaryId) || (editing && !this.authority.enrolled(tenant, secondaryId)))) throw new Error("Destination unavailable")
    const normalized = { services: [...selection.services], areas: Object.fromEntries(MODULES.map(module =>
      [module.id, [...selection.areas?.[module.id] ?? []]])) }
    return { ...(input.selection ? { selection: normalized } : {}), schedule: { ...schedule, tenantId: tenant }, scope, retentionDays, secondaryId }
  }

  read(id: string) {
    const tenant = canonical(id)
    this.authority.authorize(tenant, "read")
    return this.latest(tenant)
  }

  private latest(tenant: string) {
    const row = this.db.prepare("SELECT * FROM policy_history WHERE tenant=? ORDER BY revision DESC LIMIT 1").get(tenant)
    if (!row) return null
    let unreadable = false
    let policy: SharedPolicy
    try {
      const stored: SharedPolicy = JSON.parse(String(row.policy))
      if (stored.selection) {
        stored.selection = {
          services: stored.selection.services.filter(id => MODULES.some(module => module.id === id)),
          areas: Object.fromEntries(MODULES.map(module => [module.id,
            (stored.selection?.areas?.[module.id] ?? []).filter(id => module.areas.some(area => area.optIn && area.id === id))])),
        }
      }
      policy = this.validate(tenant, stored, false)
    } catch {
      unreadable = true
      // Preserve the revision for repair. Never broaden a now-empty scope on a live schedule.
      policy = { schedule: { tenantId: tenant, enabled: false, frequency: "daily", time: "02:00", timeZone: "UTC" },
        scope: { excluded: [] }, secondaryId: null, retentionDays: 0 }
    }
    let secondaryUnavailable = false
    if (policy.secondaryId) {
      try { secondaryUnavailable = !this.authority.enrolled(tenant, policy.secondaryId) }
      catch { secondaryUnavailable = true }
    }
    return { revision: Number(row.revision), since: Number(row.since), actor: String(row.actor), policy, secondaryUnavailable, unreadable }
  }

  save(id: string, expected: number, input: SharedPolicy) {
    const tenant = canonical(id)
    const actor = this.authority.authorize(tenant, "edit")
    if (!actor || !Number.isSafeInteger(expected) || expected < 0) throw new Error("Invalid policy edit")
    const policy = this.validate(tenant, input, true)
    const previous = this.latest(tenant)
    const since = previous && previous.policy.schedule.enabled === policy.schedule.enabled
      && sameRecurrence(previous.policy.schedule, policy.schedule) ? previous.since : this.clock()
    // The revision check and audit record are a single atomic statement across processes.
    const result = this.db.prepare(`INSERT INTO policy_history (tenant,revision,actor,policy,since)
      SELECT ?,?,?,?,? WHERE (SELECT COALESCE(MAX(revision),0) FROM policy_history WHERE tenant=?)=?`)
      .run(tenant, expected + 1, actor, JSON.stringify(policy), since, tenant, expected)
    if (!result.changes) throw new Error("Policy changed. Reload before saving.")
    return expected + 1
  }

  pauseForStorageChange(id: string) {
    const current = this.read(id)
    if (!current?.policy.schedule.enabled) return
    this.save(id, current.revision, { ...current.policy, secondaryId: current.secondaryUnavailable ? null : current.policy.secondaryId,
      schedule: { ...current.policy.schedule, enabled: false } })
  }

  // A durable claim is not evidence that a backup succeeded. Recover abandoned claims separately.
  claim(id: string, now: Date, manual = false) {
    const tenant = canonical(id)
    this.authority.authorize(tenant, "claim")
    const current = this.latest(tenant)
    const plan = this.authority.plan(tenant)
    if (!plan || plan === "community" || !current || current.unreadable) return null
    // A manual retry belongs to the revision that was authorized, even with a paused schedule.
    const retry = !manual && this.db.prepare(`SELECT slot FROM schedule_claims WHERE tenant=? AND slot LIKE 'manual-%'
      AND (revision=? OR pending_commit IS NOT NULL) AND next_try<=? AND (attempts<? OR pending_commit IS NOT NULL)
      ORDER BY next_try LIMIT 1`).get(tenant, current.revision, now.getTime(), MAX_ATTEMPTS)
    let slot: string
    if (manual) slot = "manual-" + randomUUID()
    else if (retry) slot = String(retry.slot)
    else {
      if (!current.policy.schedule.enabled || inBlackout(current.policy.schedule, now)) return null
      const due = previousSlot(current.policy.schedule, now)
      if (!due || due.getTime() <= current.since) return null
      slot = due.toISOString()
    }
    const token = randomUUID()
    const result = this.db.prepare(`INSERT INTO schedule_claims (tenant,slot,revision,token)
      SELECT ?,?,?,? WHERE (SELECT MAX(revision) FROM policy_history WHERE tenant=?)=?
      AND NOT EXISTS (SELECT 1 FROM schedule_claims WHERE tenant=? AND token IS NOT NULL)
      ON CONFLICT(tenant,slot) DO UPDATE SET token=excluded.token, revision=CASE WHEN pending_commit IS NULL THEN excluded.revision ELSE revision END, next_try=NULL
      WHERE token IS NULL AND (attempts<? OR pending_commit IS NOT NULL) AND next_try<=? RETURNING pending_commit, attempts, revision`)
      .get(tenant, slot, current.revision, token, tenant, current.revision, tenant, MAX_ATTEMPTS, now.getTime())
    if (!result) return null
    const pending: PendingCommit | undefined = result.pending_commit ? JSON.parse(String(result.pending_commit)) : undefined
    const policy = { ...current.policy, retentionDays: effectiveRetentionDays(current.policy.retentionDays, plan),
      secondaryId: current.secondaryUnavailable ? null : current.policy.secondaryId }
    return { ...current, policy, slot, token, pending, canRun: Number(result.attempts) < MAX_ATTEMPTS && (!slot.startsWith("manual-") || Number(result.revision) === current.revision) }
  }

  deliveryDestination(id: string) {
    const tenant = canonical(id)
    this.authority.authorize(tenant, "claim")
    const plan = this.authority.plan(tenant)
    if (!plan || plan === "community") return null
    const current = this.latest(tenant)
    return current && !current.secondaryUnavailable ? current.policy.secondaryId : null
  }

  finish(id: string, token: string, outcome: ScheduledRunResult & { reconciliationOnly?: boolean; retry?: boolean }, pending?: PendingCommit) {
    const tenant = canonical(id)
    this.authority.authorize(tenant, "claim")
    const retry = !!pending || (outcome.retry ?? (outcome.status !== "Completed" && !outcome.credential))
    // An ambiguous write counts when dispatched. Later reads never spend another attempt.
    const count = outcome.reconciliationOnly || (!pending && (outcome.status === "Cancelled" || outcome.unreachable)) ? 0 : 1
    const result = this.db.prepare(`UPDATE schedule_claims SET token=NULL, attempts=attempts+?, pending_commit=?, next_try=?
      WHERE tenant=? AND token=?`).run(count, pending ? JSON.stringify(pending) : null, retry ? this.clock() + 15 * 60_000 : null, tenant, token)
    if (!result.changes) throw new Error("Schedule claim is no longer active")
  }
}
