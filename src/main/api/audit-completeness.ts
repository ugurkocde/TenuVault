import type { AuditExportMeta } from '~/lib/audit/export'
import type { AuditLogEntry } from '~/lib/audit/types'
import { auditSources, type AuditSources, type AuditSource, type SourceStatus } from '../../shared/audit-coverage'

type Output = 'page' | 'mcp' | 'json' | 'csv' | 'pdf'
const unused: SourceStatus = { state: 'notUsed' }
const clean: SourceStatus = { state: 'complete' }
const lines: Record<AuditSource, (row: SourceStatus) => string> = {
  desktopQueue: row => row.state === 'unknown' ? 'Events waiting to be saved could not be counted.' : `${row.count} recorded events are still waiting to be saved.`,
  serviceQueue: row => row.state === 'unknown' ? 'Windows service queue unknown.' : 'Waiting in Windows service: ' + row.count + '.',
  serviceCopy: row => row.confirmed ? 'Service entries copied up to ' + row.confirmed : 'Service entries not copied yet',
  cloudQueue: row => row.state === 'unknown' ? 'Cloud backup queue unknown.' : 'Cloud audit delivery gaps: ' + row.count + '.',
  recordingFailures: row => 'Recording failed: ' + row.count + '.',
  unassigned: row => 'Unassigned entries excluded in this period: ' + row.count + '.',
  incompleteDetails: row => 'Entries with incomplete details: ' + row.count + '.',
  unreadableFiles: row => 'Unreadable files: ' + row.count + '.',
}
export function summarizeSources(input: AuditSources, meta: AuditExportMeta, output: Output) {
  const sources = { ...input }
  const start = meta.filter.startDate?.getTime() ?? 0
  const end = Math.min(meta.filter.endDate?.getTime() ?? Infinity, Date.parse(meta.exportedAt))
  const notes: string[] = []
  let gaps = false
  for (const key of auditSources) {
    const row = sources[key]
    if (row.state === 'notUsed' || row.state === 'complete') continue
    if ((row.first && Date.parse(row.first) > end) || (row.last && Date.parse(row.last) < start) || start > end) {
      sources[key] = clean
      continue
    }
    if (row.retired && output === 'page') continue
    gaps = true
    notes.push(lines[key](row))
    if (row.first && row.last) notes.push(row.first + ' / ' + row.last + '.')
    if (row.state === 'unknown' && row.confirmed) notes.push('Last confirmed: ' + row.confirmed + ' (' + row.previous + ').')
    if (row.retired) notes.push('Service retired.')
  }
  if (output === 'mcp' && meta.partialRead) notes.push('Only part of this period was checked.')
  if (gaps) notes.push(output === 'page' || output === 'mcp' ? 'This audit trail may be incomplete.' : 'This export may be incomplete.')
  return { sources, gaps, moreEntries: !!meta.partialRead, completeness: notes.join(' ') }
}

export function auditCompleteness(entries: AuditLogEntry[], meta: AuditExportMeta, output: Output = 'json') {
  const now = Date.parse(meta.exportedAt)
  const end = Math.min(meta.filter.endDate?.getTime() ?? Infinity, now)
  const start = meta.filter.startDate?.getTime() ?? 0
  const period = { first: new Date(start).toISOString(), last: new Date(end).toISOString() }
  const counted = (count: number | null | undefined): SourceStatus => count === undefined ? unused :
    count === null ? { state: 'unknown', ...period } : count > 0 ? { state: 'gap', count, ...period } : clean
  const use = meta.serviceUse
  const waiting = meta.servicePending
  const disconnected = use?.connected === false
  const settled = disconnected && use.count === 0 && !!use.confirmed && use.confirmed >= use.last
  const range = { first: use?.first ?? period.first, last: disconnected ? use.last : period.last, retired: use?.retired, disconnected }
  const queue: SourceStatus = settled ? clean : { ...counted(waiting), ...range, confirmed: use?.confirmed,
    previous: use?.count ?? meta.lastServicePending, first: waiting === null ? use?.confirmed ?? range.first : range.first }
  const copy = meta.serviceCopiedAt
  const copied = copy ? Date.parse(copy) : NaN
  const latest = meta.serviceLatest ?? use?.latest
  const running = end === now
  const copyEnd = disconnected ? Math.min(end, Date.parse(use.last)) : end
  const stale = !(copied >= copyEnd) && (!running || disconnected || !(copied >= now - 86400000) ||
    (!!latest && Date.parse(latest) > copied && Date.parse(latest) <= end))
  const serviceCopy: SourceStatus = copy === undefined ? unused : {
    ...range, state: stale || meta.serviceIncomplete ? 'gap' : 'complete', confirmed: copy ?? undefined,
    first: copy && copied > Date.parse(range.first) ? copy : range.first,
  }
  const cloud = meta.cloud
  const cloudCount = (cloud?.auditPending ?? 0) + (cloud?.auditOlderPending ?? 0) + Number(!!cloud?.auditReceiptFailed)
  const cloudQueue = cloud === undefined ? unused : cloudCount ? counted(cloudCount) :
    !cloud || cloud.auditStatusUnavailable || cloud.auditScanIncomplete || cloud.auditOlderUnchecked || cloud.auditPending === undefined ?
      { ...counted(null), first: meta.cloudConfirmed ?? period.first, confirmed: meta.cloudConfirmed, previous: meta.cloudPrevious } : clean
  if (cloudCount && cloud?.lastRunAt && Number.isFinite(Date.parse(cloud.lastRunAt))) {
    cloudQueue.last = cloud.lastRunAt
    if (!cloud.auditOlderPending && !cloud.auditPending) cloudQueue.first = cloud.lastRunAt
  }
  const failures = (meta.failures ?? []).filter(row => !(output === 'page' && row.acknowledged) && Date.parse(row.last) >= start && Date.parse(row.first) <= end)
  const incompleteDetails = entries.filter(entry => entry.job?.detailsIncomplete).length
  const unassignedCount = meta.unassignedCount ?? 0
  const result = summarizeSources({
    desktopQueue: counted(meta.pendingCount), serviceQueue: queue, serviceCopy, cloudQueue,
    recordingFailures: failures.length ? { state: 'gap', count: failures.reduce((sum, item) => sum + item.count, 0),
      first: failures.map(item => item.first).sort()[0], last: failures.map(item => item.last).sort().at(-1) } : clean,
    unassigned: counted(unassignedCount), incompleteDetails: counted(incompleteDetails), unreadableFiles: counted(meta.unreadable ?? 0),
  }, meta, output)
  const information = copy && result.sources.serviceCopy.state === 'complete'
    ? (running ? 'Service entries included up to ' : 'Service entries copied up to ') + copy : ''
  return { ...result, completeness: [information, result.completeness].filter(Boolean).join(' '),
    servicePending: waiting, unreadable: meta.unreadable, incompleteDetails, unassignedCount }
}
