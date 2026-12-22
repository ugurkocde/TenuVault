import { expandedEntraScope } from "../../shared/intune/entra-scope"
import { PACK_REQUIRED } from "../../shared/services/modules"
import type { TokenGrant } from "./network-client"
import { RESOURCE_SCOPES } from "../../shared/constants"
import { isGuid, normalizeGuid } from "../../shared/security"
import { privilegedRestoreEnabled, DEFERRED_RESTORE_MESSAGE } from "../../shared/intune/directory-review-folders"
import { admittedDirectoryPermissions } from "../../shared/intune/restore-matrix"
import { tenantWriteTargets } from "../../shared/tenant-writes"
import { accessTokenDigest, observedTokenGrant, sharedTokenScopes, tokenIdentity } from "./token-identity"
import { APPLICATION_METADATA_RESTORE_PACK, GRANT_REMOVAL_SCOPE, isPackWriteScope, missingPackScopes, type PermissionPack } from "../../shared/services/permission-packs"
import {
  CONNECTION_WRITE_REFUSED,
  SETUP_HELPER_CLIENT_ID,
  START_NOW_REMOVED_REASON,
  TENUVAULT_APP_UNAVAILABLE,
  connectionNeedsMethod,
  isTenuVaultApp,
} from "../../shared/tenant-connection"
import type { TenantConnection } from "../../shared/tenant-connection"
import { executionMetadata } from "../api/execution-metadata"
import type { RequestAuthorization } from "../api/fetch-bridge"

const CONNECTION_CHANGED = "This tenant's sign-in method changed. Reload the tenant and try again."
const READER_WRITE_REFUSED = "The Backup Reader is read-only and cannot restore or change anything. Sign in as an administrator."
const TOKEN_UNVERIFIED = "TenuVault could not verify the tenant and app in this access token. Sign in again."
const NEEDS_SIGN_IN_METHOD = `${START_NOW_REMOVED_REASON} Choose a sign-in method.`
const SETUP_HELPER_ONLY = "Microsoft Graph Command Line Tools is only used by the setup helper and cannot back up or restore tenants."
type IssuedToken = TokenGrant & { tenantId: string; clientId: string; scope: string; expiresAt: number; reader?: true }

export interface AppRestoreAuthorization {
  connections: ReadonlyMap<string, string | undefined>
  authorize: () => Promise<void>
}

export class ConnectionCapabilities {
  // Retain the acquisition context in memory, keyed by a digest so opaque bearers stay untouched.
  private readonly issued = new Map<string, IssuedToken>()

  constructor(
    private readonly connection: (tenantId: string) => TenantConnection | null,
    private readonly packs: (tenantId: string) => readonly PermissionPack[] = () => [],
    private readonly tenuvaultAppEnabled: (fresh?: boolean) => Promise<boolean> = async () => false,
    private readonly tenuvaultAppEnabledNow?: () => boolean,
    private readonly refreshRestoreAccess?: (tenant: string) => Promise<void>,
  ) {}

  requireWrite(tenantIds: string[]): void {
    const blocker = this.writeBlocker(tenantIds)
    if (blocker) throw new Error(blocker)
  }

  requireResource(tenantId: string, _scope: string): void {
    if (this.needsMethod(tenantId)) throw new Error(NEEDS_SIGN_IN_METHOD)
  }

  requireConnection(tenantId: string, clientId: string, scope: string): void {
    if (normalizeGuid(clientId) === SETUP_HELPER_CLIENT_ID) throw new Error(SETUP_HELPER_ONLY)
    const record = this.record(tenantId)
    if (connectionNeedsMethod(record)) throw new Error(NEEDS_SIGN_IN_METHOD)
    if (record?.origin === "wizard" && normalizeGuid(record.clientId) !== normalizeGuid(clientId)) {
      throw new Error(CONNECTION_CHANGED)
    }
    const bound = executionMetadata.getStore()?.connections?.get(normalizeGuid(tenantId))
    if (bound && (isTenuVaultApp(bound) || isTenuVaultApp(clientId)) && normalizeGuid(bound) !== normalizeGuid(clientId)) {
      throw new Error(CONNECTION_CHANGED)
    }
    this.requireResource(tenantId, scope)
  }

