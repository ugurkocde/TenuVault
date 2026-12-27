export interface AuditDateRange {
  startDate: string
  endDate: string
}

function utcDateValue(date: Date): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function defaultAuditDateRange(now = new Date()): AuditDateRange {
  const start = new Date(now)
  start.setUTCDate(start.getUTCDate() - 6)
  return { startDate: utcDateValue(start), endDate: utcDateValue(now) }
}

/** The widest single audit read (90 days), for links that name one recorded decision. */
export function wideAuditDateRange(now = new Date()): AuditDateRange {
  const start = new Date(now)
  start.setUTCDate(start.getUTCDate() - 89)
  return { startDate: utcDateValue(start), endDate: utcDateValue(now) }
}

/** Convert picker days in UTC to instants shared by all audit routes. */
export function auditDateFilter(range: AuditDateRange) {
  return {
    startDate: range.startDate ? new Date(`${range.startDate}T00:00:00Z`).toISOString() : undefined,
    endDate: range.endDate ? new Date(`${range.endDate}T23:59:59.999Z`).toISOString() : undefined,
  }
}
