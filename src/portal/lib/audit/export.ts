import type { AuditCoverage } from "../../../shared/audit-coverage"
import { auditCoverage } from "../../../main/api/audit-coverage"
import { say } from '../../../shared/localize'
import { csvCell } from '../../../shared/security'
import { REDACTED, redactSecrets, redactText } from '../../../shared/compliance/export'
import { auditId, projectEntry } from './projection'
import { AuditResult, type AuditLogEntry, type AuditLogFilter } from './types'

/**
 * Raw export of TenuVault's own operation history. Pure: the routes read the
 * entries, this module decides what leaves the device and how it is described.
 */

/** Shown on the audit page and at the top of every export. */
export const OWN_OPERATION_NOTICE = 'TenuVault own-operation history: actions TenuVault producers recorded for this tenant. It is not a complete Microsoft tenant audit and does not show activity from the Intune admin center, other tools or other administrators. Use the Microsoft Entra and Intune audit logs for that.'

/** Legacy events may still contain data from old writers. Export only known detail fields. */
export function redactAuditEntry(entry: AuditLogEntry): AuditLogEntry {
  const safe = projectEntry(redactSecrets(entry))
  if (safe.details?.permission === "restore+config.edit") safe.details.permissionLabel = say("Restore and edit configuration")
  return safe
}

/** Verified, failed, partial or unknown: an entry without a recorded result stays unknown. */
export function outcomeLabel(result: unknown): 'Succeeded' | 'Failed' | 'Partial' | 'Unknown' {
  return result === AuditResult.SUCCESS ? 'Succeeded' : result === AuditResult.FAILURE ? 'Failed' : result === AuditResult.PARTIAL ? 'Partial' : 'Unknown'
}

/** The admin who acted, or a plain statement that it was not recorded. */
export function actorLabel(entry: AuditLogEntry): string {
  const { name, email } = entry.user ?? {}
  const known = (value: unknown) => typeof value === 'string' && value && !/^(unknown|unknown user|system)$/i.test(value) && value !== 'system@tenuvault.com'
  if (known(name) && known(email) && name !== email) return `${name} <${email}>`
  if (known(email)) return String(email)
  if (known(name)) return String(name)
  return 'Not recorded'
}

/**
 * Only a tenant-bound local store can establish ownership without a stamp.
 */
export function entriesForTenant(entries: AuditLogEntry[], tenantId: string, local = false): AuditLogEntry[] {
  const tenant = tenantId.toLowerCase()
  return entries.filter(entry => entry.user?.tenantId ? entry.user.tenantId.toLowerCase() === tenant : local)
}

export interface AuditExportMeta {
  tenantId: string
  exportedAt: string
  filter: AuditLogFilter
  /** Events recorded on this device that are not yet in storage, or null when unknown. */
  pendingCount: number | null
  unassignedCount?: number
  knownGaps?: AuditCoverage["knownGaps"]
  service?: AuditCoverage["service"]
  cloud?: AuditCoverage["cloud"]
  unreadable?: number
}

function filterSummary(filter: AuditLogFilter) {
  return {
    startDate: filter.startDate, endDate: filter.endDate,
    searchQuery: auditId(filter.searchQuery),
    eventTypes: filter.eventTypes, severities: filter.severities, results: filter.results,
    needsReview: filter.needsReview === true, sortBy: filter.sortBy, sortOrder: filter.sortOrder,
  }
}

/** JSON export: notice, provenance and the redacted entries. */
export function auditExportJSON(entries: AuditLogEntry[], meta: AuditExportMeta): string {
  return JSON.stringify({
    notice: OWN_OPERATION_NOTICE,
    tenantId: meta.tenantId.toLowerCase(),
    exportedAt: meta.exportedAt,
    filter: filterSummary(meta.filter),
    Coverage: auditCoverage(entries, meta),
    redaction: `Tokens, credentials, secrets, policy payloads and stack traces are replaced with ${REDACTED} or omitted.`,
    count: entries.length,
    logs: entries.map(redactAuditEntry),
  }, null, 2)
}

function csvOutcome(entry: AuditLogEntry) {
  const status = entry.details?.outcome ?? entry.job?.status
  if (!status) return outcomeLabel(entry.result)
  if (status === 'completed') return 'Succeeded'
  if (status === 'warnings') return 'Partial'
  return status.charAt(0).toUpperCase() + status.slice(1).toLowerCase()
}