  async requireConnectionEnabled(tenantId: string, clientId: string, scope: string = RESOURCE_SCOPES.graph, fresh = false): Promise<void> {
    if (isTenuVaultApp(clientId) && !await this.tenuvaultAppEnabled(fresh)) {
      throw tenuvaultAppUnavailable()
    }
    this.requireConnection(tenantId, clientId, scope)
  }

  requireIssuedToken(tenantId: string, clientId: string, scope: string, token: string, result?: TokenGrant & { expiresOn?: Date | null }): void {
    if (normalizeGuid(clientId) === SETUP_HELPER_CLIENT_ID) throw new Error(SETUP_HELPER_ONLY)
    if (isTenuVaultApp(clientId) || isTenuVaultApp(this.record(tenantId)?.clientId)) {
      this.requireConnection(tenantId, clientId, scope)
    }
    tenantId = normalizeGuid(tenantId)
    clientId = normalizeGuid(clientId)
    if (isTenuVaultApp(clientId)) {
      const identity = tokenIdentity(token)
      if (identity.decoded && (identity.tenantId !== tenantId || identity.clientId !== clientId)) throw new Error(TOKEN_UNVERIFIED)
    }
    this.rememberToken(token, { tenantId, clientId, scope, expiresAt: result?.expiresOn?.getTime() ?? Date.now() + 3600_000, grantedScopes: result?.grantedScopes })
  }

  bindOwnClientCredentials(tenantId: string, clientId: string, scope: string, token: string, expiresIn?: number): void {
    if (!isGuid(tenantId) || !isGuid(clientId) || isTenuVaultApp(clientId) || normalizeGuid(clientId) === SETUP_HELPER_CLIENT_ID) return
    this.requireIssuedToken(tenantId, clientId, scope, token, {
      expiresOn: new Date(Date.now() + (expiresIn ?? 3600) * 1000),
    })
  }

  /** Called by the Backup Reader only after its credential and resource checks passed. */
  bindReaderToken(tenantId: string, clientId: string, scope: string, token: string, expiresOn?: Date | null): void {
    if (normalizeGuid(clientId) === SETUP_HELPER_CLIENT_ID) throw new Error(SETUP_HELPER_ONLY)
    if (isTenuVaultApp(clientId) || !isGuid(tenantId) || !isGuid(clientId)) throw new Error(TOKEN_UNVERIFIED)
    this.rememberToken(token, { tenantId: normalizeGuid(tenantId), clientId: normalizeGuid(clientId), scope, expiresAt: expiresOn?.getTime() ?? Date.now() + 3600_000, reader: true })
  }

  private rememberToken(token: string, binding: IssuedToken): void {
    const now = Date.now()
    for (const [key, value] of this.issued) if (value.expiresAt <= now) this.issued.delete(key)
    this.issued.set(accessTokenDigest(token), binding)
  }

  appRestoreAuthorization(source: string, destination: string): AppRestoreAuthorization {
    const connections = this.bindConnections([source, destination])
    const sourceClient = connections.get(normalizeGuid(source)) ?? null
    const destinationClient = connections.get(normalizeGuid(destination)) ?? null
    if (this.needsMethod(source)) throw new Error(NEEDS_SIGN_IN_METHOD)
    this.requireWrite([destination])
    return {
      connections,
      authorize: async () => {
        if (this.needsMethod(source)) throw new Error(NEEDS_SIGN_IN_METHOD)
        await this.requireAppRestoreWrite(destination, destinationClient)
        this.requireBoundParticipant(source, sourceClient)
      },
    }
  }

  async requireAppRestoreWrite(tenantId: string, admittedClientId: string | null): Promise<void> {
    this.requireWrite([tenantId])
    const currentClientId = this.record(tenantId)?.clientId ?? null
    if (!isTenuVaultApp(admittedClientId) && !isTenuVaultApp(currentClientId)) return
    if (!admittedClientId || !currentClientId || normalizeGuid(admittedClientId) !== normalizeGuid(currentClientId)) {
      throw new Error(CONNECTION_CHANGED)
    }
    await this.requireConnectionEnabled(tenantId, admittedClientId, RESOURCE_SCOPES.graph, true)
    this.requireWrite([tenantId])
    if (isTenuVaultApp(admittedClientId) && !this.restorePacks(tenantId).some(pack => pack.id === "intune-restore")) {
      throw new Error(PACK_REQUIRED)
    }
  }

