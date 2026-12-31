import { createHash, randomUUID } from "node:crypto"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { enrollmentPolicy } from "../../shared/intune/entra-scope"
import { enrollmentGroupCheck, enrollmentGroupUnconfirmed, enrollmentOff, enrollmentStillOff, keepRegistration, keepUrls } from "../restore/enrollment-scope"
import { isLargeBackup } from "../../shared/backup-storage"
import { isBackupName } from "../../shared/intune/backup-names"
import { typeForFolder } from "../../shared/intune/registry"
import { PlanRequired } from "../../shared/plans"
import { isGraphId } from "../../shared/security"
import { LOCAL_STORAGE_PREFIX } from "../../shared/constants"
import { normalizeScope } from "../../shared/intune/scope"
import { AuditEventType } from "../../portal/lib/audit/types"
import { plainText, type McpActivity, type McpActivityEntry } from "./activity"
import { canExecuteMcpAction, type McpConfig, type McpMode } from "./config"
import {
  MCP_MAX_RESTORE_ITEMS,
  type McpActionExecResult, type McpPendingAction, type McpPreviewPlan, type PendingActionQueue,
} from "./pending-actions"
import { redactMcpPayload, REDACTED } from "./redactor"
import { MCP_TOOL_DESCRIPTIONS, type McpToolName } from "./tool-catalog"
import { McpRequestError, type McpRouteAdapter } from "./route-adapter"
import {
  connectionDetails, coverageDetails, healthDetails, listEntry, normalizeListing, scheduleDetails, statusOf, storageDetails,
  type BackupListing, type McpDiagnostics,
} from "./diagnostics"

const tenantIdInput = z.string().max(64).optional().describe("Tenant GUID from list_tenants. Required when more than one tenant is connected.")
const backupId = z.string().max(64).refine(isBackupName, "Invalid backup ID.")
const folder = z.string().max(80).refine(value => /^[a-zA-Z0-9]+$/.test(value) && (!!typeForFolder(value) || value === "DeviceCompliancePolicies"), "Unknown backup folder.")
  .transform(value => typeForFolder(value)?.folder ?? value)
const itemId = z.string().max(256).refine(isGraphId, "Invalid item ID.")
const cursor = z.string().regex(/^(?:0|[1-9]\d{0,7})$/).optional()
const limit = (fallback: number, max: number) => z.number().int().min(1).max(max).default(fallback)
const changeType = z.enum(["added", "removed", "modified", "all"]).optional()
const includeActors = z.boolean().optional()
const includeFieldDiffs = z.boolean().optional()

interface TenantInfo {
  defaultDomain?: string
  isActive: boolean
  authState: "signed_in" | "sign_in_required"
  hasWriteScopes?: boolean | null
  disclaimerAccepted: boolean
}

interface Options {
  adapter: McpRouteAdapter
  diagnostics?: McpDiagnostics
  activity: McpActivity
  tenantInfo: (id: string) => TenantInfo
  queue: PendingActionQueue
  mcpConfigValue: () => McpConfig
  surfaceAction: () => void
  disclaimerRequired: (mcpTenantRefs: string[]) => boolean
}

