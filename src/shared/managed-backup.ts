export interface S3Location {
  kind: "s3"
  region: string
  bucket: string
  prefix: string
  owner: string
  kmsKey?: string
}
export type CopyLocation = S3Location | { kind: "folder"; root: string }
export interface CopyStatus {
  location?: CopyLocation
  pending: number
  failed: number
  problem?: string
  lastVerified?: number
  lastBackup?: string
  lastObject?: string
}
export type CopyAction = { action: "status" | "file" | "abandon" | "disable" | "retry" | "folder" } |
  { action: "s3"; location: S3Location } |
  { action: "recover"; name: string; backup: string; source?: S3Location }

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
  | { action: "read" | "cancelRenewal" | "retryCopies" | "history" | "certificate" | "recovery" | "saved" | "acknowledge" }
  | { action: "discard"; expected: number; pending: number }
  | { action: "verify"; clientId: string }
  | { action: "save"; expected: number; policy: SharedDraft; connection?: SharedConnection }

export interface ManagedStatus {
  account: string
  connection?: SharedConnection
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
