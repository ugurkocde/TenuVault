import { PlanRequired } from "../../shared/plans"
import { randomUUID } from "node:crypto"
import { AuditEventType, AuditResult, AuditSeverity } from "~/lib/audit/types"
import { DOWNLOAD_CANCELLED_HEADER } from "../../shared/constants"
import { mainAuditSink } from "./audit-sink"
import type { ExecutionMetadata } from "./execution-metadata"

type Outcome = "started" | "succeeded" | "failed" | "partial" | "refused" | "cancelled"
type Facts = { permission?: string; manifestSha256?: string; route?: string; count?: number; cutoff?: string; format?: string; retentionDays?: number }
const warn = () => console.warn("[audit] Audit delivery requires attention")

/** Bind once. Never pass a request payload, response text or exception to the recorder. */
export function operationAudit(tenant: string, action: string, facts: Facts = {}, metadata?: ExecutionMetadata, backup?: string) {
  tenant = tenant.toLowerCase()
  const sink = mainAuditSink()
  const operationId = randomUUID()
  let reported = false
  const reportFailure = () => {
    if (!reported) sink?.markFailure(tenant)
    reported = true
  }
  try {
    const stored = sink?.bind(tenant)
    if (!stored && action === "Release license") return () => {}
    const binding = stored ?? sink?.beforeSetup(tenant)
    if (sink && binding) return (outcome: Outcome, extra: Facts = {}) => {
      const refused = outcome === "refused"
      const failed = refused || outcome === "failed"
      const partial = outcome === "partial" || outcome === "cancelled"
      void sink.record(binding, {
        eventType: refused ? AuditEventType.SECURITY_PERMISSION_DENIED : action.startsWith("Export ") ? AuditEventType.CONFIG_EXPORTED : AuditEventType.CONFIG_UPDATED,
        action: action === "Write refused" && !refused ? "Write failed" : action, resource: { type: backup ? "backup" : "tenant", id: backup || tenant, name: action },
        details: { source: "desktop", trigger: metadata?.trigger ?? (action === "Export scheduled documentation" ? "scheduled" : "manual"), operationId, outcome, ...facts, ...extra },
        result: failed ? AuditResult.FAILURE : partial ? AuditResult.PARTIAL : AuditResult.SUCCESS,
        severity: refused ? AuditSeverity.ERROR : partial ? AuditSeverity.WARNING : AuditSeverity.INFO,
      }, undefined, reportFailure).catch(warn)
    }
  } catch { warn() }
  return reportFailure
}

export function auditGateOperation(tenant: string, permission: string | undefined, refused: boolean) {
  if (refused) operationAudit(tenant, "Write refused", { permission })("refused")
  else if (permission !== "audit.read" && permission !== "history.read") operationAudit(tenant, "Desktop operation", { permission })("started")
}

export function evidenceAudit(path: string, input: Record<string, unknown>, metadata: ExecutionMetadata) {
  if (typeof input.tenantId !== "string") return
  const cleanup = path === "/api/audit/cleanup" && input.preview !== true
  const archive = path === "/api/download-backup" && input.auditArchiveFormat !== undefined
  if (!cleanup && !archive && path !== "/api/audit/export") return
  const format = archive ? input.auditArchiveFormat : (input.exportOptions as { format?: unknown })?.format
  const days = cleanup ? typeof input.retentionDays === "number" ? input.retentionDays : 90 : undefined
  const confirmed = cleanup && typeof input.cutoff === "string" ? input.cutoff : undefined
  const record = operationAudit(input.tenantId, cleanup ? "Clean up audit trail" : archive ? "Export Intune audit archive" : "Export audit trail", {
    format: typeof format === "string" ? format : undefined, retentionDays: days, cutoff: confirmed,
  }, metadata, archive && typeof input.backupId === "string" ? input.backupId : undefined)
  record("started")
  return (response: Response) => {
    const count = Number(response.headers.get("x-audit-count"))
    const cutoff = response.headers.get("x-audit-cutoff") ?? confirmed
    record(response.headers.has(DOWNLOAD_CANCELLED_HEADER) ? "cancelled" : response.status === 206 ? "partial" : response.ok ? "succeeded" :
      [402, 403].includes(response.status) ? "refused" : response.headers.has("x-audit-partial") ? "partial" : "failed", { count, cutoff })
  }
}

type Change = "Sync Azure backup settings" | "Remove Backup Reader" | "Change desktop access" | "Change MCP settings" | "Start tenant trial" | "Release license" | "Change shared schedule and retention" | "Activate license" | "Replace license" | "Remove license" | "Change license sharing" |
  "Change retention" | "Change schedule" | "Change storage" | "Change sign-in method" | "Change app sign-in"

export async function auditChange<T>(ids: string[], action: Change, run: () => T | Promise<T>,
  accepted?: (result: T, tenant: string) => boolean): Promise<T> {
  const records = [...new Set(ids)].map(id => ({ id, record: operationAudit(id, action) }))
  for (const { record } of records) record("started")
  try {
    const result = await run()
    const refused = result && typeof result === "object" && "planError" in result
    for (const { id, record } of records) {
      if (refused) record("refused", { count: 0 })
      else if ((result && typeof result === "object" && "error" in result) || (accepted && !accepted(result, id))) record("failed", { count: 0 })
      else record("succeeded", { count: 1 })
    }
    return result
  } catch (error) {
    for (const { record } of records) record(error instanceof PlanRequired ? "refused" : "failed", { count: 0 })
    throw error
  }
}


// Preserve synchronous setters used by the settings importer. Only tenant IDs and
// the fixed action cross the recording boundary, never the arguments or result.
export function auditedSetter<A extends unknown[], R>(setter: (...args: A) => R, action: Change,
  scope: NoInfer<(...args: A) => string[]>, accepted?: NoInfer<(id: string, ...args: A) => boolean>) {
  return (...args: A): R => {
    let ids: string[] = []
    try { ids = [...new Set(scope(...args))] } catch { warn() }
    const records = ids.map(id => ({ id, record: operationAudit(id, action) }))
    for (const { record } of records) record("started")
    const success = () => {
      for (const { id, record } of records) {
        try {
          const saved = !accepted || accepted(id, ...args)
          record(saved ? "succeeded" : "failed", { count: Number(saved) })
        } catch { record("failed", { count: 0 }) }
      }
    }
    const failure = (error: unknown) => {
      for (const { record } of records) record(error instanceof PlanRequired ? "refused" : "failed", { count: 0 })
    }
    try {
      const result = setter(...args)
      if (result instanceof Promise) void result.then(success, failure)
      else success()
      return result
    } catch (error) { failure(error); throw error }
  }
}
