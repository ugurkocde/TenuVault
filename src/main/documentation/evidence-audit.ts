import { DocumentationError } from "./errors"
import { AuditEventType, AuditResult, type AuditLogEntry } from "../../portal/lib/audit/types"
import type { KnownGap } from "../../shared/audit-coverage"
import { readBytesCapped } from "../../shared/capped-body"
import type { DocumentSource } from "../../shared/documentation"
import {
  AUDIT_ARCHIVE_FILE,
  AUDIT_ARCHIVE_MAX_BYTES,
  auditArchive,
  auditArchiveWindow,
} from "../../shared/intune/audit-archive"
import { isBackupName } from "../../shared/intune/backup-names"
import { mainAuditSink } from "../api/audit-sink"
import { Chapter, check, choice, count, day, iso, type Period, sha, time } from "./evidence-history"

function actor(p: Period, name: unknown) {
  if (typeof name !== "string" || !name.trim()) return { actorAvailable: false }
  return p.input.request.includeActors ? { actor: name.slice(0, 128) } : { actorAvailable: true }
}

export async function auditHistory(p: Period) {
  const { audit, storage } = p.input
  const trail = new Chapter(
    "TenuVault audit trail",
    "Missing or empty storage cannot establish continuous coverage. Service and cloud queues were not contacted.",
  )
  // AuditSink.coverage repairs damaged queues and migrates legacy markers. Read
  // only the tenant's persisted gap ledger and the non-mutating queue count.
  const ledger = p.load<KnownGap[]>(trail, "audit.gaps." + p.tenant, false, "Audit gap ledger")
  check(ledger === undefined || (Array.isArray(ledger) && ledger.length <= 5000))
  const gaps = []
  for (const gap of ledger ?? []) {
    if (gap.range && (time(gap.range.last) < p.start || time(gap.range.first) >= p.end)) continue
    gaps.push({
      id: p.ref(gap.id),
      source: choice(gap.source, ["desktop", "windows-service", "service", "cloud", "device", "queue"]),
      count: gap.count === null ? null : count(gap.count),
      noticed: iso(time(gap.noticed)),
      range: gap.range ? { first: iso(time(gap.range.first)), last: iso(time(gap.range.last)) } : null,
      acceptedAt: gap.accepted ? iso(time(gap.accepted.at)) : null,
    })
  }
  if (gaps.length)
    trail.warnings.add(
      `${gaps.length} known recording gaps, including ${gaps.filter((g) => g.acceptedAt).length} acknowledged.`,
    )
  let pending: number | null = null
  try {
    pending = mainAuditSink()?.pendingForTenant(p.tenant) ?? null
  } catch {
    /* Queue state remains unknown. */
  }
  if (pending !== 0)
    trail.warnings.add(
      pending === null ? "Pending desktop delivery is unknown." : `${pending} desktop events await delivery.`,
    )
  const excluded = new Set<string>()
  const windows = []
  if (!audit) trail.warnings.add("Audit storage is inaccessible.")
  else {
    audit.reportReadGaps = true
    for (let start = p.start; start < p.end; start += 90 * day) {
      storage.signal.throwIfAborted()
      const end = Math.min(start + 90 * day, p.end)
      const window = { start: iso(start), endExclusive: iso(end) }
      let entries: AuditLogEntry[]
      try {
        entries = await audit.queryAllLogs(
          { tenantId: p.tenant, requireTenantStamp: true, startDate: new Date(start), endDate: new Date(end - 1) },
          excluded,
        )
      } catch {
        storage.signal.throwIfAborted()
        windows.push({ ...window, unavailable: true })
        trail.warnings.add("One or more audit windows were inaccessible.")
        continue
      }
      check(entries.length <= 20_000 && excluded.size <= 20_000)
      windows.push({ ...window, returned: entries.length })
      for (const e of entries) {
        if (!e.user.tenantId) {
          excluded.add(e.id)
          continue
        }
        p.owner(e.user.tenantId)
        const at = time(e.timestamp)
        if (at < start || at >= end) continue
        trail.add({
          id: p.ref(e.id),
          at: iso(at),
          type: choice(e.eventType, Object.values(AuditEventType)),
          result: choice(e.result, Object.values(AuditResult)),
          cleanup: e.action === "Clean up audit trail",
          incompleteDetails: e.job?.detailsIncomplete === true,
          ...actor(p, e.user.name),
        })
      }
    }
    if (audit.auditRead.unreadable || audit.auditRead.partialRead)
      trail.warnings.add("Some audit storage could not be read.")
    if (excluded.size) trail.warnings.add(`${excluded.size} unassigned audit events excluded.`)
  }
  return {
    trail,
    coverage: {
      windows,
      gaps,
      pending,
      unassigned: excluded.size,
      unreadable: audit?.auditRead.unreadable ?? null,
      partialRead: audit?.auditRead.partialRead ?? null,
    },
  }
}

