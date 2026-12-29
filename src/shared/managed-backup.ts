import type { AccessMode, Assignment, Rights, ManagedChannel, ChannelStatus, HistoryRequest, DesktopEvent, Workload } from "./managed-access"

export interface S3Location {
  kind: "s3"
  region: string
  bucket: string
  prefix: string
  owner: string
  kmsKey?: string
  /** Destinations saved before JSON support are always encrypted. */
  format?: "json" | "encrypted"
}
export type CopyLocation = S3Location | { kind: "folder"; root: string }
export interface RecoveryEntry { backupId: string; capturedAt: string; catalog: string }
export interface RecoveryIndex { destination: CopyLocation; entries: RecoveryEntry[] }
export interface BucketStatus {
  versioning?: "enabled" | "suspended" | "disabled"
  objectLock?: boolean
  expiresAt?: number
}
export interface CopyStatus {
  lastUploaded?: number
  sizeBytes?: number
  segmentCount?: number
  keyFingerprint?: string
  progress?: { sentBytes: number; totalBytes: number; bytesPerSecond: number }
  bucketStatus?: BucketStatus
  history?: RecoveryIndex
  verifiedCopy?: { backupId: string; count: number }
  location?: CopyLocation
  pending: number
  failed: number
  needsAttention?: number
  problem?: string
  lastVerified?: number
  capturedAt?: string
  lastBackup?: string
  lastObject?: string
}
export function unfinishedCopies(status: CopyStatus) {
  return status.pending + (status.needsAttention ?? 0)
}

export type CopyAction = { action: "status" | "index" | "history" | "openIndex" | "inspect" | "abandon" | "disable" | "retry" | "folder" } |
  { action: "s3"; location: S3Location } |
  { action: "file"; verifyOnly?: boolean; name?: string; backup?: string } |
  { action: "recover"; name: string; backup: string; source?: S3Location; verifyOnly?: boolean }

export interface SharedDraft {
  selection?: import("./services/modules").ServiceSelection
  schedule: import("./ipc").ScheduleInput
  scope: import("./intune/scope").BackupScope
  retentionDays: number
  secondaryId: string | null
}
export interface SharedConnection {
  clientId: string
  name: string
  storage?: { kind: "local" } | { kind: "azure"; storageAccountName: string; subscriptionId?: string; resourceGroupName?: string; location?: string }
}

export type ManagedAction =
  | { action: "access" | "run" }
  | { action: "saveAccess"; expected: number; assignments: Assignment[] }
  | { action: "activity"; before?: number }
  | { action: "broker"; query: HistoryRequest }
  | { action: "audit"; entry: import("../portal/lib/audit/types").AuditLogEntry }
  | { action: "audit"; event: DesktopEvent }
  | { action: "notifications"; channels: ManagedChannel[] }
  | { action: "read" | "cancelRenewal" | "recoverAudit" | "retryCopies" | "history" | "certificate" | "recovery" | "saved" | "acknowledge" }
  | { action: "index"; before?: number }
  | { action: "discard"; expected: number; pending: number }
  | { action: "verify"; clientId: string }
  | { action: "save"; expected: number; policy: SharedDraft; connection?: SharedConnection }

export const SERVICE_BUSY = "The Windows service is busy with another request. Try again in a moment."
export const MANAGED_PROTOCOL = 2
export const ROLES_SCHEMA = 3
export const MANAGED_SCHEMA = 2

export function managedHandshake(version: string) {
  return `TVS1 ${version} ${MANAGED_PROTOCOL} ${MANAGED_SCHEMA}`
}

export function compatibleService(status: ManagedStatus) {
  if (!status.serviceVersion) return false
  if (status.protocolVersion === 1) return status.schemaVersion === 2 && (!status.mode || status.mode === "operators")
  return status.protocolVersion === MANAGED_PROTOCOL && (status.mode === "roles" ? status.schemaVersion === ROLES_SCHEMA && !!status.rights
    : (!status.mode || status.mode === "operators") && status.schemaVersion === MANAGED_SCHEMA)
}

export interface ManagedStatus {
  mode?: AccessMode
  rights?: Rights
  caller?: string
  callerName?: string
  workloads?: readonly Workload[]
  channels?: ChannelStatus[]
  retentionDays?: number
  recoveryFailed?: number
  auditInstance?: string
  auditLatest?: string
  auditGaps?: import("./audit-coverage").KnownGap[]
  auditFailures?: import("../portal/lib/audit/types").RecordingFailure[]
  auditFailure?: import("../portal/lib/audit/types").RecordingFailure
  auditPending?: number | null
  serviceVersion: string
  protocolVersion: number
  schemaVersion: number
  desktopVersion?: string
  lastTick?: string
  lastSuccess?: { time: string; backup: string }
  operations?: { time: string; actor: string; action: string; completed: boolean }[]
  lastUpdate?: { time: string; version: string; result: "updated" | "failed" }
  account: string
  connection?: SharedConnection
  policyUnreadable?: boolean
  policy?: SharedDraft
  revision: number
  actor?: string
  reader?: { state: string; clientId: string; notAfter: string; renewal: boolean }
  savedKey: boolean
  secondaryId: string | null
  destination?: string
  last?: { time: string; status: string; backup?: string; staging?: string }
  pending: number
  copies?: CopyStatus
  stagingPending: boolean
  transferring: boolean
  interrupted: boolean
  running: boolean
  expires?: string
}
