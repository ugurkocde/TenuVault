import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import { isGuid } from "../../shared/security"
import type { KeyValueStore } from "../storage/secure-store"
import { DOMAINS } from "./domains"

/** One entry of a record's append-only history. */
export interface RecordRevision<T> {
  at: string
  /** The signed-in admin, or null when unknown (for example a scheduled review). */
  actor: string | null
  /** Why the record changed, as the admin or the workflow stated it. */
  reason: string
  /**
   * The record as it was after this change, without its history. When `partial` is set, it
   * holds only the top-level fields this change set, and `removed` names the fields it deleted;
   * `resolveHistory` rebuilds the full record of every revision. Revisions stored before
   * partial snapshots existed are complete.
   */
  snapshot: Partial<T>
  partial?: true
  removed?: string[]
}

type FullRevision<T> = Omit<RecordRevision<T>, "snapshot" | "partial" | "removed"> & { snapshot: T }

/** Every revision with the full record as it was after that change, oldest first. */
export function resolveHistory<T>(history: RecordRevision<T>[]): FullRevision<T>[] {
  let state = {} as T
  return history.map(({ partial, removed, snapshot, ...revision }) => {
    if (!partial) state = snapshot as T
    else {
      const next = { ...state, ...snapshot } as Record<string, unknown>
      for (const key of removed ?? []) delete next[key]
      state = next as T
    }
    return { ...revision, snapshot: state }
  })
}

/** The top-level fields that differ between two versions of a record, and the ones removed. */
function delta(before: Record<string, unknown>, after: Record<string, unknown>): { changes: Record<string, unknown>; removed: string[] } {
  const changes: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(after)) {
    if (value !== undefined && JSON.stringify(value) !== JSON.stringify(before[key])) changes[key] = value
  }
  const removed = Object.keys(before).filter((key) => before[key] !== undefined && after[key] === undefined)
  return { changes, removed }
}

const notificationHistoryDomains = new Set<string>([DOMAINS.notificationChannels, DOMAINS.notificationEndpoints])
const secretPresenceFields: ReadonlyMap<string, string> = new Map([["url", "hasUrl"], ["headerValue", "hasSecret"]])

function notificationSnapshot<T extends object>(snapshot: Partial<T>): Partial<T> {
  if (!Object.hasOwn(snapshot, "url") && !Object.hasOwn(snapshot, "headerValue")) {
    // Unchanged when there is no certificate to remove, so a start writes nothing.
    const caPem = (snapshot as { syslog?: { caPem?: string | null } | null }).syslog?.caPem
    if (!caPem || caPem === "[removed]") return snapshot
  }
  // A URL can carry credentials in its path or query. The header value can also be a signing key.
  // A CA certificate that was removed is not kept either.
  const { url, headerValue, syslog, ...rest } = snapshot as Partial<T> & { url?: string | null; headerValue?: string | null; syslog?: { caPem?: string | null } | null }
  return {
    ...rest,
    ...(url !== undefined ? { hasUrl: Boolean(url) } : {}),
    ...(headerValue !== undefined ? { hasSecret: Boolean(headerValue) } : {}),
    ...(syslog ? { syslog: { ...syslog, caPem: syslog.caPem ? "[removed]" : null } } : {}),
  } as Partial<T>
}

function redactNotificationRevision<T extends object>(revision: RecordRevision<T>): RecordRevision<T> {
  const snapshot = notificationSnapshot(revision.snapshot)
  const removed = revision.removed
  if (removed?.some(key => secretPresenceFields.has(key))) {
    return { ...revision, snapshot, removed: removed.map(key => secretPresenceFields.get(key) ?? key) }
  }
  return snapshot === revision.snapshot ? revision : { ...revision, snapshot }
}

export interface StoredRecord {
  id: string
  tenantId: string
  createdAt: string
  updatedAt: string
}

export type Stored<T> = T & StoredRecord & { history: RecordRevision<T & StoredRecord>[] }

/**
 * Scope for records that belong to no single tenant, such as an MSP's reusable golden
 * standards. They must never contain tenant evidence.
 */
export const SHARED_SCOPE = "shared"

/** Most records a tenant keeps per domain; the oldest closed records are dropped first by callers. */
export const MAX_RECORDS = 2000
/** History entries kept per record. */
export const MAX_REVISIONS = 200

