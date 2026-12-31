import type { ExecutionMetadata } from "./execution-metadata"
import { mainAuditSink } from "./audit-sink"
import { requiredFeatures } from "./plan-gates"
import type { Feature } from "../../shared/plans"
import { randomUUID } from "node:crypto"
import { AuditEventType, AuditResult, AuditSeverity, type CreateAuditLogInput } from "~/lib/audit/types"
import type { SignedInAccount } from "../../shared/ipc"
import { DELEGATED_CLIENT_SECRET, DOWNLOAD_CANCELLED_HEADER, INTERNAL_API_ORIGIN, localStorageAccountName } from "../../shared/constants"

/** Which API calls are audited, and how they are described. */
export const API_AUDIT_MAP: Record<string, { eventType: AuditEventType; action: string; resourceType: string }> = {
  "POST:/api/download-backup": { eventType: AuditEventType.BACKUP_DOWNLOADED, action: "Download backup", resourceType: "backup" },
}

interface AuditBody {
  tenantId?: unknown
  appId?: string
  clientSecret?: string
  storageAccountName?: string
  id?: string
  backupId?: string
  scheduleId?: string
  policyId?: string
  name?: string
  tenantName?: string
  policyName?: string
}

/**
 * Records audit log entries for API calls, attributed to the admin signed in to the
 * tenant. Entries are written to the tenant's backup storage by /api/audit/log.
 */
export interface RestoreNotice {
  tenantId: string
  jobId: string
  status: "Completed" | "PartiallyCompleted" | "Failed"
  restored: number
  failed: number
  partial: number
  message: string | null
}

export function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

/**
 * Binds the audit of an archive download to the admin and storage of when it was authorized, before a
 * save that can outlast a sign-in.
 */
export function captureDownloadAudit(request: Request, requestBody: string, metadata: ExecutionMetadata): void {
  if (request.method !== "POST" || new URL(request.url).pathname.replace(/(.)\/$/, "$1") !== "/api/download-backup") return
  const tenantId = parseObject(requestBody)?.tenantId
  if (typeof tenantId === "string" && tenantId) metadata.downloadAudit = mainAuditSink()?.bind(tenantId)
}

