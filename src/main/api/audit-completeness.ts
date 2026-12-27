import type { AuditExportMeta } from '~/lib/audit/export'
import type { AuditLogEntry } from '~/lib/audit/types'

function pendingNote(pending: number | null): string {
  if (pending === null) return 'Events waiting to be saved could not be counted; this export may be incomplete.'
  return pending ? `${pending} recorded events are still waiting to be saved to storage and are not in this export.` : 'No recorded events were waiting to be saved.'
}

export function auditCompleteness(entries: AuditLogEntry[], meta: AuditExportMeta) {
  const incompleteDetails = entries.filter(entry => entry.job?.detailsIncomplete).length
  const unassignedCount = meta.unassignedCount ?? 0
  const copy = meta.serviceCopiedAt
  const service = copy === undefined ? undefined : copy ? `Service entries copied up to ${copy}` : 'Service entries not copied yet'
  const stale = copy === null || (copy !== undefined && !(Date.parse(copy) >= (meta.filter.endDate?.getTime() ?? Date.parse(meta.exportedAt))))
  const waiting = meta.servicePending
  const gaps = !!(meta.unreadable || meta.partialRead || waiting === null || waiting || stale || meta.pendingCount !== 0 || incompleteDetails || unassignedCount || meta.failures?.length || meta.serviceIncomplete)
  return {
    gaps, servicePending: waiting, unreadable: meta.unreadable, incompleteDetails, unassignedCount,
    completeness: [service, waiting === null ? 'Windows service queue unknown.' : waiting ? 'Waiting in Windows service: ' + waiting + '.' : undefined,
      meta.lastServicePending !== undefined && 'Last known service queue: ' + meta.lastServicePending + '.',
      meta.partialRead && 'Only part of this period was checked.',
      !!meta.unreadable && 'Unreadable files: ' + meta.unreadable + '.', pendingNote(meta.pendingCount), `Unassigned entries excluded in this period: ${unassignedCount}.`,
      `Entries with incomplete details: ${incompleteDetails}.`, ...(meta.failures ?? []).map(item => `Recording failed (${item.source}): ${item.count}, ${item.first} / ${item.last}.`),
      meta.serviceIncomplete && 'Service history import incomplete.', gaps && 'This export may be incomplete.'].filter(Boolean).join(' '),
  }
}
