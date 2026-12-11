import { backupTenantMask, graphRead, liveStep, stopOnUncertainRecovery, twoLabTenants } from "./live-plan-batch-3-4.mjs"

/** @import { LivePlanScenario } from "./live-plan-batch-3-4.mjs" */

/** @type {LivePlanScenario} */
export const scenario = {
  id: "FV-41",
  slug: "fv-41-cross-tenant-policy-restore",
  title: "Restore a policy backup into another tenant",
  mode: "live",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [120, 180],
  sourceAnchors: [
    "src/portal/components/backup/restore-wizard.tsx",
    "docs-site/src/content/docs/restore/cross-tenant.md",
  ],
  liveTenants: twoLabTenants,
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/deviceManagement/configurationPolicies/{policyId}"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/settings"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/assignments"),
      graphRead("/deviceManagement/reusablePolicySettings"),
    ],
    proposedWrites: [
      "Create one unassigned Settings Catalog policy from the source lab backup in the distinct disposable destination lab.",
      "Use the TVDEMO-FV41-<runId> prefix for the backed-up policy and its copy. Use only independently verified existing destination dependencies.",
    ],
    rollbackPlan: [
      "Reverse the restore only by removing the unassigned copy at the exact owned policy ID journaled in the destination lab.",
      stopOnUncertainRecovery,
    ],
    cleanupPlan: [
      "Remove only the run-owned policy copy by exact journaled ID after ownership and assignment read-back.",
      stopOnUncertainRecovery,
    ],
    verificationPlan: [
      "Read the restored policy, settings and assignments in the destination by exact ID. Verify references point to the reviewed destination dependencies.",
      "Confirm the copy has zero assignments and verify absence by the same exact ID after cleanup.",
    ],
  },
  intro: {
    eyebrow: "Cross-tenant restore", title: "Restore into a second tenant",
    subtitleLines: ["Review the destination and mapped dependencies before creating an unassigned copy."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "Cross-tenant restore", title: "Check the destination copy",
    subtitleLines: ["Verify the restored settings and confirm that the policy is unassigned."],
    durationSeconds: 4,
  },
  mandatoryMasks: [backupTenantMask],
  steps: [
    liveStep("choose-source-backup", "Choose the policy backup in the source lab.",
      "Choose one supported run-owned Settings Catalog policy and keep storage identifiers outside the capture.",
      { role: { role: "heading", name: "Choose what to restore" }, timeoutMs: 15000 },
      'h2:has-text("Choose what to restore")'),
    {
      ...liveStep("choose-destination", "Select the separate destination lab and copy mode.",
        "Check both observed tenants against the lab gates, select the disposable destination and leave assignments off.",
        { role: { role: "heading", name: "Where" }, timeoutMs: 15000 }, 'h3:has-text("Where")'),
      masks: [{
        id: "restore-destinations", selector: '[role="group"][aria-label="Tenants to copy to"]',
        required: true, padding: 4, reason: "Cover the destination tenant names in the picker.",
      }],
    },
    liveStep("review-dependencies", "Review mapped dependencies before approving the restore.",
      "Verify the mapped dependency IDs off screen. Frame the copy mode and review summary with the destination identity out of frame.",
      { role: { role: "heading", name: "Review" }, timeoutMs: 30000 }, 'h2:has-text("Review")'),
    liveStep("verify-destination", "Confirm the unassigned copy in the destination.",
      "After the authorized restore, read the policy and assignments independently by exact ID. Keep destination and object identifiers covered.",
      { role: { role: "heading", name: "Restore finished" }, timeoutMs: 60000 },
      'h2:has-text("Restore finished")'),
  ],
  posterStep: "review-dependencies",
}