export function createAuditRecorder(
  dispatch: (request: Request, metadata?: Pick<ExecutionMetadata, "trigger" | "correlationId">) => Promise<Response>,
  accountFor: (tenantId: string) => SignedInAccount | null,
  onRestore?: (notice: RestoreNotice) => void,
  onTrialUsage?: (tenant: string, feature: Feature) => void,
) {
  return (request: Request, requestBody: string, response: Response, metadata?: ExecutionMetadata): void => {
    // The host serves a route with or without a trailing slash, so both are recorded the same way.
    const path = new URL(request.url).pathname.replace(/(.)\/$/, "$1")
    if (path.startsWith("/api/audit") || (path === "/api/download-backup" && parseObject(requestBody)?.auditArchiveFormat !== undefined)) return
    if (path === "/api/frameworks") {
      void recordFrameworkCreation(requestBody, response.clone(), dispatch, accountFor)
        .catch(() => console.error("[audit] Failed to record baseline creation"))
      return
    }
    if (path === "/api/oib") {
      void recordOib(requestBody, response.clone(), dispatch, accountFor, onTrialUsage)
        .catch(() => console.error("[audit] Failed to record OpenIntuneBaseline change"))
      return
    }

    // A cancelled save dialog wrote no archive, so there is no download to record.
    if (path === "/api/download-backup" && response.headers.get(DOWNLOAD_CANCELLED_HEADER)) return
    const auditDispatch = metadata?.trigger === "mcp"
      ? (audit: Request) => dispatch(audit, { trigger: "mcp", correlationId: metadata.correlationId })
      : dispatch
    if (["/api/restore-directory", "/api/restore-configuration", "/api/restore-backup", "/api/revert-policy"].includes(path) && request.method === "POST") {
      if (path === "/api/restore-configuration" && parseObject(requestBody)?.action !== "restore") return
      if (path === "/api/restore-directory") {
        const action = parseObject(requestBody)?.action
        if (action !== "restore" && action !== "reconcile") return
      }
      // The policy restore routes record their own audit. This keeps their notifications and trial usage.
      const routeOwnsAudit = ["/api/restore-backup", "/api/revert-policy"].includes(path)
      void recordRestore(requestBody, response.clone(), auditDispatch, accountFor, path === "/api/revert-policy", onRestore, onTrialUsage, path === "/api/restore-directory", metadata?.directoryActor, routeOwnsAudit)
        .catch(() => console.error(routeOwnsAudit ? "[audit] Failed to process restore notification" : "[audit] Failed to record restore"))
      return
    }

    const config = Object.entries(API_AUDIT_MAP).find(([key]) => {
      const [method, configPath] = key.split(":")
      return method === request.method && configPath !== undefined && path.startsWith(configPath)
    })?.[1]
    if (!config) return

    let body: AuditBody
    try {
      body = JSON.parse(requestBody) as AuditBody
    } catch {
      return
    }
    if (typeof body?.tenantId !== "string" || !body.tenantId || !body.appId || !body.clientSecret || !body.storageAccountName) return

    const account = accountFor(body.tenantId)
    const ok = response.status >= 200 && response.status < 300
    // An archive download is recorded for the admin who started it, as bound before its save.
    const captured = path === "/api/download-backup" ? metadata?.downloadAudit : undefined
    const logEntry: CreateAuditLogInput = {
      eventType: config.eventType,
      action: config.action,
      resource: {
        type: config.resourceType as CreateAuditLogInput["resource"]["type"],
        id: body.id ?? body.backupId ?? body.scheduleId ?? body.policyId ?? body.tenantId,
        name: config.action,
      },
      result: ok ? AuditResult.SUCCESS : AuditResult.FAILURE,
      severity: ok ? AuditSeverity.INFO : AuditSeverity.ERROR,
      details: { method: request.method, path, statusCode: response.status, source: "desktop" },
    }

    // The admin whose token authorized the download is the actor, whenever that token was issued.
    const actor = path === "/api/download-backup" ? metadata?.tokenActor : undefined
    const actorUser = actor ? { id: actor.username, email: actor.username, name: actor.name ?? actor.username } : undefined
    if (captured) {
      void mainAuditSink()?.record(actorUser ? { ...captured, user: actorUser } : captured, logEntry).catch(() => console.error("[audit] Failed to write audit entry"))
      return
    }
    void auditDispatch(
      new Request(`${INTERNAL_API_ORIGIN}/api/audit/log`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tenantId: body.tenantId,
          appId: body.appId,
          clientSecret: body.clientSecret,
          storageAccountName: body.storageAccountName,
          user: actorUser ?? {
            id: account?.username ?? "unknown",
            email: account?.username ?? "unknown",
            name: account?.name ?? account?.username ?? "Unknown user",
          },
          logEntry,
        }),
      }),
    ).then((logged) => {
      // ApiHost.dispatch resolves with error responses instead of rejecting, so a failed
      // audit write must be checked here or the entry is dropped with no trace.
      if (!logged.ok) console.error(`[audit] Failed to write audit entry (${logged.status})`)
    }).catch(() => console.error("[audit] Failed to write audit entry"))
  }
}

