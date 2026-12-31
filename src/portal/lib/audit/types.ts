export interface RecordingFailure {
  source: 'desktop' | 'windows-service'
  first: string
  last: string
  count: number
}

export enum AuditEventType {
  // Authentication Events
  AUTH_LOGIN = 'AUTH_LOGIN',
  AUTH_LOGOUT = 'AUTH_LOGOUT',
  AUTH_FAILED = 'AUTH_FAILED',
  AUTH_TOKEN_REFRESH = 'AUTH_TOKEN_REFRESH',
  
  // Tenant Events
  TENANT_CREATED = 'TENANT_CREATED',
  TENANT_UPDATED = 'TENANT_UPDATED',
  TENANT_DELETED = 'TENANT_DELETED',
  TENANT_SELECTED = 'TENANT_SELECTED',
  
  // Backup Events
  BACKUP_STARTED = 'BACKUP_STARTED',
  BACKUP_COMPLETED = 'BACKUP_COMPLETED',
  BACKUP_FAILED = 'BACKUP_FAILED',
  BACKUP_CANCELLED = 'BACKUP_CANCELLED',
  BACKUP_DOWNLOADED = 'BACKUP_DOWNLOADED',
  
  // Restore Events
  RESTORE_STARTED = 'RESTORE_STARTED',
  RESTORE_COMPLETED = 'RESTORE_COMPLETED',
  RESTORE_FAILED = 'RESTORE_FAILED',
  
  // Schedule Events
  SCHEDULE_CREATED = 'SCHEDULE_CREATED',
  SCHEDULE_UPDATED = 'SCHEDULE_UPDATED',
  SCHEDULE_DELETED = 'SCHEDULE_DELETED',
  SCHEDULE_ENABLED = 'SCHEDULE_ENABLED',
  SCHEDULE_DISABLED = 'SCHEDULE_DISABLED',
  SCHEDULE_TRIGGERED = 'SCHEDULE_TRIGGERED',
  
  // Policy Events
  POLICY_CREATED = 'POLICY_CREATED',
  POLICY_REVERTED = 'POLICY_REVERTED',
  POLICY_RESTORED = 'POLICY_RESTORED',
  POLICY_DRIFT_DETECTED = 'POLICY_DRIFT_DETECTED',

  // Change Set Events
  CHANGE_SET_APPLIED = 'CHANGE_SET_APPLIED',
  CHANGE_SET_ROLLED_BACK = 'CHANGE_SET_ROLLED_BACK',
  CHANGE_SET_APPROVED = 'CHANGE_SET_APPROVED',
  CHANGE_SET_REJECTED = 'CHANGE_SET_REJECTED',

  // Recovery drill: deleting the unassigned copies a drill created. The drill's restore is
  // recorded by the restore itself.
  DRILL_COPIES_DELETED = 'DRILL_COPIES_DELETED',

  // Governance decision events: reviews and records made in the Governance hub. These
  // decisions never write to the tenant; apply and rollback above stay the write record.
  GOVERNANCE_FINDING_REVIEWED = 'GOVERNANCE_FINDING_REVIEWED',
  GOVERNANCE_CUSTOMIZATION_RECORDED = 'GOVERNANCE_CUSTOMIZATION_RECORDED',
  GOVERNANCE_CUSTOMIZATION_RETIRED = 'GOVERNANCE_CUSTOMIZATION_RETIRED',
  GOVERNANCE_STANDARD_ADOPTED = 'GOVERNANCE_STANDARD_ADOPTED',
  
  // Configuration Events
  CONFIG_UPDATED = 'CONFIG_UPDATED',
  CONFIG_EXPORTED = 'CONFIG_EXPORTED',
  REPORT_SENT = 'REPORT_SENT',
  
  // Security Events
  SECURITY_PERMISSION_DENIED = 'SECURITY_PERMISSION_DENIED',
  SECURITY_SUSPICIOUS_ACTIVITY = 'SECURITY_SUSPICIOUS_ACTIVITY',
  SECURITY_API_KEY_CREATED = 'SECURITY_API_KEY_CREATED',
  SECURITY_API_KEY_REVOKED = 'SECURITY_API_KEY_REVOKED',
}

export enum AuditSeverity {
  INFO = 'INFO',
  WARNING = 'WARNING',
  ERROR = 'ERROR',
  CRITICAL = 'CRITICAL',
}

