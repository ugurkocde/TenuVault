import { randomUUID } from "node:crypto"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { isLargeBackup } from "../../shared/backup-storage"
import { isBackupName } from "../../shared/intune/backup-names"
import { typeForFolder } from "../../shared/intune/registry"
import { PlanRequired } from "../../shared/plans"
import { isGraphId } from "../../shared/security"
import { LOCAL_STORAGE_PREFIX } from "../../shared/constants"
import { AuditEventType } from "../../portal/lib/audit/types"
import type { McpActivity } from "./activity"
import { redactMcpPayload, REDACTED } from "./redactor"
import { McpRequestError, type McpRouteAdapter } from "./route-adapter"

const tenantIdInput = z.string().max(64).optional()
const backupId = z.string().max(64).refine(isBackupName, "Invalid backup ID.")
const folder = z.string().max(80).refine(value => /^[a-zA-Z0-9]+$/.test(value) && (!!typeForFolder(value) || value === "DeviceCompliancePolicies"), "Unknown backup folder.")
  .transform(value => typeForFolder(value)?.folder ?? value)
const itemId = z.string().max(256).refine(isGraphId, "Invalid item ID.")
const cursor = z.string().regex(/^(?:0|[1-9]\d{0,7})$/).optional()
const limit = (fallback: number, max: number) => z.number().int().min(1).max(max).default(fallback)
const changeType = z.enum(["added", "removed", "modified", "all"]).optional()
const includeActors = z.boolean().optional()
const includeFieldDiffs = z.boolean().optional()

interface ListingEntry {
  id: string
  timestamp: string
  status: string
  counts?: Record<string, number>
  scope?: unknown
  totalPolicies?: number
  companionId?: string
}

interface TenantInfo {
  defaultDomain?: string
  isActive: boolean
  authState: "signed_in" | "sign_in_required"
  hasWriteScopes?: boolean | null
  disclaimerAccepted: boolean
}

interface Options {
  adapter: McpRouteAdapter
  activity: McpActivity
  tenantInfo: (id: string) => TenantInfo
}

function statusOf(status: string) {
  switch (status.toLowerCase()) {
    case "success":
    case "completed": return "completed"
    case "completedwithwarnings":
    case "partial": return "partial"
    case "failed": return "failed"
    default: return status.toLowerCase()
  }
}

function report(value: Record<string, unknown>, summary: string, isError = false): CallToolResult {
  return { structuredContent: redactMcpPayload(value) as Record<string, unknown>, content: [{ type: "text", text: summary }], ...(isError && { isError }) }
}

function paginate<T>(entries: T[], offset: number, pageSize: number) {
  return { entries: entries.slice(offset, offset + pageSize), nextCursor: offset + pageSize < entries.length ? String(offset + pageSize) : null }
}

function withCursor({ nextOffset, ...data }: Record<string, unknown>) {
  return { ...data, nextCursor: typeof nextOffset === "number" ? String(nextOffset) : null }
}

type RunContext = {
  tenantId: string
  id: string
  signal: AbortSignal
}
type ToolInput = { tenantId?: string }
type Output = Record<string, unknown>

