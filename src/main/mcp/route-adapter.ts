import { INTERNAL_API_ORIGIN, LOCAL_STORAGE_PREFIX } from "../../shared/constants"
import { allows, FEATURE_PLAN, PlanRequired, type Feature, type Plan } from "../../shared/plans"
import { isGuid } from "../../shared/security"
import type { ApiHost } from "../api/host"
import { apiBody, type TenantProfile } from "../features/deps"

export class McpRequestError extends Error {
  constructor(readonly status: number, message: string, readonly details: Record<string, unknown> = {}) {
    super(message)
  }
}

interface Options {
  authorize?: (tenant: string, tool: string, input: unknown) => Promise<void>
  hasSharedHistory?: (tenant: string, account: string) => Promise<boolean>
  host: Pick<ApiHost, "dispatch">
  tenants: () => readonly string[]
  profile: (tenantId: string) => TenantProfile | null
  requireEntitlement: (tenantId: string) => Promise<Plan>
  guardedActionsEnabled?: (autoApproved: boolean) => boolean
  hasSavedScope?: (tenantId: string) => boolean
  localStorageReady?: () => boolean
}

type WriteBinding = Pick<TenantProfile, "storageAccountName" | "clientId"> & { autoApproved?: boolean; expiresAt?: number }

type ReadRoute = "/api/list-backups" | "/api/list-backup-contents" | "/api/backup-changes" | "/api/audit/logs" | "/api/mcp/read-backup"
  | "/api/mcp/action-tools" | "/api/restore-validate" | "/api/restore-preview" | "/api/backup/status"
export type McpActionRoute = "/api/restore-backup" | "/api/restore-configuration" | "/api/backup/start"

// Use only a known feature id. Route error text can contain sensitive diagnostics.
async function refusedPlan(response: Response): Promise<PlanRequired> {
  const body = await response.json().catch(() => null)
  const feature = body?.upgrade
  return new PlanRequired(typeof feature === "string" && Object.hasOwn(FEATURE_PLAN, feature) ? feature as Feature : "mcpServer")
}

export class McpRouteAdapter {
  constructor(private readonly options: Options) {}

  async authorize(tenant: string, tool: string, input: unknown) {
    try { await this.options.authorize?.(tenant, tool, input) }
    catch (error) { throw new McpRequestError(403, error instanceof Error ? error.message : "Access denied by the Windows service.") }
  }

  tenantIds(): string[] {
    return [...new Set(this.options.tenants().filter(isGuid).map(id => id.toLowerCase()))]
  }

  requireConnected(...ids: string[]): void {
    const connected = this.tenantIds()
    if (!ids.every(id => connected.includes(id))) throw new McpRequestError(404, "The selected tenant is not connected.")
  }

  async requirePlan(tenantId: string): Promise<Plan> {
    this.requireConnected(tenantId)
    await this.authorize(tenantId, "list_tenants", {})
    const plan = await this.options.requireEntitlement(tenantId).catch(() => null)
    if (!plan || !allows(plan, "mcpServer")) throw new PlanRequired("mcpServer")
    this.requireConnected(tenantId)
    return plan
  }

  async entitledTenants(): Promise<Array<{ tenantId: string; plan: Plan }>> {
    const checked = await Promise.all(this.tenantIds().map(async tenantId => {
      const plan = await this.requirePlan(tenantId).catch(() => null)
      return plan ? { tenantId, plan } : null
    }))
    const entitled = checked.filter(entry => entry !== null)
    if (!entitled.length) throw new PlanRequired("mcpServer")
    return entitled
  }

  async requireAnyPlan(): Promise<void> {
    for (const tenantId of this.tenantIds()) {
      if (await this.requirePlan(tenantId).catch(() => null)) return
    }
    throw new PlanRequired("mcpServer")
  }

  async resolve(tenantId?: string) {
    const ids = this.tenantIds()
    if (tenantId === undefined && ids.length > 1) {
      await this.requireAnyPlan()
      throw new McpRequestError(400, "More than one tenant is connected. Provide an explicit tenantId.")
    }
    if (tenantId !== undefined && !isGuid(tenantId)) throw new McpRequestError(400, "tenantId must be a GUID.")
    const id = tenantId?.toLowerCase() ?? ids[0]
    if (!id) throw new PlanRequired("mcpServer")
    const plan = await this.requirePlan(id)
    return { tenantId: id, plan }
  }

  profile(id: string): TenantProfile | null {
    return this.options.profile(id)
  }

  hasSavedScope(tenantId: string): boolean {
    return this.options.hasSavedScope?.(tenantId) === true
  }