function report(value: Record<string, unknown>, isError = false): CallToolResult {
  const structuredContent = redactMcpPayload(value) as Record<string, unknown>
  const json = JSON.stringify(structuredContent)
  if (Buffer.byteLength(json) > 512 * 1024) {
    const error = "This result is too large. Narrow the selection or reduce the page size."
    return { structuredContent: { error, correlationId: value.correlationId }, content: [{ type: "text", text: error }], isError: true }
  }
  // Some stdio clients only display text. Use the same redacted result in both representations.
  return { structuredContent, content: [{ type: "text", text: json }], ...(isError && { isError }) }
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

type ApprovalStatus = { approvalId: string; status: string; followUpRequired?: boolean }

function mcpActionOutput(action: McpPendingAction, approvals?: ApprovalStatus[]): Output {
  const results = action.mcpResult?.mcpResults?.map(r => {
    const approval = r.mcpApprovalRef && approvals?.find(item => item.approvalId === r.mcpApprovalRef)
    let outcome: string = r.mcpOutcome
    if (approval && approval.status === "completed") outcome = approval.followUpRequired ? "partial" : "completed"
    if (approval && ["rejected", "cancelled", "expired", "stale"].includes(approval.status)) outcome = "failed"
    return {
      folder: r.mcpFolderName, itemId: r.mcpItemRef, outcome,
      ...(r.mcpApprovalRef ? { approvalId: r.mcpApprovalRef } : {}),
      ...(r.mcpMessage && outcome === r.mcpOutcome ? { message: r.mcpMessage } : {}),
    }
  })
  let status = action.mcpStatus
  // An Intune approval is distinct from actually applying the change. Keep the
  // original action immutable, and only report completion for a full result set.
  if (approvals && results?.length && results.length === action.mcpPlanData?.mcpItems.length) {
    if (results.every(r => ["created", "updated", "unchanged", "completed"].includes(r.outcome))) status = "completed"
    else if (results.every(r => ["failed", "skipped", "skipped_drifted"].includes(r.outcome))) status = "failed"
    else if (results.some(r => r.outcome !== "awaiting_intune_approval")) status = "partial"
  }
  return {
    status,
    actionId: action.mcpActionRef,
    correlationId: action.mcpActionRef,
    kind: action.mcpKind,
    ...(action.mcpResult?.mcpMessage ? { message: action.mcpResult.mcpMessage } : {}),
    ...(action.mcpResult?.mcpApprovalRef ? { approvalId: action.mcpResult.mcpApprovalRef } : {}),
    ...(action.mcpResult?.mcpBackupJobRef ? { jobId: action.mcpResult.mcpBackupJobRef } : {}),
    ...(results ? { results } : {}),
    ...(approvals ? { approvals } : {}),
    ...(action.mcpRequiresUserAction ? { requiresUserAction: action.mcpRequiresUserAction } : {}),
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
    // Only relay fixed enrollment notices. Never return raw errors or arbitrary warning text.
    const notices = item && enrollmentPolicy(item.mcpFolderName)
      ? [keepUrls, keepRegistration].filter(text => Array.isArray(entry.warnings) && entry.warnings.includes(text)) : []
    const enrollmentNotice = item && enrollmentPolicy(item.mcpFolderName) && [enrollmentOff, enrollmentStillOff, enrollmentGroupUnconfirmed, enrollmentGroupCheck].find(text => errorText?.endsWith(text))
    if (enrollmentNotice) notices.push(enrollmentNotice)
    else if (errorText) notices.push("Review this item in TenuVault for details.")
    const drifted = errorText?.startsWith("skipped_drifted") === true
    const approval = entry.approval != null || typeof entry.approvalId === "string"
    const mcpOutcome: McpOutcomeName = drifted ? "skipped_drifted"
      : approval ? "awaiting_intune_approval"
      : entry.action === "skipped" ? "skipped"
      : entry.success !== true ? "failed"
      : entry.action === "created" ? "created"
      : entry.action === "updated" ? "updated"
      : entry.action === "unchanged" ? "unchanged"
      : item?.mcpPredicted === "recreate" ? "created" : "updated"
    return {
      mcpFolderName: item?.mcpFolderName ?? String(entry.path ?? "").split("/")[1] ?? "",
      mcpItemRef: item?.mcpItemRef ?? "", mcpOutcome,
      ...(typeof entry.approvalId === "string" ? { mcpApprovalRef: entry.approvalId } : {}),
      ...(drifted ? { mcpMessage: "The live policy changed since the preview. Run preview_restore again." } : notices.length ? { mcpMessage: notices.join(" ") } : {}),
    }
  })
  const approvalRef = results.find(r => r.mcpApprovalRef)?.mcpApprovalRef
  const anyApproval = results.some(r => r.mcpOutcome === "awaiting_intune_approval") || routeResult.status === "AwaitingApproval"
  const anyDone = results.some(r => ["created", "updated", "unchanged"].includes(r.mcpOutcome))
  const anyBad = results.some(r => ["failed", "skipped", "skipped_drifted"].includes(r.mcpOutcome))
  const status = anyApproval && !anyDone && !anyBad ? "awaiting_intune_approval"
    : anyApproval || (anyBad && anyDone) || raw.some(entry => entry.partial === true) ? "partial"
    : routeResult.success && anyDone && !anyBad && results.length === plan.mcpItems.length ? "completed"
    : anyDone ? "partial" : "failed"
  return { mcpStatus: status, mcpResults: results, ...(approvalRef ? { mcpApprovalRef: approvalRef } : {}) }
}

