import { historyTransportFailed } from '../../../shared/managed-access'
import { LOCAL_STORAGE_PREFIX } from '../../../shared/constants'
import { randomUUID } from 'node:crypto'
import { auditId, mcpExecutionContext, projectEntry, projectItem } from './projection'
import { acknowledgeEvent, acknowledgeEvents, pendingEvents, queueEvent, readyForDelivery } from './outbox'
import { BlobListError, decodeXml, listBlobPages } from '../storage/list'
import { mapLimit } from '../../../shared/map-limit'
import { MetadataCache } from '../storage/metadata-cache'
import { blobPath } from '../../../shared/security'
import { entriesForTenant } from './export'
import { auditDateFilter, defaultAuditDateRange } from './date-range'
import { 
  AuditLogEntry,
  AuditJobItem,
  AuditUser,
  AuditLogFilter, 
  AuditLogStats,
  AuditEventType,
  getEventTypeDisplay,
  AuditSeverity,
  AuditResult 
} from './types'

const DETAIL_PAGE_SIZE = 100
const MAX_DETAIL_PAGES = 1000
const AUDIT_CONTAINER = 'audit-logs'
const RETENTION_DAYS = 90 // Keep logs for 90 days
export const MAX_AUDIT_RANGE_DAYS = 90
export const AUDIT_READ_CONCURRENCY = 6
export class AuditConflictError extends Error {}
export class AuditRangeError extends Error {}
export class AuditContainerMissingError extends Error {
  constructor() { super('The audit container is missing. Rerun the Azure storage setup.') }
}
interface AuditBlob { name: string; dayPath: string; timestamp: number | null; version: string }
const readCaches = new WeakMap<typeof fetch, MetadataCache<(AuditLogEntry | null)[]>>()

const isRecord = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value)
const validItems = (items: unknown, limit = Infinity): items is AuditJobItem[] => Array.isArray(items) && items.length <= limit &&
  items.every(item => isRecord(item) && typeof item.folder === 'string' && typeof item.outcome === 'string')

/** Older writers omitted display fields. Preserve their tenant stamp and never infer a missing one. */
function storedEntry(entry: AuditLogEntry): AuditLogEntry | null {
  if (typeof entry?.id !== 'string' || !entry.id ||
    typeof entry.timestamp !== 'string' || !Number.isFinite(Date.parse(entry.timestamp)) ||
    typeof entry.eventType !== 'string' || !entry.eventType) return null
  const { resource, user, job, context } = entry
  if (!isRecord(resource) || typeof resource.type !== 'string' ||
    (user != null && !isRecord(user)) || (user?.tenantId !== undefined && typeof user.tenantId !== 'string') ||
    (job != null && (!isRecord(job) || (job.items !== undefined && !validItems(job.items)))) ||
    (entry.tags != null && !Array.isArray(entry.tags))) return null
  const labels = [entry.action, resource.id, resource.name, user?.id, user?.email, user?.name,
    context?.correlationId, entry.severity, entry.result]
  if (labels.some(label => label != null && typeof label !== 'string')) return null
  return {
    ...entry, action: entry.action ?? getEventTypeDisplay(entry.eventType),
    resource: { ...resource, id: resource.id ?? '', name: resource.name ?? '' },
    user: { ...user, id: user?.id ?? 'unknown', name: user?.name ?? 'Unknown user', email: user?.email ?? '' },
  }
}

/** Listings, stats and exports share one budget for each storage account. */
const readLimiters = new Map<string, { active: number; waiting: Array<() => void> }>()
async function limitRead<T>(account: string, run: () => Promise<T>): Promise<T> {
  const key = account.toLowerCase()
  let limiter = readLimiters.get(key)
  if (!limiter) { limiter = { active: 0, waiting: [] }; readLimiters.set(key, limiter) }
  if (limiter.active >= AUDIT_READ_CONCURRENCY) await new Promise<void>(resolve => limiter.waiting.push(resolve))
  else limiter.active++
  try {
    return await run()
  } finally {
    const next = limiter.waiting.shift()
    if (next) next()
    else if (--limiter.active === 0) readLimiters.delete(key)
  }
}

interface StorageCredentials {
  storageAccountName: string
  accessToken: string
  fetch?: typeof fetch
  provisionContainer?: boolean
}

interface AuditLogFile {
  date: string
  entries: AuditLogEntry[]
  version: string
  metadata: {
    createdAt: string
    lastModified: string
    entryCount: number
    compressed?: boolean
  }
}

function unreadableEvent(status: number) {
  return new Error(`Audit history is unavailable: an event file could not be read (${status})`)
}

function sharedGaps(listing: string) {
  return [...listing.matchAll(/<SharedUnreadable>(\d+)<\/SharedUnreadable>/g)]
    .reduce((sum, match) => sum + Number(match[1]), 0)
}

export class AuditStorageService {
  private credentials: StorageCredentials

  constructor(credentials: StorageCredentials) {
    this.credentials = credentials
  }

  private get fetch(): typeof fetch { return this.credentials.fetch ?? fetch }

  private getBaseUrl(): string {
    return `https://${this.credentials.storageAccountName}.blob.core.windows.net`
  }

  private getHeaders(): HeadersInit {
    return {
      'x-ms-version': '2021-12-02',
      'x-ms-date': new Date().toUTCString(),
      'Authorization': `Bearer ${this.credentials.accessToken}`,
      'Content-Type': 'application/json',
    }
  }

