import { desktopTenantMask, flagshipCut, graphRead, liveStep, stopOnUncertainRecovery, twoLabTenants } from "./live-plan-batch-3-4.mjs"

/** @import { LivePlanScenario } from "./live-plan-batch-3-4.mjs" */

/** @type {LivePlanScenario} */
export const scenario = {
  id: "FV-16",
  slug: "fv-16-copy-to-tenants",
  title: "Copy Intune policies to another tenant",
  mode: "live",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SyncPage.tsx",
    "src/renderer/features/sync/SyncSteps.tsx",
    "src/renderer/features/sync/SyncResult.tsx",
  ],
  liveTenants: twoLabTenants,
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/deviceManagement/configurationPolicies"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/settings"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/assignments"),
    ],
    proposedWrites: [
      "Use only run-owned Settings Catalog policies named with TVDEMO-FV16-<runId> in the source and destination labs.",
      "Back up the matching destination policy, then apply the reviewed one-way settings copy to its exact ID with assignment changes disabled.",
    ],
    rollbackPlan: [
      "Restore the pre-copy Settings Catalog policy settings only on the exact owned destination ID journaled with its backup before apply.",
      stopOnUncertainRecovery,
    ],
    cleanupPlan: [
      "Remove only run-owned Settings Catalog policies and backup artifacts by journaled exact tenant and policy IDs or backup paths after ownership read-back.",
      stopOnUncertainRecovery,
    ],
    verificationPlan: [
      "Read source and destination policies, settings and assignments by exact ID and compare them with the planned diff.",
      "Verify the result links to the pre-copy backup and confirm rollback and cleanup by exact destination policy ID.",
    ],
  },
  intro: {
    eyebrow: "Copy to tenants", title: "Copy policy settings one way",
    subtitleLines: ["Compare live differences and back up the destination before applying."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "Copy to tenants", title: "Review the rollback backup",
    subtitleLines: ["Use the backup linked from the destination result to recover the prior settings."],
    durationSeconds: 4,
  },
  mandatoryMasks: [desktopTenantMask],
  steps: [
    liveStep("choose-policy", "Choose a Settings Catalog policy from the source tenant.",
      "Open Copy to tenants and select the run-owned policy prepared for the walkthrough.",
      { selector: 'section[aria-label="Choose settings"]', timeoutMs: 15000 },
      'section[aria-label="Choose settings"]'),
    {
      ...liveStep("compare-target", "Review the changes for the destination.",
        "Select the separate approved lab and inspect the live diff. Check the pre-copy backup and review the exact write before approval.",
        { role: { role: "button", name: "Approve and copy to 1 tenant" }, timeoutMs: 30000 },
        'section[aria-label="Review"]'),
      masks: [{
        id: "copy-target-heading", selector: 'section[aria-label="Review"] .sync-node > header > span:nth-child(2)',
        required: true, allowMultiple: true, padding: 4,
        reason: "Cover the destination identity in the diff controls.",
      }],
    },
    liveStep("apply-copy", "Check the copy result and its rollback backup.",
      "Apply the approved copy, read the destination policy back by exact ID, and show its backup link with destination details out of frame.",
      { selector: '[aria-label="Summary"]', timeoutMs: 60000 }, '[aria-label="Summary"]'),
  ],
  posterStep: "compare-target",
  verticalCut: flagshipCut(["compare-target", "apply-copy"]),
}
