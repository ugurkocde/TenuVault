import type { McpPendingActionView } from "../../shared/ipc"
import { plainText } from "./activity"
import { canExecuteMcpAction, type McpConfig } from "./config"
import type { McpPendingAction, PendingActionQueue } from "./pending-actions"
import type { VerifyMcpOwner } from "./owner-verification"
import { isGuid } from "../../shared/security"

/** Leave all client names, reasons, policy names and other untrusted text out of the system prompt. */
function operation(action: McpPendingAction) {
  const plan = action.mcpPlanData
  const tenant = plan?.mcpTargetTenant ?? action.mcpBackupTenant
  if (!tenant || !isGuid(tenant)) throw new Error("Invalid destination tenant.")
  const request = action.mcpActionRef.slice(0, 8)
  if (!plan) {
    const scope = action.mcpBackupRetryOf ? "retry failed items" : action.mcpBackupExcluded ? "custom scope" : "saved scope"
    return `request ${request}. Start a backup (${scope}) for tenant ${tenant}.`
  }
  const change = plan.mcpModeName === "replace" ? "Replace" : "Copy"
  const assignments = plan.mcpWithAssignments ? " with assignments" : ""
  return `request ${request}. ${change} ${plan.mcpItems.length} item(s)${assignments} in tenant ${tenant}.`
}

/** Only the fields shown to the administrator cross the desktop IPC boundary. */
export function mcpToView(action: McpPendingAction): McpPendingActionView {
  return {
    actionId: action.mcpActionRef,
    kind: action.mcpKind,
    planHash: action.mcpPlanHash,
    clientName: plainText(action.mcpClientLabel, 100),
    reason: action.mcpNoteText ? plainText(action.mcpNoteText, 240) : undefined,
    tenantId: action.mcpPlanData?.mcpSourceTenant ?? action.mcpSourceTenant,
    tenantName: plainText(action.mcpTenantLabel, 200),
    targetTenantId: action.mcpPlanData?.mcpTargetTenant,
    targetTenantName: action.mcpTargetLabel ? plainText(action.mcpTargetLabel, 200) : undefined,
    backupId: action.mcpPlanData?.mcpBackupRef,
    planNote: action.mcpPlanData?.mcpPlanNote,
    mode: action.mcpPlanData?.mcpModeName,
    includeAssignments: action.mcpPlanData?.mcpWithAssignments,
    items: (action.mcpPlanData?.mcpItems ?? []).map(item => ({
      folder: item.mcpFolderName, itemId: item.mcpItemRef,
      displayName: plainText(item.mcpDisplayName, 200), predicted: item.mcpPredicted,
      blocker: item.mcpBlocker ? plainText(item.mcpBlocker, 300) : undefined,
      diffSummary: item.mcpDiffSummary.map(line => plainText(line, 300)),
    })),
    excludedFolders: action.mcpBackupExcluded,
    retryOf: action.mcpBackupRetryOf,
    disclaimerRequired: action.mcpDisclaimerRequired,
    missingScopes: action.mcpMissingScopes,
    requiresUserAction: action.mcpRequiresUserAction,
    expiresAt: new Date(action.mcpExpiresAt).toISOString(),
    createdAt: new Date(action.mcpCreatedAt).toISOString(),
    status: action.mcpStatus,
  }
}

export function createMcpActionReview(
  queue: PendingActionQueue,
  config: () => McpConfig,
  missingScopes: (action: McpPendingAction) => Promise<string[]>,
  disclaimerRequired: (tenantId: string) => boolean,
  verifyOwner: VerifyMcpOwner,
) {
  const pending = () => queue.listPending().map(mcpToView)

  async function refresh(actionId: unknown) {
    if (typeof actionId !== "string") throw new Error("Invalid MCP action.")
    const action = queue.getAction(actionId)
    if (!action) throw new Error("This action was not found.")
    const scopes = await missingScopes(action)
    queue.refreshGates(actionId, {
      mcpDisclaimerRequired: !!action.mcpPlanData && disclaimerRequired(action.mcpPlanData.mcpTargetTenant),
      mcpMissingScopes: scopes,
    })
    return pending()
  }

  async function resolve(actionId: unknown, decision: unknown, planHash: unknown) {
    if (typeof actionId !== "string" || (decision !== "approve" && decision !== "deny")) throw new Error("Invalid MCP action decision.")
    const hash = typeof planHash === "string" ? planHash : undefined
    if (decision === "deny") {
      queue.deny(actionId, hash)
      return
    }
    function requireGuarded() {
      if (!canExecuteMcpAction(config())) {
        queue.cancelAllPending()
        throw new Error("Guarded actions are off. Enable them under Local MCP in TenuVault first.")
      }
    }
    requireGuarded()
    await refresh(actionId)
    requireGuarded()
    const action = queue.checkApproval(actionId, hash)
    await verifyOwner(operation(action))
    requireGuarded()
    queue.checkApproval(actionId, hash)
    await refresh(actionId)
    requireGuarded()
    await queue.approve(actionId, hash)
  }

  return { pending, refresh, resolve }
}