export function registerMcpTools(server: McpServer, { adapter, activity, tenantInfo }: Options): void {
  const dispatch = <T>(ctx: RunContext, route: Parameters<McpRouteAdapter["dispatch"]>[2], body?: Record<string, unknown>) =>
    adapter.dispatch<T>(ctx.tenantId, ctx.id, route, body, ctx.signal)
  const read = (ctx: RunContext, body: Record<string, unknown>) => dispatch<Output>(ctx, "/api/mcp/read-backup", body)

  async function listing(ctx: RunContext) {
    const data = await dispatch<{ backups: ListingEntry[]; retryBackups?: ListingEntry[]; warnings?: string[] }>(ctx, "/api/list-backups")
    return { ...data, backups: data.backups.filter(backup => isBackupName(backup.id)) }
  }

  async function latest(ctx: RunContext, requested?: string, selectedFolder?: string): Promise<string> {
    if (requested) return requested
    const { backups } = await listing(ctx)
    const completed = backups.filter(backup => statusOf(backup.status) === "completed")
    // Mixed runs list their ordinary and large halves as one visible capture.
    const large = selectedFolder && typeForFolder(selectedFolder)?.volume === "large"
    const backup = large ? completed.find(entry => isLargeBackup(entry.id) || entry.companionId) : completed[0]
    const id = large ? backup?.companionId ?? backup?.id : backup?.id
    if (!id) throw new McpRequestError(404, "There is no completed backup for this selection.")
    return id
  }

  function register<Schema extends z.ZodRawShape>(
    name: string, description: string, schema: Schema,
    run: (input: z.output<z.ZodObject<Schema>>, ctx: RunContext) => Promise<Output>,
    openWorldHint = false,
  ) {
    const inputSchema = z.object(schema)
    server.registerTool<z.ZodType, typeof inputSchema>(name, {
      description, inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint },
    }, async (input, extra) => {
      const id = randomUUID()
      const client = server.server.getClientVersion()?.name ?? "Unknown client"
      const clientName = redactMcpPayload(client) === REDACTED ? "Redacted client name" : client
      let target: string | undefined
      let success = false
      try {
        const requested = (input as ToolInput).tenantId
        if (name !== "list_tenants") target = (await adapter.resolve(requested)).tenantId
        const signal = AbortSignal.any([extra.signal, AbortSignal.timeout(120_000)])
        const result = await run(input, { tenantId: target ?? "", id, signal })
        const action = result.requiresUserAction
        success = action === undefined
        const summary = action === "sign_in" ? "Sign in to this tenant in TenuVault."
          : action === "consent_scopes" ? "Grant the listed Graph read scopes in TenuVault."
          : description
        return report({ ...result, correlationId: id }, summary)
      } catch (error) {
        const message = error instanceof PlanRequired || error instanceof McpRequestError ? error.message : "TenuVault could not complete this read."
        const status = error instanceof PlanRequired ? 402 : error instanceof McpRequestError ? error.status : 500
        const details = error instanceof McpRequestError ? error.details : {}
        return report({ ...details, error: message, status, correlationId: id }, message, true)
      } finally {
        activity.record({ id, clientName, tenantId: target, tool: name, status: success ? "completed" : "failed", summary: success ? description : "The tool did not complete." })
      }
    })
  }

  register("list_tenants", "List connected tenants covered by TenuVault Pro or MSP.", {}, async (_input, ctx) => {
    const entries = await adapter.entitledTenants()
    const tenants = await Promise.all(entries.map(async ({ tenantId: id, plan }) => {
      const profile = adapter.profile(id)
      const storageType = profile ? profile.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) ? "local" : "azure" : undefined
      const info = tenantInfo(id)
      const history = profile && await listing({ ...ctx, tenantId: id }).catch(() => undefined)
      return {
        tenantId: id, plan, displayName: profile?.name, storageType, ...info,
        lastBackupAt: history ? history.backups.find(entry => ["completed", "partial"].includes(statusOf(entry.status)))?.timestamp ?? null : null,
      }
    }))
    return { tenants }
  })

  register("list_backups", "List backups for the selected tenant.", {
    tenantId: tenantIdInput, limit: limit(20, 100), cursor, status: z.enum(["completed", "partial", "failed", "all"]).optional(),
    includeLarge: z.boolean().optional(),
  }, async (input, ctx) => {
    const { backups, retryBackups, warnings } = await listing(ctx)
    const all = [...backups, ...(retryBackups ?? [])].sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    const { entries, nextCursor } = paginate(all.filter(backup =>
      (input.includeLarge !== false || !isLargeBackup(backup.id)) &&
      (!input.status || input.status === "all" || statusOf(backup.status) === input.status)), Number(input.cursor ?? 0), input.limit)
    const profile = adapter.profile(ctx.tenantId)
    return {
      backups: entries.map(entry => ({
        backupId: entry.id, createdAt: entry.timestamp, status: statusOf(entry.status),
        layout: isLargeBackup(entry.id) ? "large" : "ordinary", totalItems: entry.totalPolicies,
        folderCounts: entry.counts, scopeSummary: entry.scope, companionBackupId: entry.companionId,
        storageSource: profile?.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) ? "local" : "azure",
      })),
      nextCursor, warnings,
    }
  })

  register("get_backup_details", "Read a backup manifest and its paginated item inventory.", {
    tenantId: tenantIdInput, backupId, folder: folder.optional(), limit: limit(50, 200), cursor,
  }, async (input, ctx) => withCursor(await dispatch<Output>(ctx, "/api/list-backup-contents", { ...input, offset: Number(input.cursor ?? 0) })))

  register("get_policy_snapshot", "Read a backed-up policy and its redacted settings.", {
    tenantId: tenantIdInput, backupId, folder, itemId, includeAssignments: z.boolean().optional(), includeRawJson: z.boolean().optional(),
  }, (input, ctx) => read(ctx, { ...input, operation: "snapshot" }))

  register("search_policies", "Search the backup inventory by policy name, ID, or setting value.", {
    tenantId: tenantIdInput, backupId: backupId.optional(), folder: folder.optional(), query: z.string().trim().min(1).max(200),
    searchSettingValues: z.boolean().optional(), limit: limit(25, 100),
  }, async (input, ctx) => read(ctx, { ...input, operation: "search", backupId: await latest(ctx, input.backupId, input.folder) }))

  register("diff_backups", "Compare two backup inventories and their redacted field changes.", {
    tenantId: tenantIdInput, baseBackupId: backupId, targetBackupId: backupId, folder: folder.optional(), changeType,
    includeFieldDiffs, includeActors, limit: limit(50, 200), cursor,
  }, async (input, ctx) => withCursor(await read(ctx, { ...input, operation: "diff", backupId: input.targetBackupId, offset: Number(input.cursor ?? 0) })))

  register("what_changed_since_previous", "Compare a backup with the previous comparable backup for each folder.", {
    tenantId: tenantIdInput, backupId: backupId.optional(), folder: folder.optional(), includeActors, limit: limit(50, 200),
  }, async (input, ctx) => {
    const id = await latest(ctx, input.backupId, input.folder)
    const baseline = await dispatch<{ comparedWith: string | null; baselineByFolder?: Record<string, string>; warnings?: string[]; unknownTypes?: string[]; legacyReadFailure?: boolean }>(
      ctx, "/api/backup-changes", { backupId: id })
    const result = await read(ctx, { ...input, backupId: id, operation: "previous", offset: 0, baselineByFolder: baseline.baselineByFolder ?? {} })
    return { ...baseline, ...withCursor(result), backupId: id, warnings: [...(baseline.warnings ?? []), ...(Array.isArray(result.warnings) ? result.warnings : [])] }
  })

  register("compare_backup_with_live", "Compare up to 25 backed-up items with the live tenant.", {
    tenantId: tenantIdInput, backupId: backupId.optional(), folder: folder.optional(),
    items: z.array(z.object({ folder, itemId })).min(1).max(25).optional(),
  }, async (input, ctx) => {
    if (Boolean(input.items) === Boolean(input.folder)) throw new McpRequestError(400, "Provide either a folder or up to 25 explicit items.")
    const candidateFolder = input.folder ?? (input.items?.every(item => item.folder === input.items?.[0]?.folder) ? input.items?.[0]?.folder : undefined)
    return read(ctx, { ...input, operation: "live", backupId: await latest(ctx, input.backupId, candidateFolder) })
  }, true)

  register("get_audit_log", "Read tenant audit entries and recent MCP activity.", {
    tenantId: tenantIdInput, since: z.iso.datetime({ offset: true }).optional(), action: z.string().trim().min(1).max(120).optional(), limit: limit(25, 100),
  }, async (input, ctx) => {
    const since = input.since ? new Date(input.since).toISOString() : undefined
    const eventTypes = Object.values(AuditEventType).find(type => type === input.action?.toUpperCase())
    const data = await dispatch<{ data: unknown[]; pendingCount?: number; pendingDurable?: boolean }>(ctx, "/api/audit/logs", {
      filter: { startDate: since, action: eventTypes ? undefined : input.action, eventTypes: eventTypes ? [eventTypes] : undefined, limit: input.limit },
    })
    return { entries: data.data, pendingCount: data.pendingCount, pendingDurable: data.pendingDurable,
      mcpActivity: activity.recent(ctx.tenantId, input.limit, since, input.action) }
  })
}