/** Restore runs synchronously and can partially fail despite returning HTTP 200. Routes that own their audit record only get notifications and trial usage. */
async function recordRestore(bodyText: string, response: Response, dispatch: (request: Request) => Promise<Response>, accountFor: (id: string) => SignedInAccount | null, policyCopy = false, onRestore?: (notice: RestoreNotice) => void, onTrialUsage?: (tenant: string, feature: Feature) => void, directory = false, executionActor?: ExecutionMetadata["directoryActor"], routeOwnsAudit = false) {
  const body = JSON.parse(bodyText) as AuditBody & { backupId?: string; originalName?: string; action?: string; mode?: string; approvalAction?: string; approvalId?: string; restoreType?: string; selectedPolicies?: unknown[]; assignments?: boolean }
  if (typeof body?.tenantId !== "string" || !body.tenantId || !body.appId || !body.clientSecret || !body.storageAccountName) return
  if (["detect", "list", "dismiss"].includes(body.approvalAction ?? "")) return
  const data = await response.json().catch(() => ({})) as {
    outcome?: { success: boolean; partial?: boolean; approval?: unknown; approvalState?: string; policyId?: string; path: string; error?: string }
    success?: boolean; jobId?: string; policyId?: string; status?: string; error?: string; partial?: boolean; replayed?: boolean
    details?: { restoredCount: number; partialCount?: number; failedCount: number; approvalCount?: number; duration: number; results: { path: string; success: boolean; policyId?: string; error?: string }[] }
  }
  if (directory) {
    // Directory history stays in its encrypted journal. Audit and notices retain only totals.
    const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0
    data.details = { restoredCount: count(data.details?.restoredCount), failedCount: count(data.details?.failedCount), partialCount: count(data.details?.partialCount), duration: 0, results: [] }
    data.status = data.success === true ? "Completed" : data.partial === true ? "PartiallyCompleted" : "Failed"
    data.error = data.error ? "Directory restore did not complete. Review the saved directory page." : undefined
    delete data.policyId; delete data.jobId; delete data.outcome
    delete body.policyId; delete body.originalName; delete body.approvalId; delete body.approvalAction
  }
  const approvalAction = body.approvalAction
  if (approvalAction && data.outcome) {
    data.success = data.outcome.success || (approvalAction === "submit" && data.outcome.approvalState === "submitted")
    data.partial = data.outcome.partial
    data.policyId = data.outcome.policyId
    data.error = data.success ? undefined : data.outcome.error
    data.details = { restoredCount: data.outcome.success ? 1 : 0, failedCount: !data.outcome.success && !data.outcome.approval ? 1 : 0, partialCount: data.outcome.partial ? 1 : 0, approvalCount: data.outcome.approval ? 1 : 0, duration: 0, results: [{ path: data.outcome.path, success: data.outcome.success, policyId: data.outcome.policyId, error: data.outcome.error }] }
  }
  const ok = response.ok && data.success === true
  // Some copies were created, so the restore completed with failures rather than failing outright.
  const partial = !ok && ((data.details?.approvalCount ?? 0) > 0 || data.partial === true || (response.ok && ((data.details?.restoredCount ?? 0) > 0 || (data.details?.partialCount ?? 0) > 0)))
  if (!policyCopy && (!approvalAction || approvalAction === "complete") && ![400, 402, 403].includes(response.status)) {
    try {
      const partialRestore = data.status === "PartiallyCompleted" || (data.details?.partialCount ?? 0) > 0 || partial
      onRestore?.({
        tenantId: body.tenantId,
        jobId: data.jobId ?? randomUUID(),
        status: ok && !partialRestore ? "Completed" : partialRestore ? "PartiallyCompleted" : "Failed",
        restored: data.details?.restoredCount ?? 0,
        failed: data.details?.failedCount ?? (approvalAction === "complete" && !ok ? 1 : 0),
        partial: data.details?.partialCount ?? 0,
        message: null,
      })
    } catch { /* Notifications are best effort and never block the audit record. */ }
  }
  if (onTrialUsage && ok && !partial && !data.partial && !data.replayed && data.status !== "PartiallyCompleted" && !(data.details?.failedCount) && !(data.details?.partialCount) && !("approvalAction" in body) && !("targetTenants" in body)) {
    try {
      const feature = requiredFeatures(policyCopy ? "/api/revert-policy" : directory ? "/api/restore-directory" : "/api/restore-backup", { ...body }).find(feature => ["fullRestore", "replaceRestore", "restoreAssignments", "directoryRestore", "driftRevert"].includes(feature))
      if (feature) onTrialUsage(body.tenantId, feature)
    } catch { /* A tally never changes the action's outcome. */ }
  }
  if (routeOwnsAudit) return
  const account = directory ? executionActor : accountFor(body.tenantId)
  const logEntry: CreateAuditLogInput = {
    eventType: approvalAction === "submit" || approvalAction === "withdraw" ? AuditEventType.CONFIG_UPDATED : policyCopy ? (body.action === "revert" ? AuditEventType.POLICY_REVERTED : AuditEventType.POLICY_RESTORED) : ok || partial ? AuditEventType.RESTORE_COMPLETED : AuditEventType.RESTORE_FAILED,
    action: approvalAction === "submit" ? "Restore submitted for approval" : approvalAction === "withdraw" ? "Approval request withdrawn" : approvalAction === "complete" ? "Complete approved restore item" : policyCopy
      ? body.action === "revert" ? "Revert policy to the backed-up version in place" : "Restore policy as an unassigned copy"
      : directory && body.action === "reconcile" ? "Confirm saved directory restore results" : body.mode === "replace" ? "Restore backup in place" : "Restore backup as policy copies",
    resource: { type: policyCopy ? "policy" : "backup", id: data.policyId ?? body.approvalId ?? data.jobId ?? body.policyId ?? body.backupId ?? body.tenantId, name: body.originalName ?? body.backupId ?? "Restore backup" },
    result: ok ? AuditResult.SUCCESS : partial ? AuditResult.PARTIAL : AuditResult.FAILURE,
    severity: ok ? AuditSeverity.INFO : partial ? AuditSeverity.WARNING : AuditSeverity.ERROR,
    details: { source: "desktop", statusCode: response.status, status: data.status, backupId: body.backupId, ...data.details,
      error: data.error ? { code: "RESTORE_FAILED", message: data.error } : undefined },
  }
  // The sink credits the account signed in now. A directory restore keeps the identity verified when it ran.
  const sink = directory ? mainAuditSink() : undefined
  if (sink) {
    const binding = sink.bind(body.tenantId)
    if (!binding) throw new Error("Audit storage is unavailable")
    await sink.record({ ...binding, user: { id: account?.username ?? "unknown", email: account?.username ?? "unknown", name: account?.name ?? "Unknown user", tenantId: binding.tenantId.toLowerCase() } }, logEntry)
    return
  }
  const logged = await dispatch(new Request(`${INTERNAL_API_ORIGIN}/api/audit/log`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      tenantId: body.tenantId, appId: body.appId, clientSecret: body.clientSecret, storageAccountName: body.storageAccountName,
      user: { id: account?.username ?? "unknown", email: account?.username ?? "unknown", name: account?.name ?? "Unknown user" }, logEntry,
    }),
  }))
  if (!logged.ok) throw new Error(`Audit write failed (${logged.status})`)
}