// Keep the full enums for stored entries and the retry queue. Filters list desktop emissions only.
export const DESKTOP_AUDIT_EVENT_TYPES: readonly AuditEventType[] = [
  AuditEventType.BACKUP_STARTED,
  AuditEventType.BACKUP_COMPLETED,
  AuditEventType.BACKUP_FAILED,
  AuditEventType.BACKUP_CANCELLED,
  AuditEventType.BACKUP_DOWNLOADED,
  AuditEventType.RESTORE_COMPLETED,
  AuditEventType.RESTORE_FAILED,
  AuditEventType.CONFIG_UPDATED,
  AuditEventType.CONFIG_EXPORTED,
  AuditEventType.SECURITY_PERMISSION_DENIED,
  AuditEventType.POLICY_CREATED,
  AuditEventType.POLICY_REVERTED,
  AuditEventType.POLICY_RESTORED,
  AuditEventType.POLICY_DRIFT_DETECTED,
  AuditEventType.CHANGE_SET_APPLIED,
  AuditEventType.CHANGE_SET_ROLLED_BACK,
  AuditEventType.CHANGE_SET_APPROVED,
  AuditEventType.CHANGE_SET_REJECTED,
  AuditEventType.DRILL_COPIES_DELETED,
  AuditEventType.GOVERNANCE_FINDING_REVIEWED,
  AuditEventType.GOVERNANCE_CUSTOMIZATION_RECORDED,
  AuditEventType.GOVERNANCE_CUSTOMIZATION_RETIRED,
  AuditEventType.GOVERNANCE_STANDARD_ADOPTED,
  AuditEventType.REPORT_SENT,
]

export const DESKTOP_AUDIT_SEVERITIES: readonly AuditSeverity[] = [
  AuditSeverity.INFO,
  AuditSeverity.WARNING,
  AuditSeverity.ERROR,
]

export enum AuditResult {
  SUCCESS = 'SUCCESS',
  FAILURE = 'FAILURE',
  PARTIAL = 'PARTIAL',
}

export interface AuditUser {
  id: string
  email: string
  name: string
  tenantId?: string
  roles?: string[]
}

export interface AuditResource {
  type: 'tenant' | 'backup' | 'schedule' | 'policy' | 'configuration' | 'user'
  id: string
  name: string
  parentId?: string
  parentType?: string
}

export interface AuditContext {
  ipAddress: string
  userAgent: string
  sessionId?: string
  correlationId?: string
  requestId?: string
}

export interface AuditDetails {
  [key: string]: any
  changes?: Array<{
    field: string
    oldValue: any
    newValue: any
  }>
  error?: {
    code: string
    message: string
    stack?: string
  }
  metadata?: Record<string, any>
}

export type AuditItemOutcome = 'created' | 'updated' | 'unchanged' | 'skipped' | 'failed' | 'partial' | 'pending' | 'unattempted' | 'uncertain'
export type AuditJobStage = 'terminal' | 'approval-submit' | 'approval-attempt' | 'approval-complete' | 'approval-withdraw' | 'policy'
export type AuditProducer = 'desktop' | 'backup-reader' | 'cloud-runbook'
export type AuditJobStatus = 'completed' | 'warnings' | 'failed' | 'cancelled' | 'pending' | 'uncertain'

export interface AuditApproval {
  system: 'intune' | 'tenuvault'
  requestId?: string
  decisionAt?: string
  principalId?: string
  displayName?: string
  upn?: string
  applicationId?: string
  justificationPresent?: boolean
}

export interface AuditChange {
  operation: 'create' | 'update' | 'assign' | 'publish'
  field?: string
  settingDefinitionId?: string
  /** Present only after an exact match against the public Graph settings catalog. */
  catalogVerified?: true
}

export interface AuditRestoreStep {
  kind: 'content' | 'assignments'
  outcome: 'applied' | 'failed' | 'uncertain' | 'pending' | 'unattempted'
}

export interface AuditJobItem {
  folder: string
  sourceId?: string
  targetId?: string
  outcome: AuditItemOutcome
  reason?: string
  planned?: AuditChange[]
  applied?: AuditChange[]
  verified?: AuditChange[]
  approval?: AuditApproval
  steps?: AuditRestoreStep[]
}

export interface AuditJob {
  operationId: string
  runId: string
  stage: AuditJobStage
  producer: AuditProducer
  status: AuditJobStatus
  sourceBackupId?: string
  destinationTenantId?: string
  registrationId?: string
  producerPrincipalId?: string
  deliveredByPrincipalId?: string
  trigger?: 'manual' | 'scheduled' | 'tray' | 'unknown'
  producerVersion?: string
  reason?: string
  counts: Partial<Record<AuditItemOutcome | 'saved' | 'failures', number>>
  items?: AuditJobItem[]
  detailPages?: number
  detailsIncomplete?: boolean
}

