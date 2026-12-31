import { visibleApproval } from "../managed-backup/restore-access"
import { verifySnapshot } from "../../portal/lib/policies/backup-manifest"
import { resolveReplacement, requesterContext, Restorer } from "../../portal/lib/policies/graph-restore"
import { identityRestoreBlocker } from "../../portal/lib/policies/identity-order"
import { sameSnapshot } from "../../shared/intune/compare"
import { liveStateHash, MCP_LIVE_ABSENT } from "../../shared/intune/live-state-hash"
import { assignmentsUnread } from "../../shared/intune/read"
import { itemName, typeForFolder, type Item } from "../../shared/intune/registry"
import { backupOnlyRestoreMessage } from "../../shared/intune/restore-availability"
import { restoreCapabilities } from "../../shared/intune/restore-plan"
import { moduleForFolder, restorePermissionBlocker } from "../../shared/services/modules"
import { restoreApprovals } from "../storage/restore-approvals"
import { executionMetadata } from "../api/execution-metadata"
import type { RouteModule } from "../api/host"
import { bindRestoreConnection, previewIdentityRestore } from "../restore/dispatch"
import { isEntraConfiguration } from "../restore/entra-configuration"
import { plainText } from "./activity"
import { liveFields } from "./backup-diff"
import { delegatedToken, McpBackupReader, type ReadContext } from "./backup-reader"
import { readGraph } from "./live-comparison"
import { redactMcpPayload, REDACTED } from "./redactor"
import { assignmentBlocker, mcpGraphGrant, mcpMissingScopesForFolders } from "./restore-guards"
import { McpRequestError } from "./route-adapter"

interface McpActionToolsBody extends ReadContext {
  mcpOp: "preview"
  backupId: string
  items: Array<{ folder: string; itemId: string }>
  mode: "copy" | "replace"
  includeAssignments: boolean
  target?: { tenantId: string; appId: string }
}

const unreadable = "Live state could not be read; preview again"
const directoryReview = "Use the dedicated directory review in TenuVault for this item."

function reviewLines(current: Item, desired: Item): string[] {
  // Redact the source structures before turning values into display text.
  const { fields, fieldsTruncated } = liveFields(current, desired, 8192)
  const lines = fields.slice(0, 18).map(change =>
    `${change.field}: ${JSON.stringify(change.oldValue) ?? "—"} → ${JSON.stringify(change.newValue) ?? "—"}`)
  if (fieldsTruncated || fields.length > 18) lines.push("Only part of this comparison is shown. Review the full policy in TenuVault.")
  return lines
}

async function previewRestore(ctx: ReadContext, body: McpActionToolsBody) {
  const storageToken = await delegatedToken(ctx, "storage.azure.com")
  const backup = await McpBackupReader.open(ctx, storageToken, body.backupId)
  const target = { ...ctx, ...body.target }
  const crossTenant = target.tenantId !== ctx.tenantId
  if (crossTenant) executionMetadata.getStore()?.bindParticipants?.([target.tenantId])
  const token = await delegatedToken(target, "graph.microsoft.com").catch(() => "")
  const grant = token ? mcpGraphGrant(token) : undefined
  const graph = grant?.kind === "delegated" ? bindRestoreConnection(readGraph(token, target), target.tenantId) : undefined
  const missingScopes = graph ? mcpMissingScopesForFolders(body.items.map(item => item.folder), grant) : []
  const ordering = await identityRestoreBlocker(target.tenantId)
  const items = []
  for (const ref of body.items) {
    ctx.signal.throwIfAborted()
    const found = await backup.find(ref)
    if (!found) throw new McpRequestError(404, "One of the selected items is absent from the backup inventory.")
    const type = typeForFolder(found.folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : found.folder)
    const snapshot = await backup.snapshot(found)
    const identity = type?.restoreSafety === "identity"
    const replace = body.mode === "replace"
    let blocker = ordering ?? backupOnlyRestoreMessage(found.folder)
    let liveHash: string | null = null
    let predicted = replace ? "recreate" : "create_copy"
    let diffSummary: string[] = []
    let guardedRunId: string | undefined
    let reviewFingerprint: string | undefined
    if (!type || type.volume === "large" || (identity && !isEntraConfiguration(type.folder))) {
      blocker ??= directoryReview
    } else if (moduleForFolder(type.folder)?.part.restore.delegated === "unsupported") {
      blocker ??= "This item cannot be restored with a delegated sign-in."
    } else {
      try { verifySnapshot(snapshot, { id: found.itemId, hash: found.fingerprint }) }
      catch { blocker = "This item does not match the backup fingerprint. Verify the backup in TenuVault." }
      if (!graph) blocker ??= unreadable
      if (identity) {
        if (crossTenant || body.items.length !== 1 || body.includeAssignments) {
          blocker ??= "Review one Entra configuration at a time in its original tenant, without assignments."
        }
        if (missingScopes.length) blocker ??= restorePermissionBlocker(found.folder, grant, target.appId) ?? "Grant restore access in TenuVault, then preview this configuration again."
        if (!blocker && graph) {
          try {
            const review = await previewIdentityRestore(graph,
              { path: found.path, snapshot, origin: "restore" }, replace ? "update" : "create")
            const safe = redactMcpPayload(review.changes) as typeof review.changes
            diffSummary = safe.map(change =>
              `${change.property}: ${JSON.stringify(change.before) ?? "—"} → ${JSON.stringify(change.after) ?? "—"}`)
            diffSummary.unshift(...(review.warnings ?? []))
            // A configuration confirmation must cover the exact difference in the desktop dialog.
            if (diffSummary.length > 20 || diffSummary.some(line => plainText(line, 300) !== line || line.includes(REDACTED))) {
              blocker = "Review the complete configuration difference in TenuVault."
              diffSummary = []
            } else {
              guardedRunId = review.runId
              reviewFingerprint = review.fingerprint
              predicted = replace ? "update_in_place" : "recreate"
            }
          } catch {
            blocker = "The Entra configuration review did not pass. Review this item in TenuVault."
          }
        }
      } else if (graph && !blocker) {
        const caps = restoreCapabilities(type, snapshot)
        blocker = replace ? caps.replaceBlocker : caps.blocker
        if (!blocker && replace) {
          try {
            const current = (await resolveReplacement(graph, type, snapshot))?.object
            if (current) {
              blocker = restoreCapabilities(type, snapshot, current).replaceBlocker
              liveHash = liveStateHash(current)
              const { assignments: _a, ...wanted } = typeof current.id === "string" ? { ...snapshot, id: current.id } : snapshot
              const { assignments: _b, ...now } = current
              const compareAssignments = body.includeAssignments && !assignmentsUnread(type, snapshot)
              const same = sameSnapshot(wanted, now) && (!compareAssignments || sameSnapshot(snapshot.assignments ?? [], current.assignments ?? []))
              predicted = same ? "skip_unchanged" : "update_in_place"
              if (!same) diffSummary = compareAssignments
                ? reviewLines({ ...now, assignments: current.assignments ?? [] }, { ...wanted, assignments: snapshot.assignments ?? [] })
                : reviewLines(now, wanted)
            } else {
              blocker = caps.blocker
              liveHash = MCP_LIVE_ABSENT
            }
          } catch { blocker = unreadable }
        }
        if (body.includeAssignments && !blocker) {
          if (assignmentsUnread(type, snapshot)) blocker = "This backup could not read assignments. Preview without assignments."
          else blocker = await assignmentBlocker(graph, [snapshot], grant)
          if (!blocker) diffSummary.unshift(`Restore ${Array.isArray(snapshot.assignments) ? snapshot.assignments.length : 0} saved assignments.`)
        }
        if (type.folder === "ConditionalAccessPolicies" && predicted !== "skip_unchanged") {
          diffSummary.unshift("New Conditional Access policies start in report-only mode.")
        }
      }
    }
    items.push({
      folder: found.folder, itemId: found.itemId, manifestPath: found.path, fingerprint: found.fingerprint,
      displayName: type ? itemName(type, snapshot).slice(0, 512) : found.displayName,
      predicted: blocker ? "blocked" : predicted, blocker, liveHash, diffSummary,
      guardedRunId, reviewFingerprint, identity,
    })
  }
  return { backupId: backup.backupId, ownerVerified: backup.owned, items, missingScopes, signInRequired: !graph }
}

