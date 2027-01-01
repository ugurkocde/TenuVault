import { AsyncLocalStorage } from "node:async_hooks"
import type { GraphCall } from "../../portal/lib/policies/graph-restore"
import { graphCaller } from "../../portal/lib/policies/graph-restore"
import { writePermissionBlocker } from "../../shared/services/modules"
import { grantedPermissions } from "../../shared/services/token"
import { INTERNAL_API_ORIGIN } from "../../shared/constants"
import type { Plan } from "../../shared/plans"
import type { ChangeSetRecord } from "./change-sets/model"
import { asAdministrator } from "../api/execution-metadata"
import { apiBody, type FeatureDeps, type RecoveryScope, type TenantProfile } from "./deps"
import { DOMAINS } from "./domains"
import { inBackupRead } from "../license/backup-reads"
import type { TenantRecords } from "./records"
import { FeatureError } from "./route"

/**
 * Recovery authorization: rolling back a change set that was applied while the tenant was
 * licensed must stay possible after the license ended, also for a tenant that the Community
 * plan no longer covers (an expired MSP license leaves every tenant but the Community one
 * unusable). Rollback writes the captured pre-change state back, never new content.
 *
 * Only the change set engine asks for it, and only for a rollback: previewing or creating the
 * rollback of an applied change set, and reviewing, approving and applying a change set of kind
 * "rollback". It covers exactly two things: acquiring the Graph client, and the pre-change
 * backup the apply requires. The backup runs through the app's own routes and the fetch bridge,
 * so the authorization is carried as a request-scoped async context that only `featureAccess`
 * enters, for the named tenant and the backup paths below. Requests from the renderer, other
 * tenants and other work never run in it. The tenant must still be connected, not removed and
 * signed in; review, approval, lineage and integrity checks are the engine's as for any change.
 */
const recoveryContext = new AsyncLocalStorage<string>()

/** The app routes a recovery may call: start the pre-change backup, poll it and check its contents. */
export const RECOVERY_API_PATHS: ReadonlySet<string> = new Set(["/api/backup/start", "/api/backup/status", "/api/list-backup-contents"])

/** Whether the current request runs inside a recovery of this tenant. */
export function inRecovery(tenantId: string): boolean {
  return recoveryContext.getStore() === tenantId.toLowerCase()
}

/** Whether the scope names a change set of the tenant that was applied and is not itself a rollback. */
export function recoverable(records: TenantRecords, tenantId: string, scope: RecoveryScope): boolean {
  const record = records.get<ChangeSetRecord>(DOMAINS.changeSets, tenantId.toLowerCase(), scope.changeSetId)
  return !!record && record.kind !== "rollback" && !!record.preChange
}

export interface RecoveryLicense {
  requireEntitlement: (tenantId: string) => Promise<Plan>
  /** Like requireEntitlement, but resolves null instead of refusing a tenant whose license ended. */
  requireRecovery: (tenantId: string) => Promise<Plan | null>
  /** Like requireEntitlement, but resolves null for a tenant whose existing backups stay readable. */
  requireBackupRead?: (tenantId: string) => Promise<Plan | null>
}

/** What a request does with the tenant; only a read of its backup storage names itself. */
export type TenantUse = "backup-read"

/**
 * The license check of the fetch bridge and the backup engine: requireEntitlement, except for
 * the tenant of a recovery in progress in this async context, and except for storage reads of a
 * window request that lists, opens or downloads the tenant's backups (license/backup-reads.ts).
 */
export function tenantAuthorizer(license: RecoveryLicense): (tenantId: string, use?: TenantUse) => Promise<Plan | null> {
  return (tenantId, use) => {
    if (inRecovery(tenantId)) return license.requireRecovery(tenantId)
    if (use === "backup-read" && license.requireBackupRead && inBackupRead(tenantId)) return license.requireBackupRead(tenantId)
    return license.requireEntitlement(tenantId)
  }
}

/** A request to a recovery backup path for the tenant of the recovery in progress; the plan guard lets it pass. */
export async function isRecoveryBackupRequest(request: Request): Promise<boolean> {
  if (request.method !== "POST" || !RECOVERY_API_PATHS.has(new URL(request.url).pathname.replace(/\/$/, ""))) return false
  const body = (await request.clone().json().catch(() => null)) as { tenantId?: unknown; bulk?: unknown; targetTenants?: unknown } | null
  // One tenant only: a bulk request keeps the plan check.
  return typeof body?.tenantId === "string" && body.bulk === undefined && body.targetTenants === undefined && inRecovery(body.tenantId)
}

/** The API host's plan guard: the backup requests of a recovery in progress pass, every other request goes to `guard`. */
export function withRecoveryBackups(guard: (request: Request) => Promise<Response | null>): (request: Request) => Promise<Response | null> {
  return async (request) => ((await isRecoveryBackupRequest(request)) ? null : guard(request))
}