function coverageCell(facts: AuditCoverage) {
  const utc = (at: string) => new Date(at).toLocaleString('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
  }).replace(',', '') + ' UTC'
  const { desktopWaiting, service, cloud } = facts
  const lines = ['Desktop queue: ' + (desktopWaiting === null ? 'count unknown' : desktopWaiting + ' waiting') + '.']
  const queue = (source: NonNullable<AuditCoverage['service'] | AuditCoverage['cloud']>) => [
    source.confirmed ? 'last checked ' + utc(source.confirmed) : 'no confirmed check',
    source.waiting === null ? 'count unknown' : ('linked' in source ? 'at least ' : '') + source.waiting + ' waiting',
  ]
  if (service) lines.push('Windows service: ' + [
    ...queue(service),
    service.lastCopy === null ? 'history never copied by this profile' : service.lastCopy && 'history copied by this profile ' + utc(service.lastCopy),
    service.connected ? 'connected' : 'disconnected', service.connected && !service.readable && 'status unavailable',
    service.storage ? 'storage ' + service.storage : 'storage unknown', service.storageDiffers && 'different from this trail',
    service.firstSeen && (service.inUseBefore ? 'in use before ' : 'first seen by this profile ') + utc(service.firstSeen),
    service.lastDelivered && 'last delivered ' + utc(service.lastDelivered),
  ].filter(Boolean).join(', ') + '.')
  if (cloud) lines.push('Azure Automation: ' + [
    ...queue(cloud), cloud.linked ? 'linked' : 'unlinked', cloud.linked && !cloud.readable && 'status unavailable',
    cloud.scanPartial && 'scan partial', cloud.olderUnchecked && 'older receipts not checked',
  ].filter(Boolean).join(', ') + '.')
  lines.push('Entries without a tenant excluded: ' + facts.unassignedExcluded + '. Entries with incomplete details: ' +
    facts.incompleteDetails + '. Unreadable files: ' + facts.unreadableFiles + '.')
  for (const gap of facts.knownGaps) {
    const source = { desktop: 'Desktop', device: 'Device queue', queue: 'Desktop queue', service: 'Windows service',
      'windows-service': 'Windows service', cloud: 'Azure Automation' }[gap.source]
    lines.push('Known gap: ' + [
      source, gap.count === null ? 'count unknown' : (gap.source === 'cloud' ? 'at least ' : '') + gap.count + (gap.count === 1 ? ' entry' : ' entries'),
      gap.range ? utc(gap.range.first) + ' to ' + utc(gap.range.last) : 'time unknown', 'noticed ' + utc(gap.noticed),
      gap.accepted && 'accepted by ' + gap.accepted.by + ' at ' + utc(gap.accepted.at),
    ].filter(Boolean).join(', ') + '.')
  }
  return [...lines, facts.notice].join('\r\n')
}

/** CSV export: notice rows, then one row per operation. */
export function auditExportCSV(entries: AuditLogEntry[], meta: AuditExportMeta): string {
  const rows: unknown[][] = [
    ['Notice', OWN_OPERATION_NOTICE],
    ['Tenant', meta.tenantId.toLowerCase()],
    ['Exported', meta.exportedAt],
    ['Coverage', coverageCell(auditCoverage(entries, meta))],
    ['Filters', JSON.stringify(filterSummary(meta.filter))],
    [],
    ['Timestamp', 'Operation', 'Event type', 'Actor', 'Affected scope', 'Outcome', 'Severity', 'Correlation ID', 'Details', 'Event ID', say('Verified Windows SID'), say('Desktop submission received (UTC)')],
    ...entries.map(redactAuditEntry).map(entry => [
      entry.timestamp, entry.action, entry.eventType, actorLabel(entry),
      `${entry.resource?.type ?? 'unknown'}: ${entry.resource?.name ?? 'Unknown'}${entry.resource?.id ? ` (${entry.resource.id})` : ''}`,
      csvOutcome(entry), entry.severity, entry.context?.correlationId ?? '', entry.job || entry.details ? JSON.stringify({ ...entry.details, job: entry.job }) : '', entry.id, entry.windowsSid ?? '', entry.desktopReceivedAt ?? '',
    ]),
  ]
  return rows.map(row => row.map(cell => csvCell(typeof cell === 'string' ? redactText(cell) : cell)).join(',')).join('\r\n')
}