/** Executor for approved actions; exported for wiring in main and for tests. */
export function createMcpActionExecutor(adapter: McpRouteAdapter): (action: McpPendingAction) => Promise<McpActionExecResult> {
  return async (action) => {
    if (action.mcpKind === "backup") {
      const mcpTenantRef = action.mcpBackupTenant!
      const profile = adapter.profile(mcpTenantRef)
      if (!profile || profile.storageAccountName !== action.mcpBackupStorage || profile.clientId !== action.mcpBackupClient) {
        return { mcpStatus: "failed", mcpMessage: "The backup connection changed. Request the backup again." }
      }
      const body: Record<string, unknown> = {
        ...(action.mcpBackupExcluded ? { scope: normalizeScope({ excluded: action.mcpBackupExcluded }) } : {}),
        ...(action.mcpBackupRetryOf ? { retryOf: action.mcpBackupRetryOf } : {}),
      }
      const started = await adapter.dispatchAction<{ success: boolean; jobId?: string; status?: string }>(
        mcpTenantRef, action.mcpActionRef, "/api/backup/start", body,
        { ...profile, autoApproved: action.mcpAutoApproved, expiresAt: action.mcpExpiresAt })
      const jobId = typeof started.jobId === "string" && started.jobId.trim() ? started.jobId : undefined
      if (!started.success || !jobId || !["Running", "Queued", "Completed"].includes(started.status ?? "")) {
        return { mcpStatus: "failed", mcpBackupJobRef: jobId, mcpMessage: "The backup could not start. Check the backup history in TenuVault." }
      }
      return { mcpStatus: "completed", mcpBackupJobRef: jobId, mcpMessage: started.status === "Queued" ? "Backup queued." : "Backup started." }
    }
    const plan = action.mcpPlanData!
    const crossTenant = plan.mcpTargetTenant !== plan.mcpSourceTenant
    const source = adapter.profile(plan.mcpSourceTenant)
    const target = adapter.profile(plan.mcpTargetTenant)
    if (!plan.mcpOwnerVerified || !source || !target || source.storageAccountName !== plan.mcpStorageAccount ||
        source.clientId !== plan.mcpSourceClient || target.clientId !== plan.mcpTargetClient ||
        plan.mcpItems.some(item => item.mcpBlocker || item.mcpPredicted === "blocked")) {
      return { mcpStatus: "failed", mcpMessage: "The connection or preview is no longer valid. Preview again." }
    }
    const sourceBinding = { ...source, expiresAt: action.mcpExpiresAt }
    const identity = plan.mcpItems.find(item => item.mcpGuardedRunId)
    if (identity) {
      if (plan.mcpItems.length !== 1 || crossTenant || plan.mcpWithAssignments || !identity.mcpReviewFingerprint) {
        return { mcpStatus: "failed", mcpMessage: "Preview one Entra configuration at a time." }
      }
      const result = await adapter.dispatchAction<McpRestoreRouteResult>(plan.mcpTargetTenant, action.mcpActionRef, "/api/restore-configuration", {
        action: "restore", backupId: plan.mcpBackupRef, mode: plan.mcpModeName,
        operation: plan.mcpModeName === "replace" ? "update" : "create",
        itemId: identity.mcpItemRef, hash: identity.mcpFingerprint,
        path: identity.mcpManifestPath, runId: identity.mcpGuardedRunId, fingerprint: identity.mcpReviewFingerprint,
      }, sourceBinding)
      return mcpMapRestoreResults(result, plan)
    }
    if (plan.mcpModeName === "replace" && plan.mcpItems.some(item => !item.mcpLiveHash)) {
      return { mcpStatus: "failed", mcpMessage: "Live state could not be verified. Preview again." }
    }
    const body = {
      backupId: plan.mcpBackupRef, restoreType: "selective", mode: plan.mcpModeName,
      assignments: plan.mcpWithAssignments,
      liveStateHashes: Object.fromEntries(plan.mcpItems.map(item => [item.mcpManifestPath, item.mcpLiveHash])),
      selectedPolicies: plan.mcpItems.map(item => ({ path: item.mcpManifestPath, id: item.mcpItemRef, hash: item.mcpFingerprint })),
    }
    const result = crossTenant
      ? await adapter.dispatchCrossTenantRestore<McpRestoreRouteResult>(plan.mcpSourceTenant, plan.mcpTargetTenant, action.mcpActionRef, body, sourceBinding, { ...target })
      : await adapter.dispatchAction<McpRestoreRouteResult>(plan.mcpTargetTenant, action.mcpActionRef, "/api/restore-backup", body, sourceBinding)
    return mcpMapRestoreResults(result, plan)
  }
}

export interface McpToolsController {
  /** Toggles write tools for a new mode right away; returns true when the mode changed. */
  applyMode: (mcpNextMode: McpMode) => boolean
}

