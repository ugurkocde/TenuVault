import { comparableSnapshot, sameSnapshot, withoutTokenSync } from "../../shared/intune/compare"
import { compareBackups, comparable, itemsOf, type ItemChange } from "../../shared/intune/backup-changes"
import { parseBackupName } from "../../shared/intune/backup-names"
import { manifestStatus, stoppedEarly } from "../../shared/intune/backup-status"
import { comparisonCoverage, comparisonReadNotices } from "../../shared/intune/backup-read-coverage"
import { assignmentsUnread, withoutUnreadAssignments } from "../../shared/intune/read"
import { typeForFolder, type Item, type Json } from "../../shared/intune/registry"
import type { Drift, DriftBackupRef } from "../../shared/intune/drift"
import { matchAuditEvents, publicAuditNote } from "../../shared/reports/change-report"
import { readAudit } from "../features/reports"
import type { GraphCall } from "../../portal/lib/policies/graph-restore"
import { redactionMarker } from "../../shared/redaction"
import { containsRedaction, redactMcpPayload, REDACTED } from "./redactor"
import { type BackupItem, type McpBackupReader } from "./backup-reader"
import { McpRequestError } from "./route-adapter"

type FieldChange = { field: string; oldValue: unknown; newValue: unknown }

// Backup comparisons, live status and restore predictions compare ordered snapshots, including descriptions and nested IDs.
// Drift reports intentionally ignore some of these fields and match array entries by key.
export function liveFields(before: Item, after: Item, maxBytes = 16 * 1024) {
  const changes: FieldChange[] = []
  function visit(oldValue: Json | undefined, newValue: Json | undefined, field: string) {
    if (oldValue === newValue || redactionMarker(oldValue) || redactionMarker(newValue) || changes.length > 50) return
    if (Array.isArray(oldValue) && Array.isArray(newValue)) {
      for (let i = 0; i < Math.max(oldValue.length, newValue.length); i++) {
        visit(oldValue[i], newValue[i], `${field}[${i}]`)
      }
    } else if (oldValue && newValue && typeof oldValue === "object" && typeof newValue === "object" &&
        !Array.isArray(oldValue) && !Array.isArray(newValue)) {
      for (const key of new Set([...Object.keys(oldValue), ...Object.keys(newValue)])) {
        visit(Object.hasOwn(oldValue, key) ? oldValue[key] : undefined, Object.hasOwn(newValue, key) ? newValue[key] : undefined,
          field ? `${field}.${key}` : key)
      }
    } else changes.push({ field, oldValue, newValue })
  }
  visit(comparableSnapshot(redactMcpPayload(withoutTokenSync(before)) as Json), comparableSnapshot(redactMcpPayload(withoutTokenSync(after)) as Json), "")
  if (!changes.length && !containsRedaction(before) && !containsRedaction(after) && !sameSnapshot(before, after)) changes.push({ field: "Redacted settings", oldValue: REDACTED, newValue: REDACTED })
  return limitFields(changes, maxBytes)
}

function limitFields(changes: FieldChange[], maxBytes: number) {
  let bytes = 0
  let valueOmitted = false
  const fields = []
  for (const change of changes.slice(0, 50)) {
    const field = { ...change, field: change.field.slice(0, 500) }
    const size = Buffer.byteLength(JSON.stringify(field))
    if (size > 2048) {
      valueOmitted = true
      field.oldValue = field.oldValue === REDACTED ? REDACTED : "[value omitted because it exceeds the MCP size limit]"
      field.newValue = field.newValue === REDACTED ? REDACTED : "[value omitted because it exceeds the MCP size limit]"
    }
    bytes += Buffer.byteLength(JSON.stringify(field))
    if (bytes > maxBytes) break
    fields.push(field)
  }
  return { fields, fieldsTruncated: changes.length > fields.length || valueOmitted }
}

