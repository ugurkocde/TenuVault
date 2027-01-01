import { isLargeBackup } from "./backup-storage"
import { isBackupName } from "./intune/backup-names"
import { isGuid } from "./security"
import { DEFAULT_SELECTION, moduleForFolder, type ServiceSelection } from "./services/modules"

export type AccessMode = "operators" | "roles"
export const WORKLOADS = ["intune", "entra"] as const
export type Workload = typeof WORKLOADS[number]
export const ROLES = ["viewer", "backupOperator", "restoreOperator", "auditor", "administrator"] as const
export type Role = typeof ROLES[number]
export const SENSITIVE = ["recovery.key", "raw.export"] as const
export type Sensitive = typeof SENSITIVE[number]
const PERMISSIONS = [...SENSITIVE, "status", "history.list", "history.read", "backup.run", "schedule.edit",
  "restore", "audit.read", "config.edit", "access.manage"] as const
export type Permission = typeof PERMISSIONS[number]
export const ACCESS_RULES = [...PERMISSIONS, "restore+config.edit", "personal", "delegated"] as const
export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  viewer: ["status", "history.list", "history.read"],
  backupOperator: ["status", "history.list", "backup.run", "schedule.edit"],
  restoreOperator: ["status", "history.list", "history.read", "restore"],
  auditor: ["status", "history.list", "audit.read"],
  administrator: ["status", "history.list", "schedule.edit", "audit.read", "config.edit", "access.manage", "recovery.key"],
}

export interface Principal { sid: string; name: string; kind: "user" | "group" | "entra" }
export interface Assignment { sid: string; role: Role; workloads: readonly Workload[]; sensitive?: readonly Sensitive[] }
export type Rights = Partial<Record<Permission, Workload[]>>

export function effectiveRights(assignments: readonly Assignment[], sids: readonly string[]): Rights {
  const members = new Set(sids)
  const rights: Rights = {}
  for (const assignment of assignments) {
    if (!members.has(assignment.sid)) continue
    for (const permission of [...ROLE_PERMISSIONS[assignment.role], ...assignment.sensitive ?? []]) {
      rights[permission] = [...new Set([...rights[permission] ?? [], ...assignment.workloads])]
    }
  }
  return rights
}

export function can(rights: Rights | undefined, permission: Permission, workloads?: readonly Workload[]) {
  const allowed = rights?.[permission]
  return !!allowed?.length && (workloads === undefined || (workloads.length > 0 && workloads.every(id => allowed.includes(id))))
}

/** An invalid backup path must require both workloads. */
export const pathFolder = (path: unknown) => {
  if (typeof path !== "string" || !safeHistoryPath(path, !isLargeBackup(path))) return ""
  const [backup, folder, file, extra] = path.split("/")
  return isBackupName(backup) && file?.endsWith(".json") && extra === undefined ? folder ?? "" : ""
}

export function workloadsForFolder(folder: string): readonly Workload[] {
  const id = moduleForFolder(folder)?.module.id
  return id ? [id === "intune" ? "intune" : "entra"] : WORKLOADS
}

