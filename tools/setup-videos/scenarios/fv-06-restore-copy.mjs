import { backupTenantMask, flagshipCut, graphRead, liveStep } from "./live-plan-anchors.mjs"

/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-06",
  slug: "fv-06-restore-copy",
  title: "Restore an Intune policy as an unassigned copy",
  mode: "live",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/portal/components/backup/restore-wizard.tsx",
    "src/portal/components/backup/restore-progress-modal.tsx",
    "src/portal/lib/policies/graph-restore.ts",
    "docs-site/src/content/docs/restore/modes.md",
  ],
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/deviceManagement/configurationPolicies/{policyId}"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/settings"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/assignments"),
    ],
    proposedWrites: [
      "Restore a single backed-up Settings Catalog policy as a new copy within the approved lab tenant.",
      "Leave the copied policy unassigned and record its exact returned ID.",
    ],
    rollbackPlan: [
      "Save the original policy and assignment read-back before creating the copy.",
      "Use exact-ID cleanup to remove the unassigned copy. Verify the source policy still matches its baseline.",
    ],
    cleanupPlan: [
      "Only the new copy qualifies for deletion. Read its exact ID and confirm it belongs to this run.",
      "Halt for reconciliation if the create result did not return a confirmed ID.",
    ],
    verificationPlan: [
      "Read the new policy and settings by ID. Compare settings with the selected backup.",
      "Confirm the copy has no assignments and the source policy remains unchanged.",
      "Verify the journaled copy is absent after cleanup.",
    ],
  },
  intro: {
    eyebrow: "Policy restore", title: "Restore as a copy",
    subtitleLines: ["Use a backup to create a separate Intune policy."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "Policy restore", title: "Review the new copy",
    subtitleLines: ["Confirm the restored settings before assigning the policy."], durationSeconds: 4,
  },
  steps: [
    {
      ...liveStep("select-policy", "Select one policy from the backup.",
        "Open Restore and choose the supported Settings Catalog policy from the approved lab backup.",
        { role: { role: "button", name: "Review" }, timeoutMs: 15000 }, 'button:has-text("Review")'),
      masks: [backupTenantMask],
    },
    {
      ...liveStep("review-copy", "Review the plan for an unassigned copy.",
        "Select copy mode with assignments off and inspect the planned restore.",
        { role: { role: "heading", name: "Review" }, timeoutMs: 15000 }, 'h2:has-text("Review")'),
      masks: [backupTenantMask],
    },
    liveStep("confirm-copy", "Confirm the copy was restored.",
      "After the authorized restore, check the operation result and independently read back the new policy and assignments.",
      { role: { role: "button", name: "Done" }, timeoutMs: 60000 }, '[role="dialog"]'),
  ],
  posterStep: "review-copy",
  verticalCut: flagshipCut(["review-copy", "confirm-copy"]),
}