export interface AuditLogEntry {
  windowsSid?: string
  desktopReceivedAt?: string
  id: string
  timestamp: string
  eventType: AuditEventType
  severity: AuditSeverity
  user: AuditUser
  action: string
  resource: AuditResource
  result: AuditResult
  context: AuditContext
  job?: AuditJob
  details?: AuditDetails
  duration?: number // in milliseconds
  tags?: string[]
}

export interface AuditLogFilter {
  tenantId?: string
  /** Only a tenant-bound local store may include unstamped entries. */
  requireTenantStamp?: boolean
  startDate?: Date
  endDate?: Date
  action?: string
  eventTypes?: AuditEventType[]
  severities?: AuditSeverity[]
  userIds?: string[]
  userEmails?: string[]
  resourceTypes?: string[]
  resourceIds?: string[]
  results?: AuditResult[]
  needsReview?: boolean
  operationId?: string
  searchQuery?: string
  ipAddress?: string
  tags?: string[]
  limit?: number
  offset?: number
  sortBy?: 'timestamp' | 'eventType' | 'severity' | 'user' | 'result'
  sortOrder?: 'asc' | 'desc'
}

export interface AuditLogStats {
  unassignedCount?: number
  totalEvents: number
  eventsByType: Record<AuditEventType, number>
  eventsBySeverity: Record<AuditSeverity, number>
  eventsByResult: Record<AuditResult, number>
  eventsByHour: Array<{ hour: string; count: number }>
  topUsers: Array<{ user: AuditUser; count: number }>
  topResources: Array<{ resource: AuditResource; count: number }>
  recentFailures: AuditLogEntry[]
  securityEvents: AuditLogEntry[]
}

export interface AuditExportOptions {
  format: 'json' | 'csv' | 'pdf'
  filter: AuditLogFilter
  includeDetails?: boolean
  timezone?: string
}

// Helper type for creating audit log entries
export interface CreateAuditLogInput {
  eventType: AuditEventType
  action: string
  resource: AuditResource
  job?: AuditJob
  details?: AuditDetails
  severity?: AuditSeverity
  result?: AuditResult
  duration?: number
  tags?: string[]
}

// Type guards
export function isAuthEvent(eventType: AuditEventType): boolean {
  return eventType.startsWith('AUTH_')
}

export function isTenantEvent(eventType: AuditEventType): boolean {
  return eventType.startsWith('TENANT_')
}

export function isBackupEvent(eventType: AuditEventType): boolean {
  return eventType.startsWith('BACKUP_')
}

export function isScheduleEvent(eventType: AuditEventType): boolean {
  return eventType.startsWith('SCHEDULE_')
}

export function isPolicyEvent(eventType: AuditEventType): boolean {
  return eventType.startsWith('POLICY_')
}

export function isSecurityEvent(eventType: AuditEventType): boolean {
  return eventType.startsWith('SECURITY_')
}

// Severity helpers
export function getDefaultSeverity(eventType: AuditEventType): AuditSeverity {
  if (eventType.includes('FAILED') || eventType.includes('DENIED')) {
    return AuditSeverity.ERROR
  }
  if (eventType.includes('SECURITY') || eventType.includes('SUSPICIOUS')) {
    return AuditSeverity.WARNING
  }
  if (eventType.includes('DELETED') || eventType.includes('REVOKED')) {
    return AuditSeverity.WARNING
  }
  return AuditSeverity.INFO
}

// Event type display helpers
export function getEventTypeDisplay(eventType: AuditEventType): string {
  return eventType
    .split('_')
    .map(word => word.charAt(0) + word.slice(1).toLowerCase())
    .join(' ')
}

export function getEventTypeIcon(eventType: AuditEventType): string {
  if (isAuthEvent(eventType)) return 'shield'
  if (isTenantEvent(eventType)) return 'building2'
  if (isBackupEvent(eventType)) return 'database'
  if (isScheduleEvent(eventType)) return 'calendar'
  if (isPolicyEvent(eventType)) return 'git-compare'
  if (isSecurityEvent(eventType)) return 'alert-triangle'
  return 'activity'
}

export function getEventTypeColor(eventType: AuditEventType): string {
  if (eventType.includes('FAILED') || eventType.includes('ERROR')) return 'red'
  if (eventType.includes('WARNING') || eventType.includes('SUSPICIOUS')) return 'orange'
  if (eventType.includes('SECURITY')) return 'purple'
  if (eventType.includes('SUCCESS') || eventType.includes('COMPLETED')) return 'green'
  return 'blue'
}