export function registerMcpTools(server: McpServer, { adapter, activity, diagnostics, tenantInfo, queue, mcpConfigValue, surfaceAction, disclaimerRequired }: Options): McpToolsController {
  queue.setMcpGuardedCheck(autoApproved => canExecuteMcpAction(mcpConfigValue(), autoApproved))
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
  function ensureGuarded() {
    const config = mcpConfigValue()
    if (!config.enabled || config.mode !== "guarded-actions") throw new McpRequestError(403, "Guarded actions are off.")
  }

  async function listing(ctx: RunContext) {
    return normalizeListing(await dispatch<BackupListing>(ctx, "/api/list-backups", { summary: true }))
  }

  function device(ctx: RunContext) {
    adapter.requireConnected(ctx.tenantId)
    if (!diagnostics) throw new McpRequestError(503, "Device diagnostics are unavailable.")
    const profile = adapter.profile(ctx.tenantId)
    if (!profile) throw new McpRequestError(404, "Backup storage is not configured for this tenant.")
    return { source: diagnostics, profile }
  }

  async function inventory(ctx: RunContext) {
    const { source, profile } = device(ctx)
    const local = profile.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
    const history = await listing(ctx).catch(error => {
      // Storage can be offline. Never turn a sign-out, cancellation or authorization error into a successful read.
      if (ctx.signal.aborted || !(error instanceof McpRequestError) || error.status < 500) throw error
      return null
    })
    await adapter.requirePlan(ctx.tenantId)
    const current = device(ctx).profile
    if (profile.clientId !== current.clientId || profile.storageAccountName !== current.storageAccountName) {
      throw new McpRequestError(409, "The tenant connection changed. Check again.")
    }
    const storage = storageDetails(history, local, local ? source.recoveryExportRecorded() : null)
    return { history, storage }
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
    name: McpToolName, schema: Schema,
    run: (input: z.output<z.ZodObject<Schema>>, ctx: RunContext) => Promise<Output>,
    meta: ToolMeta | boolean = {},
  ) {
    const mcpMeta: ToolMeta = typeof meta === "boolean" ? { openWorld: meta } : meta
    const description = MCP_TOOL_DESCRIPTIONS[name]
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
      let mcpActivityStatus: McpActivityEntry["status"] = "failed"
      let entryId: string = id
      try {
        const mcpCfgAtCall = mcpConfigValue()
        if (!mcpCfgAtCall.enabled) throw new McpRequestError(403, "The local MCP server is off.")
        if (mcpMeta.write && mcpCfgAtCall.mode !== "guarded-actions") {
          throw new McpRequestError(403, "Guarded actions are off. Enable them under Local MCP in TenuVault first.")
        }
        const requested = (input as ToolInput).tenantId
        if (!mcpMeta.skipTenantResolve && name !== "list_tenants") target = (await adapter.resolve(requested)).tenantId
        if (target && name !== "request_restore") await adapter.authorize(target, name, input)
        const mcpTimeoutMs = mcpMeta.write ? 360_000 : 120_000
        const signal = AbortSignal.any([extra.signal, AbortSignal.timeout(mcpTimeoutMs)])
        const result = await run(input, {
          tenantId: target ?? "", id, signal, clientName,
          progressToken: extra._meta?.progressToken,
          sendNotification: (n) => extra.sendNotification(n as never),
        })
        const action = result.requiresUserAction
        const resultStatus = typeof result.status === "string" ? result.status : undefined
        if (mcpMeta.skipTenantResolve && typeof result.tenantId === "string") target = result.tenantId
        if (mcpMeta.write && typeof result.actionId === "string") entryId = result.actionId
        mcpActivityStatus = resultStatus === "failed" || resultStatus === "denied" || resultStatus === "expired" || resultStatus === "cancelled"
          || resultStatus === "partial" || resultStatus === "awaiting_intune_approval" || resultStatus === "pending_approval" || resultStatus === "executing"
          ? resultStatus
          : action === undefined ? "completed" : "failed"
        return report({ ...result, correlationId: typeof result.correlationId === "string" ? result.correlationId : id })
      } catch (error) {
        const message = error instanceof PlanRequired || error instanceof McpRequestError ? error.message : "TenuVault could not complete this request."
        const status = error instanceof PlanRequired ? 402 : error instanceof McpRequestError ? error.status : 500
        const details = error instanceof McpRequestError ? error.details : {}
        return report({ ...details, error: message, status, correlationId: id }, true)
      } finally {
        activity.record({ id: entryId, clientName, tenantId: target, tool: name, status: mcpActivityStatus, summary: mcpActivityStatus === "failed" ? "The tool did not complete." : description })
      }
    })
    if (mcpMeta.write) {
      mcpWriteTools.push(mcpRegistered)
      if (mcpConfigValue().mode === "read-only") mcpRegistered.disable()
    }
  }

  register("list_tenants", {}, async (_input, ctx) => {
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
    // A history lookup can finish after sign-out, including when it failed.
    const connected = new Set(adapter.tenantIds())
    return { tenants: tenants.filter(tenant => connected.has(tenant.tenantId)) }
  })

  register("get_backup_health", { tenantId: tenantIdInput }, async (_input, ctx) => {
    const { history, storage } = await inventory(ctx)
    return healthDetails(ctx.tenantId, history, device(ctx).source.settings(ctx.tenantId), storage)
  })

  register("get_backup_coverage", {
    tenantId: tenantIdInput, backupId: backupId.optional(), folder: folder.optional(),
  }, async (input, ctx) => {
    const { history, storage } = await inventory(ctx)
    if (!history) throw new McpRequestError(503, "Backup inventory is unavailable. Coverage is unknown.")
    const selected = input.folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : input.folder
    return { tenantId: ctx.tenantId, warnings: storage.warnings,
      ...coverageDetails(history, device(ctx).source.settings(ctx.tenantId), input.backupId, selected) }
  })

  register("get_backup_schedule", { tenantId: tenantIdInput }, async (_input, ctx) =>
    scheduleDetails(ctx.tenantId, device(ctx).source.settings(ctx.tenantId)))

  register("get_storage_health", { tenantId: tenantIdInput }, async (_input, ctx) => {
    const { storage } = await inventory(ctx)
    return { tenantId: ctx.tenantId, ...storage }
  })

  register("get_connection_health", { tenantId: tenantIdInput }, async (_input, ctx) => {
    const { source, profile } = device(ctx)
    return connectionDetails(ctx.tenantId, profile.clientId, source.connection(ctx.tenantId))
  })

  register("list_backups", {
    tenantId: tenantIdInput, limit: limit(20, 100), cursor, status: z.enum(["completed", "partial", "failed", "all"]).optional(),
    includeLarge: z.boolean().optional(),
  }, async (input, ctx) => {
    const data = await listing(ctx)
    const all = [...data.backups, ...(data.retryBackups ?? [])].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    const { entries, nextCursor } = paginate(all.filter(backup =>
      (input.includeLarge !== false || !isLargeBackup(backup.id)) &&
      (!input.status || input.status === "all" || statusOf(backup.status) === input.status)), Number(input.cursor ?? 0), input.limit)
    const local = adapter.profile(ctx.tenantId)?.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX) ?? false
    return {
      backups: entries.map(entry => ({
        ...listEntry(entry), layout: isLargeBackup(entry.id) ? "large" : "ordinary", storageSource: local ? "local" : "azure",
      })),
      nextCursor, warnings: storageDetails(data, local, local ? diagnostics?.recoveryExportRecorded() ?? null : null).warnings,
    }
  })

  register("get_backup_details", {
    tenantId: tenantIdInput, backupId, folder: folder.optional(), limit: limit(50, 200), cursor,
  }, async (input, ctx) => withCursor(await dispatch<Output>(ctx, "/api/list-backup-contents", { ...input, offset: Number(input.cursor ?? 0) })))

  register("get_policy_snapshot", {
    tenantId: tenantIdInput, backupId, folder, itemId, includeAssignments: z.boolean().optional(), includeRawJson: z.boolean().optional(),
  }, (input, ctx) => read(ctx, { ...input, operation: "snapshot" }))

  register("search_policies", {
    tenantId: tenantIdInput, backupId: backupId.optional(), folder: folder.optional(), query: z.string().trim().min(1).max(200),
    searchSettingValues: z.boolean().optional(), limit: limit(25, 100),
  }, async (input, ctx) => read(ctx, { ...input, operation: "search", backupId: await latest(ctx, input.backupId, input.folder) }))

  register("diff_backups", {
    tenantId: tenantIdInput, baseBackupId: backupId, targetBackupId: backupId, folder: folder.optional(), changeType,
    includeFieldDiffs, includeActors, limit: limit(50, 200), cursor,
  }, async (input, ctx) => withCursor(await read(ctx, { ...input, operation: "diff", backupId: input.targetBackupId, offset: Number(input.cursor ?? 0) })))

  register("what_changed_since_previous", {
    tenantId: tenantIdInput, backupId: backupId.optional(), folder: folder.optional(), includeActors, limit: limit(50, 200), cursor: z.string().max(64).optional(),
  }, async (input, ctx) => {
    const id = await latest(ctx, input.backupId, input.folder)
    const baseline = await dispatch<{ comparedWith: string | null; baselineByFolder?: Record<string, string>; warnings?: string[]; unknownTypes?: string[]; legacyReadFailure?: boolean }>(
      ctx, "/api/backup-changes", { backupId: id, folder: input.folder })
    const baselineByFolder = baseline.baselineByFolder ?? {}
    const comparison = createHash("sha256").update(JSON.stringify([
      ctx.tenantId, input.folder, id, baseline.comparedWith, Object.entries(baselineByFolder).sort(),
    ])).digest("base64url")
    const [offset, key] = input.cursor?.split(".") ?? ["0"]
    if (input.cursor !== undefined && (!/^[1-9]\d{0,7}$/.test(offset!) || key !== comparison || input.cursor !== `${offset}.${key}`)) {
      throw new McpRequestError(409, "The cursor does not match the current backup comparison. Restart without a cursor.")
    }
    const result = await read(ctx, { ...input, backupId: id, operation: "previous", offset: Number(offset), baselineByFolder })
    const page = withCursor(result)
    if (page.nextCursor) page.nextCursor += "." + comparison
    return { ...baseline, ...page, backupId: id, warnings: [...(baseline.warnings ?? []), ...(Array.isArray(result.warnings) ? result.warnings : [])] }
  })

  register("compare_backup_with_live", {
    tenantId: tenantIdInput, backupId: backupId.optional(), folder: folder.optional(),
    items: z.array(z.object({ folder, itemId })).min(1).max(25).optional(),
  }, async (input, ctx) => {
    if (Boolean(input.items) === Boolean(input.folder)) throw new McpRequestError(400, "Provide either a folder or up to 25 explicit items.")
    const candidateFolder = input.folder ?? (input.items?.every(item => item.folder === input.items?.[0]?.folder) ? input.items?.[0]?.folder : undefined)
    return read(ctx, { ...input, operation: "live", backupId: await latest(ctx, input.backupId, candidateFolder) })
  }, true)

  register("get_audit_log", {
    tenantId: tenantIdInput, since: z.iso.datetime({ offset: true }).optional(), action: z.string().trim().min(1).max(120).optional(), limit: limit(25, 100),
  }, async (input, ctx) => {
    const since = input.since ? new Date(input.since).toISOString() : undefined
    const eventTypes = Object.values(AuditEventType).find(type => type === input.action?.toUpperCase())
    const data = await dispatch<{ data: unknown[]; moreEntries?: boolean; Coverage: import("../../shared/audit-coverage").AuditCoverage; pendingDurable?: boolean }>(ctx, "/api/audit/logs", {
      filter: { startDate: since, action: eventTypes ? undefined : input.action, eventTypes: eventTypes ? [eventTypes] : undefined, limit: input.limit },
    })
    return { entries: data.data, Coverage: data.Coverage, moreEntries: data.moreEntries, pendingDurable: data.pendingDurable,
      mcpActivity: activity.recent(ctx.tenantId, input.limit, since, input.action) }
  })

  register("preview_restore", {
    tenantId: tenantIdInput, backupId,
    items: z.array(z.object({ folder, itemId })).min(1).max(MCP_MAX_RESTORE_ITEMS),
    mode: z.enum(["copy", "replace"]).optional(), includeAssignments: z.boolean().optional(),
    targetTenantId: tenantIdInput.describe("Optional destination tenant GUID for an unassigned copy. Defaults to the backup tenant."),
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
    const mcpProfile = adapter.profile(mcpSourceTenant)
    const targetProfile = adapter.profile(mcpTargetTenant)
    if (!mcpProfile || !targetProfile) throw new McpRequestError(404, "Connect both the backup and destination tenants in TenuVault.")
    // Whole-backup validation is advisory for a selective restore. The selected snapshots
    // are verified separately, including their IDs and fingerprints, before any write.
    let mcpPlanNote: string | undefined
    try {
      const validation = await dispatch<{ ok: boolean }>(ctx, "/api/restore-validate", { backupId: input.backupId })
      if (validation.ok === false) mcpPlanNote = "The backup has validation warnings. Review the selected items before continuing."
    } catch { mcpPlanNote = "Whole-backup validation was unavailable. The selected items were checked separately." }
    const mcpPreviewData = await dispatch<{ ownerVerified: boolean; items: McpPreviewToolItem[]; missingScopes: string[]; signInRequired?: boolean }>(
      ctx, "/api/mcp/action-tools", {
        mcpOp: "preview", backupId: input.backupId, items: input.items, mode: mcpModeName, includeAssignments: mcpWithAssignments,
        ...(mcpCrossTenant ? { target: { tenantId: mcpTargetTenant, appId: targetProfile.clientId } } : {}),
      })
    if (!mcpPreviewData.ownerVerified || mcpPreviewData.items.length !== input.items.length) {
      throw new McpRequestError(409, "TenuVault could not verify the selected items and backup owner.")
    }
    // The generic preview deliberately refuses identity writes, which have their own
    // reviewed configuration flow. Permission gates must use the destination's grant.
    const paths = mcpPreviewData.items.filter(item => !item.identity && !item.blocker).map(item => item.manifestPath)
    type PortalItem = { path: string; blocker?: string; replaceBlocker?: string }
    const portal = paths.length && !mcpCrossTenant && !mcpPreviewData.missingScopes.length
      ? await dispatch<{ items: PortalItem[] }>(ctx, "/api/restore-preview", { backupId: input.backupId, paths })
      : undefined
    const mcpPortalByPath = new Map(portal?.items.map(item => [item.path, item]))
    const mcpDisclaimer = disclaimerRequired([mcpTargetTenant])
    const mcpPlanData: McpPreviewPlan = {
      mcpSourceTenant, mcpTargetTenant,
      mcpStorageAccount: mcpProfile.storageAccountName, mcpSourceClient: mcpProfile.clientId, mcpTargetClient: targetProfile.clientId,
      mcpBackupRef: input.backupId, mcpOwnerVerified: mcpPreviewData.ownerVerified,
      mcpModeName, mcpWithAssignments, mcpDependencyMappings: [],
      mcpDisclaimerRequired: mcpDisclaimer, mcpMissingScopes: mcpPreviewData.missingScopes,
      mcpPlanNote,
      mcpItems: mcpPreviewData.items.map(item => {
        const mcpPortalItem = mcpPortalByPath.get(item.manifestPath)
        const mcpPortalBlocker = mcpModeName === "replace" ? mcpPortalItem?.replaceBlocker : mcpPortalItem?.blocker
        const mcpBlocker = item.blocker ?? mcpPortalBlocker ?? (portal && !item.identity && !mcpPortalItem ? "The desktop preview was incomplete." : undefined)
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
    adapter.requireConnected(mcpSourceTenant, mcpTargetTenant)
    const mcpRecord = queue.createPreview(mcpPlanData)
    return {
      previewId: mcpRecord.mcpPreviewRef, planHash: mcpRecord.mcpPlanHash,
      expiresAt: new Date(mcpRecord.mcpExpiresAt).toISOString(),
      backupId: input.backupId, tenantId: mcpSourceTenant, targetTenantId: mcpTargetTenant,
      mode: mcpModeName, includeAssignments: mcpWithAssignments,
      disclaimerRequired: mcpDisclaimer, missingScopes: mcpPlanData.mcpMissingScopes,
      ...(mcpPreviewData.signInRequired ? { requiresUserAction: "sign_in" } : mcpDisclaimer ? { requiresUserAction: "disclaimer_required" } : mcpPlanData.mcpMissingScopes.length ? { requiresUserAction: "consent_scopes" } : {}),
      ...(mcpPlanNote ? { planNote: mcpPlanNote } : {}),
      items: mcpPlanData.mcpItems.map(item => ({
        folder: item.mcpFolderName, itemId: item.mcpItemRef, displayName: item.mcpDisplayName,
        predicted: item.mcpPredicted, ...(item.mcpBlocker ? { blocker: item.mcpBlocker } : {}),
        diffSummary: item.mcpDiffSummary,
      })),
    }
  }, { openWorld: true })

  register("request_restore", {
    tenantId: tenantIdInput, previewId: z.string().uuid(), reason: z.string().trim().min(1).max(240),
  }, async (input, ctx) => {
    const mcpRecord = queue.previewByRef(input.previewId)
    if (!mcpRecord) throw new McpRequestError(404, "This restore preview has expired or was not found. Run preview_restore again.")
    if (mcpRecord.mcpPlanData.mcpSourceTenant !== ctx.tenantId) throw new McpRequestError(404, "This restore preview belongs to another tenant.")
    await adapter.requirePlan(mcpRecord.mcpPlanData.mcpTargetTenant)
    await adapter.authorize(ctx.tenantId, "request_restore", { targetTenantId: mcpRecord.mcpPlanData.mcpTargetTenant,
      folders: mcpRecord.mcpPlanData.mcpItems.map(item => item.mcpFolderName) })
    adapter.requireConnected(ctx.tenantId, mcpRecord.mcpPlanData.mcpTargetTenant)
    if (!mcpRecord.mcpUsedByAction && mcpRecord.mcpPlanData.mcpItems.some(item => item.mcpPredicted === "blocked" || item.mcpBlocker)) {
      throw new McpRequestError(409, "Resolve the blocked items in TenuVault and run preview_restore again.")
    }
    ctx.signal.throwIfAborted()
    // Refresh gates at request time; the modal blocks approve while either applies.
    mcpRecord.mcpPlanData.mcpDisclaimerRequired = disclaimerRequired([mcpRecord.mcpPlanData.mcpTargetTenant])
    const mcpSourceProfile = adapter.profile(mcpRecord.mcpPlanData.mcpSourceTenant)
    const mcpTargetProfile = adapter.profile(mcpRecord.mcpPlanData.mcpTargetTenant)
    ensureGuarded()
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

  register("start_backup", {
    tenantId: tenantIdInput,
    excludedFolders: z.array(folder.transform(name => name === "DeviceCompliancePolicies" ? "CompliancePolicies" : name)).max(200).optional()
      .describe("Omit to use the saved scope. An empty list includes every enabled folder. Leave unset for a failed-item retry."),
    retryOf: z.string().trim().min(1).max(80).optional().describe("Original backup job ID for a failed-item retry."), reason: z.string().trim().max(240).optional(),
  }, async (input, ctx) => {
    const mcpProfile = adapter.profile(ctx.tenantId)
    if (!mcpProfile) throw new McpRequestError(404, "Choose backup storage for this tenant in TenuVault.")
    if (input.retryOf && input.excludedFolders) throw new McpRequestError(400, "A failed-item retry uses the original backup scope.")
    ctx.signal.throwIfAborted()
    ensureGuarded()
    // Never let an unattended request widen the saved scope or choose an earlier job's scope.
    const autoApproved = mcpConfigValue().autoAllowStartBackup === true && !input.excludedFolders && !input.retryOf &&
      adapter.hasSavedScope(ctx.tenantId)
    const mcpAction = queue.enqueueBackup({
      mcpAutoApproved: autoApproved,
      mcpClientLabel: plainText(ctx.clientName, 100),
      mcpNoteText: input.reason ? plainText(input.reason, 240) : undefined,
      mcpTenantLabel: plainText(mcpProfile?.name ?? ctx.tenantId, 200),
      mcpBackupTenant: ctx.tenantId,
      mcpBackupExcluded: input.excludedFolders ? [...new Set(input.excludedFolders)] : undefined,
      mcpBackupRetryOf: input.retryOf, mcpBackupStorage: mcpProfile.storageAccountName, mcpBackupClient: mcpProfile.clientId,
    })
    if (autoApproved) {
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

  register("get_action_status", {
    tenantId: tenantIdInput, actionId: z.string().uuid().optional(), jobId: z.string().max(80).optional(),
  }, async (input, ctx) => {
    if (Boolean(input.actionId) === Boolean(input.jobId)) throw new McpRequestError(400, "Provide either an actionId or a jobId.")
    if (input.actionId) {
      const mcpAction = queue.getAction(input.actionId)
      if (!mcpAction) throw new McpRequestError(404, "This MCP action was not found.")
      if (input.tenantId && input.tenantId.toLowerCase() !== mcpAction.mcpSourceTenant) throw new McpRequestError(404, "This MCP action was not found.")
      await adapter.requirePlan(mcpAction.mcpSourceTenant)
      if (mcpAction.mcpPlanData && mcpAction.mcpPlanData.mcpTargetTenant !== mcpAction.mcpSourceTenant) {
        await adapter.requirePlan(mcpAction.mcpPlanData.mcpTargetTenant)
        adapter.requireConnected(mcpAction.mcpSourceTenant)
      }
      const output = { ...mcpActionOutput(mcpAction), tenantId: mcpAction.mcpSourceTenant }
      const jobId = mcpAction.mcpResult?.mcpBackupJobRef
      if (jobId) {
        const job = await dispatch<Output>({ ...ctx, tenantId: mcpAction.mcpSourceTenant }, "/api/backup/status", { jobId })
        return { ...output, job }
      }
      const ids = [...new Set(mcpAction.mcpResult?.mcpResults?.flatMap(item => item.mcpApprovalRef ? [item.mcpApprovalRef] : []))]
      if (!ids.length) return output
      const tenantId = mcpAction.mcpPlanData?.mcpTargetTenant ?? mcpAction.mcpSourceTenant
      const { approvals } = await dispatch<{ approvals: ApprovalStatus[] }>(
        { ...ctx, tenantId }, "/api/mcp/action-tools", { mcpOp: "approval_status", approvalIds: ids })
      return { ...mcpActionOutput(mcpAction, approvals), tenantId: mcpAction.mcpSourceTenant }
    }
    const mcpResolvedTenant = (await adapter.resolve(input.tenantId)).tenantId
    const mcpJob = await dispatch<Output>({ ...ctx, tenantId: mcpResolvedTenant }, "/api/backup/status", { jobId: input.jobId })
    return { tenantId: mcpResolvedTenant, jobId: input.jobId, ...mcpJob }
  }, { skipTenantResolve: true })

  return { applyMode }
}
