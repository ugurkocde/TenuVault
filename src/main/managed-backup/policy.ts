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
  }

  private validate(tenant: string, input: SharedPolicy, editing: boolean): SharedPolicy {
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
    return { ...(input.selection ? { selection } : {}), schedule: { ...schedule, tenantId: tenant }, scope, retentionDays, secondaryId }
  }

  read(id: string) {
    const tenant = canonical(id)
    this.authority.authorize(tenant, "read")
    return this.latest(tenant)
  }

  private latest(tenant: string) {
    const row = this.db.prepare("SELECT * FROM policy_history WHERE tenant=? ORDER BY revision DESC LIMIT 1").get(tenant)
    if (!row) return null
    const policy = this.validate(tenant, JSON.parse(String(row.policy)), false)
    let secondaryUnavailable = false
    if (policy.secondaryId) {
      try { secondaryUnavailable = !this.authority.enrolled(tenant, policy.secondaryId) }
      catch { secondaryUnavailable = true }
    }
    return { revision: Number(row.revision), since: Number(row.since), actor: String(row.actor), policy, secondaryUnavailable }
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

  // A durable claim is not evidence that a backup succeeded. Recover abandoned claims separately.
  claim(id: string, now: Date) {
    const tenant = canonical(id)
    this.authority.authorize(tenant, "claim")
    const current = this.latest(tenant)
    const plan = this.authority.plan(tenant)
    if (!plan || plan === "community" || !current?.policy.schedule.enabled || inBlackout(current.policy.schedule, now)) return null
    const due = previousSlot(current.policy.schedule, now)
    if (!due || due.getTime() <= current.since) return null
    const slot = due.toISOString()
    const token = randomUUID()
    const result = this.db.prepare(`INSERT INTO schedule_claims (tenant,slot,revision,token)
      SELECT ?,?,?,? WHERE (SELECT MAX(revision) FROM policy_history WHERE tenant=?)=?
      AND NOT EXISTS (SELECT 1 FROM schedule_claims WHERE tenant=? AND token IS NOT NULL)
      ON CONFLICT(tenant,slot) DO UPDATE SET token=excluded.token, revision=excluded.revision, next_try=NULL
      WHERE token IS NULL AND attempts<3 AND next_try<=?`)
      .run(tenant, slot, current.revision, token, tenant, current.revision, tenant, now.getTime())
    if (!result.changes) return null
    const policy = { ...current.policy, retentionDays: effectiveRetentionDays(current.policy.retentionDays, plan),
      secondaryId: current.secondaryUnavailable ? null : current.policy.secondaryId }
    return { ...current, policy, slot, token }
  }

  deliveryDestination(id: string) {
    const tenant = canonical(id)
    this.authority.authorize(tenant, "claim")
    const plan = this.authority.plan(tenant)
    if (!plan || plan === "community") return null
    const current = this.latest(tenant)
    return current && !current.secondaryUnavailable ? current.policy.secondaryId : null
  }

  finish(id: string, token: string, outcome: ScheduledRunResult) {
    const tenant = canonical(id)
    this.authority.authorize(tenant, "claim")
    const retry = outcome.status !== "Completed" && !outcome.credential
    const count = outcome.status === "Cancelled" || outcome.unreachable ? 0 : 1
    const result = this.db.prepare(`UPDATE schedule_claims SET token=NULL, attempts=attempts+?, next_try=?
      WHERE tenant=? AND token=?`).run(count, retry ? this.clock() + 15 * 60_000 : null, tenant, token)
    if (!result.changes) throw new Error("Schedule claim is no longer active")
  }
}
