import { AUDIT_ARCHIVE_FILE, AUDIT_ARCHIVE_FIRST_SLICE_MS, AUDIT_ARCHIVE_HISTORY_MS, AUDIT_ARCHIVE_MAX_BYTES, AUDIT_ARCHIVE_MAX_SLICE_MS, AUDIT_ARCHIVE_OVERLAP_MS, AUDIT_ARCHIVE_SEARCH_MS, auditArchive, auditArchiveWindow, type AuditArchive, type AuditArchiveEntry } from "../../shared/intune/audit-archive"
import { BACKUP_OWNER_FILE } from "../../shared/constants"
import { stoppedEarly } from "../../shared/intune/backup-status"
import { parseBackupName } from "../../shared/intune/backup-names"
import { createHash } from "node:crypto"
import type { BlobListing, BlobWriter } from "./blob-writer"
import { ListPageLimitError, type GraphSession } from "./graph-session"
import { RetryDelayError } from "../graph-retry"
import { GRAPH, GraphError, GraphUnansweredError, RequestTimeoutError, StorageError, TokenError } from "./request"

const DAY_MS = 24 * 60 * 60_000
const MIN_SLICE_MS = 1_000
/** A slice longer than a day that needs more pages is read in shorter ones, before Graph refuses and all of it is lost. */
const LONG_SLICE_PAGES = 4
const timestamp = (time: number) => new Date(time).toISOString()

class ArchiveError extends Error {}
class ArchiveSizeError extends ArchiveError {
  constructor() { super("The Intune audit archive reached its size limit.") }
}

class SearchEndedError extends Error {}

/** The archive a manifest names, or an error when the file is missing, changed or invalid. */
export function verifiedAuditArchive(bytes: Buffer | null | undefined, entry: unknown): AuditArchive {
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== (entry as { sha256?: unknown } | null)?.sha256) throw new Error("The Intune audit archive does not match the backup manifest")
  return auditArchive(JSON.parse(bytes.toString("utf8")), entry)
}

export function auditArchiveFailure(error: unknown): string {
  if (error instanceof GraphError) {
    if (error.status === 403) return "Microsoft Graph returned 403 for the Intune audit log. The app needs DeviceManagementApps.Read.All and your account an Intune role that can read it."
    return `Microsoft Graph returned HTTP ${error.status} for the Intune audit log.`
  }
  if (error instanceof RequestTimeoutError || (error instanceof Error && error.name === "TimeoutError")) return "The Intune audit archive timed out."
  if (error instanceof ArchiveError) return error.message
  if (error instanceof StorageError) return "The audit archive could not access backup storage."
  if (error instanceof TokenError) return "The audit archive could not sign in."
  return "The Intune audit archive could not be read or saved."
}

