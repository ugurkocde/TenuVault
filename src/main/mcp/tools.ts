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
import { normalizeScope } from "../../shared/intune/scope"
import { AuditEventType } from "../../portal/lib/audit/types"
import { plainText, type McpActivity } from "./activity"
import type { McpConfig, McpMode } from "./config"
import {
  MCP_MAX_RESTORE_ITEMS,
  type McpActionExecResult, type McpPendingAction, type McpPreviewPlan, type PendingActionQueue,
} from "./pending-actions"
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
  queue: PendingActionQueue
  mcpConfigValue: () => McpConfig
  surfaceAction: () => void
  disclaimerRequired: (mcpTenantRefs: string[]) => boolean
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
  clientName: string
  progressToken?: string | number
  sendNotification?: (notification: { method: string; params: Record<string, unknown> }) => Promise<void>
}
type ToolInput = { tenantId?: string }
type Output = Record<string, unknown>
type ToolMeta = { openWorld?: boolean; write?: boolean; destructive?: boolean; skipTenantResolve?: boolean }

interface McpPreviewToolItem {
  folder: string; itemId: string; manifestPath: string; fingerprint: string; displayName: string
  predicted: string; blocker?: string; liveHash: string | null; diffSummary: string[]
  guardedRunId?: string; reviewFingerprint?: string; identity: boolean
}
interface McpRestoreRouteResult {
  success: boolean; status: string; jobId?: string
  details?: { results?: Array<Record<string, unknown>>; approvalCount?: number }
}

function mcpActionOutput(action: McpPendingAction): Output {
  return {
    status: action.mcpStatus,
    actionId: action.mcpActionRef,
    correlationId: action.mcpActionRef,
    kind: action.mcpKind,
    ...(action.mcpResult?.mcpApprovalRef ? { approvalId: action.mcpResult.mcpApprovalRef } : {}),
    ...(action.mcpResult?.mcpBackupJobRef ? { jobId: action.mcpResult.mcpBackupJobRef } : {}),
    ...(action.mcpResult?.mcpResults ? {
      results: action.mcpResult.mcpResults.map(r => ({
        folder: r.mcpFolderName, itemId: r.mcpItemRef, outcome: r.mcpOutcome,
        ...(r.mcpApprovalRef ? { approvalId: r.mcpApprovalRef } : {}),
        ...(r.mcpMessage ? { message: r.mcpMessage } : {}),
      })),
    } : {}),
    ...(action.mcpDisclaimerRequired ? { disclaimerRequired: true, requiresUserAction: "disclaimer_required" } : {}),
    ...(action.mcpMissingScopes.length ? { missingScopes: action.mcpMissingScopes, requiresUserAction: "consent_scopes" } : {}),
    expiresAt: new Date(action.mcpExpiresAt).toISOString(),
  }
}

function mcpMapRestoreResults(routeResult: McpRestoreRouteResult, plan: McpPreviewPlan): McpActionExecResult {
  const byPath = new Map(plan.mcpItems.map(i => [i.mcpManifestPath, i]))
  const raw = routeResult.details?.results ?? []
  type McpOutcomeName = "created" | "updated" | "unchanged" | "skipped" | "skipped_drifted" | "failed" | "awaiting_intune_approval"
  const results = raw.map(entry => {
    const item = byPath.get(String(entry.path ?? ""))
    const errorText = typeof entry.error === "string" ? entry.error : undefined
    const drifted = errorText?.startsWith("skipped_drifted") === true
    const approval = entry.approval != null || typeof entry.approvalId === "string"
    const mcpOutcome: McpOutcomeName = drifted ? "skipped_drifted"
      : approval ? "awaiting_intune_approval"
      : entry.action === "created" ? "created"
      : entry.action === "updated" ? "updated"
      : entry.action === "unchanged" ? "unchanged"
      : entry.action === "skipped" ? "skipped"
      : entry.success === true ? "updated" : "failed"
    return {
      mcpFolderName: item?.mcpFolderName ?? String(entry.path ?? "").split("/")[1] ?? "",
      mcpItemRef: item?.mcpItemRef ?? "", mcpOutcome,
      ...(typeof entry.approvalId === "string" ? { mcpApprovalRef: entry.approvalId } : {}),
      ...(drifted ? { mcpMessage: "The live policy changed since the preview. Run preview_restore again." } : errorText ? { mcpMessage: plainText(errorText, 240) } : {}),
    }
  })
  const approvalRef = results.find(r => r.mcpApprovalRef)?.mcpApprovalRef
  const anyApproval = results.some(r => r.mcpOutcome === "awaiting_intune_approval") || routeResult.status === "AwaitingApproval"
  const anyDone = results.some(r => ["created", "updated", "unchanged"].includes(r.mcpOutcome))
  const anyBad = results.some(r => ["failed", "skipped", "skipped_drifted"].includes(r.mcpOutcome))
  const status = routeResult.status === "AwaitingApproval" || (anyApproval && !anyDone && !anyBad) ? "awaiting_intune_approval"
    : anyApproval || (anyBad && anyDone) ? "partial"
    : routeResult.status === "Completed" && !anyBad ? "completed"
    : anyDone ? "partial" : "failed"
  return { mcpStatus: status, mcpResults: results, ...(approvalRef ? { mcpApprovalRef: approvalRef } : {}) }
}

