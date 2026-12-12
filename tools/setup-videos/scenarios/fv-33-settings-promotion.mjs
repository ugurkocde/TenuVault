import { desktopTenantMask, graphRead, liveStep, stopOnUncertainRecovery, twoLabTenants } from "./live-plan-batch-3-4.mjs"

/** @import { LivePlanScenario } from "./live-plan-batch-3-4.mjs" */

/** @type {LivePlanScenario} */
export const scenario = {
  id: "FV-33",
  slug: "fv-33-settings-promotion",
  title: "Promote Settings Catalog policies",
  mode: "live",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/promotion/PromotionTab.tsx",
    "src/renderer/features/promotion/PromotionPlanner.tsx",
    "src/renderer/features/promotion/MappingEditor.tsx",
    "src/renderer/features/shared/ChangeSetFlow.tsx",
  ],
  liveTenants: twoLabTenants,
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/deviceManagement/configurationPolicies"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/settings"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/assignments"),
      graphRead("/deviceManagement/assignmentFilters"),
      graphRead("/groups"),
    ],
    proposedWrites: [
      "Promote one Settings Catalog policy from the dev lab source to a distinct disposable demo lab target. Production targets are forbidden.",
      "Check both tenant IDs against the configured comma-separated allowlist. The configured deny-list takes precedence.",
      "Use TVDEMO-FV33-<runId> for the run-owned policies and change set. Back up the target, check for drift, then apply the approved settings to the owned target policy with assignment writes disabled.",
    ],
    rollbackPlan: [
      "Restore the pre-apply settings only to the exact run-owned target policy ID journaled with its backup before apply.",
      stopOnUncertainRecovery,
    ],
    cleanupPlan: [
      "Remove only journaled run-owned lab policies and backup artifacts by exact tenant and policy IDs or backup paths after ownership read-back.",
      stopOnUncertainRecovery,
    ],
    verificationPlan: [
      "Read back the target policy by exact ID, compare settings with the approved change set, and verify its assignments.",
      "Confirm the pre-apply backup and rollback linkage and read back both source and target by exact ID after rollback and cleanup.",
    ],
  },
  intro: {
    eyebrow: "Settings promotion", title: "Promote settings across lab tenants",
    subtitleLines: ["Review mappings and drift before approving changes to the demo destination."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "Settings promotion", title: "Review the applied change set",
    subtitleLines: ["Check the destination read-back and the backup recorded before apply."],
    durationSeconds: 4,
  },
  mandatoryMasks: [desktopTenantMask],
  steps: [
    {
      ...liveStep("select-labs", "Choose a dev source and disposable demo destination.",
        "Check both distinct tenant IDs against the allowlist and deny-list off screen. Select the run-owned Settings Catalog policy.",
        { role: { role: "button", name: "Plan promotion" }, timeoutMs: 15000 },
        'button:has-text("Plan promotion")'),
      masks: [{
        id: "promotion-target", selector: 'section[aria-label="Plan a promotion"] h3',
        required: true, padding: 4, reason: "Cover the destination tenant in the planner heading.",
      }],
    },
    liveStep("review-change-set", "Review mappings and drift before approval.",
      "Check source and destination mappings, keep assignments off, and stop if drift invalidates the plan. Keep tenant and dependency identifiers out of the frame.",
      { role: { role: "button", name: "Approve this content and target state" }, timeoutMs: 30000 },
      'section[aria-label="Review"]'),
    liveStep("verify-promotion", "Apply the approved change set and verify the result.",
      "Check pre-change evidence before applying, then read the destination policy by exact ID and compare it with the approved change set.",
      { selector: 'section[aria-label="History"]', timeoutMs: 60000 }, 'section[aria-label="History"]'),
  ],
  posterStep: "review-change-set",
}