  /**
   * URL of a listing-derived blob, refused unless it resolves inside the audit container.
   * blobPath rejects dot segments first, which URL parsing would otherwise resolve to another blob.
   */
  private blobUrl(name: string): string {
    const url = new URL(`${this.getBaseUrl()}/${AUDIT_CONTAINER}/${blobPath(name)}`)
    if (!url.pathname.startsWith(`/${AUDIT_CONTAINER}/`) || url.pathname.length === AUDIT_CONTAINER.length + 2) {
      throw new Error('Audit blob name resolves outside the audit container')
    }
    return url.href
  }

  private getLogFilePath(date: Date): string {
    const year = date.getUTCFullYear()
    const month = String(date.getUTCMonth() + 1).padStart(2, '0')
    const day = String(date.getUTCDate()).padStart(2, '0')
    return `${year}/${month}/${day}/audit-log-${year}${month}${day}.json`
  }

  private getDateRange(startDate: Date, endDate: Date): Date[] {
    const dates: Date[] = []
    const currentDate = new Date(startDate)
    const lastDate = new Date(endDate)
    currentDate.setUTCHours(0, 0, 0, 0)
    lastDate.setUTCHours(0, 0, 0, 0)
    // Older writers grouped events by local day, which can neighbor their UTC day.
    currentDate.setUTCDate(currentDate.getUTCDate() - 1)
    lastDate.setUTCDate(lastDate.getUTCDate() + 1)

    while (currentDate <= lastDate) {
      dates.push(new Date(currentDate))
      currentDate.setUTCDate(currentDate.getUTCDate() + 1)
    }
    
    return dates
  }

  async ensureContainerExists(): Promise<void> {
    const url = `${this.getBaseUrl()}/${AUDIT_CONTAINER}?restype=container`
    
    const check = await this.fetch(url, { method: 'HEAD', headers: this.getHeaders() })
    if (check.ok) return
    if (check.status !== 404) throw new Error(`Audit storage is unavailable (${check.status})`)
    const created = await this.fetch(url, { method: 'PUT', headers: this.getHeaders() })
    if (!created.ok && created.status !== 409) throw new Error(`Audit container could not be created (${created.status})`)
  }

  async testProducerAccess(tenantId: string): Promise<boolean> {
    const prefix = `producer-tests/${tenantId.toLowerCase()}/backup-reader`
    const auditUrl = this.blobUrl(`${prefix}-${randomUUID()}.json`)
    const backupUrl = `${this.getBaseUrl()}/intune-backups/${blobPath(`${prefix}.json`)}`
    const canary = JSON.stringify({ tenantId, type: 'audit-access-test' })
    const request = (url: string, method: string, headers?: HeadersInit, body?: string) =>
      this.fetch(url, { method, headers: { ...this.getHeaders(), ...headers }, body, signal: AbortSignal.timeout(15000) })
    // Only an ambiguous response to this fresh conditional create can be verified by readback.
    const created = await request(auditUrl, 'PUT', { 'x-ms-blob-type': 'BlockBlob', 'If-None-Match': '*' }, canary)
      .catch(() => undefined)
    if (created && !created.ok && created.status !== 0 && created.status !== 408 && created.status < 500) {
      throw new Error(`Audit storage test could not create a blob (${created.status})`)
    }
    const read = await request(auditUrl, 'GET')
    if (!read.ok || await read.text() !== canary) throw new Error('Audit storage test could not be verified')
    const backup = await request(backupUrl, 'PUT', { 'x-ms-blob-type': 'BlockBlob' }, canary)
    if (!backup.ok) throw new Error('Could not write the backup permission test blob')
    const probes = await Promise.all([
      request(auditUrl, 'PUT', { 'x-ms-blob-type': 'BlockBlob', 'If-Match': '*' }, canary),
      request(backupUrl, 'DELETE'),
    ])
    // Test audit deletion after overwrite, otherwise deletion could make the overwrite inconclusive.
    probes.push(await request(auditUrl, 'DELETE'))
    if (probes.some(result => result.ok)) throw new Error('The Backup Reader has excessive Azure Storage permissions. Remove grants that allow audit overwrite or blob deletion.')
    if (probes.some(result => result.status !== 403)) throw new Error('Azure Storage did not confirm that audit overwrite and blob deletion are denied.')
    return true
  }

  async writeLog(input: AuditLogEntry): Promise<void> {
    const projected = projectEntry(input)
    // MCP attribution is gated at ingestion only, so retries that re-project a stored
    // entry outside the MCP execution keep the label it was queued with.
    const entry = projected.context.userAgent === 'TenuVault Desktop (MCP)' && mcpExecutionContext()?.trigger !== 'mcp'
      ? { ...projected, context: { ...projected.context, userAgent: projected.job?.producer === 'cloud-runbook' ? 'TenuVault Cloud Backup' : 'TenuVault Desktop' } }
      : projected
    if (!/^[a-zA-Z0-9-]{1,128}$/.test(input.id) || !Number.isFinite(Date.parse(entry.timestamp))) {
      throw new Error('Audit event requires a valid ID and timestamp')
    }
    queueEvent(this.credentials.storageAccountName, entry)
    await this.deliver(entry)
  }

  async deliver(input: AuditLogEntry, acknowledge = true): Promise<void> {
    const entry = projectEntry(input)
    if (this.credentials.provisionContainer !== false) await this.ensureContainerExists()
    await this.uploadLog(entry)
    if (acknowledge) acknowledgeEvent(this.credentials.storageAccountName, entry.id)
  }

