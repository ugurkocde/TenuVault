import { LOCAL_STORAGE_PREFIX } from "../../shared/constants"
import type { ManagedStatus } from "../../shared/managed-backup"
import type { AuditCoverage, KnownGap } from "../../shared/audit-coverage"
import type { CloudBackupConfig, CloudBackupStatus } from "../../shared/cloud-backup"
import type { AuditLogEntry, RecordingFailure } from "~/lib/audit/types"
import type { KeyValueStore } from "../storage/secure-store"

type Facts = Pick<AuditCoverage, "service" | "cloud" | "knownGaps">
export function auditCoverage(entries: AuditLogEntry[], meta: Partial<Facts> & {
  pendingCount: number | null; unassignedCount?: number; unreadable?: number
}): AuditCoverage {
  return { desktopWaiting: meta.pendingCount, service: meta.service, cloud: meta.cloud, knownGaps: meta.knownGaps ?? [],
    unassignedExcluded: meta.unassignedCount ?? 0, incompleteDetails: entries.filter(entry => entry.job?.detailsIncomplete).length,
    unreadableFiles: meta.unreadable ?? 0, notice: "TenuVault lists what it knows about missing entries. It does not certify that this export is complete." }
}

type Service = Omit<NonNullable<Facts["service"]>, "lastCopy"> & { instance?: string }
type Cloud = NonNullable<Facts["cloud"]> & { link?: string; receiptGap?: boolean }
const now = () => new Date().toISOString()
const valid = (count: unknown): count is number => Number.isSafeInteger(count) && Number(count) >= 0
const timestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value))
const knownQueue = (row: Service | Cloud) => (row.waiting === null || valid(row.waiting)) && (row.confirmed === null || timestamp(row.confirmed))
const unknownQueue = { confirmed: null, waiting: null, readable: false }
const ledgers = new WeakMap<Pick<KeyValueStore, "get">, AuditFacts>()
export function auditFacts(store?: KeyValueStore) {
  const facts = store && ledgers.get(store) || new AuditFacts(store)
  if (store) ledgers.set(store, facts)
  return facts
}

/** Read the latest ledger, including a write still awaiting persistence, without flushing or repairing it. */
export function readAuditGapLedger(store: Pick<KeyValueStore, "get">, id: string) {
  return ledgers.get(store)?.pendingGapLedger(id) ?? store.get("audit.gaps." + id)
}

export function validAuditGap(value: unknown): value is KnownGap {
  const row = value as KnownGap | null
  return !!row && typeof row.id === "string" && timestamp(row.noticed) &&
    ["desktop", "windows-service", "service", "cloud", "device", "queue"].includes(row.source) &&
    (row.count === null || valid(row.count)) && (!row.range || (timestamp(row.range.first) && timestamp(row.range.last))) &&
    (!row.accepted || (typeof row.accepted.by === "string" && timestamp(row.accepted.at)))
}

export function validRecordingFailure(value: unknown): value is Pick<RecordingFailure, "first" | "last" | "count"> {
  const row = value as RecordingFailure | null
  return !!row && timestamp(row.first) && timestamp(row.last) && valid(row.count)
}

