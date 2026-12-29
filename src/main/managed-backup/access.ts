import { execFileSync } from "node:child_process"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { ROLES_SCHEMA, SERVICE_SCHEMAS } from "../../shared/managed-backup"
import { isGuid } from "../../shared/security"
import { ACCESS_ERRORS, can, effectiveRights, entraObjectId, normalizeAssignments, ROLES, SENSITIVE, WORKLOADS,
  type Activity, type ActivityPage, type Assignment, type AccessSnapshot, type Principal } from "../../shared/managed-access"

export class ServiceError extends Error {
  constructor(readonly code: keyof typeof ACCESS_ERRORS) { super(ACCESS_ERRORS[code]) }
}

export interface Bootstrap { administrator: string; operator?: string; resetId?: string; actor: string }

function resolvePrincipal(sid: string) {
  if (entraObjectId(sid) || sid === "S-1-5-32-544") return
  try {
    const helper = join(process.resourcesPath, "managed", "TenuVault.Service.exe")
    const result: Principal = JSON.parse(execFileSync(helper, ["resolve", sid], { timeout: 5000, windowsHide: true, encoding: "utf8" }))
    if (result.sid === sid && ["user", "group"].includes(result.kind)) return
  } catch { /* Never trust a client-supplied display name. */ }
  throw new ServiceError("principal")
}

function difference(left: Assignment[], right: Assignment[]) {
  const keys = new Set(right.map(row => JSON.stringify(row)))
  return left.filter(row => !keys.has(JSON.stringify(row)))
}

