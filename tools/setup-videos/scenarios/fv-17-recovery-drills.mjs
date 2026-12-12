import { backupTenantMask, flagshipCut, graphRead, labTenant, liveStep, stopOnUncertainRecovery } from "./live-plan-batch-3-4.mjs"

/** @import { LivePlanScenario } from "./live-plan-batch-3-4.mjs" */

/** @type {LivePlanScenario} */
export const scenario = {
  id: "FV-17",
  slug: "fv-17-recovery-drills",
  title: "Run a timed recovery drill",
  mode: "live",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/portal/components/backup/recovery-drill.tsx",
    "src/shared/intune/drill.ts",
  ],
  liveTenants: labTenant,
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/deviceManagement/configurationPolicies/{policyId}"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/settings"),
      graphRead("/deviceManagement/configurationPolicies/{policyId}/assignments"),
    ],
    proposedWrites: [
      "Restore one run-owned Settings Catalog policy as an unassigned copy within the lab. Its backed-up name starts with TVDEMO-FV17-<runId> and the drill adds its standard [Drill] marker.",
      "Record measured restore and read-back results in a drill log and save its PDF to the isolated local destination.",
    ],
    rollbackPlan: [
      "Undo the drill's cloud write by removing only the owned copy at its exact journaled policy ID after ownership read-back.",
      stopOnUncertainRecovery,
    ],
    cleanupPlan: [
      "Use the drill cleanup for the run-owned copy only after verifying its exact journaled policy ID, lack of assignments, and drill marker.",
      stopOnUncertainRecovery,
    ],
    verificationPlan: [
      "Read the copy by exact ID and compare settings with the backup. Confirm zero assignments and verify that the copy is absent by ID after cleanup.",
      "Read the PDF at its journaled path and compare timing, settings comparison and cleanup state with drill history.",
    ],
  },
  intro: {
    eyebrow: "Recovery drills", title: "Measure a policy restore",
    subtitleLines: ["Restore an unassigned copy and compare it with the backup."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "Recovery drills", title: "Save the recovery evidence",
    subtitleLines: ["Keep the timing, comparison, and cleanup outcome in the drill log."],
    durationSeconds: 4,
  },
  mandatoryMasks: [backupTenantMask],
  steps: [
    liveStep("select-drill-item", "Choose a backed-up policy for the drill.",
      "Select a lab backup and one run-owned policy. Keep backup and tenant details outside the focal frame.",
      { role: { role: "button", name: "Start timed drill" }, timeoutMs: 15000 },
      'button:has-text("Start timed drill")'),
    liveStep("run-drill", "Time the restore of an unassigned copy.",
      "After approval, start the drill and show the measured restore time. Keep elapsed time visible across any labeled edit.",
      { selector: '[role="timer"][aria-label="Elapsed time"]', timeoutMs: 30000 },
      '[role="timer"][aria-label="Elapsed time"]'),
    {
      ...liveStep("compare-copy", "Compare the restored settings with the backup.",
        "Read back the copy by exact ID and show the settings comparison with the destination label out of frame.",
        { text: "match the backup", timeoutMs: 60000 }, 'section[aria-label="Recovery drill"]'),
      masks: [{
        id: "drill-copy-id",
        selector: 'section[aria-label="Recovery drill"] tbody tr > td:nth-child(2)',
        required: true,
        padding: 4,
        reason: "Cover the restored policy ID in the comparison table.",
      }, {
        id: "drill-scope",
        selector: 'section[aria-label="Recovery drill"] p:has(> span:text-is("Scope"))',
        required: true,
        padding: 4,
        reason: "Cover the destination tenant in the drill scope.",
      }],
    },
    liveStep("clean-drill", "Remove the drill copy and save the PDF log.",
      "Confirm cleanup of the exact owned copy, then save the PDF. Show only the masked timing and result summary from the evidence.",
      { role: { role: "button", name: "No drill copies left" }, timeoutMs: 30000 },
      'button:has-text("Save PDF log")'),
  ],
  posterStep: "compare-copy",
  verticalCut: flagshipCut(["run-drill", "compare-copy", "clean-drill"]),
}