  requireInteractive(tenantId: string): void {
    if (this.needsMethod(tenantId)) throw new Error(NEEDS_SIGN_IN_METHOD)
  }

  async guard(request: Request): Promise<Response | null> {
    if (request.method !== "POST") return null
    const body: unknown = await request.clone().json().catch(() => null)
    if (!body || typeof body !== "object" || Array.isArray(body)) return null
    const path = new URL(request.url).pathname.replace(/\/$/, "")
    const input = body as Record<string, unknown>
    if (path === "/api/backup/start" && typeof input.tenantId === "string" && this.needsMethod(input.tenantId)) {
      return Response.json({ error: NEEDS_SIGN_IN_METHOD }, { status: 403 })
    }
    const targets = tenantWriteTargets(path, input)
    if (path === "/api/restore-directory" && input.action === "resume" && typeof input.tenantId === "string") targets.push(input.tenantId)
    const copySource = path === "/api/restore-backup" && "targetTenants" in input && targets.length &&
      typeof input.tenantId === "string" ? input.tenantId : undefined
    const getBlocker = () => copySource && this.needsMethod(copySource) ? NEEDS_SIGN_IN_METHOD : this.writeBlocker(targets)
    const blocker = getBlocker()
    if (!blocker || blocker === PACK_REQUIRED) {
      await Promise.all([...new Set(targets.map(normalizeGuid))].map(tenant => this.refreshRestoreAccessBounded(tenant)))
    }
    const currentBlocker = getBlocker()
    return currentBlocker ? Response.json({ error: currentBlocker, ...(path === "/api/restore-backup" && { code: CONNECTION_WRITE_REFUSED }) }, { status: 403 }) : null
  }