  private detailPath(entry: AuditLogEntry, index: number): string {
    if (!/^[a-zA-Z0-9-]{1,128}$/.test(entry.id)) throw new Error('Invalid audit detail identifier')
    return `job-details/${entry.timestamp.slice(0, 10)}/${entry.id}/${index}.json`
  }

  private async putImmutable(name: string, data: unknown, matches: (existing: any) => boolean, metadata?: HeadersInit): Promise<boolean> {
    const url = this.blobUrl(name)
    const response = await this.fetch(url, {
      method: 'PUT',
      headers: { ...this.getHeaders(), 'x-ms-blob-type': 'BlockBlob', 'If-None-Match': '*', ...metadata },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(15000),
    })
    if ([403, 409, 412].includes(response.status)) {
      // An add-only identity may be denied on an existing blob. Verify without replacing it.
      const existing = await this.fetch(url, { headers: this.getHeaders(), signal: AbortSignal.timeout(15000) })
      if (existing.ok) {
        if (matches(await existing.json())) return false
        throw new AuditConflictError('An audit event with this ID already exists and could not be verified')
      }
    }
    if (response.status === 404 && response.headers.get('x-ms-error-code') === 'ContainerNotFound') throw new AuditContainerMissingError()
    if (!response.ok) throw new Error(`Failed to write audit log (${response.status}); the event is queued for retry`)
    return true
  }

  private async uploadLog(entry: AuditLogEntry): Promise<void> {
    const items = entry.job?.items
    let root = entry
    if (items && items.length > DETAIL_PAGE_SIZE) {
      const detailPages = Math.ceil(items.length / DETAIL_PAGE_SIZE)
      if (detailPages > MAX_DETAIL_PAGES) throw new Error('Audit job exceeds the detail page limit')
      for (let index = 0; index < detailPages; index++) {
        const page = { tenantId: entry.user.tenantId, items: items.slice(index * DETAIL_PAGE_SIZE, (index + 1) * DETAIL_PAGE_SIZE) }
        await this.putImmutable(this.detailPath(entry, index), page, existing => JSON.stringify(existing) === JSON.stringify(page))
      }
      root = { ...entry, job: { ...entry.job!, items: undefined, detailPages } }
    }
    const date = new Date(root.timestamp)
    const name = this.eventPath(root)
    const file: AuditLogFile = { date: date.toISOString().slice(0, 10), entries: [root], version: '2.0',
      metadata: { createdAt: root.timestamp, lastModified: root.timestamp, entryCount: 1 } }
    await this.putImmutable(name, file,
      existing => Array.isArray(existing?.entries) && existing.entries.length === 1
        && JSON.stringify(projectEntry(existing.entries[0])) === JSON.stringify(root.desktopReceivedAt && existing.entries[0]?.desktopReceivedAt
          ? { ...root, desktopReceivedAt: existing.entries[0].desktopReceivedAt } : root),
      { 'x-ms-meta-audit_timestamp': root.timestamp, 'x-ms-meta-audit_entries': '1' })
  }

  private eventPath(entry: AuditLogEntry): string {
    return this.getLogFilePath(new Date(entry.timestamp)).replace('.json', `-event-${entry.id}.json`)
  }

  private async eventWasSaved(input: AuditLogEntry, strict = false): Promise<boolean> {
    const entry = projectEntry(input)
    const response = await this.fetch(this.blobUrl(this.eventPath(entry)), {
      headers: this.getHeaders(), signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) {
      if (strict && response.status !== 404) throw new Error(`Could not verify the original audit event (${response.status}).`)
      return false
    }
    const file = await response.json()
    if (!Array.isArray(file?.entries) || file.entries.length !== 1) return false
    const saved = projectEntry(file.entries[0])
    if (JSON.stringify(saved) === JSON.stringify(entry)) return true
    // An acknowledgement may have been lost after an administrator explicitly recovered it.
    if (entry.job?.producer !== 'backup-reader' || saved.job?.producerPrincipalId !== entry.user.id ||
      saved.user.tenantId !== entry.user.tenantId) return false
    const deliveredByPrincipalId = saved.job.deliveredByPrincipalId
    const recovered = projectEntry({
      ...entry, user: deliveredByPrincipalId ? entry.user : saved.user,
      job: { ...entry.job, producerPrincipalId: entry.user.id, deliveredByPrincipalId },
    })
    return JSON.stringify(saved) === JSON.stringify(recovered)
  }

  /** Explicit recovery of an immutable Reader event, preserving its original key and lineage. */
  async deliverReaderAsAdmin(input: AuditLogEntry, admin: AuditUser): Promise<void> {
    if (input.job?.producer !== 'backup-reader' || !input.user.tenantId) throw new Error('Expected a Backup Reader audit event')
    if (this.credentials.provisionContainer !== false) await this.ensureContainerExists()
    const entry = projectEntry({
      ...input,
      job: { ...input.job, producerPrincipalId: input.user.id, deliveredByPrincipalId: admin.id },
    })
    if (!await this.eventWasSaved(input, true)) {
      try { await this.uploadLog(entry) }
      catch (error) { if (!await this.eventWasSaved(input, true)) throw error }
    }
    acknowledgeEvent(this.credentials.storageAccountName, entry.id)
  }

  pendingCount(tenantId?: string): number {
    return pendingEvents(this.credentials.storageAccountName)
      .filter(entry => !tenantId || (this.credentials.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) && !entry.user.tenantId) || entry.user.tenantId?.toLowerCase() === tenantId.toLowerCase()).length
  }