/**
 * The license side of the backup engine and the fetch bridge (src/main/index.ts): every token
 * request and local backup access is authorized with `authorizeTenant`, and a recovery backup
 * keeps everything (retention 0), so a rollback after a plan ended never deletes older backups.
 */
export function backupAuthorization(options: {
  license: RecoveryLicense
  tokenFor: (tenantId: string, clientId: string, scope: string, forceRefresh?: boolean) => Promise<{ accessToken: string }>
  retentionDays: (tenantId: string) => number
}) {
  const authorizeTenant = tenantAuthorizer(options.license)
  return {
    authorizeTenant,
    /** `fresh`: a token Microsoft issues now instead of a cached one. */
    getToken: async (tenantId: string, clientId: string, scope: string, fresh?: boolean): Promise<string> => {
      await authorizeTenant(tenantId)
      return (await (fresh ? options.tokenFor(tenantId, clientId, scope, true) : options.tokenFor(tenantId, clientId, scope))).accessToken
    },
    retentionDays: (tenantId: string): number => (inRecovery(tenantId) ? 0 : options.retentionDays(tenantId)),
  }
}

function refuse(): never {
  throw new Error("Recovery is only available for the rollback of an applied change set of this tenant.")
}

export interface FeatureAccessOptions {
  license: RecoveryLicense
  records: TenantRecords
  /** The app registration the tenant is signed in with; throws when it is not signed in. */
  signedInClient: (tenantId: string) => string
  tokenFor: (tenantId: string, clientId: string, scope: string, forceRefresh?: boolean) => Promise<{ accessToken: string }>
  /** The signed-in person's own token; `tokenFor` when left out. */
  personToken?: (tenantId: string, clientId: string, scope: string, forceRefresh?: boolean) => Promise<{ accessToken: string }>
  fetch: typeof fetch
  dispatch: (request: Request) => Promise<Response>
  authorizeWrites?: (tenant: string, folders?: readonly string[]) => Promise<void>
  restoreAccessRecentlyVerified?: (tenantId: string) => boolean
  /** The permissions of a Graph token, also of one whose claims cannot be read. */
  graphGrant?: (token: string) => ReturnType<typeof grantedPermissions>
  tenantProfile: (tenantId: string) => Pick<TenantProfile, "clientId" | "storageAccountName"> | null
}

const GRAPH_SCOPE = "https://graph.microsoft.com/.default"

/** The Graph and app route dependencies of the roadmap workflows, with recovery authorization. */
export function featureAccess(options: FeatureAccessOptions): Pick<FeatureDeps, "graph" | "api"> {
  return {
    graph: async (tenantId, { journal, recovery, person, writes } = {}): Promise<GraphCall> => {
      if (journal || recovery || writes?.length) await options.authorizeWrites?.(tenantId, writes)
      if (recovery) {
        if (!recoverable(options.records, tenantId, recovery)) refuse()
        await options.license.requireRecovery(tenantId)
      } else {
        await options.license.requireEntitlement(tenantId)
      }
      const clientId = options.signedInClient(tenantId)
      // A caller that journals its writes, or rolls back, changes the tenant, so it never gets the app's token.
      const source = person && options.personToken ? options.personToken : options.tokenFor
      const request = (fresh?: true) => fresh ? source(tenantId, clientId, GRAPH_SCOPE, fresh) : source(tenantId, clientId, GRAPH_SCOPE)
      const tokenOf = (fresh?: true) => journal || recovery ? asAdministrator(tenantId, () => request(fresh)) : request(fresh)
      let token = await tokenOf()
      if (writes?.length) {
        const missing = () => writePermissionBlocker(writes, (options.graphGrant ?? grantedPermissions)(token.accessToken), clientId)
        // Access that was added a moment ago is not in a token from before.
        if (missing()) token = await tokenOf(true)
        const reason = missing()
        if (reason) throw new FeatureError(reason, 403)
      }
      return graphCaller(token.accessToken, options.fetch, {
        tenant: journal ? tenantId.toLowerCase() : undefined,
        retryForbiddenWrite: () => options.restoreAccessRecentlyVerified?.(tenantId) === true,
        refreshToken: async () => (await tokenOf(true)).accessToken,
      })
    },
    api: async (path, tenantId, body = {}, { recovery } = {}) => {
      const profile = options.tenantProfile(tenantId)
      if (!profile) return Response.json({ error: "This tenant is no longer connected." }, { status: 404 })
      const request = () => options.dispatch(new Request(`${INTERNAL_API_ORIGIN}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(apiBody(tenantId, profile, body)),
      }))
      if (!recovery) return request()
      if (!RECOVERY_API_PATHS.has(path) || !recoverable(options.records, tenantId, recovery)) refuse()
      return recoveryContext.run(tenantId.toLowerCase(), request)
    },
  }
}