class AuditFacts {
  constructor(private store?: KeyValueStore) {}
  private dirty = new Map<string, string>()
  pendingGapLedger(id: string) { return this.dirty.get("audit.gaps." + id) }
  flush() {
    for (const [key, value] of this.dirty) {
      try { if (this.store) { this.store.set(key, value); this.dirty.delete(key) } }
      catch { /* Retry without blocking the operation. */ }
    }
  }
  private save(key: string, value: unknown) {
    this.dirty.set(key, JSON.stringify(value))
    this.flush()
  }
  private read<T>(key: string): T | undefined {
    try { return JSON.parse(this.dirty.get(key) ?? this.store?.get(key) ?? "null") ?? undefined }
    catch { return }
  }
  gaps(id: string): KnownGap[] {
    this.flush()
    const key = "audit.gaps." + id
    let raw: string | null | undefined
    let rows: KnownGap[] | undefined
    try {
      raw = this.dirty.get(key) ?? this.store?.get(key)
      if (raw != null) rows = JSON.parse(raw)
    } catch { /* Preserve unreadable bytes below. */ }
    const gaps = Array.isArray(rows) ? rows.filter(validAuditGap) : []
    if (raw != null && (!Array.isArray(rows) || gaps.length !== rows.length)) {
      this.dirty.set(key + ".quarantine." + crypto.randomUUID(), raw)
      gaps.push({ id: crypto.randomUUID(), source: id === "device" ? "device" : "queue", noticed: now(), count: null, range: null })
      this.save(key, gaps)
    }
    if (id !== "device") {
      // Import recording markers once, preserving the original interval and count.
      if (raw == null) for (const source of ["desktop", "windows-service"] as const) {
        const saved = this.read<RecordingFailure | RecordingFailure[]>("audit.failure." + source + "." + id)
        for (const row of Array.isArray(saved) ? saved : [saved]) {
          if (validRecordingFailure(row)) gaps.push({ id: crypto.randomUUID(),
            source, count: row.count, noticed: row.first, range: { first: row.first, last: row.last } })
        }
      }
      const missing = this.gaps("device").filter(item => !gaps.some(row => row.id === item.id))
      if (missing.length || (!rows && gaps.length)) this.save("audit.gaps." + id, gaps.concat(missing))
      gaps.push(...missing)
    }
    return gaps
  }
  gap(id: string, source: KnownGap["source"], count: number | null, failure?: Pick<RecordingFailure, "first" | "last" | "count">) {
    const rows = this.gaps(id)
    const noticed = now()
    if (failure) {
      const prior = rows.filter(row => row.source === source && row.range?.first === failure.first)
      count = failure.count - prior.reduce((n, row) => n + (row.count ?? 0), 0)
      if (count <= 0) return
    }
    const last = rows.at(-1)
    if (source === "desktop" && last?.source === source && !last.accepted && last.range &&
      noticed >= last.range.first && Date.now() - Date.parse(last.range.first) < 3600000) {
      last.range.last = noticed
      last.count = (last.count ?? 0) + (count ?? 0)
    } else rows.push({ id: crypto.randomUUID(), noticed, source, count, range: failure ? { first: failure.first, last: failure.last }
      : source === "desktop" ? { first: noticed, last: noticed } : null })
    this.save("audit.gaps." + id, rows)
  }
  accept(id: string, shown: Pick<KnownGap, "id" | "count">[], by: string) {
    const rows = this.gaps(id)
    let changed = 0
    if (!shown.length) throw Error()
    for (const { id: key, count } of shown) {
      const row = rows.find(item => item.id === key)
      if (!row) throw Error()
      if (row.accepted) continue
      if (count !== row.count) {
        if (row.source !== "desktop" || !valid(count) || !count || !row.count || count > row.count) throw Error()
        rows.push({ ...row, id: crypto.randomUUID(), count: row.count - count, noticed: row.range?.last ?? now() })
        row.count = count
      }
      row.accepted = { by, at: now() }
      changed++
    }
    if (changed) this.save("audit.gaps." + id, rows)
    return changed
  }
  service(id: string) {
    const use = this.read<Service & { newestEntry?: string }>("audit.serviceUse." + id)
    if (!use || typeof use !== "object") return
    use.lastDelivered ??= use.newestEntry ?? null
    return typeof use.connected === "boolean" && knownQueue(use) && timestamp(use.firstSeen) &&
      (use.lastDelivered === null || timestamp(use.lastDelivered)) ? use : undefined
  }
  observe(id: string, status: Partial<ManagedStatus>, lastCopy?: string | null, existing = false) {
    const old = this.service(id)
    const replaced = old?.instance && status.auditInstance && old.instance !== status.auditInstance
    if (replaced && old.connected && old.waiting !== 0) this.gap(id, "service", old.waiting)
    if (replaced && old.storage?.startsWith(LOCAL_STORAGE_PREFIX) && old.lastDelivered &&
      !(lastCopy && Date.parse(lastCopy) <= Date.now() && Date.parse(lastCopy) >= Date.parse(old.lastDelivered))) {
      this.gap(id, "service", null)
    }
    const prior = replaced ? undefined : old
    const use: Service = { ...unknownQueue, ...prior, firstSeen: prior?.firstSeen ?? now(),
      inUseBefore: prior?.inUseBefore ?? (!old && existing ? true : undefined), storage: status.account ?? prior?.storage ?? null,
      instance: status.auditInstance ?? prior?.instance,
      connected: true, readable: valid(status.auditPending), lastDelivered: status.auditLatest ?? prior?.lastDelivered ?? null }
    if (valid(status.auditPending)) { use.waiting = status.auditPending; use.confirmed = now() }
    this.save("audit.serviceUse." + id, use)
    for (const row of status.auditFailures ?? (status.auditFailure ? [status.auditFailure] : [])) this.gap(id, "windows-service", row.count, row)
    if (status.auditGaps?.length) {
      const gaps = this.gaps(id)
      const missing = status.auditGaps.filter(gap => !gaps.some(row => row.id === gap.id))
      if (missing.length) this.save("audit.gaps." + id, gaps.concat(missing.map(gap => ({ ...gap, source: "windows-service" as const }))))
    }
  }
  disconnect(id: string, denied: boolean) {
    const use = this.service(id) ?? { ...unknownQueue, firstSeen: now(), inUseBefore: true, storage: null, lastDelivered: null }
    if (denied || use.waiting !== 0) this.gap(id, "service", denied ? null : use.waiting)
    this.save("audit.serviceUse." + id, { ...use, connected: false, readable: false })
  }
  cloudLink(id: string) {
    const setup = this.read<CloudBackupConfig>("renderer.tenuvault_cloud_backup_" + id)
    const account = typeof setup?.tenantId === "string" && setup.tenantId.toLowerCase() === id && setup.linked === true && setup.storageAccount
    const link = account ? JSON.stringify([account, setup.subscriptionId, setup.resourceGroup, setup.automationAccount]) : undefined
    const key = "audit.cloudQueue." + id
    const old = this.read<Cloud>(key)
    const previous = typeof old?.linked === "boolean" && knownQueue(old) ? old : undefined
    if (previous?.linked && previous.link !== link && (previous.waiting !== 0 || previous.scanPartial)) {
      const remaining = previous.waiting ? previous.waiting - (previous.receiptGap ? 1 : 0) : null
      if (remaining !== 0) this.gap(id, "cloud", remaining)
    }
    const cloud = link ? previous?.link === link ? previous : { ...unknownQueue, linked: true, link }
      : previous && { ...previous, linked: false, readable: false, link: undefined }
    if (cloud && previous?.link !== link) this.save(key, cloud)
    return { cloud, account, key }
  }
  async cloud(id: string, read?: (account: string) => Promise<Partial<CloudBackupStatus> | null>) {
    const { cloud, account, key } = this.cloudLink(id)
    if (!cloud) return
    const status = account && await read?.(account).catch(() => null)
    const current = this.cloudLink(id).cloud
    const publicFacts = ({ link: _link, receiptGap: _receiptGap, ...facts }: Cloud) => facts
    if (cloud.link !== current?.link) return current && publicFacts({ ...current, readable: false })
    cloud.readable = !!status && valid(status.auditPending)
    const receiptGap = status && status.auditReceiptFailed && status.auditPending !== 0 && timestamp(status.lastRunAt) ? status.lastRunAt : undefined
    if (receiptGap) {
      this.gap(id, "cloud", 1, { count: 1, first: receiptGap, last: receiptGap })
    }
    if (status && cloud.readable) {
      // The replay total already includes older receipts, even on a partial scan.
      cloud.receiptGap = !!receiptGap
      cloud.waiting = status.auditPending!
      cloud.scanPartial = status.auditScanIncomplete
      cloud.olderUnchecked = status.auditOlderUnchecked
      cloud.confirmed = now()
      this.save(key, cloud)
    }
    return publicFacts(cloud)
  }
}

export function saveCloudLink(store: KeyValueStore, key: string, value: string | null) {
  const id = key.slice("renderer.tenuvault_cloud_backup_".length).toLowerCase()
  const facts = auditFacts(store)
  facts.cloudLink(id)
  if (value === null) store.delete(key)
  else store.set(key, value)
  facts.cloudLink(id)
}
