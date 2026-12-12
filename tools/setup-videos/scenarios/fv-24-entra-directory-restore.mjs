import { backupTenantMask, graphRead, labTenant, liveStep, stopOnUncertainRecovery } from "./live-plan-batch-3-4.mjs"

/** @import { LivePlanScenario } from "./live-plan-batch-3-4.mjs" */

/** @type {LivePlanScenario} */
export const scenario = {
  id: "FV-24",
  slug: "fv-24-entra-directory-restore",
  title: "Restore Entra directory objects and configuration",
  mode: "live",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [120, 180],
  sourceAnchors: [
    "src/portal/components/backup/directory-restore.tsx",
    "src/portal/components/backup/configuration-restore.tsx",
    "src/renderer/components/IdentityRestoreSafety.tsx",
    "src/renderer/pages/SettingsPage.tsx",
  ],
  liveTenants: labTenant,
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/directory/deletedItems/microsoft.graph.group"),
      graphRead("/directory/deletedItems/{groupId}"),
      graphRead("/groups/{groupId}"),
      graphRead("/groups/{groupId}/members"),
      graphRead("/identity/conditionalAccess/policies"),
    ],
    proposedWrites: [
      "Use only lab objects named with TVDEMO-FV24-<runId>. Recreate one eligible cloud security group verified missing from the directory and recycle bin. Leave membership and ownership changes outside this run.",
      "Separately restore the reviewed configuration of a run-owned disabled Conditional Access policy, with its disabled state and recovery-account exclusions preserved.",
    ],
    rollbackPlan: [
      "Restore the pre-write configuration only to the exact owned policy ID journaled before the run. Stop if the policy or its exclusions cannot be verified.",
      "Remove the recreated group only at the exact run-owned ID in the journal and only after checking ownership, live membership and Conditional Access references.",
      stopOnUncertainRecovery,
    ],
    cleanupPlan: [
      "Remove only disposable, journaled lab resources by exact owned policy or group ID after confirming identity, relationships and rollback state.",
      "Keep protected recovery accounts outside all writes and leave soft-deleted items in the recycle bin for reconciliation.",
      stopOnUncertainRecovery,
    ],
    verificationPlan: [
      "Read the recovered group and its relationships by exact ID and reconcile the saved restore page with those results.",
      "Read the disabled policy by exact ID, compare the reviewed configuration and confirm recovery-account exclusions. Verify rollback and cleanup at the same exact IDs.",
    ],
  },
  intro: {
    eyebrow: "Entra recovery", title: "Review and restore approved changes",
    subtitleLines: ["Review directory objects, protected accounts, and configuration before restoring."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "Entra recovery", title: "Reconcile the saved restore plan",
    subtitleLines: ["Compare live results with the approved changes and review any blocked rows."],
    durationSeconds: 4,
  },
  mandatoryMasks: [backupTenantMask],
  steps: [
    liveStep("preview-directory", "Preview supported directory objects and relationships.",
      "Check Restore Writes and confirm protected recovery accounts off screen. Choose an eligible backed-up cloud security group and stop on incomplete reads or unresolved identity restores.",
      { role: { role: "button", name: "Preview directory changes" }, timeoutMs: 15000 },
      'button:has-text("Preview directory changes")'),
    liveStep("restore-group", "Recreate the reviewed cloud security group.",
      "Inspect the approved group and any Conditional Access references with identifiers off screen. Execute only the confirmed supported restore.",
      { role: { role: "button", name: "Execute approved changes or resume page" }, timeoutMs: 30000 },
      'button:has-text("Execute approved changes or resume page")'),
    liveStep("reconcile-page", "Confirm the saved directory restore results.",
      "Reconcile the saved page and independently read back the recreated group and its relationships. Collapse technical details and keep object IDs out of frame.",
      { selector: '[aria-label="Directory page results"]', timeoutMs: 60000 },
      '[aria-label="Directory page results"]'),
    liveStep("restore-configuration", "Review the separate policy configuration change.",
      "Review the exact configuration changes before approving a write to the disabled policy, then verify it by ID. Keep all identifiers and recovery-account details outside the capture.",
      { role: { role: "heading", name: "Review" }, timeoutMs: 30000 },
      'h2:has-text("Review")'),
  ],
  posterStep: "restore-configuration",
}
