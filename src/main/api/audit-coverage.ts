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
type Cloud = NonNullable<Facts["cloud"]> & { link?: string }
const now = () => new Date().toISOString()
const valid = (count: unknown): count is number => Number.isSafeInteger(count) && Number(count) >= 0
const timestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value))
const knownQueue = (row: Service | Cloud) => (row.waiting === null || valid(row.waiting)) && (row.confirmed === null || timestamp(row.confirmed))
const unknownQueue = { confirmed: null, waiting: null, readable: false }
const ledgers = new WeakMap<KeyValueStore, AuditFacts>()
export function auditFacts(store?: KeyValueStore) {
  const facts = store && ledgers.get(store) || new AuditFacts(store)
  if (store) ledgers.set(store, facts)
  return facts
}

class AuditFacts {
  constructor(private store?: KeyValueStore) {}
  private dirty = new Map<string, string>()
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
    const rows = this.read<KnownGap[]>("audit.gaps." + id)
    const gaps = Array.isArray(rows) ? rows.filter(row => row && typeof row.id === "string" && timestamp(row.noticed) &&
      (row.count === null || valid(row.count)) && (!row.range || (timestamp(row.range.first) && timestamp(row.range.last))) &&
      (!row.accepted || (typeof row.accepted.by === "string" && timestamp(row.accepted.at)))) : []
    if (id !== "device") {
      // Import recording markers once, preserving the original interval and count.
      if (!rows) for (const source of ["desktop", "windows-service"] as const) {
        const saved = this.read<RecordingFailure | RecordingFailure[]>("audit.failure." + source + "." + id)
        for (const row of Array.isArray(saved) ? saved : [saved]) {
          if (row && timestamp(row.first) && timestamp(row.last) && valid(row.count)) gaps.push({ id: crypto.randomUUID(),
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
  accept(id: string, ids: string[], by: string) {
    const rows = this.gaps(id)
    const selected = rows.filter(row => !row.accepted && ids.includes(row.id))
    if (!selected.length || selected.length !== ids.length) throw Error()
    for (const row of selected) row.accepted = { by, at: now() }
    this.save("audit.gaps." + id, rows)
  }
  service(id: string) {
    const use = this.read<Service>("audit.serviceUse." + id)
    return typeof use?.connected === "boolean" && knownQueue(use) && timestamp(use.firstSeen) &&
      (use.newestEntry === null || timestamp(use.newestEntry)) ? use : undefined
  }
  observe(id: string, status: { auditInstance?: string; auditPending?: number | null; auditLatest?: string; auditFailures?: RecordingFailure[]; auditFailure?: RecordingFailure }) {
    const old = this.service(id)
    const replaced = old?.instance && status.auditInstance && old.instance !== status.auditInstance
    if (replaced && old.connected && old.waiting !== 0) this.gap(id, "service", old.waiting)
    const prior = replaced ? undefined : old
    const use: Service = { ...unknownQueue, ...prior, firstSeen: old?.firstSeen ?? now(), instance: status.auditInstance ?? prior?.instance,
      connected: true, readable: valid(status.auditPending), newestEntry: status.auditLatest ?? prior?.newestEntry ?? null }
    if (valid(status.auditPending)) { use.waiting = status.auditPending; use.confirmed = now() }
    this.save("audit.serviceUse." + id, use)
    for (const row of status.auditFailures ?? (status.auditFailure ? [status.auditFailure] : [])) this.gap(id, "windows-service", row.count, row)
  }
  disconnect(id: string, denied: boolean) {
    const use = this.service(id) ?? { ...unknownQueue, firstSeen: now(), newestEntry: null }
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
    if (previous?.linked && previous.link !== link && previous.waiting !== 0) this.gap(id, "cloud", previous.waiting)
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
    if (cloud.link !== current?.link) return current && { linked: current.linked, readable: false, confirmed: current.confirmed, waiting: current.waiting }
    cloud.readable = !!status && valid(status.auditPending) && !status.auditStatusUnavailable && !status.auditScanIncomplete && !status.auditOlderUnchecked
    if (status && status.auditReceiptFailed && status.lastRunAt && Number.isFinite(Date.parse(status.lastRunAt))) {
      this.gap(id, "cloud", 1, { count: 1, first: status.lastRunAt, last: status.lastRunAt })
    }
    if (status && cloud.readable) {
      cloud.waiting = status.auditPending! + (status.auditOlderPending ?? 0)
      cloud.confirmed = now()
      this.save(key, cloud)
    }
    return { linked: cloud.linked, readable: cloud.readable, confirmed: cloud.confirmed, waiting: cloud.waiting }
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
