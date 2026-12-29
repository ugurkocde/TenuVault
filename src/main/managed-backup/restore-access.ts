import { INTUNE_TYPES } from "../../shared/intune/registry"
import { WORKLOADS, workloadsForFolder, type Workload } from "../../shared/managed-access"
import { executionMetadata } from "../api/execution-metadata"
import { directoryRestorePath } from "../restore/directory-dispatch"
import { restoreApprovals } from "../storage/restore-approvals"
import { guardedRestoreJournal, writeRecords, type WriteRecord } from "../storage/restore-journal"

export function journalWorkloads(record: WriteRecord) {
  const path = record.path.split("?")[0]!
  const type = INTUNE_TYPES.find(type => path === type.path || path.startsWith(type.path + "/"))
  if (type) return workloadsForFolder(type.folder)
  if (/^(deviceManagement|deviceAppManagement)\//.test(path)) return ["intune"] as const
  if (/^(groups|users|identity\/conditionalAccess)(\/|$)/.test(path)) return ["entra"] as const
  return WORKLOADS
}

export function visibleRestore(scopes: readonly Workload[]) {
  const allowed = executionMetadata.getStore()?.restoreWorkloads
  return !allowed || scopes.every(scope => allowed.includes(scope))
}

export function visibleApproval(record: { folder: string }) {
  return visibleRestore(workloadsForFolder(record.folder))
}

type Input = Record<string, unknown>
export function storedWorkloads(tenant: string, path: string, body: Input, allowed: readonly Workload[]) {
  if (path === "/api/restore-directory" && body.action !== "preview") {
    if (typeof body.runId !== "string") throw new Error()
    const source = directoryRestorePath(tenant, body.runId)
    if (body.path && body.path !== source) throw new Error()
    return workloadsForFolder(source.split("/")[1] ?? "")
  }
  if (path === "/api/restore-safety" && body.action === "reconcile" ||
      path === "/api/restore-configuration" && body.action === "restore") {
    if (typeof body.runId !== "string") throw new Error()
    const run = guardedRestoreJournal().load(tenant, body.runId)
    if (!run?.entries.length || path === "/api/restore-configuration" && run.source?.path !== body.path) throw new Error()
    return [...new Set(run.entries.flatMap(entry => workloadsForFolder(entry.step.folder)))]
  }
  if (path === "/api/restore-journal") {
    if (body.action === "list") return allowed
    const record = writeRecords().find(row => row.tenant.toLowerCase() === tenant && row.key === body.key)
    if (!record) throw new Error()
    return journalWorkloads(record)
  }
  if (path === "/api/restore-backup" && body.approvalAction || path === "/api/mcp/action-tools" && body.mcpOp === "approval_status") {
    if (body.approvalAction === "detect" && path === "/api/restore-backup") return ["intune"] as const
    if (body.approvalAction === "list" && path === "/api/restore-backup") return allowed
    const ids = path === "/api/restore-backup" ? [body.approvalId] : body.approvalIds
    if (!Array.isArray(ids) || !ids.length) throw new Error()
    const records = restoreApprovals(tenant)
    return [...new Set(ids.flatMap(id => {
      const record = records.find(row => row.id === id)
      if (!record) throw new Error()
      return workloadsForFolder(record.folder)
    }))]
  }
}