async function recordFrameworkCreation(bodyText: string, response: Response, dispatch: (request: Request) => Promise<Response>, accountFor: (id: string) => SignedInAccount | null) {
  const body = JSON.parse(bodyText) as { action?: string; tenantId?: string; appId?: string; runId?: string; storageAccountName?: string }
  if (typeof body?.tenantId !== "string" || !body.tenantId || body.action !== "create" || !body.appId) return
  const data = await response.json() as { success?: boolean; results?: { id?: string; name: string; error?: string }[]; error?: string }
  const account = accountFor(body.tenantId)
  const entries = data.results?.length ? data.results : [{ name: "Baseline creation", error: data.error || "No creation result returned." }]
  for (const result of entries) {
    const ok = response.ok && !!result.id && !result.error
    const logEntry: CreateAuditLogInput = {
      eventType: AuditEventType.POLICY_CREATED, action: "Create unassigned baseline policy",
      resource: { type: "policy", id: result.id ?? body.runId ?? body.tenantId, name: "Baseline policy" },
      result: ok ? AuditResult.SUCCESS : AuditResult.FAILURE, severity: ok ? AuditSeverity.INFO : AuditSeverity.ERROR,
      details: { source: "desktop-frameworks", runId: body.runId, assigned: false, error: result.error ? { code: "BASELINE_CREATION_FAILED", message: "Operation failed" } : undefined },
    }
    const logged = await dispatch(new Request(`${INTERNAL_API_ORIGIN}/api/audit/log`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        tenantId: body.tenantId, appId: body.appId, clientSecret: DELEGATED_CLIENT_SECRET,
        // The Audit page reads the tenant's configured account, so entries must land there:
        // writing to the local account would hide creations for Azure storage tenants.
        storageAccountName: body.storageAccountName ?? localStorageAccountName(body.tenantId),
        user: { id: account?.username ?? "unknown", email: account?.username ?? "unknown", name: account?.name ?? "Unknown user" }, logEntry,
      }),
    }))
    if (!logged.ok) throw new Error(`Audit write failed (${logged.status})`)
  }
}

