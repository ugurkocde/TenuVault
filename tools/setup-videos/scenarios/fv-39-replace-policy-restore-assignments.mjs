import { backupTenantMask, graphRead, liveStep } from "./live-plan-anchors.mjs"

/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-39",
  slug: "fv-39-replace-policy-restore-assignments",
  title: "Replace a policy and restore its assignments",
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
      graphRead("/groups/{groupId}"),
    ],
    proposedWrites: [
      "Replace settings on one existing disposable lab policy using a compatible backup.",
      "Restore assignments only after separate review, using an existing verified lab group with no production targets.",
    ],
    rollbackPlan: [
      "Journal the existing policy ID and its complete settings and assignments before applying either change.",
      "Restore both settings and assignments from that baseline on the same policy after capture.",
    ],
    cleanupPlan: [
      "The walkthrough creates no policies or groups. Abort the plan if the preview requires creation.",
      "Keep exact-ID rollback outstanding until settings and assignments both match the original state.",
    ],
    verificationPlan: [
      "Independently read the original policy ID after replacement and compare settings with the backup.",
      "Read the assignment collection and verify the reviewed lab target and absence of unexpected assignments.",
      "Compare complete settings and assignments with the pre-change baseline after rollback.",
    ],
  },
  intro: {
    eyebrow: "Policy restore", title: "Replace an existing policy",
    subtitleLines: ["Review settings and decide whether to restore assignments."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "Policy restore", title: "Verify settings and assignments",
    subtitleLines: ["Review both on the same policy after the restore."], durationSeconds: 4,
  },
  steps: [
    {
      ...liveStep("choose-mode", "Choose Replace in place for one policy.",
        "Select the compatible lab policy and choose the replace mode.",
        { text: "Replace in place", timeoutMs: 15000 }, 'button:has-text("Replace in place")'),
      masks: [backupTenantMask],
    },
    {
      ...liveStep("review-assignments", "Review the policy and assignment changes.",
        "Select Restore assignments separately and confirm the preview only targets the reviewed lab group.",
        { role: { role: "heading", name: "Review" }, timeoutMs: 15000 }, 'h2:has-text("Review")'),
      masks: [backupTenantMask],
    },
    liveStep("verify-policy", "Confirm settings and assignments on the original policy.",
      "After the authorized restore, read the policy and assignment collection by the original ID.",
      { role: { role: "button", name: "Done" }, timeoutMs: 60000 }, '[role="dialog"]'),
  ],
  posterStep: "review-assignments",
}
