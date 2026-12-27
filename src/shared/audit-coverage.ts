export const auditSources = ["desktopQueue", "serviceQueue", "serviceCopy", "cloudQueue", "recordingFailures", "unassigned", "incompleteDetails", "unreadableFiles"] as const
export type AuditSource = typeof auditSources[number]
export interface SourceStatus {
  state: "notUsed" | "complete" | "gap" | "unknown"
  count?: number
  first?: string
  last?: string
  confirmed?: string
  previous?: number
  retired?: boolean
  disconnected?: boolean
}
export type AuditSources = Record<AuditSource, SourceStatus>
export interface ServiceUse {
  first: string
  last: string
  confirmed?: string
  count?: number
  connected: boolean
  retired?: boolean
  latest?: string
}