/** Executor for approved actions; exported for wiring in main and for tests. */
export function createMcpActionExecutor(adapter: McpRouteAdapter): (action: McpPendingAction) => Promise<McpActionExecResult> {
  return async (action) => {
    if (action.mcpKind === "backup") {
      const mcpTenantRef = action.mcpBackupTenant!
      const body: Record<string, unknown> = {
        ...(action.mcpBackupExcluded ? { scope: normalizeScope({ excluded: action.mcpBackupExcluded }) } : {}),
        ...(action.mcpBackupRetryOf ? { retryOf: action.mcpBackupRetryOf } : {}),
      }
      const started = await adapter.dispatchAction<{ jobId: string; status: string }>(mcpTenantRef, action.mcpActionRef, "/api/backup/start", body)
      return { mcpStatus: "completed", mcpBackupJobRef: started.jobId, mcpMessage: "Backup started." }
    }
    const plan = action.mcpPlanData!
    const crossTenant = plan.mcpTargetTenant !== plan.mcpSourceTenant
    const liveStateHashes = Object.fromEntries(plan.mcpItems.filter(i => i.mcpLiveHash).map(i => [i.mcpManifestPath, i.mcpLiveHash!]))
    const baseBody = {
      backupId: plan.mcpBackupRef, restoreType: "selective", mode: plan.mcpModeName,
      assignments: plan.mcpWithAssignments, liveStateHashes,
    }
    const identityItems = plan.mcpItems.filter(i => i.mcpGuardedRunId)
    const plainItems = plan.mcpItems.filter(i => !i.mcpGuardedRunId)
    // Replace items without a preview live hash (or the absent sentinel) were never checked
    // against live state, so they must not be dispatched unchecked.
    const mcpUncheckedItems = plan.mcpModeName === "replace" ? plainItems.filter(i => !i.mcpLiveHash) : []
    const mcpCheckedPlainItems = plainItems.filter(i => !mcpUncheckedItems.includes(i))
    const merged: McpActionExecResult[] = []
    const runRestore = async (items: typeof plan.mcpItems, guardedRunId?: string) => {
      const body = { ...baseBody, selectedPolicies: items.map(i => ({ path: i.mcpManifestPath })), ...(guardedRunId ? { guardedRunId } : {}) }
      const routeResult = crossTenant
        ? await adapter.dispatchCrossTenantRestore<McpRestoreRouteResult>(plan.mcpSourceTenant, plan.mcpTargetTenant, action.mcpActionRef, body)
        : await adapter.dispatchAction<McpRestoreRouteResult>(plan.mcpTargetTenant, action.mcpActionRef, "/api/restore-backup", body)
      merged.push(mcpMapRestoreResults(routeResult, plan))
    }
    if (mcpCheckedPlainItems.length) await runRestore(mcpCheckedPlainItems)
    for (const item of identityItems) await runRestore([item], item.mcpGuardedRunId)
    const allResults = [
      ...merged.flatMap(m => m.mcpResults ?? []),
      ...mcpUncheckedItems.map(i => ({
        mcpFolderName: i.mcpFolderName, mcpItemRef: i.mcpItemRef, mcpOutcome: "skipped_drifted" as const,
        mcpMessage: "Live state could not be read; preview again",
      })),
    ]
    const approvalRef = merged.find(m => m.mcpApprovalRef)?.mcpApprovalRef
    const anyApproval = allResults.some(r => r.mcpOutcome === "awaiting_intune_approval")
    const anyDone = allResults.some(r => ["created", "updated", "unchanged"].includes(r.mcpOutcome))
    const anyBad = allResults.some(r => ["failed", "skipped", "skipped_drifted"].includes(r.mcpOutcome))
    return {
      mcpStatus: anyApproval && !anyDone && !anyBad ? "awaiting_intune_approval" : anyApproval || (anyBad && anyDone) ? "partial" : anyDone ? (anyBad ? "partial" : "completed") : "failed",
      mcpResults: allResults, ...(approvalRef ? { mcpApprovalRef: approvalRef } : {}),
    }
  }
}