export async function intuneHistory(p: Period, sources: DocumentSource[]) {
  const intune = new Chapter(
    "Microsoft Intune audit archives",
    "Overlapping windows use stable event IDs. Actor names can be unavailable. Entra audit history is outside this source.",
  )
  const { storage } = p.input
  let budget = 64 * 1024 * 1024
  async function bytes(path: string, limit: number) {
    storage.signal.throwIfAborted()
    const response = await storage.read(path).catch(() => undefined)
    storage.signal.throwIfAborted()
    if (!response?.ok) {
      intune.warnings.add(response?.status === 404 ? "An archive source was absent." : "An archive source was inaccessible.")
      return
    }
    const value = await readBytesCapped(response, Math.min(budget, limit))
    check(value)
    budget -= value.length
    return value
  }
  const windows: Array<{ source: string; from: string; to: string; count: number; sha256: string; partial: boolean }> = []
  // A later backup can contain the final days of the requested period.
  const candidates = sources.filter((s) => time(s.capturedAt) >= p.start && !s.id.startsWith("backup-large-"))
  if (candidates.length > 48) intune.warnings.add("Only the first 48 eligible archive sources were checked.")
  for (const source of candidates.slice(0, 48)) {
    check(isBackupName(source.id))
    const data = await bytes(source.id + "/metadata.json", 8 * 1024 * 1024)
    if (!data) continue
    let metadata
    try {
      metadata = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(data))
    } catch {
      throw new DocumentationError("Corrupt Intune archive metadata.")
    }
    p.owner(metadata.TenantId)
    if (metadata.SourceTenantId !== undefined) p.owner(metadata.SourceTenantId)
    check(metadata.BackupFolder === undefined || metadata.BackupFolder === source.id)
    if (metadata.AuditArchiveWarning === true && time(source.capturedAt) < p.end)
      intune.warnings.add("A backup reported a failed Intune audit collection.")
    if (metadata.AuditArchive === undefined) continue
    if (
      metadata.Import !== undefined ||
      !metadata.Items ||
      typeof metadata.Items !== "object" ||
      Array.isArray(metadata.Items)
    ) {
      intune.warnings.add("Imported or unverified archive sources were excluded.")
      continue
    }
    check(
      /^(success|succeeded|completed|completedwithwarnings)$/i.test(metadata.Status) &&
        (!source.runId || source.runId === metadata.RunId),
    )
    const entry = metadata.AuditArchive
    const window = auditArchiveWindow(entry)
    check(window)
    const from = time(window.from),
      to = time(window.to)
    if (from >= p.end && !entry.searchIncomplete && !metadata.AuditArchiveClockAhead) break
    if (from >= p.end) continue
    if (to < p.start) continue
    const raw = await bytes(source.id + "/" + AUDIT_ARCHIVE_FILE, AUDIT_ARCHIVE_MAX_BYTES)
    if (!raw) throw new DocumentationError("A declared Intune archive could not be verified.")
    check(sha(Buffer.from(raw)) === entry.sha256)
    let archive
    try {
      archive = auditArchive(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(raw)), entry)
    } catch {
      throw new DocumentationError("Corrupt Intune audit archive.")
    }
    const { value } = archive
    check(value.length <= 50_000)
    const partial =
      metadata.AuditArchivePartial === true ||
      metadata.AuditArchiveClockAhead === true ||
      entry.searchIncomplete === true ||
      to < time(source.capturedAt) - 1000
    if (partial) intune.warnings.add("Some archive searches or collection windows may be incomplete.")
    windows.push({ source: source.id, from: iso(from), to: iso(to), count: value.length, sha256: entry.sha256, partial })
    for (const event of value) {
      if (event.tenantId !== undefined) p.owner(event.tenantId as string)
      const at = time(event.activityDateTime as string)
      check(at >= from && at <= to)
      if (at < p.start || at >= p.end) continue
      const result = typeof event.activityResult === "string" ? event.activityResult.toLowerCase() : "unknown"
      const who = event.actor as { userPrincipalName?: string; applicationDisplayName?: string } | undefined
      intune.add({
        id: p.ref(event.id as string),
        at: iso(at),
        result: ["success", "failure", "failed", "succeeded"].includes(result) ? result : "unknown",
        ...actor(p, who?.userPrincipalName ?? who?.applicationDisplayName),
      })
    }
  }
  let cursor = p.start
  for (const window of windows.toSorted((a, b) => time(a.from) - time(b.from))) {
    if (time(window.from) > cursor) break
    cursor = Math.max(cursor, time(window.to))
  }
  if (windows.length > 1 && windows.some((w, i) => i > 0 && w.from < windows[i - 1]!.to))
    intune.warnings.add("Archive windows overlap. Duplicate events were counted once.")
  if (cursor < p.end) intune.warnings.add("The available Intune archives do not cover the full period.")
  return { intune, windows }
}
