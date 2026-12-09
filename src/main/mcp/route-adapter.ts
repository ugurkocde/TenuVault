import { INTERNAL_API_ORIGIN } from "../../shared/constants"
import { allows, PlanRequired, type Plan } from "../../shared/plans"
import { isGuid } from "../../shared/security"
import type { ApiHost } from "../api/host"
import { apiBody, type TenantProfile } from "../features/deps"

export class McpRequestError extends Error {
  constructor(readonly status: number, message: string, readonly details: Record<string, unknown> = {}) {
    super(message)
  }
}

interface Options {
  host: Pick<ApiHost, "dispatch">
  tenants: () => readonly string[]
  profile: (tenantId: string) => TenantProfile | null
  requireEntitlement: (tenantId: string) => Promise<Plan>
}

type ReadRoute = "/api/list-backups" | "/api/list-backup-contents" | "/api/backup-changes" | "/api/audit/logs" | "/api/mcp/read-backup"

export class McpRouteAdapter {
  constructor(private readonly options: Options) {}

  tenantIds(): string[] {
    return [...new Set(this.options.tenants().filter(isGuid).map(id => id.toLowerCase()))]
  }

  async requirePlan(tenantId: string): Promise<Plan> {
    if (!this.tenantIds().includes(tenantId)) throw new McpRequestError(404, "The selected tenant is not connected.")
    const plan = await this.options.requireEntitlement(tenantId).catch(() => null)
    if (!plan || !allows(plan, "mcpServer")) throw new PlanRequired("mcpServer")
    if (!this.tenantIds().includes(tenantId)) throw new McpRequestError(404, "The selected tenant is not connected.")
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

  async dispatch<T>(tenantId: string, correlationId: string, path: ReadRoute, body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    const plan = await this.requirePlan(tenantId)
    const profile = this.profile(tenantId)
    if (!profile) throw new McpRequestError(404, "Backup storage is not configured for this tenant.")
    const request = new Request(INTERNAL_API_ORIGIN + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(apiBody(tenantId, profile, { ...body, subscriptionId: "local", resourceGroupName: "local", mcpPlan: plan })),
      signal,
    })
    const response = await this.options.host.dispatch(request, { trigger: "mcp", correlationId })
    if (!response.ok) {
      if (response.status === 402) throw new PlanRequired("mcpServer")
      if (response.status === 401) throw new McpRequestError(401, "Sign in to this tenant in TenuVault.", { requiresUserAction: "sign_in", missingScopes: [] })
      // Only the MCP-specific route supplies curated client-facing errors.
      const error = (path === "/api/mcp/read-backup" || path === "/api/list-backup-contents") ? await response.json().catch(() => null) : null
      const message = typeof error?.error === "string" ? error.error : "TenuVault could not complete the backup or audit request."
      throw new McpRequestError(response.status, message)
    }
    return response.json() as Promise<T>
  }
}