export async function archiveIntuneAudit(
  storage: Pick<BlobWriter, "readJson"> & { readHashed(name: string): Promise<{ value: unknown; sha256: string }>; list(prefix: string): Promise<Pick<BlobListing, "prefixes">>; put(name: string, body: string): Promise<void> },
  graph: Pick<GraphSession, "pages">,
  tenantId: string,
  folder: string,
  started: Date,
  options: { signal?: AbortSignal; maxBytes?: number; searchMs?: number; note?: (message: string) => void } = {},
): Promise<AuditArchiveEntry | undefined> {
  const { signal, maxBytes = AUDIT_ARCHIVE_MAX_BYTES, searchMs = AUDIT_ARCHIVE_SEARCH_MS, note = () => {} } = options
  const end = started.getTime()
  const historyStart = end - AUDIT_ARCHIVE_HISTORY_MS
  let start = historyStart
  let checkpoint: number | undefined
  /** The latest end of archives from before the history Intune keeps. */
  let expired: number | undefined
  /** Whether no older archive can reach further than the checkpoint. Not after a wrong clock or a search that missed some. */
  let settled = false
  let searchIncomplete = false as boolean
  const unchecked = () => { if (!settled) searchIncomplete = true }
  const seen = new Set<string>()
  const { prefixes } = await storage.list("backup-")
  // Ordinary backups only, as in the runbook: item retries never hold an archive, and their names do not sort by time.
  const candidates = [...new Set(prefixes)].filter(prefix => /^backup-\d/.test(prefix)).sort().reverse()
  const searchEnd = Date.now() + searchMs
  /** A slow read ends with the search, so there is always time left to read events. */
  const inTime = <T>(read: Promise<T>) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SearchEndedError()), Math.max(0, searchEnd - Date.now()))
    read.then(resolve, reject).finally(() => clearTimeout(timer))
  })
  // Saving some events again is better than never getting past a long history without an archive.
  let endedEarly = false as boolean
  const stopped = (name: string) => {
    endedEarly = true
    unchecked()
    note(checkpoint === undefined
      ? `Stopped looking for an earlier Intune audit archive at ${name}. The archive starts with the whole history.`
      : `Stopped looking for Intune audit events that are already saved at ${name}. Some may be saved again.`)
  }
  for (const prefix of candidates) {
    const name = prefix.replace(/\/$/, "")
    if (name === folder) continue
    const time = Date.parse(parseBackupName(name)?.timestamp ?? "")
    if (!Number.isFinite(time)) continue
    // Without a checkpoint the search goes on past the history, to say which events were missed since the last archive.
    if (time + 999 < start && checkpoint !== undefined) break
    signal?.throwIfAborted()
    if (Date.now() >= searchEnd) {
      stopped(name)
      break
    }

    let metadata: Record<string, unknown> | null
    try {
      metadata = await inTime(storage.readJson(`${prefix}metadata.json`))
    } catch (error) {
      if (error instanceof SearchEndedError) {
        stopped(name)
        break
      }
      note(`Skipped ${name} for the Intune audit checkpoint: its backup metadata could not be read.`)
      unchecked()
      continue
    }
    if (!metadata) {
      // A recent claim from this tenant can still commit a competing checkpoint.
      if (time >= end - 6 * 60 * 60_000) {
        const owner = await inTime(storage.readJson(`${prefix}${BACKUP_OWNER_FILE}`)).catch(() => null)
        // Only a run that says it archives is worth leaving the events to.
        if (String(owner?.TenantId).toLowerCase() === tenantId.toLowerCase() && owner?.ArchivesIntuneAudit === true) {
          // Of two runs at the same time the one that started first keeps the audit log, so they never save it twice.
          if (name > folder) continue
          note("Another backup is still running, so this one leaves the Intune audit log to it.")
          return undefined
        }
      }
      note(`Skipped ${name} for the Intune audit checkpoint: its backup metadata is missing.`)
      continue
    }
    // An imported backup comes from a file somebody chose, and a failed one can be cleaned up, so neither decides which events count as saved.
    if (stoppedEarly(metadata.Status) || String(metadata.TenantId).toLowerCase() !== tenantId.toLowerCase() || metadata.AuditArchive === undefined || metadata.Import !== undefined) continue
    const previous = auditArchiveWindow(metadata.AuditArchive)
    if (!previous) {
      note(`Skipped ${name} for the Intune audit checkpoint: its archive window is invalid.`)
      continue
    }
    const to = Date.parse(previous.to)
    if (to < start) {
      if (checkpoint === undefined) {
        // Only an intact file shows until when events were saved.
        try {
          const saved = await inTime(storage.readHashed(`${prefix}${AUDIT_ARCHIVE_FILE}`))
          if (saved.sha256 !== (metadata.AuditArchive as { sha256?: unknown }).sha256) throw new ArchiveError("The saved Intune audit archive was changed.")
          auditArchive(saved.value, previous)
        } catch (error) {
          if (error instanceof SearchEndedError) {
            stopped(name)
            break
          }
          note(`Skipped ${name} for the Intune audit checkpoint: its archive is missing or unreadable.`)
          unchecked()
          continue
        }
        if (expired === undefined || to > expired) expired = to
      }
      // Its name says more than its archive holds, so older names can still reach further.
      const misleading = metadata.AuditArchiveClockAhead === true || (metadata.AuditArchive as AuditArchiveEntry).searchIncomplete === true
      if (misleading || (checkpoint !== undefined && !settled)) continue
      break
    }
    // A backup that started later was faster and saved everything up to its own start. A start that is still ahead comes from a wrong clock.
    if (to >= end && name > folder && to <= time + 999 && time <= Date.now()) {
      try {
        const saved = await inTime(storage.readHashed(`${prefix}${AUDIT_ARCHIVE_FILE}`))
        if (saved.sha256 !== (metadata.AuditArchive as { sha256?: unknown }).sha256) throw new ArchiveError("The saved Intune audit archive was changed.")
        auditArchive(saved.value, previous)
        note(`${name} started later and already saved the Intune audit events of this backup.`)
        return undefined
      } catch (error) {
        if (error instanceof SearchEndedError) {
          stopped(name)
          break
        }
      }
      note(`Skipped ${name} for the Intune audit checkpoint: its archive is missing or unreadable.`)
      unchecked()
      continue
    }
    if (to >= end) {
      note(`Skipped ${name} for the Intune audit checkpoint: its archive window ends after this backup started.`)
      continue
    }
    // Usually the first one found. A backup made with a clock that was ahead has a later name than its archive reaches.
    const latest = checkpoint === undefined || to > checkpoint
    const overlapStart = latest ? Math.max(historyStart, to - AUDIT_ARCHIVE_OVERLAP_MS) : start
    try {
      const saved = await inTime(storage.readHashed(`${prefix}${AUDIT_ARCHIVE_FILE}`))
      if (saved.sha256 !== (metadata.AuditArchive as { sha256?: unknown }).sha256) throw new ArchiveError("The saved Intune audit archive was changed.")
      const archive = auditArchive(saved.value, previous)
      const ids = []
      for (const event of archive.value) {
        const at = Date.parse(String(event.activityDateTime))
        if (!Number.isFinite(at)) throw new ArchiveError("Invalid saved Intune audit event.")
        if (at >= overlapStart && at <= to) ids.push(String(event.id))
      }
      for (const id of ids) seen.add(id)
    } catch (error) {
      if (error instanceof SearchEndedError) {
        stopped(name)
        break
      }
      note(`Skipped ${name} for the Intune audit checkpoint: its archive is missing or unreadable.`)
      unchecked()
      continue
    }
    if (latest) {
      checkpoint = to
      start = overlapStart
      settled = metadata.AuditArchiveClockAhead !== true && (metadata.AuditArchive as AuditArchiveEntry).searchIncomplete !== true
      // It holds every saved event of the overlap itself, the first moment included, so older archives add nothing.
      if (settled && Date.parse(previous.from) + AUDIT_ARCHIVE_OVERLAP_MS < start) break
    }
  }

  // Not when the search ended early: an archive nobody read can still hold those events.
  if (checkpoint === undefined && expired !== undefined && !endedEarly) note(`The last Intune audit archive ended ${timestamp(expired)}. Intune no longer has the events between then and ${timestamp(start)}, so they are not archived.`)

  const events: string[] = []
  let bytes = 256 // Reserve space for the JSON envelope and its window.
  let cursor = start
  // Slices start small and double, so a busy first day still leaves something saved for the next backup to go on from.
  let sliceMs = AUDIT_ARCHIVE_FIRST_SLICE_MS
  let maxSliceMs = AUDIT_ARCHIVE_MAX_SLICE_MS
  while (cursor < end) {
    const sliceEnd = Math.min(cursor + sliceMs, end)
    const upper = sliceEnd === end ? "le" : "lt"
    const filter = encodeURIComponent(`activityDateTime ge ${timestamp(cursor)} and activityDateTime ${upper} ${timestamp(sliceEnd)}`)
    const long = sliceEnd - cursor > DAY_MS
    const slice = new Map<string, string>()
    let sliceBytes = 0
    try {
      signal?.throwIfAborted()
      for await (const page of graph.pages(`${GRAPH}/beta/deviceManagement/auditEvents?$filter=${filter}&$top=1000`, long ? { maxPages: LONG_SLICE_PAGES } : {})) {
        signal?.throwIfAborted()
        for (const event of page) {
          const at = Date.parse(String(event?.activityDateTime))
          if (typeof event?.id !== "string" || !event.id || !Number.isFinite(at)) throw new ArchiveError("Invalid Intune audit event.")
          if (at < cursor || (upper === "lt" ? at >= sliceEnd : at > sliceEnd) || seen.has(event.id) || slice.has(event.id)) continue
          const json = JSON.stringify(event)
          sliceBytes += Buffer.byteLength(json) + 1
          if (bytes + sliceBytes > maxBytes) throw new ArchiveSizeError()
          slice.set(event.id, json)
        }
      }
      signal?.throwIfAborted()
    } catch (error) {
      const size = error instanceof ArchiveSizeError || error instanceof ListPageLimitError
      const timedOut = signal?.aborted || error instanceof RequestTimeoutError || (error instanceof Error && error.name === "TimeoutError")
      const refused = !timedOut && (error instanceof GraphError || error instanceof GraphUnansweredError || error instanceof RetryDelayError || error instanceof TokenError)
      if (!size && !timedOut && !refused) throw error
      if (size && long) {
        // Whole days, so a busy day ends the archive no earlier than it has to.
        sliceMs = maxSliceMs = Math.max(1, Math.floor((sliceEnd - cursor) / 4 / DAY_MS)) * DAY_MS
        continue
      }
      if (cursor > Math.max(start, checkpoint ?? start)) {
        if (refused) note(`Reading the Intune audit log stopped ${error instanceof GraphError ? `with HTTP ${error.status}` : error instanceof RetryDelayError ? "because Microsoft Graph asked for a longer pause" : error instanceof TokenError ? "because the sign-in ended" : "because Microsoft Graph did not answer"}. The events read before that are saved, and the next backup continues from there.`)
        break
      }
      if (!size || sliceEnd - cursor <= MIN_SLICE_MS) throw error
      // An unusually dense start can still advance the checkpoint in a smaller interval.
      sliceMs = Math.max(MIN_SLICE_MS, Math.floor((sliceEnd - cursor) / 2))
      maxSliceMs = DAY_MS
      continue
    }
    for (const [id, json] of slice) {
      seen.add(id)
      events.push(json)
    }
    bytes += sliceBytes
    cursor = sliceEnd
    sliceMs = Math.min(maxSliceMs, sliceMs * 2)
  }

  const window = { from: timestamp(start), to: timestamp(cursor), count: events.length }
  const body = `{"window":${JSON.stringify(window)},"value":[${events.join(",")}]}`
  await storage.put(`${folder}/${AUDIT_ARCHIVE_FILE}`, body)
  return { ...window, sha256: createHash("sha256").update(body).digest("hex"), ...(searchIncomplete ? { searchIncomplete } : {}) }
}