  async dispatch<T>(tenantId: string, correlationId: string, path: ReadRoute, body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    const plan = await this.requirePlan(tenantId)
    const profile = this.profile(tenantId)
    if (!profile) throw new McpRequestError(404, "Backup storage is not configured for this tenant.")
    // The local store can initialize its first key on demand. A read must not do that.
    if (path !== "/api/backup/status" && path !== "/api/audit/logs" &&
        profile.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) && this.options.localStorageReady?.() === false &&
        !await this.options.hasSharedHistory?.(tenantId, profile.storageAccountName)) {
      throw new McpRequestError(503, "Local backup keys are unavailable. Check backup storage in TenuVault.")
    }
    const request = new Request(INTERNAL_API_ORIGIN + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(apiBody(tenantId, profile, { ...body, subscriptionId: "local", resourceGroupName: "local", mcpPlan: plan })),
      signal,
    })
    const response = await this.options.host.dispatch(request, { trigger: "mcp", correlationId })
    if (!response.ok) {
      if (response.status === 402) throw await refusedPlan(response)
      if (response.status === 401) throw new McpRequestError(401, "Sign in to this tenant in TenuVault.", { requiresUserAction: "sign_in", missingScopes: [] })
      if (response.status === 428) throw new McpRequestError(428, "Accept the tenant disclaimer in TenuVault first.", { requiresUserAction: "disclaimer_required", disclaimerRequired: true })
      // Only the MCP-specific routes supply curated client-facing errors.
      const curated = path === "/api/mcp/read-backup" || path === "/api/mcp/action-tools" || path === "/api/list-backup-contents"
      const error = curated ? await response.json().catch(() => null) : null
      const message = typeof error?.error === "string" ? error.error : "TenuVault could not complete the backup or audit request."
      throw new McpRequestError(response.status, message)
    }
    const result = await response.json() as T
    // A read from Azure, Graph or disk can finish after the user signs out.
    this.requireConnected(tenantId)
    return result
  }

  // Entitlement checks can yield to sign-out, connection edits and mode changes.
  // Bind the final request to the exact connection the admin reviewed.
  private writeProfile(tenantId: string, expected: WriteBinding): TenantProfile {
    const current = this.profile(tenantId)
    if (expected.expiresAt !== undefined && expected.expiresAt <= Date.now()) throw new McpRequestError(409, "The approved request expired. Review it again.")
    if (this.options.guardedActionsEnabled?.(!!expected.autoApproved) === false) throw new McpRequestError(403, "The current MCP settings no longer allow this action.")
    if (expected.autoApproved && !this.hasSavedScope(tenantId)) throw new McpRequestError(403, "An unattended backup requires a saved scope.")
    if (!current || current.clientId !== expected.clientId || current.storageAccountName !== expected.storageAccountName ||
        !this.tenantIds().includes(tenantId)) {
      throw new McpRequestError(409, "The tenant connection changed. Review the request again.")
    }
    return current
  }

  /** Write dispatch: audited once through ApiHost onHandled with correlationId = actionId. */
  async dispatchAction<T>(tenantId: string, correlationId: string, path: McpActionRoute, body: Record<string, unknown>, expected: WriteBinding, signal?: AbortSignal): Promise<T> {
    const plan = await this.requirePlan(tenantId)
    const profile = this.writeProfile(tenantId, expected)
    const request = new Request(INTERNAL_API_ORIGIN + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(apiBody(tenantId, profile, { ...body, subscriptionId: "local", resourceGroupName: "local", mcpPlan: plan })),
      signal,
    })
    return this.writeResponse<T>(request, correlationId, () => this.writeProfile(tenantId, expected))
  }

  /** Cross-tenant restore dispatch: source storage + target Graph sign-in, via targetTenants. */
  async dispatchCrossTenantRestore<T>(sourceTenantId: string, targetTenantId: string, correlationId: string, body: Record<string, unknown>, source: WriteBinding, target: WriteBinding, signal?: AbortSignal): Promise<T> {
    await this.requirePlan(sourceTenantId)
    await this.requirePlan(targetTenantId)
    const sourceProfile = this.writeProfile(sourceTenantId, source)
    const targetProfile = this.writeProfile(targetTenantId, target)
    const request = new Request(INTERNAL_API_ORIGIN + "/api/restore-backup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(apiBody(sourceTenantId, sourceProfile, {
        ...body, subscriptionId: "local", resourceGroupName: "local",
        targetTenants: [{ tenantId: targetTenantId, appId: targetProfile.clientId }],
      })),
      signal,
    })
    return this.writeResponse<T>(request, correlationId, () => {
      this.writeProfile(sourceTenantId, source)
      this.writeProfile(targetTenantId, target)
    })
  }

  private async writeResponse<T>(request: Request, correlationId: string, recheck: () => void): Promise<T> {
    const response = await this.options.host.dispatch(request, { trigger: "mcp", correlationId }, recheck)
    if (response.ok) return response.json() as Promise<T>
    // The portal may include a Graph error or other sensitive diagnostic text.
    if (response.status === 402) throw await refusedPlan(response)
    if (response.status === 401) throw new McpRequestError(401, "Sign in to this tenant in TenuVault.")
    if (response.status === 428) throw new McpRequestError(428, "Accept the tenant disclaimer in TenuVault first.")
    if (response.status === 403) throw new McpRequestError(403, "Check access for this action in TenuVault.")
    if (response.status === 409) throw new McpRequestError(409, "The request could not proceed. Review its current state in TenuVault.")
    throw new McpRequestError(response.status, "TenuVault could not complete the request. Check the activity in TenuVault.")
  }
}