/** One entry per OpenIntuneBaseline deployment, drift fix or undo, with the counts, rather than one per policy. */
async function recordOib(
  bodyText: string,
  response: Response,
  dispatch: (request: Request) => Promise<Response>,
  accountFor: (id: string) => SignedInAccount | null,
  onTrialUsage?: (tenant: string, feature: Feature) => void,
) {
  const body = JSON.parse(bodyText) as { action?: string; tenantId?: string; appId?: string; runId?: string; storageAccountName?: string; bulk?: boolean }
  if (typeof body?.tenantId !== "string" || !body.tenantId || !["oib-deploy", "oib-fix", "oib-undo", "oib-assign"].includes(body.action ?? "") || !body.appId) return
  const data = await response.json().catch(() => ({})) as {
    runId?: string; reference?: string; backupFolder?: string; pilotGroupId?: string; error?: string; assignMode?: string
    created?: Array<{ assignment?: unknown; assignmentUnknown?: unknown }>; updated?: unknown[]; reassigned?: Array<{ pending?: unknown }>; failed?: unknown[]; skipped?: unknown[]; results?: { done: boolean }[]
  }
  const undo = body.action === "oib-undo"
  const failed = undo ? (data.results ?? []).filter((r) => !r.done).length : (data.failed?.length ?? 0)
  const ok = response.ok && failed === 0
  if (onTrialUsage && body.action === "oib-fix" && !body.bulk && ok && !data.error && (data.updated?.length ?? 0) > 0) {
    try {
      const feature = requiredFeatures("/api/oib", { ...body }).find(feature => feature === "driftRevert")
      if (feature) onTrialUsage(body.tenantId, feature)
    } catch { /* A tally never changes the action's outcome. */ }
  }
  const account = accountFor(body.tenantId)
  const reassign = body.action === "oib-assign"
  const action = undo ? "Undo OpenIntuneBaseline run" : body.action === "oib-fix" ? "Reset OpenIntuneBaseline policy drift" : reassign ? "Change OpenIntuneBaseline policy assignments" : "Deploy OpenIntuneBaseline policies"
  const logEntry: CreateAuditLogInput = {
    eventType: undo ? AuditEventType.POLICY_REVERTED : body.action === "oib-fix" || reassign ? AuditEventType.POLICY_RESTORED : AuditEventType.POLICY_CREATED,
    action,
    resource: { type: "policy", id: data.runId ?? body.runId ?? body.tenantId, name: "OpenIntuneBaseline" },
    result: ok ? AuditResult.SUCCESS : response.ok ? AuditResult.PARTIAL : AuditResult.FAILURE,
    severity: ok ? AuditSeverity.INFO : response.ok ? AuditSeverity.WARNING : AuditSeverity.ERROR,
    details: {
      source: "desktop-oib",
      ...(undo
        ? { undone: (data.results ?? []).filter((r) => r.done).length, notUndone: failed }
        : reassign ? { reassigned: (data.reassigned ?? []).filter((item) => item?.pending !== true).length, uncertain: (data.reassigned ?? []).filter((item) => item?.pending === true).length, skipped: data.skipped?.length ?? 0, failed, backupFolder: data.backupFolder, assignMode: data.assignMode === "replace" ? "replace" : "add" }
        : { created: data.created?.length ?? 0, updated: data.updated?.length ?? 0, skipped: data.skipped?.length ?? 0, failed, backupFolder: data.backupFolder, assignedPolicies: (data.created ?? []).filter((item) => item?.assignment).length, uncertain: (data.created ?? []).filter((item) => item?.assignmentUnknown === true).length }),
      error: data.error ? { code: "OIB_FAILED", message: "Operation failed" } : undefined,
    },
  }
  const logged = await dispatch(new Request(`${INTERNAL_API_ORIGIN}/api/audit/log`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      tenantId: body.tenantId, appId: body.appId, clientSecret: DELEGATED_CLIENT_SECRET,
      storageAccountName: body.storageAccountName ?? localStorageAccountName(body.tenantId),
      user: { id: account?.username ?? "unknown", email: account?.username ?? "unknown", name: account?.name ?? "Unknown user" }, logEntry,
    }),
  }))
  if (!logged.ok) throw new Error(`Audit write failed (${logged.status})`)
}