/**
 * Local records of the roadmap workflows (findings, change sets, promotions and so on),
 * one encrypted list per tenant and domain.
 *
 * Keys are `records.v1.<domain>.<tenant>`, so one tenant's records are never read while
 * working on another: every call names its tenant and a record ID from another tenant is
 * simply not found. Updates never rewrite history, they append a revision with the actor
 * and reason. The first revision holds the whole record; later ones hold only the fields they
 * changed, so frequent progress updates of a large record do not copy it again each time. Nothing here is deleted by a plan change; only `remove` and `prune` delete:
 * `remove` for records the admin explicitly discards, `prune` for retention of finished
 * records nothing refers to any more.
 */
export class TenantRecords {
  private staged: Map<string, Stored<unknown>[]> | null = null
  private readonly batchContext = new AsyncLocalStorage<{ active: boolean }>()
  constructor(
    private readonly store: KeyValueStore & { keys?: () => string[] },
    private readonly now: () => Date = () => new Date(),
  ) {
    const migrated: Record<string, string> = {}
    for (const key of store.keys?.() ?? []) {
      const match = /^records\.v1\.([a-z-]+)\.([0-9a-f-]+)$/.exec(key)
      if (!match || !notificationHistoryDomains.has(match[1]!) || !isGuid(match[2])) continue
      const records = this.readRecords<object>(match[1]!, match[2]!)
      let changed = false
      for (const record of records) {
        if (!Array.isArray(record?.history)) continue
        record.history = record.history.map(revision => {
          if (!revision?.snapshot || typeof revision.snapshot !== "object") return revision
          const safe = redactNotificationRevision(revision)
          changed ||= safe !== revision
          return safe
        })
      }
      if (changed) migrated[key] = JSON.stringify(records)
    }
    if (store.setMany) store.setMany(migrated)
    else for (const [key, value] of Object.entries(migrated)) store.set(key, value)
  }

  /** Read committed evidence without the normal reader's repair or quarantine side effects. */
  evidenceSnapshot(domain: string, tenantId: string): string | null {
    return this.store.get(this.key(domain, tenantId))
  }

  list<T>(domain: string, tenantId: string): Stored<T>[] {
    return structuredClone(this.readRecords<T>(domain, tenantId))
  }

  /**
   * Current values without their history, for scans over many records: only the records `keep`
   * accepts are copied. `keep` sees the stored record and must not change it.
   */
  current<T>(domain: string, tenantId: string, keep: (record: T & StoredRecord) => boolean = () => true): Array<T & StoredRecord> {
    return this.readRecords<T>(domain, tenantId).filter((record) => keep(record)).map(({ history: _history, ...plain }) => structuredClone(plain) as T & StoredRecord)
  }

  private readRecords<T>(domain: string, tenantId: string): Stored<T>[] {
    const key = this.key(domain, tenantId)
    const staged = this.staged?.get(key)
    if (staged) return [...staged] as Stored<T>[]
    const raw = this.store.get(key)
    if (!raw) return []
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { parsed = null }
    if (Array.isArray(parsed)) return parsed as Stored<T>[]
    // Unreadable records would otherwise be silently overwritten by the next write built on
    // an empty list. The raw value is set aside under its own key, not deleted, so it can
    // still be recovered from the store (the native framework history does the same).
    this.store.set(`${key}.unreadable.${this.now().getTime()}`, raw)
    this.store.delete(key)
    console.warn(`[records] Set aside unreadable stored records for ${key}.`)
    return []
  }

  get<T>(domain: string, tenantId: string, id: string): Stored<T> | null {
    return this.list<T>(domain, tenantId).find((record) => record.id === id) ?? null
  }

  /** Stores a new record with a fresh ID and its first revision. */
  create<T extends object>(domain: string, tenantId: string, value: T, meta: { actor: string | null; reason: string }): Stored<T> {
    const records = this.readRecords<T>(domain, tenantId)
    if (records.length >= MAX_RECORDS) throw new Error("This tenant has too many stored records of this kind. Close or export older ones first.")
    const at = this.now().toISOString()
    const base = { ...structuredClone(value), id: randomUUID(), tenantId: tenantId.toLowerCase(), createdAt: at, updatedAt: at } as T & StoredRecord
    const snapshot = notificationHistoryDomains.has(domain) ? notificationSnapshot<T & StoredRecord>(base) : base
    const record: Stored<T> = { ...base, history: [{ at, actor: meta.actor, reason: meta.reason, snapshot: structuredClone(snapshot) }] }
    this.save(domain, tenantId, [...records, record])
    return structuredClone(record)
  }