// Only ordinary item filenames come from display names. Treat them as literal
// blob names: every URL caller encodes "%" and "#" per segment and decodes once.
export function safeHistoryPath(path: string, allowItemFile = false, maxLength = 1024) {
  if (typeof path !== "string" || path.length > maxLength || /[\\?:]/.test(path) || [...path].some(c => c.charCodeAt(0) < 32)) return false
  const parts = path.split("/")
  return parts.every((part, index) => {
    if (!part || /[. ]$/.test(part)) return false
    if (!/[%#]/.test(part)) return true
    return allowItemFile && parts.length === 3 && index === 2 && !parts[1]!.startsWith("_") &&
      parts[1] !== "AuditEvents" && part.endsWith(".json")
  })
}

export function workloadsForSelection(selection: ServiceSelection = DEFAULT_SELECTION): readonly Workload[] {
  if (!selection.services.length || selection.services.some(id => !["intune", "entra", "conditionalAccess"].includes(id))) return WORKLOADS
  return WORKLOADS.filter(id => selection.services.some(module => (module === "conditionalAccess" ? "entra" : module) === id))
}

function sidWords(sid: string, prefix: string) {
  if (!sid.startsWith(prefix)) return
  const parts = sid.slice(prefix.length).split("-")
  if (parts.length === 4 && parts.every(word => /^(0|[1-9]\d{0,9})$/.test(word) && Number(word) <= 0xffffffff)) return parts.map(Number)
}

const reverseBytes = (hex: string) => hex.match(/../g)!.reverse().join("")
export function entraSid(objectId: string) {
  if (!isGuid(objectId) || !/[1-9a-f]/i.test(objectId)) throw new Error("Invalid Entra object ID")
  const hex = objectId.replaceAll("-", "")
  // Guid.ToByteArray writes Data1, Data2 and Data3 little-endian. The SID reads four little-endian DWORDs.
  return "S-1-12-1-" + [hex.slice(0, 8), hex.slice(12, 16) + hex.slice(8, 12), reverseBytes(hex.slice(16, 24)),
    reverseBytes(hex.slice(24))].map(word => parseInt(word, 16)).join("-")
}

export function entraObjectId(sid: string) {
  const words = sidWords(sid, "S-1-12-1-")
  if (!words?.some(Boolean)) return
  const [a, b, c, d] = words.map(word => word.toString(16).padStart(8, "0"))
  const tail = reverseBytes(c!) + reverseBytes(d!)
  return [a, b!.slice(4), b!.slice(0, 4), tail.slice(0, 4), tail.slice(4)].join("-")
}

export function assignableSid(value: unknown): value is string {
  return typeof value === "string" && (value === "S-1-5-32-544" || !!entraObjectId(value) ||
    (sidWords(value, "S-1-5-21-")?.[3] ?? 0) >= 1000)
}

export function normalizeAssignments(input: unknown): Assignment[] {
  if (!Array.isArray(input) || input.length > 128) throw new Error("Invalid assignments")
  const seen = new Set<string>()
  return input.map(row => {
    const { sid, role, workloads, sensitive = [] } = row ?? {}
    if (!assignableSid(sid) || !ROLES.includes(role) || !Array.isArray(workloads) || !workloads.length ||
      workloads.some(id => !WORKLOADS.includes(id)) || !Array.isArray(sensitive) || sensitive.some(id => !SENSITIVE.includes(id)) ||
      Object.keys(row).some(key => !["sid", "role", "workloads", "sensitive"].includes(key))) throw new Error("Invalid assignment")
    const result = { sid, role, workloads: WORKLOADS.filter(id => workloads.includes(id)), sensitive: SENSITIVE.filter(id => sensitive.includes(id) || (role === "administrator" && id === "recovery.key")) }
    const key = JSON.stringify(result)
    if (seen.has(key)) throw new Error("Duplicate assignment")
    seen.add(key)
    return result
  })
}

export interface AccessSnapshot { matchedSids?: string[]; revision: number; assignments: Assignment[]; lastSeen: Record<string, string> }
export interface Activity {
  principal?: Principal
  id: number
  time: string
  actor: string
  action: string
  result: "succeeded" | "refused" | "failed"
  count: number
  detail: { added?: Assignment[]; removed?: Assignment[]; revision?: number; workloads?: readonly Workload[] }
}
export interface ActivityPage { entries: Activity[]; before?: number }
export interface ManagedChannel {
  kind: "webhook" | "teams"
  url: string
  headerName?: string
  headerValue?: string
  signRequests?: boolean
}
export interface ChannelStatus { kind: ManagedChannel["kind"]; host: string; hasSecret: boolean; signed: boolean }
// The desktop fetch bridge preserves the original error as its cause.
export class HistoryVerificationError extends Error {}
export function historyVerificationFailed(error: unknown) {
  return error instanceof HistoryVerificationError || error instanceof Error && error.cause instanceof HistoryVerificationError
}

export class HistoryTransportError extends Error {}
export function historyTransportFailed(error: unknown) {
  return error instanceof HistoryTransportError || error instanceof Error && error.cause instanceof HistoryTransportError
}

export type HistoryRequest = { container: string; continuation?: string; cancel?: true; restoreOnly?: true } & (
  { operation: "list"; prefix?: string; marker?: string; delimiter?: "/" } |
  { operation: "batch"; names: string[] } |
  { operation: "get"; name: string; offset?: number; digest?: string })
export type HistoryFile = { unverified: true } | { data: string; digest: string; redacted: boolean; next?: number; size: number } | { missing: true }
export type HistoryPage = { retry: "expired" | "busy" } | { cancelled: true } | { continuation: string } | { files: HistoryFile[] } | { entries: { name: string; prefix: boolean; size?: number; modified?: string }[]; marker?: string; unresolved?: number; unreadable?: number; inventoryGaps?: number } |
  HistoryFile
export interface DesktopEvent {
  action: "restore" | "revert" | "backup" | "export" | "compare" | "report" | "settings"
  result: Activity["result"]
  workloads: Workload[]
}

export const DESKTOP_ACTIONS = ["restore", "revert", "backup", "export", "compare", "report", "settings"] as const
export const SERVICE_ACTIONS = ["read", "cancelRenewal", "recoverAudit", "retryCopies", "history", "certificate", "index",
  "recovery", "saved", "acknowledge", "discard", "verify", "save", "access", "saveAccess", "activity", "broker", "audit", "notifications", "run"] as const
export const ACTIVITY_ACTIONS = [...SERVICE_ACTIONS, ...DESKTOP_ACTIONS.map(id => "desktop." + id), "enableRoles", "resetAccess", "unknown"]
export const ACCESS_ERRORS = {
  denied: "Access denied by the Windows service.",
  invalid: "Invalid service request.",
  principal: "Choose a valid Windows or Entra principal.",
  lockout: "Keep an Administrator assignment for your own Windows account or group.",
  staleAccess: "Access changed. Reload before saving.",
  policyUnreadable: "The service cannot read the saved policy. Ask an Administrator to save it again.",
  stalePolicy: "Policy changed. Reload before saving.",
  entitlement: "Activate Pro or Enterprise on this tenant first.",
  busy: "A backup is already running.",
  unverified: "The service could not verify this backup file.",
  unavailable: "The service could not read shared history.",
  channel: "Check the notification address and secret header.",
} as const

export interface EffectiveAccess {
  backupWorkloads?: readonly Workload[]
  governed: boolean
  mode: AccessMode | "none" | "unknown"
  rights: Rights
  available: boolean
  message?: string
}