export function assignmentDiff(type: Parameters<typeof assignmentsUnread>[0], before: Item, after: Item) {
  if (assignmentsUnread(type, before) || assignmentsUnread(type, after)) return { available: false }
  return { available: true, ...liveFields({ assignments: before.assignments ?? [] }, { assignments: after.assignments ?? [] }, 4096) }
}

type Change = { folder: string; itemId: string; change: ItemChange["change"]; displayName: string; baseBackupId: string }
type DiffOptions = { folder?: string; changeType?: ItemChange["change"] | "all"; includeFieldDiffs?: boolean; offset: number; limit: number }

function backupRef(id: string): DriftBackupRef {
  return { id, timestamp: parseBackupName(id)!.timestamp, trigger: null, status: "completed" }
}

async function actors(graph: GraphCall, tenantId: string, changes: Change[], target: string, byFolder: boolean) {
  if (!changes.length) return { actors: [] }
  const comparison = backupRef(target)
  const drifts = changes.map(change => ({
    id: `${change.folder}/${change.itemId}`, configId: change.itemId, configName: change.displayName,
    type: typeForFolder(change.folder)?.label ?? change.folder, backupFile: `${change.folder}/snapshot.json`,
    fromBackupTimestamp: backupRef(change.baseBackupId).timestamp,
  }) as Drift)
  const oldest = changes.map(change => change.baseBackupId).sort((a, b) => backupRef(a).timestamp.localeCompare(backupRef(b).timestamp))[0]!
  const audit = await readAudit({ graph: async () => graph }, tenantId, { baseline: backupRef(oldest), comparison, drifts })
  if ("error" in audit) return { actors: [], attributionWarning: "Graph audit events could not be read." }
  const events = audit.changes.sort((a, b) => a.at.localeCompare(b.at))
  const baselineByFolder = byFolder ? {} : undefined
  return {
    actors: drifts.flatMap(drift => {
      const match = matchAuditEvents(drift, events, { baselineByFolder }).at(-1)
      return match ? [{ id: drift.id, at: match.at, actor: match.actorUpn ?? match.actorAppName ?? null }] : []
    }),
    attributionWarning: publicAuditNote(audit.note),
  }
}

async function* compareIndexes(before: McpBackupReader, after: McpBackupReader, folder: string) {
  const left = before.items(folder)
  const right = after.items(folder)
  try {
    let a = await left.next()
    let b = await right.next()
    while (!a.done || !b.done) {
      if (b.done || (!a.done && a.value.itemId.toLowerCase() < b.value.itemId.toLowerCase())) {
        yield { entry: a.value as BackupItem, change: "removed" } as const
        a = await left.next()
      } else if (a.done || b.value.itemId.toLowerCase() < a.value.itemId.toLowerCase()) {
        yield { entry: b.value, change: "added" } as const
        b = await right.next()
      } else {
        yield { entry: b.value, change: a.value.fingerprint === b.value.fingerprint ? "unchanged" : "modified" } as const
        a = await left.next()
        b = await right.next()
      }
    }
  } finally {
    await Promise.all([left.return(undefined), right.return(undefined)])
  }
}