export class ServiceAccess {
  constructor(private db: DatabaseSync, bootstrap: Bootstrap | undefined, private publish: (event: Activity) => void, private schema: number = ROLES_SCHEMA) {
    db.exec(`CREATE TABLE IF NOT EXISTS access_history (
      revision INTEGER PRIMARY KEY, actor TEXT NOT NULL, assignments TEXT NOT NULL, reset_id TEXT UNIQUE, time TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS last_seen (sid TEXT PRIMARY KEY, time TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY, time TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, result TEXT NOT NULL, count INTEGER DEFAULT 1, detail TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS refused_activity ON activity(actor,action,result,time);`)
    const current = this.read()
    if (current.revision && !bootstrap?.resetId) return
    const savedVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version)
    if (!current.revision && (bootstrap?.resetId || Object.values(SERVICE_SCHEMAS.roles).some(version => version === savedVersion))) {
      throw new Error("Unsupported service database")
    }
    if (!bootstrap || !/^S-1-\d+(?:-\d+)+$/.test(bootstrap.actor)) throw new ServiceError("principal")
    const { administrator, operator, resetId, actor } = bootstrap
    if (resetId && !isGuid(resetId)) throw new ServiceError("invalid")
    if (resetId && db.prepare("SELECT 1 FROM access_history WHERE reset_id=?").get(resetId)) return
    const next = [...current.assignments]
    if (!next.some(row => row.sid === administrator && row.role === "administrator" && row.workloads.length === 2)) {
      next.push({ sid: administrator, role: "administrator", workloads: WORKLOADS })
    }
    if (!current.revision && operator) {
      for (const role of ROLES) {
        if (role === "administrator" && operator === administrator) continue
        next.push({ sid: operator, role, workloads: WORKLOADS, sensitive: SENSITIVE })
      }
    }
    this.insert(current, normalizeAssignments(next), actor, resetId ? "resetAccess" : "enableRoles", resetId)
  }

  read(): AccessSnapshot {
    const row = this.db.prepare("SELECT * FROM access_history ORDER BY revision DESC LIMIT 1").get()
    const assignments = row ? normalizeAssignments(JSON.parse(String(row.assignments))) : []
    const lastSeen = Object.fromEntries(this.db.prepare("SELECT * FROM last_seen").all()
      .filter(item => assignments.some(a => a.sid === item.sid)).map(item => [String(item.sid), String(item.time)]))
    return { assignments, lastSeen, revision: Number(row?.revision ?? 0) }
  }

  identify(sids: string[]) {
    const rights = effectiveRights(this.read().assignments, sids)
    if (!can(rights, "status")) throw new ServiceError("denied")
    const seen = this.db.prepare("INSERT OR REPLACE INTO last_seen VALUES (?,?)")
    const now = new Date().toISOString()
    for (const sid of this.principals()) if (sids.includes(sid)) seen.run(sid, now)
    return rights
  }

  principals() { return [...new Set(this.read().assignments.map(row => row.sid))] }

  save(expected: number, input: Assignment[], sids: string[], licensed: boolean) {
    const current = this.read()
    if (expected !== current.revision) throw new ServiceError("staleAccess")
    let next: Assignment[]
    try { next = normalizeAssignments(input) } catch { throw new ServiceError("principal") }
    // Leave room for an installer recovery assignment even at the normal edit limit.
    if (next.length > 120 && next.length > current.assignments.length) throw new ServiceError("invalid")
    if (!can(effectiveRights(next, sids), "access.manage")) throw new ServiceError("lockout")
    const added = difference(next, current.assignments)
    for (const row of added) {
      if (!licensed && !current.assignments.some(old => old.sid === row.sid && old.role === row.role &&
        row.workloads.every(id => old.workloads.includes(id)) && row.sensitive?.every(id => old.sensitive?.includes(id)))) {
        throw new ServiceError("entitlement")
      }
    }
    const deadline = Date.now() + 30000
    for (const sid of new Set(added.map(row => row.sid))) {
      if (Date.now() > deadline) throw new ServiceError("principal")
      resolvePrincipal(sid)
    }
    this.insert(current, next, sids[0]!, "saveAccess")
  }

  private insert(current: AccessSnapshot, next: Assignment[], actor: string, action: string, resetId?: string) {
    const revision = current.revision + 1
    this.db.exec("BEGIN IMMEDIATE")
    let event: Activity
    try {
      const result = this.db.prepare(`INSERT INTO access_history(revision,actor,assignments,reset_id)
        SELECT ?,?,?,? WHERE (SELECT COALESCE(MAX(revision),0) FROM access_history)=?`)
        .run(revision, actor, JSON.stringify(next), resetId ?? null, current.revision)
      if (!result.changes) throw new ServiceError("staleAccess")
      event = this.append(actor, action, "succeeded", { revision, added: difference(next, current.assignments), removed: difference(current.assignments, next) })
      this.db.exec(`PRAGMA user_version=${this.schema}; COMMIT`)
    } catch (error) { this.db.exec("ROLLBACK"); throw error }
    this.publish(event)
  }

  private append(actor: string, action: string, result: Activity["result"], detail: Activity["detail"]) {
    const time = new Date().toISOString()
    const row = this.db.prepare("INSERT INTO activity(time,actor,action,result,detail) VALUES(?,?,?,?,?)")
      .run(time, actor, action, result, JSON.stringify(detail))
    return { id: Number(row.lastInsertRowid), actor, action, time, result, count: 1, detail }
  }

  record(actor: string, action: string, result: Activity["result"], detail: Activity["detail"] = {}) {
    const noisy = result !== "succeeded" || action.startsWith("desktop.")
    if (noisy) {
      const time = new Date().toISOString()
      const row = this.db.prepare(`UPDATE activity SET count=count+1,time=? WHERE id=(
        SELECT id FROM activity WHERE actor=? AND action=? AND result=? AND time>=? AND substr(time,1,16)=? ORDER BY id DESC LIMIT 1) RETURNING id`)
        .get(time, actor, action, result, time.slice(0, 16) + ":00.000Z", time.slice(0, 16))
      if (row) {
        // The encrypted outbox adds one occurrence to the open failure or refusal window.
        if (result !== "succeeded") this.publish({ id: Number(row.id), time, actor, action, result, count: 1, detail })
        return
      }
    }
    this.publish(this.append(actor, action, result, detail))
    this.db.exec(`DELETE FROM activity WHERE id IN (
      SELECT id FROM activity WHERE ${noisy ? "result!='succeeded' OR action LIKE 'desktop.%'" :
        "result='succeeded' AND action NOT LIKE 'desktop.%' AND action NOT IN ('saveAccess','resetAccess','enableRoles')"}
      ORDER BY id DESC LIMIT -1 OFFSET ${noisy ? 1000 : 10000})`)
  }

  page(before = Number.MAX_SAFE_INTEGER): ActivityPage {
    if (!Number.isSafeInteger(before) || before < 1) throw new ServiceError("invalid")
    const rows = this.db.prepare("SELECT * FROM activity WHERE id<? ORDER BY id DESC LIMIT 11").all(before)
    const entries = rows.slice(0, 10).map(row => ({ ...row, detail: JSON.parse(String(row.detail)) }) as Activity)
    return { entries, before: rows.length > entries.length ? entries.at(-1)?.id : undefined }
  }
}
