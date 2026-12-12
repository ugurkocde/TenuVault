import { backupTenantMask, graphRead, labTenant, liveStep, stopOnUncertainRecovery } from "./live-plan-batch-3-4.mjs"

/** @import { LivePlanScenario } from "./live-plan-batch-3-4.mjs" */

/** @type {LivePlanScenario} */
export const scenario = {
  id: "FV-25",
  slug: "fv-25-multi-admin-approval",
  title: "Complete a restore with Multi-Admin Approval",
  mode: "live",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [120, 180],
  sourceAnchors: [
    "src/portal/components/backup/restore-approvals.tsx",
    "src/renderer/components/oib/approvals.tsx",
  ],
  liveTenants: { ...labTenant, approverCount: 2 },
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/deviceManagement/operationApprovalPolicies"),
      graphRead("/deviceManagement/operationApprovalRequests/{requestId}"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/assignments"),
    ],
    proposedWrites: [
      "Use a run-owned Settings Catalog policy named with TVDEMO-FV25-<runId> and a preconfigured lab approval policy.",
      "Submit an Intune operation approval request for one unassigned restore copy. Have the second eligible admin approve that request, then have the requester complete the restore.",
    ],
    rollbackPlan: [
      "Withdraw a still-pending approval request only by the exact journaled request ID after confirming its state and ownership.",
      "If a copy was created, reverse the restore only for the exact owned policy ID from the same journal, using any approval required for removal.",
      stopOnUncertainRecovery,
    ],
    cleanupPlan: [
      "Remove only the run-owned unassigned policy at its exact journaled policy ID after ownership read-back.",
      "Verify the journaled request has reached its terminal state and preserve the approval audit record and lab approval policy.",
      stopOnUncertainRecovery,
    ],
    verificationPlan: [
      "Read the exact operation approval request ID to confirm approval by a second eligible admin, then confirm completion at the same ID.",
      "Read the restored policy and its assignments by exact ID and verify cleanup at the same ID.",
    ],
  },
  intro: {
    eyebrow: "Multi-Admin Approval", title: "Request approval for a restore",
    subtitleLines: ["Submit a justification, have a second admin approve it, and complete the restore."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "Multi-Admin Approval", title: "Verify the completed restore",
    subtitleLines: ["Check the approval status and confirm the new policy in Intune."],
    durationSeconds: 4,
  },
  steps: [
    {
      ...liveStep("submit-request", "Submit the restore request with a justification.",
        "After pre-write approval, submit the run-owned policy copy in the lab. Frame the justification, with requester and tenant details covered.",
        { selector: '#restore-approval-list textarea[name="justification"]', timeoutMs: 30000 },
        '#restore-approval-list label:has(textarea[name="justification"])'),
      masks: [backupTenantMask],
    },
    liveStep("approve-request", "Have the second admin approve the request in Intune.",
      "Resume after the second admin signs in off screen. Zoom to the approval control, with directory, requester, approver and request identifiers outside the frame.",
      { role: { role: "button", name: "Approve" }, timeoutMs: 60000 }, 'button:has-text("Approve")'),
    {
      ...liveStep("complete-restore", "Refresh approval status and complete the restore.",
        "The original requester refreshes the approved request, completes the restore, and checks the new unassigned policy by exact ID.",
        { role: { role: "button", name: "Complete" }, timeoutMs: 60000 },
        '#restore-approval-list button:has-text("Complete")'),
      masks: [{
        id: "approval-requester",
        selector: '#restore-approval-list li p:has-text("Requester:")',
        required: true,
        padding: 4,
        reason: "Cover the requester identity on the approval record.",
      }, backupTenantMask],
    },
  ],
  posterStep: "complete-restore",
}
