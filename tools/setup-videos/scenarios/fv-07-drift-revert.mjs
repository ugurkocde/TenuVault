import { flagshipCut, graphRead, liveStep } from "./live-plan-anchors.mjs"

/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-07",
  slug: "fv-07-drift-revert",
  title: "Detect and revert policy drift",
  mode: "live",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/portal/app/portal/drift/page.tsx",
    "src/portal/components/drift/revert-progress-modal.tsx",
    "src/portal/components/drift/backup-pair-picker.tsx",
    "docs-site/src/content/docs/drift.md",
  ],
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/deviceManagement/configurationPolicies/{policyId}"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/settings"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/assignments"),
    ],
    proposedWrites: [
      "Use a pre-staged, unassigned lab Settings Catalog policy with one known difference from its backup.",
      "Revert the selected setting to the prior version on that exact policy.",
    ],
    rollbackPlan: [
      "Record the current settings and assignments before the revert.",
      "If rollback is needed, restore the immediately pre-revert settings on the same ID.",
    ],
    cleanupPlan: [
      "The revert creates no resources. Leave the pre-staged policy and backup in place.",
      "Report unresolved changes if the exact policy or its original state cannot be read back.",
    ],
    verificationPlan: [
      "Verify a live-to-backup difference before revert and compare the reverted settings with the backup.",
      "Read the same policy ID and confirm its assignments remained unchanged.",
      "If rolled back, compare both settings and assignments with the captured pre-change state.",
    ],
  },
  intro: {
    eyebrow: "Drift Detection", title: "Revert a drifted policy",
    subtitleLines: ["Compare live settings with a backup and review one change."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "Drift Detection", title: "Check the policy after revert",
    subtitleLines: ["Run a fresh comparison to confirm the setting matches."], durationSeconds: 4,
  },
  steps: [
    liveStep("scan", "Compare the live tenant with a backup.",
      "Open Drift Detection and run the live comparison against the lab backup.",
      { role: { role: "heading", name: "Drift Detection" }, timeoutMs: 15000 }, "h1"),
    liveStep("inspect", "Review the setting that changed.",
      "Inspect the setting-level difference and open the revert confirmation for the selected policy.",
      { role: { role: "button", name: "Revert policy" }, timeoutMs: 15000 }, '[role="dialog"]'),
    liveStep("verify-revert", "Confirm the setting was reverted.",
      "After the authorized revert, confirm the live result and read back the same policy by ID.",
      { text: "Policy Reverted Successfully!", timeoutMs: 60000 }, '[role="dialog"]'),
  ],
  posterStep: "verify-revert",
  verticalCut: flagshipCut(["inspect", "verify-revert"]),
}