export async function diffBackupPage(
  after: McpBackupReader,
  pairs: Array<{ before: McpBackupReader; folders?: ReadonlySet<string> }>,
  options: DiffOptions,
  tenantId: string,
  signal: AbortSignal,
  attribution?: () => Promise<GraphCall | null>,
) {
  const warnings = new Set<string>()
  const summary = { added: 0, removed: 0, modified: 0, unchanged: 0 }
  const changes: Array<Change & { fields?: ReturnType<typeof liveFields>["fields"]; fieldsTruncated?: boolean }> = []
  let matches = 0
  let detailed = 0
  let fieldBytes = 0

  const add = async (before: McpBackupReader, change: ItemChange["change"] | "unchanged", folder: string, itemId: string, displayName: string) => {
    const hidden = [before, after].some(reader => Array.isArray(reader.metadata.RedactedFolders) && reader.metadata.RedactedFolders.includes(folder))
    if (hidden && change === "modified") {
      warnings.add("Redacted values were not compared.")
      const [old, next] = await Promise.all([before.find({ folder, itemId }), after.find({ folder, itemId })])
      if (!old || !next) return
      const [left, right] = await Promise.all([before.snapshot(old), after.snapshot(next)])
      if (!liveFields(...withoutUnreadAssignments(typeForFolder(folder), left, right)).fields.length) return
    }
    summary[change]++
    if (change === "unchanged" || (options.changeType && options.changeType !== "all" && change !== options.changeType)) return
    if (matches++ < options.offset || changes.length === options.limit) return
    const row: typeof changes[number] = { folder, itemId, change, displayName, baseBackupId: before.backupId }
    changes.push(row)
    if (change !== "modified" || options.includeFieldDiffs === false) return
    if (detailed >= 50 || fieldBytes >= 128 * 1024) { row.fieldsTruncated = true; return }
    detailed++
    try {
      const old = await before.find(row)
      const next = await after.find(row)
      if (!old || !next) { row.fieldsTruncated = true; return }
      const [oldItem, newItem] = await Promise.all([before.snapshot(old), after.snapshot(next)])
      const compared = liveFields(...withoutUnreadAssignments(typeForFolder(folder), oldItem, newItem))
      const size = Buffer.byteLength(JSON.stringify(compared))
      if (fieldBytes + size > 128 * 1024) { row.fieldsTruncated = true; return }
      fieldBytes += size
      Object.assign(row, compared)
    } catch {
      signal.throwIfAborted()
      row.fieldsTruncated = true
      warnings.add("Some changed snapshots could not be read.")
    }
  }

  for (const { before, folders } of pairs) {
    if (stoppedEarly(manifestStatus(before.metadata)) || stoppedEarly(manifestStatus(after.metadata)) ||
        (!comparable(before.metadata) && !Object.keys(before.indexes).length) ||
        (!comparable(after.metadata) && !Object.keys(after.indexes).length)) throw new McpRequestError(409, "Both backups need readable fingerprints.")
    const coverage = comparisonCoverage(before.metadata, after.metadata)
    if (!folders) for (const warning of comparisonReadNotices({ unknownTypes: coverage.unknown, legacyReadFailure: coverage.legacyReadFailure })) warnings.add(warning)
    const shared = [...(folders ?? coverage.shared)].filter(folder => !options.folder || folder === options.folder)
    const ordinary = new Set(shared.filter(folder => !Object.hasOwn(before.indexes, folder) && !Object.hasOwn(after.indexes, folder)))
    const changed = compareBackups(before.metadata, after.metadata, ordinary)
    const beforeCount = Object.keys(itemsOf(before.metadata) ?? {}).filter(key => ordinary.has(key.split("/")[0]!)).length
    summary.unchanged += beforeCount - changed.filter(change => change.change !== "added").length
    for (const { folder, id, change, file } of changed) {
      signal.throwIfAborted()
      await add(before, change, folder, id, file?.replace(/\.json$/, "").slice(0, 512) ?? id)
    }
    for (const folder of shared) {
      if (ordinary.has(folder)) continue
      if (!before.indexes[folder]?.complete || !after.indexes[folder]?.complete) {
        warnings.add(`Inventory not compared: ${folder}.`)
        continue
      }
      for await (const { entry, change } of compareIndexes(before, after, folder)) {
        signal.throwIfAborted()
        await add(before, change, folder, entry.itemId, entry.displayName)
      }
    }
  }

  const next = options.offset + changes.length
  const graph = attribution && changes.length ? await attribution() : null
  return {
    summary, changes, warnings: [...warnings], nextOffset: next < matches ? next : null,
    ...(graph ? await actors(graph, tenantId, changes, after.backupId, pairs.some(pair => !!pair.folders))
      : attribution && changes.length ? { attributionWarning: "Change attribution requires a delegated AuditLog.Read.All grant." } : {}),
  }
}
