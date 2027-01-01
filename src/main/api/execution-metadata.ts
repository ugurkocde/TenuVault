import { AsyncLocalStorage } from "node:async_hooks"
import type { Workload } from "../../shared/managed-access"
import type { SignedInAccount } from "../../shared/ipc"
import type { RestoreConnection } from "../restore/service"
import type { AuditBinding } from "./audit-sink"

export interface ExecutionMetadata {
  intuneOnly?: boolean
  governed?: boolean
  restoreWorkloads?: readonly Workload[]
  jobTenants?: Set<string>
  progressScope?: { tenants: string[]; workloads: readonly Workload[] } | null
  historyView?: string
  historyViews?: Map<string, string>
  recheckAccess?: (fresh?: boolean) => Promise<void>
  requiresOriginal?: boolean
  brokerCredential?: boolean
  /** Only the broker populates these, after a successful listing. */
  sharedFolders?: Set<string>
  storageCredential?: { origin: string; tenant: string; get: () => Promise<Response> }
  authorizeParticipants?: (ids: string[]) => Promise<void>
  trigger?: "mcp"
  mcpGraphGrant?: (token: string) => import("../../shared/services/modules").GrantedPermissions | undefined
  correlationId?: string
  /** Tenant client IDs captured when the operation is admitted. */
  connections?: ReadonlyMap<string, string | undefined>
  /**
   * With app sign-in on, the tenants this operation needs an admin's token for, because it changes
   * them. Every other token it asks for is the app's.
   */
  administrator?: ReadonlySet<string>
  /** A preview that uses the admin's sign-in when there is one, and the app otherwise. */
  prefersAdministrator?: boolean
  /** Add validated participants loaded from a stored operation. */
  bindParticipants?: (tenantIds: readonly string[]) => void
  /** The temporary Graph acquisition used only while provisioning an own registration. */
  registrationSetup?: { tenantId: string; clientId: string; tokenDigest: string }
  /** Temporary consent bearer bound to the approved own registration. */
  registrationAddition?: { tenantId: string; clientId: string; tokenDigest: string }
  /** Set only around the final write after a fresh deleted-object type check. */
  directoryRecycle?: { path: string; type: "user" | "group" }
  /** Bound to one approved metadata write or one journaled grant removal. */
  directoryTemporaryWrite?: { tenantId: string; tokenDigest: string; path: string; method: "PATCH" | "DELETE"; kind: "metadata" | "removal" }
  /** Installer restore also binds its source for metadata reads and content uploads. */
  appRestoreDestination?: string
  /** The source and destinations admitted for a cross-tenant backup copy. */
  copyTenants?: { source: string; destinations: string[] }
  directoryActor?: Pick<SignedInAccount, "username" | "name">
  /** The audit binding of the admin who started an archive download, captured before its route runs. */
  downloadAudit?: AuditBinding
  /** The account whose delegated token the request used first: the admin who really acted. */
  tokenActor?: Pick<SignedInAccount, "username" | "name">
}

/** Records the account a delegated token was issued for, once per request. */
export function captureTokenActor(actor: Pick<SignedInAccount, "username" | "name">): void {
  const metadata = executionMetadata.getStore()
  if (metadata && !metadata.tokenActor) metadata.tokenActor = actor
}
/** Main-process context only. Request bodies, headers and response JSON cannot set it. */
export const executionMetadata = new AsyncLocalStorage<ExecutionMetadata>()

/** An absent history view alone cannot distinguish a direct tenant from a denied one. */
export function visibleJob(job: { tenantId: string }) {
  return executionMetadata.getStore()?.jobTenants?.has(job.tenantId.toLowerCase()) ?? true
}

/** Portfolio queries must use each participant's view, including direct tenants. */
export function historyViewFor(tenant: string) {
  const context = executionMetadata.getStore()
  return context?.historyViews ? context.historyViews.get(tenant.toLowerCase()) : context?.historyView
}

/** Runs work that changes `tenantId` with the admin's sign-in, also where app sign-in is on. */
export function asAdministrator<T>(tenantId: string, run: () => T): T {
  const parent = executionMetadata.getStore()
  return executionMetadata.run({ ...parent, administrator: new Set([...(parent?.administrator ?? []), tenantId.toLowerCase()]) }, run)
}
// Browser-safe audit code reads the current trigger through this registry instead of
// importing node:async_hooks, which the renderer bundle cannot include.
;(globalThis as Record<symbol, unknown>)[Symbol.for("tenuvault.executionMetadata")] = executionMetadata
export function captureDirectoryExecutionActor(connection: RestoreConnection) {
  const metadata = executionMetadata.getStore()
  if (metadata) metadata.directoryActor = { username: connection.auditActor?.username ?? connection.userId, name: connection.auditActor?.name }
}