export interface McpToolsController {
  /** Toggles write tools for a new mode right away; returns true when the mode changed. */
  applyMode: (mcpNextMode: McpMode) => boolean
}

export function registerMcpTools(server: McpServer, { adapter, activity, tenantInfo, queue, mcpConfigValue, surfaceAction, disclaimerRequired }: Options): McpToolsController {
  queue.setMcpGuardedCheck(() => {
    const mcpCfgNow = mcpConfigValue()
    return mcpCfgNow.enabled && mcpCfgNow.mode === "guarded-actions"
  })
  const dispatch = <T>(ctx: RunContext, route: Parameters<McpRouteAdapter["dispatch"]>[2], body?: Record<string, unknown>) =>
    adapter.dispatch<T>(ctx.tenantId, ctx.id, route, body, ctx.signal)
  const read = (ctx: RunContext, body: Record<string, unknown>) => dispatch<Output>(ctx, "/api/mcp/read-backup", body)
  const mcpWriteTools: Array<{ disable(): void; enable(): void }> = []
  let mcpLastMode = mcpConfigValue().mode
  const applyMode = (mcpNextMode: McpMode): boolean => {
    if (mcpNextMode === mcpLastMode) return false
    mcpLastMode = mcpNextMode
    for (const t of mcpWriteTools) { if (mcpNextMode === "read-only") t.disable(); else t.enable() }
    if (mcpNextMode !== "guarded-actions") queue.cancelAllPending()
    return true
  }
  const mcpModeTimer = setInterval(() => {
    if (applyMode(mcpConfigValue().mode)) void server.server.sendToolListChanged().catch(() => undefined)
  }, 2_000)
  mcpModeTimer.unref()
  server.server.onclose = () => clearInterval(mcpModeTimer)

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
    meta: ToolMeta | boolean = {},
  ) {
    const mcpMeta: ToolMeta = typeof meta === "boolean" ? { openWorld: meta } : meta
    const inputSchema = z.object(schema)
    const mcpRegistered = server.registerTool<z.ZodType, typeof inputSchema>(name, {
      description, inputSchema,
      annotations: {
        readOnlyHint: !mcpMeta.write, destructiveHint: mcpMeta.destructive === true,
        idempotentHint: !mcpMeta.write, openWorldHint: mcpMeta.openWorld === true,
      },
    }, async (input, extra) => {
      const id = randomUUID()
      const client = server.server.getClientVersion()?.name ?? "Unknown client"
      const clientName = redactMcpPayload(client) === REDACTED ? "Redacted client name" : client
      let target: string | undefined
      let mcpActivityStatus: "completed" | "failed" | "denied" | "expired" | "cancelled" | "partial" | "awaiting_intune_approval" | "pending_approval" = "failed"
      try {
        const mcpCfgAtCall = mcpConfigValue()
        if (mcpMeta.write && !(mcpCfgAtCall.enabled && mcpCfgAtCall.mode === "guarded-actions")) {
          throw new McpRequestError(403, "Guarded actions are off. Enable them on the MCP screen in TenuVault first.")
        }
        const requested = (input as ToolInput).tenantId
        if (!mcpMeta.skipTenantResolve && name !== "list_tenants") target = (await adapter.resolve(requested)).tenantId
        const mcpTimeoutMs = mcpMeta.write ? 360_000 : 120_000
        const signal = AbortSignal.any([extra.signal, AbortSignal.timeout(mcpTimeoutMs)])
        const result = await run(input, {
          tenantId: target ?? "", id, signal, clientName,
          progressToken: extra._meta?.progressToken,
          sendNotification: (n) => extra.sendNotification(n as never),
        })
        const action = result.requiresUserAction
        const resultStatus = typeof result.status === "string" ? result.status : undefined
        mcpActivityStatus = resultStatus === "denied" || resultStatus === "expired" || resultStatus === "cancelled"
          || resultStatus === "partial" || resultStatus === "awaiting_intune_approval" || resultStatus === "pending_approval" || resultStatus === "executing"
          ? (resultStatus === "executing" ? "pending_approval" : resultStatus)
          : action === undefined ? "completed" : "failed"
        const summary = action === "sign_in" ? "Sign in to this tenant in TenuVault."
          : action === "consent_scopes" ? "Grant the listed Graph scopes in TenuVault."
          : action === "disclaimer_required" ? "Accept the tenant disclaimer in TenuVault."
          : description
        return report({ ...result, correlationId: typeof result.correlationId === "string" ? result.correlationId : id }, summary)
      } catch (error) {
        const message = error instanceof PlanRequired || error instanceof McpRequestError ? error.message : "TenuVault could not complete this request."
        const status = error instanceof PlanRequired ? 402 : error instanceof McpRequestError ? error.status : 500
        const details = error instanceof McpRequestError ? error.details : {}
        return report({ ...details, error: message, status, correlationId: id }, message, true)
      } finally {
        activity.record({ id, clientName, tenantId: target, tool: name, status: mcpActivityStatus, summary: mcpActivityStatus === "completed" ? description : "The tool did not complete." })
      }
    })
    if (mcpMeta.write) {
      mcpWriteTools.push(mcpRegistered)
      if (mcpConfigValue().mode === "read-only") mcpRegistered.disable()
    }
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

  register("preview_restore", "Preview what restoring up to 10 backed-up items would do, without changing anything.", {
    tenantId: tenantIdInput, backupId,
    items: z.array(z.object({ folder, itemId })).min(1).max(MCP_MAX_RESTORE_ITEMS),
    mode: z.enum(["copy", "replace"]).optional(), includeAssignments: z.boolean().optional(),
    targetTenantId: tenantIdInput,
  }, async (input, ctx) => {
    const mcpModeName = input.mode ?? "copy"
    const mcpWithAssignments = input.includeAssignments ?? false
    const mcpSourceTenant = ctx.tenantId
    const mcpTargetTenant = input.targetTenantId ? (await adapter.resolve(input.targetTenantId)).tenantId : mcpSourceTenant
    const mcpCrossTenant = mcpTargetTenant !== mcpSourceTenant
    if (mcpCrossTenant && mcpModeName === "replace") throw new McpRequestError(400, "Restoring to another tenant only supports copies. Use mode \"copy\".")
    if (mcpCrossTenant && mcpWithAssignments) throw new McpRequestError(400, "Copies to another tenant are created without assignments.")
    const mcpSeen = new Set<string>()
    for (const mcpRef of input.items) {
      const mcpKey = `${mcpRef.folder}/${mcpRef.itemId}`.toLowerCase()
      if (mcpSeen.has(mcpKey)) throw new McpRequestError(400, "Select each item only once.")
      mcpSeen.add(mcpKey)
    }
    // Backup-level validation (dry run) via the existing portal route; non-fatal verdict only.
    let mcpPlanNote: string | undefined
    try {
      const mcpValidation = await dispatch<{ valid?: boolean; errors?: string[] }>(ctx, "/api/restore-validate", { backupId: input.backupId })
      if (mcpValidation.valid === false) mcpPlanNote = "The backup validation reported problems; review the per-item blockers."
    } catch { mcpPlanNote = "The backup validation could not be completed; per-item checks still ran." }
    const mcpPreviewData = await dispatch<{ ownerVerified: boolean; items: McpPreviewToolItem[]; missingScopes: string[] }>(
      ctx, "/api/mcp/action-tools", {
        mcpOp: "preview", backupId: input.backupId, items: input.items, mode: mcpModeName,
        includeAssignments: mcpWithAssignments, crossTenant: mcpCrossTenant,
      })
    // Authoritative per-item preview from the existing portal route (blockers/diffs vs live).
    let mcpPortalItems: Array<{ path: string; blocker?: string; replaceBlocker?: string; live?: string }> = []
    try {
      const mcpPortal = await dispatch<{ items: typeof mcpPortalItems }>(ctx, "/api/restore-preview", {
        backupId: input.backupId, paths: mcpPreviewData.items.map(i => i.manifestPath), live: !mcpCrossTenant,
      })
      mcpPortalItems = mcpPortal.items
    } catch { /* action-tools preview already covers blockers; portal preview refines them */ }
    const mcpPortalByPath = new Map(mcpPortalItems.map(i => [i.path, i]))
    const mcpProfile = adapter.profile(mcpSourceTenant)
    const mcpDisclaimer = disclaimerRequired([mcpTargetTenant])
    const mcpPlanData: McpPreviewPlan = {
      mcpSourceTenant, mcpTargetTenant,
      mcpStorageAccount: mcpProfile?.storageAccountName ?? "",
      mcpBackupRef: input.backupId, mcpOwnerVerified: mcpPreviewData.ownerVerified,
      mcpModeName, mcpWithAssignments, mcpDependencyMappings: [],
      mcpDisclaimerRequired: mcpDisclaimer, mcpMissingScopes: mcpPreviewData.missingScopes,
      mcpPlanNote,
      mcpItems: mcpPreviewData.items.map(item => {
        const mcpPortalItem = mcpPortalByPath.get(item.manifestPath)
        const mcpPortalBlocker = mcpModeName === "replace" ? mcpPortalItem?.replaceBlocker : mcpPortalItem?.blocker
        const mcpBlocker = item.blocker ?? mcpPortalBlocker
        return {
          mcpFolderName: item.folder, mcpItemRef: item.itemId, mcpManifestPath: item.manifestPath,
          mcpFingerprint: item.fingerprint, mcpDisplayName: plainText(item.displayName, 200),
          mcpPredicted: (mcpBlocker ? "blocked" : item.predicted) as McpPreviewPlan["mcpItems"][number]["mcpPredicted"],
          mcpBlocker: mcpBlocker ? plainText(mcpBlocker, 300) : undefined,
          mcpLiveHash: item.liveHash, mcpDiffSummary: item.diffSummary.map(d => plainText(d, 300)),
          mcpGuardedRunId: item.guardedRunId, mcpReviewFingerprint: item.reviewFingerprint,
        }
      }),
    }
    const mcpRecord = queue.createPreview(mcpPlanData)
    return {
      previewId: mcpRecord.mcpPreviewRef, planHash: mcpRecord.mcpPlanHash,
      expiresAt: new Date(mcpRecord.mcpExpiresAt).toISOString(),
      backupId: input.backupId, tenantId: mcpSourceTenant, targetTenantId: mcpTargetTenant,
      mode: mcpModeName, includeAssignments: mcpWithAssignments,
      disclaimerRequired: mcpDisclaimer, missingScopes: mcpPlanData.mcpMissingScopes,
      ...(mcpDisclaimer ? { requiresUserAction: "disclaimer_required" } : mcpPlanData.mcpMissingScopes.length ? { requiresUserAction: "consent_scopes" } : {}),
      ...(mcpPlanNote ? { planNote: mcpPlanNote } : {}),
      items: mcpPlanData.mcpItems.map(item => ({
        folder: item.mcpFolderName, itemId: item.mcpItemRef, displayName: item.mcpDisplayName,
        predicted: item.mcpPredicted, ...(item.mcpBlocker ? { blocker: item.mcpBlocker } : {}),
        diffSummary: item.mcpDiffSummary,
      })),
    }
  }, { openWorld: true })

  register("request_restore", "Ask the admin in TenuVault to approve a previewed restore. Never runs without in-app approval.", {
    tenantId: tenantIdInput, previewId: z.string().uuid(), reason: z.string().trim().min(1).max(240),
  }, async (input, ctx) => {
    const mcpRecord = queue.previewByRef(input.previewId)
    if (!mcpRecord) throw new McpRequestError(404, "This restore preview has expired or was not found. Run preview_restore again.")
    if (mcpRecord.mcpPlanData.mcpSourceTenant !== ctx.tenantId) throw new McpRequestError(404, "This restore preview belongs to another tenant.")
    await adapter.requirePlan(mcpRecord.mcpPlanData.mcpTargetTenant)
    // Refresh gates at request time; the modal blocks approve while either applies.
    mcpRecord.mcpPlanData.mcpDisclaimerRequired = disclaimerRequired([mcpRecord.mcpPlanData.mcpTargetTenant])
    const mcpSourceProfile = adapter.profile(mcpRecord.mcpPlanData.mcpSourceTenant)
    const mcpTargetProfile = adapter.profile(mcpRecord.mcpPlanData.mcpTargetTenant)
    const { mcpAction, mcpDuplicate } = queue.enqueueRestore(input.previewId, {
      mcpClientLabel: plainText(ctx.clientName, 100), mcpNoteText: plainText(input.reason, 240),
      mcpTenantLabel: plainText(mcpSourceProfile?.name ?? mcpRecord.mcpPlanData.mcpSourceTenant, 200),
      mcpTargetLabel: mcpRecord.mcpPlanData.mcpTargetTenant !== mcpRecord.mcpPlanData.mcpSourceTenant
        ? plainText(mcpTargetProfile?.name ?? mcpRecord.mcpPlanData.mcpTargetTenant, 200) : undefined,
    })
    if (!mcpDuplicate) surfaceAction()
    const mcpProgressToken = ctx.progressToken
    const mcpSettledAction = await queue.waitForSettle(mcpAction.mcpActionRef, 45_000, ctx.signal,
      mcpProgressToken !== undefined ? (mcpCurrent, mcpElapsedMs) => {
        void ctx.sendNotification?.({
          method: "notifications/progress",
          params: { progressToken: mcpProgressToken, progress: Math.floor(mcpElapsedMs / 1000), total: 45, message: `Waiting for approval in TenuVault (${mcpCurrent.mcpStatus}).` },
        }).catch(() => undefined)
      } : undefined)
    return mcpActionOutput(mcpSettledAction)
  }, { write: true, destructive: true, openWorld: true })

  register("start_backup", "Ask the admin in TenuVault to approve starting a backup, unless auto-allow is on.", {
    tenantId: tenantIdInput,
    excludedFolders: z.array(folder).max(200).optional(),
    retryOf: z.string().max(80).optional(), reason: z.string().trim().max(240).optional(),
  }, async (input, ctx) => {
    const mcpProfile = adapter.profile(ctx.tenantId)
    const mcpAction = queue.enqueueBackup({
      mcpClientLabel: plainText(ctx.clientName, 100),
      mcpNoteText: input.reason ? plainText(input.reason, 240) : undefined,
      mcpTenantLabel: plainText(mcpProfile?.name ?? ctx.tenantId, 200),
      mcpBackupTenant: ctx.tenantId,
      mcpBackupExcluded: input.excludedFolders ? [...new Set(input.excludedFolders)] : undefined,
      mcpBackupRetryOf: input.retryOf, mcpBackupStorage: mcpProfile?.storageAccountName,
    })
    if (mcpConfigValue().autoAllowStartBackup === true) {
      await queue.executeImmediately(mcpAction)
      return mcpActionOutput(mcpAction)
    }
    surfaceAction()
    const mcpProgressToken = ctx.progressToken
    const mcpSettledAction = await queue.waitForSettle(mcpAction.mcpActionRef, 45_000, ctx.signal,
      mcpProgressToken !== undefined ? (mcpCurrent, mcpElapsedMs) => {
        void ctx.sendNotification?.({
          method: "notifications/progress",
          params: { progressToken: mcpProgressToken, progress: Math.floor(mcpElapsedMs / 1000), total: 45, message: `Waiting for approval in TenuVault (${mcpCurrent.mcpStatus}).` },
        }).catch(() => undefined)
      } : undefined)
    return mcpActionOutput(mcpSettledAction)
  }, { write: true, openWorld: true })

  register("get_action_status", "Read the live state of an MCP action or a backup job.", {
    tenantId: tenantIdInput, actionId: z.string().uuid().optional(), jobId: z.string().max(80).optional(),
  }, async (input, ctx) => {
    if (Boolean(input.actionId) === Boolean(input.jobId)) throw new McpRequestError(400, "Provide either an actionId or a jobId.")
    if (input.actionId) {
      const mcpAction = queue.getAction(input.actionId)
      if (!mcpAction) throw new McpRequestError(404, "This MCP action was not found.")
      if (input.tenantId && input.tenantId.toLowerCase() !== mcpAction.mcpSourceTenant) throw new McpRequestError(404, "This MCP action was not found.")
      await adapter.requirePlan(mcpAction.mcpSourceTenant)
      return mcpActionOutput(mcpAction)
    }
    const mcpResolvedTenant = (await adapter.resolve(input.tenantId)).tenantId
    const mcpJob = await dispatch<Output>({ ...ctx, tenantId: mcpResolvedTenant }, "/api/backup/status", { jobId: input.jobId })
    return { jobId: input.jobId, ...mcpJob }
  }, { skipTenantResolve: true })

  return { applyMode }
}
