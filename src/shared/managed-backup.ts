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
  retainUntil?: number
  expiresAt?: number
}
export interface CopyStatus {
  destinationId?: string
  destinations?: CopyStatus[]
  transferring?: boolean
  importedCopy?: string
  indexSaved?: boolean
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

export function copySummary(destinations: CopyStatus[]): CopyStatus {
  if (destinations.length === 1) return destinations[0]!
  const total = (key: "pending" | "failed" | "needsAttention") => destinations.reduce((sum, item) => sum + (item[key] ?? 0), 0)
  return { pending: total("pending"), failed: total("failed"), needsAttention: total("needsAttention"), destinations }
}

export function copyDestinations(status?: CopyStatus) {
  return status?.destinations ?? (status ? [status] : [])
}

export function copyLabel(status: CopyStatus) {
  const location = status.location
  return !location ? status.destinationId : location.kind === "folder" ? location.root : "s3://" + location.bucket + "/" + location.prefix
}

export type CopyAction = ({ action: "status" | "index" | "history" | "openIndex" | "inspect" | "abandon" | "disable" | "retry" | "folder" } |
  { action: "s3"; location: S3Location } |
  { action: "file"; verifyOnly?: boolean; name?: string; backup?: string } |
  { action: "recover"; name: string; backup: string; source?: S3Location; verifyOnly?: boolean }) &
  { destinationId?: string; offline?: boolean }

export interface SharedDraft {
  selection?: import("./services/modules").ServiceSelection
  schedule: import("./ipc").ScheduleInput
  scope: import("./intune/scope").BackupScope
  retentionDays: number
  /** Stable destination IDs, in selection order. A legacy policy has only secondaryId. */
  secondaryId: string | null
  additionalId?: string
  thirdId?: string
}

export function selectedDestinations(policy: Pick<SharedDraft, "secondaryId" | "additionalId" | "thirdId">) {
  return [policy.secondaryId, policy.additionalId, policy.thirdId].filter((id): id is string => id != null)
}

export function destinationSelection(ids: string[]) {
  if (ids.length > 3) throw new Error("Destination unavailable")
  return { secondaryId: ids[0] ?? null, additionalId: ids[1], thirdId: ids[2] }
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
  | { action: "read" | "cancelRenewal" | "recoverAudit" | "history" | "certificate" | "recovery" | "saved" | "acknowledge" }
  | { action: "retryCopies"; destinationId?: string }
  | { action: "index"; before?: number; destinationId?: string }
  | { action: "discard"; expected: number; pending: number; destinationId?: string }
  | { action: "verify"; clientId: string }
  | { action: "save"; expected: number; policy: SharedDraft; connection?: SharedConnection }

export const SERVICE_BUSY = "The Windows service is busy with another request. Try again in a moment."
export const MANAGED_PROTOCOL = 2
export const MAX_WORKER_REPLY_BYTES = 950_000
export const MAX_DESKTOP_AUDIT_BYTES = 60_000
export const ROLES_SCHEMA = 3
export const MANAGED_SCHEMA = 2
// Single means a legacy deployment without the destinations array. The array
// selects the multiple queue format even when it contains zero or one target.
// Binary-only updates keep the deployment and therefore its rollback floor.
export const SERVICE_SCHEMAS = {
  operators: { single: MANAGED_SCHEMA, multiple: 4 },
  roles: { single: ROLES_SCHEMA, multiple: 5 },
} as const

export function managedHandshake(version: string) {
  return `TVS1 ${version} ${MANAGED_PROTOCOL} ${MANAGED_SCHEMA}`
}

export function compatibleService(status: ManagedStatus) {
  if (!status.serviceVersion) return false
  if (status.mode === "roles") return status.protocolVersion === MANAGED_PROTOCOL && !!status.rights &&
    Object.values(SERVICE_SCHEMAS.roles).some(version => status.schemaVersion === version)
  return (!status.mode || status.mode === "operators") && [1, MANAGED_PROTOCOL].includes(status.protocolVersion) &&
    Object.values(SERVICE_SCHEMAS.operators).some(version => status.schemaVersion === version)
}

export interface ManagedStatus {
  mode?: AccessMode
  rights?: Rights
  caller?: string
  callerName?: string
  workloads?: readonly Workload[]
  channels?: ChannelStatus[]
  retentionDays?: number
  indexSaved?: boolean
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