  async retryPending(tenantId?: string): Promise<number> {
    const entries = pendingEvents(this.credentials.storageAccountName).filter(readyForDelivery)
      .filter(entry => !tenantId || (this.credentials.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) && !entry.user.tenantId) || entry.user.tenantId?.toLowerCase() === tenantId.toLowerCase()).slice(0, 100)
    const saved = new Set<string>()
    let writable = false
    try {
      if (entries.some(entry => entry.job?.producer !== 'backup-reader')) {
        await this.ensureContainerExists()
        writable = true
      }
    } catch { /* A granted read can still confirm an earlier delivery. */ }
    for (const entry of entries) {
      try {
        if (entry.job?.producer === 'backup-reader') {
          if (await this.eventWasSaved(entry)) saved.add(entry.id)
        } else if (writable) {
          await this.uploadLog(projectEntry(entry))
          saved.add(entry.id)
        }
      } catch { /* Retry remaining events independently. */ }
    }
    acknowledgeEvents(this.credentials.storageAccountName, saved)
    return this.pendingCount(tenantId)
  }

  private async withDetails(entry: AuditLogEntry): Promise<AuditLogEntry> {
    const count = entry.job?.detailPages
    if (!count) return entry
    const job = entry.job!
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_DETAIL_PAGES) {
      return { ...entry, job: { ...job, detailsIncomplete: true } }
    }
    const pages = await mapLimit(Array.from({ length: count }, (_, index) => index), AUDIT_READ_CONCURRENCY, index =>
      limitRead(this.credentials.storageAccountName, async () => {
        try {
          const response = await this.fetch(this.blobUrl(this.detailPath(entry, index)), { headers: this.getHeaders() })
          if (!response.ok) return null
          const page = await response.json()
          if (page.tenantId !== entry.user.tenantId || !validItems(page.items, DETAIL_PAGE_SIZE)) return null
          return page.items.map(projectItem)
        } catch (error) {
          if (historyTransportFailed(error)) throw error
          return null
        }
      }))
    return { ...entry, job: { ...job, items: pages.flatMap(page => page ?? []), detailsIncomplete: job.detailsIncomplete || pages.includes(null) || undefined } }
  }

  /** Separate inventory only. Never feed an unstamped entry into a tenant query. */
  async unassignedHistory(offset: number, limit: number) {
    if (this.credentials.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)) return { rows: [], total: 0, unreadable: 0 }
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new AuditRangeError('Invalid page')
    let listing: string
    try {
      listing = await listBlobPages(`${this.getBaseUrl()}/${AUDIT_CONTAINER}?restype=container&comp=list`, this.credentials.accessToken, undefined, this.fetch)
    } catch (error) {
      if (error instanceof BlobListError && error.status === 404 && !error.completedPages) return { rows: [], total: 0, unreadable: 0 }
      throw error
    }
    const blobs = [...listing.matchAll(/<Blob>[\s\S]*?<\/Blob>/g)].map(([xml]) => ({
      name: decodeXml(xml.match(/<Name>([^<]+)<\/Name>/)?.[1] ?? ''),
      version: xml.match(/<Etag>([^<]+)<\/Etag>/i)?.[1] ?? '',
    })).filter(({ name }) => name.endsWith('.json') && !/^(job-details|producer-tests)\//.test(name))
    const rows = new Map<string, AuditLogEntry>()
    let unreadable = sharedGaps(listing)
    await mapLimit(blobs, AUDIT_READ_CONCURRENCY, async ({ name, version }) => {
      try {
        const entries = await this.readLogBlob({ name, dayPath: name, timestamp: null, version }, () => { unreadable++ })
        for (const entry of entries) if (!entry.user.tenantId) rows.set(entry.id, entry)
      } catch (error) { if (historyTransportFailed(error)) throw error; unreadable++ }
    })
    return { total: rows.size, unreadable, rows: [...rows.values()]
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp) || a.id.localeCompare(b.id))
      .slice(offset, offset + limit) }
  }

  reportReadGaps = false
  readonly auditRead = { unreadable: 0, partialRead: false }

  async queryLogs(filter: AuditLogFilter, unassigned?: Set<string>): Promise<AuditLogEntry[]> {
    const offset = filter.offset ?? 0
    const limit = filter.limit ?? 100
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new AuditRangeError('Choose a limit from 1 to 1000 and a non-negative offset.')
    }
    const entries = await this.query(filter, offset + limit, unassigned)
    this.auditRead.partialRead ||= offset > 0 || entries.length > limit
    return mapLimit(entries.slice(offset, offset + limit), AUDIT_READ_CONCURRENCY, entry => this.withDetails(entry))
  }

  /** Complete matching history for exports and aggregates, independent of UI pagination. */
  async queryAllLogs(filter: AuditLogFilter, unassigned?: Set<string>): Promise<AuditLogEntry[]> {
    return mapLimit(await this.query(filter, undefined, unassigned), AUDIT_READ_CONCURRENCY, entry => this.withDetails(entry))
  }

  private async query(filter: AuditLogFilter, needed?: number, unassigned?: Set<string>): Promise<AuditLogEntry[]> {
    const defaultDates = auditDateFilter(defaultAuditDateRange())
    const startDate = filter.startDate || new Date(defaultDates.startDate!)
    const endDate = filter.endDate || new Date(defaultDates.endDate!)
    const startTime = startDate.getTime()
    const endTime = endDate.getTime()
    // Two hours allow full picker days across daylight saving transitions.
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || startTime > endTime || endTime - startTime > MAX_AUDIT_RANGE_DAYS * 86400_000 + 2 * 3600_000) {
      throw new AuditRangeError(`Choose a valid audit date range of at most ${MAX_AUDIT_RANGE_DAYS} days. Export longer history in separate ranges.`)
    }
    const dates = this.getDateRange(startDate, endDate)
    // A damaged encrypted header has no trustworthy date. Count it once per
    // inventory, even though each daily listing reports the same gap.
    let inventoryGaps = 0
    const listings = await mapLimit(dates, AUDIT_READ_CONCURRENCY, async (date): Promise<AuditBlob[]> => limitRead(this.credentials.storageAccountName, async () => {
      const dayPath = this.getLogFilePath(date)
      const listUrl = `${this.getBaseUrl()}/${AUDIT_CONTAINER}?restype=container&comp=list&include=metadata&prefix=${dayPath.replace('.json', '')}`
      try {
        const text = await listBlobPages(listUrl, this.credentials.accessToken, undefined, this.fetch)
        const unreadable = sharedGaps(text)
        inventoryGaps = Math.max(inventoryGaps, Number(/<SharedInventoryGaps>(\d+)</.exec(text)?.[1] ?? 0))
        if (unreadable || inventoryGaps) {
          if (!this.reportReadGaps || !unassigned) throw unreadableEvent(409)
          this.auditRead.unreadable += unreadable
        }
        return [...text.matchAll(/<Blob>[\s\S]*?<\/Blob>/g)].flatMap((match) => {
          const name = decodeXml(match[0].match(/<Name>([^<]+)<\/Name>/)?.[1] ?? '')
          if (!name) return []
          try { this.blobUrl(name) } catch { return [] }
          const timestamp = Date.parse(decodeXml(match[0].match(/<audit_timestamp>([^<]+)<\/audit_timestamp>/)?.[1] ?? ''))
          const single = /<audit_entries>1<\/audit_entries>/.test(match[0]) && name.includes('-event-')
          return [{ name, dayPath, timestamp: single && Number.isFinite(timestamp) ? timestamp : null,
            version: match[0].match(/<Etag>([^<]+)<\/Etag>/)?.[1] ?? '' }]
        })
      } catch (error) {
        if (error instanceof BlobListError && error.status === 404 && error.completedPages === 0) return []
        throw error
      }
    }))
    this.auditRead.unreadable += inventoryGaps
    const blobs = [...new Map(listings.flat().map((blob) => [blob.name, blob])).values()]
    const allEntries = new Map<string, AuditLogEntry>()
    const add = (blob: AuditBlob, entries: AuditLogEntry[]) => {
      for (const entry of entries) {
        if (filter.tenantId && !entry.user.tenantId && !this.credentials.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)) {
          const time = Date.parse(entry.timestamp)
          if (time >= startTime && time <= endTime) unassigned?.add(entry.id)
          continue
        }
        // A duplicate ID under a different tenant must not displace this tenant's entry.
        if (filter.tenantId && entry.user.tenantId && entry.user.tenantId.toLowerCase() !== filter.tenantId.toLowerCase()) continue
        // An upgrade retry under both local and UTC days still counts once.
        if (!allEntries.has(entry.id) || this.getLogFilePath(new Date(entry.timestamp)) === blob.dayPath) allEntries.set(entry.id, entry)
      }
    }
    const reportGap = unassigned && this.reportReadGaps ? () => { this.auditRead.unreadable++ } : undefined
    const read = async (blob: AuditBlob) => {
      try { add(blob, await this.readLogBlob(blob, reportGap)) }
      catch (error) {
        if (historyTransportFailed(error) || !reportGap) throw error
        reportGap()
      }
    }
    // Older daily files do not expose event timestamps. Read them with a cap and cache
    // their contents by ETag rather than guessing order from upload time or random IDs.
    await mapLimit(blobs.filter((blob) => blob.timestamp === null), AUDIT_READ_CONCURRENCY, read)
    const ordered = blobs.filter((blob) => blob.timestamp !== null && blob.timestamp >= startTime && blob.timestamp <= endTime)
      .sort((a, b) => b.timestamp! - a.timestamp! || this.eventId(a).localeCompare(this.eventId(b)))
    const paginated = needed !== undefined && (!filter.sortBy || filter.sortBy === 'timestamp') && (!filter.sortOrder || filter.sortOrder === 'desc')
    if (!paginated) {
      await mapLimit(ordered, AUDIT_READ_CONCURRENCY, read)
      return this.filterEntries([...allEntries.values()], filter, startTime, endTime)
    }
    let filtered = this.filterEntries([...allEntries.values()], filter, startTime, endTime)
    for (let index = 0; index < ordered.length;) {
      const cutoff = filtered[needed! - 1]
      if (paginated && cutoff && (ordered[index]!.timestamp! < Date.parse(cutoff.timestamp) || (ordered[index]!.timestamp === Date.parse(cutoff.timestamp) && this.eventId(ordered[index]!).localeCompare(cutoff.id) > 0))) { this.auditRead.partialRead = true; break }
      const count = Math.max(1, Math.min(AUDIT_READ_CONCURRENCY, needed! - filtered.length))
      await mapLimit(ordered.slice(index, index + count), AUDIT_READ_CONCURRENCY, read)
      index += count
      filtered = this.filterEntries([...allEntries.values()], filter, startTime, endTime)
    }
    return filtered
  }

  private eventId(blob: AuditBlob): string {
    return blob.name.slice(blob.name.indexOf('-event-') + '-event-'.length, -'.json'.length)
  }

  private async readLogBlob(blob: AuditBlob, reportGap?: () => void): Promise<AuditLogEntry[]> {
    let cache = readCaches.get(this.fetch)
    if (!cache) { cache = new MetadataCache(() => true); readCaches.set(this.fetch, cache) }
    const key = JSON.stringify([this.credentials.storageAccountName.toLowerCase(), blob.name])
    const load = () => limitRead(this.credentials.storageAccountName, async () => {
      const response = await this.fetch(this.blobUrl(blob.name), { headers: this.getHeaders() })
      if (!response.ok) throw unreadableEvent(response.status)
      const file: AuditLogFile = await response.json()
      if (!Array.isArray(file?.entries)) throw new Error('Audit history is unavailable because an event file is damaged.')
      return file.entries.map(storedEntry)
    })
    const entries = await (blob.version ? cache.read(key, blob.version, load) : load())
    if (blob.timestamp !== null && (entries.length !== 1 || !entries[0] || Date.parse(entries[0].timestamp) !== blob.timestamp || entries[0].id !== this.eventId(blob))) {
      throw new Error('Audit history is unavailable: an event file does not match its listing metadata')
    }
    // Keep valid siblings in a daily file. Count damage once per file on every read, including cache hits.
    if (entries.includes(null)) {
      if (!reportGap) throw new Error('Audit history is unavailable because an event file is damaged.')
      reportGap()
    }
    return entries.filter(entry => entry !== null)
  }

  private filterEntries(entries: AuditLogEntry[], filter: AuditLogFilter, startTime: number, endTime: number): AuditLogEntry[] {
    // Apply filters
    let filteredEntries = entries.filter(entry => {
      const timestamp = new Date(entry.timestamp).getTime()
      return timestamp >= startTime && timestamp <= endTime
    })
    if (filter.tenantId) {
      filteredEntries = entriesForTenant(filteredEntries, filter.tenantId, !filter.requireTenantStamp && this.credentials.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX))
    }
    
    const action = filter.action?.toLowerCase()
    if (action) filteredEntries = filteredEntries.filter(entry => entry.action.toLowerCase() === action)

    if (filter.eventTypes?.length) {
      filteredEntries = filteredEntries.filter(e => filter.eventTypes!.includes(e.eventType))
    }
    
    if (filter.severities?.length) {
      filteredEntries = filteredEntries.filter(e => filter.severities!.includes(e.severity))
    }
    
    if (filter.userIds?.length) {
      filteredEntries = filteredEntries.filter(e => filter.userIds!.includes(e.user.id))
    }
    
    if (filter.userEmails?.length) {
      filteredEntries = filteredEntries.filter(e => filter.userEmails!.includes(e.user.email))
    }
    
    if (filter.resourceTypes?.length) {
      filteredEntries = filteredEntries.filter(e => filter.resourceTypes!.includes(e.resource.type))
    }
    
    if (filter.resourceIds?.length) {
      filteredEntries = filteredEntries.filter(e => filter.resourceIds!.includes(e.resource.id))
    }
    
    if (filter.results?.length) {
      filteredEntries = filteredEntries.filter(e => filter.results!.includes(e.result))
    }
    
    if (filter.ipAddress) {
      filteredEntries = filteredEntries.filter(e => e.context?.ipAddress === filter.ipAddress)
    }
    
    if (filter.tags?.length) {
      filteredEntries = filteredEntries.filter(e => 
        e.tags?.some(tag => filter.tags!.includes(tag))
      )
    }
    
    if (filter.needsReview) filteredEntries = filteredEntries.filter(entry =>
      entry.result !== AuditResult.SUCCESS || [AuditSeverity.WARNING, AuditSeverity.ERROR, AuditSeverity.CRITICAL].includes(entry.severity))
    if (filter.operationId) filteredEntries = filteredEntries.filter(entry =>
      (entry.job?.operationId ?? entry.context?.correlationId) === filter.operationId)
    if (filter.searchQuery) {
      const query = filter.searchQuery.toLowerCase()
      const reference = auditId(filter.searchQuery)?.toLowerCase()
      filteredEntries = filteredEntries.filter(e => 
        e.id.toLowerCase() === query || e.action.toLowerCase().includes(query) ||
        e.user.email.toLowerCase().includes(query) ||
        e.user.name.toLowerCase().includes(query) ||
        e.resource.name.toLowerCase().includes(query) ||
        e.resource.id.toLowerCase().includes(query) || e.resource.id === reference ||
        (e.context?.correlationId ?? '').toLowerCase().includes(query) ||
        JSON.stringify(e.details ?? {}).toLowerCase().includes(query) ||
        JSON.stringify(e.job ?? {}).toLowerCase().includes(query)
      )
    }
    
    // Sort
    const sortBy = filter.sortBy || 'timestamp'
    const sortOrder = filter.sortOrder || 'desc'
    
    filteredEntries.sort((a, b) => {
      let aVal: any, bVal: any
      
      switch (sortBy) {
        case 'timestamp':
          aVal = new Date(a.timestamp).getTime()
          bVal = new Date(b.timestamp).getTime()
          break
        case 'eventType':
          aVal = a.eventType
          bVal = b.eventType
          break
        case 'severity':
          aVal = a.severity
          bVal = b.severity
          break
        case 'user':
          aVal = a.user.email
          bVal = b.user.email
          break
        case 'result':
          aVal = a.result
          bVal = b.result
          break
        default:
          aVal = a.timestamp
          bVal = b.timestamp
      }
      
      if (sortOrder === 'asc') {
        return aVal > bVal ? 1 : aVal < bVal ? -1 : a.id.localeCompare(b.id)
      } else {
        return aVal < bVal ? 1 : aVal > bVal ? -1 : a.id.localeCompare(b.id)
      }
    })
    
    return filteredEntries
  }

  async getStats(filter: AuditLogFilter): Promise<AuditLogStats> {
    const unassigned = new Set<string>()
    const allEntries = await this.query(filter, undefined, unassigned)
    
    const stats: AuditLogStats = {
      totalEvents: allEntries.length,
      unassignedCount: unassigned.size,
      eventsByType: {} as Record<AuditEventType, number>,
      eventsBySeverity: {} as Record<AuditSeverity, number>,
      eventsByResult: {} as Record<AuditResult, number>,
      eventsByHour: [],
      topUsers: [],
      topResources: [],
      recentFailures: [],
      securityEvents: [],
    }
    
    // Count events by type
    for (const eventType of Object.values(AuditEventType)) {
      stats.eventsByType[eventType] = allEntries.filter(e => e.eventType === eventType).length
    }
    
    // Count events by severity
    for (const severity of Object.values(AuditSeverity)) {
      stats.eventsBySeverity[severity] = allEntries.filter(e => e.severity === severity).length
    }
    
    // Count events by result
    for (const result of Object.values(AuditResult)) {
      stats.eventsByResult[result] = allEntries.filter(e => e.result === result).length
    }
    
    // Events by hour (last 24 hours)
    const last24Hours = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const recentEntries = allEntries.filter(e => new Date(e.timestamp) > last24Hours)
    const hourCounts = new Map<string, number>()
    
    recentEntries.forEach(entry => {
      const hour = new Date(entry.timestamp).toISOString().substring(0, 13)
      hourCounts.set(hour, (hourCounts.get(hour) || 0) + 1)
    })
    
    stats.eventsByHour = Array.from(hourCounts.entries())
      .map(([hour, count]) => ({ hour, count }))
      .sort((a, b) => a.hour.localeCompare(b.hour))
    
    // Top users
    const userCounts = new Map<string, { user: any, count: number }>()
    allEntries.forEach(entry => {
      const key = entry.user.email
      if (userCounts.has(key)) {
        userCounts.get(key)!.count++
      } else {
        userCounts.set(key, { user: entry.user, count: 1 })
      }
    })
    
    stats.topUsers = Array.from(userCounts.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)
    
    // Top resources
    const resourceCounts = new Map<string, { resource: any, count: number }>()
    allEntries.forEach(entry => {
      const key = `${entry.resource.type}:${entry.resource.id}`
      if (resourceCounts.has(key)) {
        resourceCounts.get(key)!.count++
      } else {
        resourceCounts.set(key, { resource: entry.resource, count: 1 })
      }
    })
    
    stats.topResources = Array.from(resourceCounts.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)
    
    // Recent failures
    stats.recentFailures = allEntries
      .filter(e => e.result === AuditResult.FAILURE)
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 10)
    
    // Security events
    stats.securityEvents = allEntries
      .filter(e => e.eventType.startsWith('SECURITY_') || e.severity === AuditSeverity.CRITICAL)
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 10)
    
    return stats
  }

  /**
   * Deletes this tenant's audit files older than the retention period. A file is deleted only
   * when every entry in it names this tenant; files with entries of another tenant or without
   * a tenant stay. Files with invalid JSON are counted and kept.
   */
  async cleanupOldLogs(tenantId: string, retentionDays = RETENTION_DAYS, progress: { count: number; files: number; cutoff: string; oldest?: string; probes?: number; unreadable?: number } = { count: 0, files: 0, cutoff: "" }, preview = false): Promise<{ deleted: number; kept: number }> {
    const tenant = tenantId.toLowerCase()
    const latest = Date.now() - retentionDays * 86400_000
    const cutoffDate = new Date(progress.cutoff ? Math.min(Date.parse(progress.cutoff), latest) : latest)
    progress.cutoff = cutoffDate.toISOString()
    let text: string
    try {
      text = await listBlobPages(`${this.getBaseUrl()}/${AUDIT_CONTAINER}?restype=container&comp=list`, this.credentials.accessToken, undefined, this.fetch)
    } catch (error) {
      // No audit container yet: nothing to clean.
      if (error instanceof BlobListError && error.status === 404 && error.completedPages === 0) return { deleted: 0, kept: 0 }
      throw error
    }
    if (sharedGaps(text) || text.includes("<SharedInventoryGaps>")) throw unreadableEvent(409)
    let deleted = 0
    let kept = 0
    for (const blobMatch of text.matchAll(/<Blob>[\s\S]*?<\/Blob>/g)) {
      const blobXml = blobMatch[0]
      const name = blobXml.match(/<Name>([^<]+)<\/Name>/)?.[1]
      const lastModified = blobXml.match(/<Last-Modified>([^<]+)<\/Last-Modified>/)?.[1]
      const local = this.credentials.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
      if (!name || !lastModified || decodeXml(name).startsWith('retired-service/')) continue
      const oldFile = new Date(lastModified) < cutoffDate
      if (!local && !oldFile) continue
      // Detail pages can be staged long before the immutable root becomes visible.
      if (decodeXml(name).startsWith('job-details/')) continue
      let blobUrl: string
      try { blobUrl = this.blobUrl(decodeXml(name)) } catch { continue }
      const file = await this.fetch(blobUrl, { headers: this.getHeaders() })
      if (file.status === 404) continue
      if (!file.ok) {
        const damaged = file.status === 409 && file.headers.get('x-ms-error-code') === 'InventoryIncomplete'
        if (!local || (oldFile && !damaged)) throw new Error(`An audit file could not be read (${file.status}); nothing more was deleted.`)
        progress.unreadable = (progress.unreadable ?? 0) + 1
        kept++
        continue
      }
      const content = await file.text()
      let data
      try {
        data = JSON.parse(content)
      } catch {
        progress.unreadable = (progress.unreadable ?? 0) + 1
        kept++
        continue
      }
      const entries = data?.entries as AuditLogEntry[] | undefined
      const serviceCopy = local && Array.isArray(entries) && entries.length > 0 &&
        (file.headers.get('x-ms-meta-service_copy') === '1' || entries.every(entry => entry?.details?.source === 'windows-service'))
      if (serviceCopy) {
        // Older copies lack the source time. Their local file date is the conservative fallback.
        const source = Date.parse(file.headers.get('x-ms-meta-service_modified') ?? lastModified)
        const cutoff = cutoffDate.getTime()
        if (!(source < cutoff) || !entries!.every(entry => {
          const time = Date.parse(entry.timestamp)
          return time < cutoff || time > Date.now()
        })) continue
      } else if (!oldFile) continue
      const owned = /^producer-tests\//.test(decodeXml(name)) ? typeof data?.tenantId === 'string' && data.tenantId.toLowerCase() === tenant : Array.isArray(entries) && entries.length > 0 && entries.every((entry) => typeof entry?.user?.tenantId === 'string' && entry.user.tenantId.toLowerCase() === tenant)
      if (!owned) {
        kept++
        continue
      }
      // Check the whole event before counting it, retiring a service copy or deleting any page.
      const details: { url: string; etag: string | null }[] = []
      let unreadable = false
      let foreignPages = 0
      for (const entry of entries ?? []) {
        const pages = entry.job?.detailPages
        if (!pages || !Number.isSafeInteger(pages) || pages < 1 || pages > MAX_DETAIL_PAGES ||
          !/^[a-zA-Z0-9-]{1,128}$/.test(entry.id) || !Number.isFinite(Date.parse(entry.timestamp)) ||
          this.eventPath(entry) !== decodeXml(name)) continue
        for (let index = 0; index < pages; index++) {
          const detailUrl = this.blobUrl(this.detailPath(entry, index))
          const page = await this.fetch(detailUrl, { headers: this.getHeaders() })
          if (page.status === 404) continue
          if (local && page.status === 409 && page.headers.get('x-ms-error-code') === 'InventoryIncomplete') {
            unreadable = true
            continue
          }
          if (!page.ok) throw new Error(`An audit detail page could not be read (${page.status}).`)
          const body = await page.text()
          let pageTenant
          try { pageTenant = JSON.parse(body)?.tenantId } catch {
            unreadable = true
            continue
          }
          if (typeof pageTenant !== 'string' || pageTenant.toLowerCase() !== tenant) { foreignPages++; continue }
          details.push({ url: detailUrl, etag: page.headers.get('etag') })
        }
      }
      if (unreadable) {
        progress.unreadable = (progress.unreadable ?? 0) + 1
        kept++
        continue
      }
      kept += foreignPages
      if (preview) {
        if (!entries) progress.probes = (progress.probes ?? 0) + 1
        for (const entry of entries ?? []) {
          const time = Date.parse(entry.timestamp)
          if (Number.isFinite(time) && (!progress.oldest || time < Date.parse(progress.oldest))) progress.oldest = new Date(time).toISOString()
        }
        progress.count += entries?.length ?? 0
        continue
      }
      // Keep an encrypted, profile-local receipt so another service history copy
      // cannot republish a deliberately removed event. No event content is retained.
      if (serviceCopy) await this.putImmutable('retired-service/' + decodeXml(name) + '.marker',
        { tenantId: tenant }, saved => saved?.tenantId === tenant)
      const conditional = (etag: string | null) => etag ? { ...this.getHeaders(), 'If-Match': etag } : this.getHeaders()
      // A retry can find the remaining pages only while the root still exists.
      for (const { url, etag } of details) {
        const removed = await this.fetch(url, { method: 'DELETE', headers: conditional(etag) })
        if (removed.status === 404) continue
        if (!removed.ok) throw new Error(`An audit detail page could not be deleted (${removed.status}).`)
        progress.files++
        deleted++
      }
      const response = await this.fetch(blobUrl, { method: 'DELETE', headers: conditional(file.headers.get('etag')) })
      if (!response.ok && response.status !== 404) throw new Error(`An audit file could not be deleted (${response.status}); ${deleted} older file${deleted === 1 ? ' was' : 's were'} deleted before it.`)
      if (response.status === 404) continue
      progress.count += entries?.length ?? 0
      progress.files++
      deleted++
    }
    return { deleted, kept }
  }
}