  /**
   * Changes a record and appends a revision. `change` returns the new value; the ID, tenant
   * and creation time cannot be changed. Returns null when the record does not exist.
   */
  update<T extends object>(
    domain: string,
    tenantId: string,
    id: string,
    change: (current: T & StoredRecord) => T,
    meta: { actor: string | null; reason: string },
  ): Stored<T> | null {
    const records = this.readRecords<T>(domain, tenantId)
    const index = records.findIndex((record) => record.id === id)
    const current = records[index]
    if (!current) return null
    const { history, ...plain } = current
    const at = this.now().toISOString()
    // A caller that spreads a stored record back in must not nest its history in the snapshot.
    const { history: _nested, ...changed } = change(structuredClone(plain) as T & StoredRecord) as T & { history?: unknown }
    const next = { ...structuredClone(changed), id: current.id, tenantId: current.tenantId, createdAt: current.createdAt, updatedAt: at } as T & StoredRecord
    const { changes, removed } = delta(plain as Record<string, unknown>, next as Record<string, unknown>)
    const revision: RecordRevision<T & StoredRecord> = { at, actor: meta.actor, reason: meta.reason, snapshot: structuredClone(changes) as Partial<T & StoredRecord>, partial: true, ...(removed.length ? { removed } : {}) }
    let revisions = [...history, notificationHistoryDomains.has(domain) ? redactNotificationRevision(revision) : revision]
    if (revisions.length > MAX_REVISIONS) {
      // The oldest kept revision becomes complete again, so the kept history still resolves.
      const first = resolveHistory(revisions)[revisions.length - MAX_REVISIONS]!
      revisions = [first, ...revisions.slice(-MAX_REVISIONS + 1)]
    }
    const updated: Stored<T> = { ...next, history: revisions }
    records[index] = updated
    this.save(domain, tenantId, records)
    return structuredClone(updated)
  }

  /** Deletes one record. Only for records the admin explicitly discards. */
  remove(domain: string, tenantId: string, id: string): boolean {
    const records = this.readRecords(domain, tenantId)
    const kept = records.filter((record) => record.id !== id)
    if (kept.length === records.length) return false
    this.save(domain, tenantId, kept)
    return true
  }

  /**
   * Retention: removes the oldest records (by last update, or by creation with `by`) that
   * `removable` allows until at most `keep` records of the domain remain, in one write. Records
   * `removable` refuses are always kept, even above `keep`. Returns how many were removed.
   */
  prune<T>(domain: string, tenantId: string, keep: number, removable: (record: Stored<T>) => boolean, by: "updatedAt" | "createdAt" = "updatedAt"): number {
    const records = this.readRecords<T>(domain, tenantId)
    if (records.length <= keep) return 0
    const candidates = records.filter((record) => removable(record)).sort((a, b) => a[by].localeCompare(b[by]))
    const drop = new Set(candidates.slice(0, records.length - keep).map((record) => record.id))
    if (!drop.size) return 0
    this.save(domain, tenantId, records.filter((record) => !drop.has(record.id)))
    return drop.size
  }

  /** Synchronous scan writes share one durable flush. Failed batches leave no staged changes. */
  batch<T>(run: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T {
    if (run.constructor.name === "AsyncFunction" || this.batchContext.getStore()?.active === false) throw new Error("Record batches must finish synchronously")
    const context = { active: true }
    const parent = this.staged
    this.staged = parent ? structuredClone(parent) : new Map()
    try {
      const result = this.batchContext.run(context, run)
      if (result && typeof (result as { then?: unknown }).then === "function") {
        this.batchContext.run(context, () => { void Promise.resolve(result).catch(() => undefined) })
        throw new Error("Record batches must finish synchronously")
      }
      if (!parent) {
        const changes = Object.fromEntries([...this.staged].map(([key, records]) => [key, JSON.stringify(records)]))
        if (this.store.setMany) this.store.setMany(changes)
        else if (Object.keys(changes).length > 1) throw new Error("This store cannot write several records at once, so the batch was not saved.")
        else for (const [key, value] of Object.entries(changes)) this.store.set(key, value)
      } else {
        for (const [key, records] of this.staged) parent.set(key, records)
      }
      return result
    } finally {
      context.active = false
      this.staged = parent
    }
  }

  private save<T>(domain: string, tenantId: string, records: Stored<T>[]): void {
    // A rejected promise can still resume, but it cannot publish writes from the discarded batch.
    if (this.batchContext.getStore()?.active === false) throw new Error("Record batches must finish synchronously")
    const key = this.key(domain, tenantId)
    if (this.staged) this.staged.set(key, records as Stored<unknown>[])
    else this.store.set(key, JSON.stringify(records))
  }

  private key(domain: string, tenantId: string): string {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(domain)) throw new Error(`Invalid record domain ${domain}`)
    if (tenantId !== SHARED_SCOPE && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(tenantId)) throw new Error("Invalid tenant")
    return `records.v1.${domain}.${tenantId.toLowerCase()}`
  }
}
