import type { GraphCall } from "../../portal/lib/policies/graph-restore"
import type { Plan } from "../../shared/plans"
import type { OibPrintOptions } from "../../shared/oib/report-html"
import type { PdfBranding } from "../../shared/pdf/theme"
import { DELEGATED_CLIENT_SECRET } from "../../shared/constants"
import type { TenantRecords } from "./records"
import type { ArmRequest, ArmResponse } from "../azure/arm"
import type { SyslogLookup, SyslogSend } from "./notifications/syslog"

/** A connected tenant as the main process knows it. */
export interface TenantProfile {
  tenantId: string
  name: string
  clientId: string
  storageAccountName: string
  /** Azure placement of the backup storage, as the tenant was connected with. Hints only: ARM confirms them. */
  subscriptionId?: string
  resourceGroupName?: string
  location?: string
  automationAccountName?: string
}

/** The applied change set a rollback recovers; see features/recovery.ts. */
export interface RecoveryScope {
  changeSetId: string
}

/**
 * What the roadmap workflows get from the app. Everything is injected, so each workflow is
 * tested with fakes (see test/helpers/feature-deps.ts) and never reaches for globals.
 */
/** Whether work that only reads the tenant can run now: an admin is signed in, or app sign-in reads it. */
export const canRead = (deps: Pick<FeatureDeps, "actor" | "reads">, tenantId: string): boolean => deps.actor(tenantId) !== null || deps.reads?.(tenantId) === true

export interface FeatureDeps {
  records: TenantRecords
  canEditConfig: (id: string) => Promise<boolean>
  background?: <T>(id: string, rule: "history.read" | "config.edit", run: () => Promise<T>) => Promise<T>
  recheckCis?: (tenantId: string, changeSetId: string) => Promise<void>
  /** The tenant's plan; throws when the tenant is not signed in or not licensed. */
  plan: (tenantId: string) => Promise<Plan>
  /** Whether both tenants have an active Pro or MSP entitlement, including Pro trials (two-tenant actions). */
  proPair: (a: string, b: string) => boolean
  /** A connected tenant, or null. */
  tenant: (tenantId: string) => TenantProfile | null
  /** IDs of every connected tenant. */
  tenants: () => string[]
  /** The signed-in admin of a tenant, for attributing records; null when unknown. */
  actor: (tenantId: string) => { id: string; name: string } | null
  /** Whether app sign-in reads the tenant although no admin is signed in. */
  reads?: (tenantId: string) => boolean
  /**
   * Microsoft Graph (beta) for a tenant with the signed-in admin's delegated token. With
   * `journal`, every non-GET call is recorded in the restore write journal as uncertain until
   * its outcome is known, and a repeated uncertain write is refused until reconciled. With
   * `recovery`, only the change set engine's rollback path: a tenant whose license ended may
   * still be used to roll back the named applied change set (see features/recovery.ts).
   *
   * With app sign-in on, reading uses the tenant's app instead, and `journal` and `recovery` still
   * use the admin. `person` is for what only a signed-in person can do, such as sending mail as them.
   * `writes` names the folders the caller is about to change: a missing permission is refused here, before the first write.
   */
  graph: (tenantId: string, options?: { journal?: boolean; recovery?: RecoveryScope; person?: boolean; writes?: readonly string[] }) => Promise<GraphCall>
  /**
   * Calls one of the app's own API routes with the tenant's credentials filled in
   * (see apiBody). With `recovery`, only the pre-change backup of a rollback, under the same
   * recovery authorization as `graph`.
   */
  api: (path: string, tenantId: string, body?: Record<string, unknown>, options?: { recovery?: RecoveryScope }) => Promise<Response>
  /** fetch for customer-configured endpoints (notification webhooks); never Graph or storage. */
  externalFetch: typeof fetch
  /** A system notification on this computer. */
  notify: (title: string, body: string) => void
  /** Syslog over TLS: the sender, DNS lookup and computer name. Tests replace them; the app uses the defaults in notifications/syslog.ts. */
  syslog?: { send?: SyslogSend; lookup?: SyslogLookup; hostname?: () => string | null }
  /** Keep the admitted sign-in through queued or background watcher work. */
  withTenantConnection?: <T>(tenantId: string, run: () => T) => T
  /** Keeps the administrator signed in while background work changes the tenant. Call the returned function when it ended. */
  holdAdministrator?: (tenantId: string) => () => void
  /**
   * The Azure watcher's heartbeat.json from the tenant's backup storage account, read with the
   * signed-in admin's storage token. "missing" when there is none (or the storage is local).
   */
  watcherHeartbeat?: (tenantId: string) => Promise<WatcherHeartbeatRead>
  /**
   * Writes the Azure watcher's alerts.json next to its state in the tenant's backup storage
   * account, with the signed-in admin's storage token. The watcher reads it on its next run.
   */
  watcherAlertsWrite?: (tenantId: string, text: string) => Promise<WatcherAlertsWrite>
  /**
   * Azure Resource Manager with the signed-in admin's delegated token, for the watcher
   * deployment. Paths only (see azure/arm.ts), so the token reaches no other host.
   */
  arm?: (tenantId: string, request: ArmRequest) => Promise<ArmResponse>
  /** Prints report HTML to PDF in a hidden, locked-down window (report-export.ts). */
  printPdf?: (html: string, options: OibPrintOptions, signal?: AbortSignal) => Promise<Uint8Array>
  /** The PDF branding the tenant's plan allows. */
  pdfBranding?: (tenantId: string) => Promise<PdfBranding | undefined>
  /** The running app's version, for evidence records. */
  appVersion?: () => string
  now: () => Date
}

export function withTenantConnection<T>(deps: FeatureDeps, tenantId: string, run: () => T): T {
  return deps.withTenantConnection ? deps.withTenantConnection(tenantId, run) : run()
}

/**
 * The JSON body deps.api sends to one of the app's own routes: the caller's fields, the
 * tenant's credentials, and subscriptionId and resourceGroupName defaulted to "local". The
 * backup routes require those two but storage never uses them, for local or Azure accounts.
 */
export type WatcherHeartbeatRead =
  | { status: "ok"; runAt: string | null; lastError: string | null; alertsHash?: string | null; runbookVersion?: string | null; alertsSource?: string | null; alertsState?: "active" | "paused" | null; supportsAlertsV2?: boolean; identityPrincipalId?: string | null; jobId?: string | null }
  | { status: "missing" }
  | { status: "error"; message: string }

export type WatcherAlertsWrite = { status: "ok" } | { status: "error"; message: string }

export function apiBody(tenantId: string, profile: Pick<TenantProfile, "clientId" | "storageAccountName">, body: Record<string, unknown> = {}): Record<string, unknown> {
  return { subscriptionId: "local", resourceGroupName: "local", ...body, tenantId, appId: profile.clientId, clientSecret: DELEGATED_CLIENT_SECRET, storageAccountName: profile.storageAccountName }
}