const approvalStates = new Set([
  "justification-required", "needsApproval", "pending", "submitted", "approved", "rejected", "cancelled", "expired", "completed", "stale",
])

// Only refresh the approvals returned by this action. Never return the saved
// step payload, approver, justification, or unrelated tenant requests.
async function approvalStatus(ctx: ReadContext, ids: string[]) {
  const token = await delegatedToken(ctx, "graph.microsoft.com")
  const context = requesterContext(token, ctx.tenantId)
  if (!context || mcpGraphGrant(token)?.kind !== "delegated") throw new McpRequestError(401, "Sign in to this tenant in TenuVault.")
  const restorer = new Restorer(readGraph(token, ctx), { mode: "copy", assignments: false, approvalContext: context })
  const records = restoreApprovals(ctx.tenantId).filter(visibleApproval)
  const approvals = await Promise.all(ids.map(async approvalId => {
    const record = records.find(entry => entry.id === approvalId && entry.origin === "restore")
    if (record) {
      try {
        const latest = await restorer.refreshApproval(record)
        return {
          approvalId, status: approvalStates.has(latest.status) ? latest.status : "unknown",
          step: latest.stepNumber, totalSteps: latest.totalSteps, followUpRequired: !!latest.continuationPending || !!latest.continuationIncomplete ||
            (latest.completedOutside === true && latest.stepNumber < latest.totalSteps),
        }
      } catch { ctx.signal.throwIfAborted() }
    }
    return { approvalId, status: "unavailable" }
  }))
  return { approvals }
}

export const mcpActionToolsRoute: RouteModule = {
  POST: async request => {
    if (executionMetadata.getStore()?.trigger !== "mcp") return Response.json({ error: "Forbidden" }, { status: 403 })
    try {
      const body = await request.json() as McpActionToolsBody | (ReadContext & { mcpOp: "approval_status"; approvalIds: string[] })
      const { tenantId, appId, clientSecret, storageAccountName } = body
      const ctx: ReadContext = { tenantId, appId, clientSecret, storageAccountName, signal: request.signal }
      if (body.mcpOp === "approval_status") return Response.json(await approvalStatus(ctx, body.approvalIds))
      if (body.mcpOp !== "preview") return Response.json({ error: "Unknown MCP action operation." }, { status: 400 })
      return Response.json(redactMcpPayload(await previewRestore(ctx, body)))
    } catch (error) {
      if (error instanceof McpRequestError) return Response.json({ error: error.message }, { status: error.status })
      return Response.json({ error: "The restore preview could not be completed." }, { status: 500 })
    }
  },
}