  async refreshRestoreAccessBounded(tenant: string): Promise<void> {
    if (this.record(tenant)?.method !== "tenuvaultApp" || !this.refreshRestoreAccess) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        new Promise<void>(resolve => { timer = setTimeout(resolve, 15_000) }),
        this.refreshRestoreAccess(normalizeGuid(tenant)),
      ])
    } catch { /* Leave unverified permissions blocked. */ }
    finally { clearTimeout(timer) }
  }

  bindConnections(tenantIds: readonly string[]): ReadonlyMap<string, string | undefined> {
    const parent = executionMetadata.getStore()?.connections
    return new Map(tenantIds.map(tenant => {
      const id = normalizeGuid(tenant)
      const record = this.record(id)
      return [id, parent?.has(id) ? parent.get(id) : record?.clientId]
    }))
  }

  withTenantConnection<T>(tenantId: string, run: () => T): T {
    const parent = executionMetadata.getStore()
    if (parent?.connections?.has(normalizeGuid(tenantId))) return run()
    const connections = new Map([...parent?.connections ?? [], ...this.bindConnections([tenantId])])
    return executionMetadata.run({ ...parent, connections }, run)
  }

  graphGrant(token: string): ReturnType<typeof observedTokenGrant> {
    const acquisition = this.issued.get(accessTokenDigest(token))
    const scopes = acquisition?.scope === RESOURCE_SCOPES.graph && !acquisition.reader && acquisition.expiresAt > Date.now()
      ? acquisition.grantedScopes : undefined
    return observedTokenGrant(token, scopes)
  }

  async authorizeRequest(url: URL, input: RequestInfo | URL, init: RequestInit | undefined, routeTenant: string | null): Promise<void | RequestAuthorization> {
    const authorization = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("authorization")
    const token = /^Bearer\s+(.+)$/i.exec(authorization ?? "")?.[1]
    const digest = token ? accessTokenDigest(token) : undefined
    const metadata = executionMetadata.getStore()
    const graph = url.origin === "https://graph.microsoft.com"
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const mutation = method !== "GET" && method !== "HEAD"
    const graphWrite = graph && mutation
    const resource = graph ? RESOURCE_SCOPES.graph
      : url.hostname === "management.azure.com" ? RESOURCE_SCOPES.management
      : url.hostname.endsWith(".blob.core.windows.net") ? RESOURCE_SCOPES.storage
      : url.hostname === "api.securitycenter.microsoft.com" ? "https://api.securitycenter.microsoft.com/.default" : undefined
    const azureWrite = mutation && (resource === RESOURCE_SCOPES.management || resource === RESOURCE_SCOPES.storage)
    const registration = metadata?.registrationSetup ?? metadata?.registrationAddition
    if (registration && graph) {
      const { tenantId, clientId, tokenDigest } = registration
      const setup = Boolean(metadata?.registrationSetup)
      if ((setup ? clientId !== SETUP_HELPER_CLIENT_ID : !isGuid(clientId) || isTenuVaultApp(clientId) || normalizeGuid(clientId) === SETUP_HELPER_CLIENT_ID) ||
        !isGuid(tenantId) || tokenDigest !== digest ||
        (routeTenant && normalizeGuid(routeTenant) !== tenantId)) throw new Error(TOKEN_UNVERIFIED)
      if (!graphWrite) return
      // The temporary consent bearer is separate from the tenant's persisted connection.
      const connections = setup ? this.bindConnections([tenantId]) : new Map([[tenantId, clientId]])
      return { beforeDispatch: () => this.requireWriteDispatch(connections) }
    }
    const acquisition = digest ? this.issued.get(digest) : undefined
    const identity = token && !acquisition ? tokenIdentity(token) : undefined
    const tenantId = acquisition?.tenantId ?? identity?.tenantId
    const clientId = acquisition?.clientId ?? identity?.clientId ?? null
    // The setup helper's client ID is only permitted inside registration setup/addition above.
    if (clientId && normalizeGuid(clientId) === SETUP_HELPER_CLIENT_ID) throw new Error(SETUP_HELPER_ONLY)
    const copy = metadata?.copyTenants
    const bound = metadata?.connections ?? (isGuid(routeTenant) ? this.bindConnections([routeTenant]) : undefined)
    const shared = isTenuVaultApp(clientId)
    // Own registrations keep the original transport. Their acquisition context is used
    // only when the TenuVault app connection participates or a tenant switches to it in flight.
    const usesSharedConnection = () => shared || (bound && [...bound].some(([id, admitted]) =>
      isTenuVaultApp(admitted) || isTenuVaultApp(this.record(id)?.clientId))) ||
      (tenantId && isTenuVaultApp(this.record(tenantId)?.clientId))
    const appRestoreDestination = metadata?.appRestoreDestination
    if (tenantId && resource && this.needsMethod(tenantId)) throw new Error(NEEDS_SIGN_IN_METHOD)
    if (!graphWrite && !azureWrite && !appRestoreDestination && !(graph && (bound?.size ?? 0) > 1) && !usesSharedConnection()) return
    let writes = graphWrite ? [url.pathname] : []
    if (graph && method === "POST" && /^\/(?:beta|v1\.0)\/\$batch$/i.test(url.pathname)) {
      // Inspect a copy so the real request keeps its body. Treat an uncopyable body as a write.
      const batch = init?.body instanceof ReadableStream ? null
        : await new Request(input instanceof Request ? input.clone() : input, init).json().catch(() => null) as { requests?: Array<{ method?: unknown; url?: unknown }> } | null
      writes = Array.isArray(batch?.requests) && batch.requests.length
        ? batch.requests.filter(step => typeof step?.method !== "string" || !["GET", "HEAD"].includes(step.method.toUpperCase())).map(step =>
          typeof step?.url === "string" && step.url.startsWith("/") && !step.url.startsWith("//") ? step.url : "")
        : [""]
    }

    // The Backup Reader only holds read permissions. Its writes stop here, before Microsoft refuses them.
    if (acquisition?.reader && writes.length) throw new Error(READER_WRITE_REFUSED)

    const tenantWrite = writes.length > 0 || azureWrite
    const checkAtDispatch = tenantWrite || shared || Boolean(appRestoreDestination) || (graph && (bound?.size ?? 0) > 1)
    const writeConnections = new Map(bound)
    if (tenantWrite && tenantId && !writeConnections.has(tenantId)) {
      // A Backup Reader token names an unattended app, so bind the tenant's sign-in instead.
      writeConnections.set(tenantId, azureWrite && acquisition?.reader ? this.record(tenantId)?.clientId : clientId ?? undefined)
    }

    const temporary = metadata?.directoryTemporaryWrite
    if (graph && temporary && graphWrite) {
      if (!privilegedRestoreEnabled) throw new Error(DEFERRED_RESTORE_MESSAGE)
      const scopes = temporary.kind === "metadata" ? APPLICATION_METADATA_RESTORE_PACK.scopes : [GRANT_REMOVAL_SCOPE]
      const pathAllowed = temporary.kind === "metadata"
        ? method === "PATCH" && isGuid(url.pathname.split("/")[3]) && /^\/beta\/applications\/[^/]+$/.test(url.pathname)
        : ["PATCH", "DELETE"].includes(method) && /^\/beta\/oauth2PermissionGrants\/[A-Za-z0-9_-]+$/.test(url.pathname)
      if (!token || !acquisition || !tenantId || !shared || temporary.tenantId !== tenantId ||
        temporary.tokenDigest !== digest || temporary.method !== method || temporary.path !== url.pathname ||
        url.search || !pathAllowed || (routeTenant && normalizeGuid(routeTenant) !== tenantId) ||
        acquisition.scope !== RESOURCE_SCOPES.graph || missingPackScopes(scopes, sharedTokenScopes(token, acquisition.grantedScopes)).length) throw new Error(TOKEN_UNVERIFIED)
      return { url, beforeDispatch: () => {
        this.requireBoundParticipant(tenantId, clientId)
        if (acquisition.expiresAt <= Date.now()) throw new Error(TOKEN_UNVERIFIED)
        if (temporary.kind === "metadata") {
          this.requireWrite([tenantId])
          this.requireTenuVaultAppEnabledNow()
        }
      } }
    }

    const check = () => {
      if (tenantWrite || appRestoreDestination) this.requireWriteDispatch(writeConnections)
      if (shared) this.requireTenuVaultAppEnabledNow()
      if (copy && writes.length && (!tenantId || !copy.destinations.some(id => normalizeGuid(id) === tenantId))) throw new Error(CONNECTION_CHANGED)
      if (!usesSharedConnection()) return
      if (appRestoreDestination && bound) {
        if (this.record(appRestoreDestination)?.method === "tenuvaultApp" &&
          !this.restorePacks(appRestoreDestination).some(pack => pack.id === "intune-restore")) throw new Error(PACK_REQUIRED)
      }
      if (token && (resource || shared || bound?.size) && (!tenantId || !clientId)) throw new Error(TOKEN_UNVERIFIED)
      if (acquisition && (acquisition.expiresAt <= Date.now() || (resource && acquisition.scope !== resource))) throw new Error(TOKEN_UNVERIFIED)

      if (tenantId && clientId) {
        const current = this.record(tenantId)
        const admitted = bound?.get(tenantId)
        if (bound?.size && !bound.has(tenantId)) throw new Error(CONNECTION_CHANGED)
        // An unrelated shared participant does not pin two own registrations to one client ID.
        if (!acquisition?.reader && (shared || isTenuVaultApp(admitted) || isTenuVaultApp(current?.clientId))) {
          if (admitted && normalizeGuid(admitted) !== clientId) throw new Error(CONNECTION_CHANGED)
          if ((shared || current?.origin === "wizard" || (acquisition && current)) && (!current || normalizeGuid(current.clientId) !== clientId)) {
            throw new Error(CONNECTION_CHANGED)
          }
        }
      }

      if (!writes.length) return
      const targets = [tenantId ?? routeTenant].filter((id): id is string => id != null)
      this.requireWrite(targets)
      if (!shared) {
        if (!token && targets.some(id => this.record(id)?.method === "tenuvaultApp")) throw new Error(PACK_REQUIRED)
        return
      }

      if (!token || !tenantId) throw new Error(PACK_REQUIRED)
      const permissions = sharedTokenScopes(token, acquisition?.grantedScopes)
      const allowed = this.restorePacks(tenantId)
      if (writes.some(path => {
        const recycle = metadata?.directoryRecycle
        const type = method === "POST" && url.pathname === path && recycle?.path === path && /^\/beta\/directory\/deletedItems\/[0-9a-f-]+\/restore$/i.test(path) ? recycle.type : undefined
        const pack = allowed.find(pack => pack.id === (type ? "entra-restore" : restorePackForPath(path)))
        const scopes = type === "user" ? admittedDirectoryPermissions("Users", "recycle") : type === "group" ? ["Group.ReadWrite.All"] : []
        if (type === "user" && !scopes.length) return true
        return !pack || missingPackScopes([...pack.scopes, ...scopes], permissions).length > 0
      })) throw new Error(PACK_REQUIRED)
    }
    if (shared && tenantId && clientId) await this.requireConnectionEnabled(tenantId, clientId, RESOURCE_SCOPES.graph, true)
    // The bridge calls the dispatch check after its last await, in the same turn as fetch.
    if (!checkAtDispatch) check()
    const beforeDispatch = checkAtDispatch ? check : undefined
    return beforeDispatch ? { beforeDispatch } : undefined
  }

  private requireWriteDispatch(connections: ReadonlyMap<string, string | undefined>): void {
    for (const [tenant, admitted] of connections) {
      if (this.needsMethod(tenant)) throw new Error(NEEDS_SIGN_IN_METHOD)
      this.requireBoundParticipant(tenant, admitted ?? null)
      if (isTenuVaultApp(admitted)) this.requireTenuVaultAppEnabledNow()
    }
  }

  private requireTenuVaultAppEnabledNow(): void {
    if (this.tenuvaultAppEnabledNow?.() === false) throw tenuvaultAppUnavailable()
  }

  private requireBoundParticipant(tenant: string, admitted: string | null): void {
    const current = this.record(tenant)?.clientId ?? null
    if ((isTenuVaultApp(admitted) || isTenuVaultApp(current)) && admitted !== current) throw new Error(CONNECTION_CHANGED)
  }

  private record(tenant: string) {
    return isGuid(tenant) ? this.connection(normalizeGuid(tenant)) : null
  }

  private needsMethod(tenant: string): boolean {
    return connectionNeedsMethod(this.record(tenant))
  }

  private restorePacks(tenant: string): PermissionPack[] {
    const verified = new Set(this.record(tenant)?.graphScopes ?? [])
    return this.packs(tenant).filter(pack => pack.id.endsWith("-restore") && pack.scopes.some(isPackWriteScope) &&
      missingPackScopes(pack.scopes, verified).length === 0)
  }

  private writeBlocker(tenants: string[]): string | undefined {
    if (tenants.some(id => this.needsMethod(id))) return NEEDS_SIGN_IN_METHOD
    if (tenants.some(id => this.record(id)?.method === "tenuvaultApp" && !this.restorePacks(id).length)) return PACK_REQUIRED
  }
}

function tenuvaultAppUnavailable(): Error {
  return new Error(TENUVAULT_APP_UNAVAILABLE)
}

export function restorePackForPath(path: string): string | undefined {
  const graph = path.toLowerCase().split("?")[0]!.replace(/^\/(?:beta|v1\.0)\//, "/")
  if (!/^\/[a-z]/.test(graph) || graph.includes("%") || graph.includes("\\") || /\/(?:\.|\.\.)(?:\/|$)/.test(graph)) return
  if (/^\/(?:devicemanagement|deviceappmanagement)(?:\/|$)/.test(graph)) return "intune-restore"
  if (/^\/identity\/conditionalaccess(?:\/|$)/.test(graph)) return "conditionalAccess-restore"
  if (/^\/(?:applications|serviceprincipals|oauth2permissiongrants|rolemanagement|directory\/(?:deleteditems|administrativeunits)|identitygovernance\/privilegedaccess)(?:\/|$)/.test(graph)) return
  if (/^\/(?:security|rolemanagement)(?:\/|$)/.test(graph)) return
  if (expandedEntraScope || /^\/groups(?:\/|$)/.test(graph)) return "entra-restore"
}
