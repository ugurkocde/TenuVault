import { desktopTenantMask, graphRead, labTenant, liveStep, stopOnUncertainRecovery } from "./live-plan-batch-3-4.mjs"

/** @import { LivePlanScenario } from "./live-plan-batch-3-4.mjs" */

/** @type {LivePlanScenario} */
export const scenario = {
  id: "FV-14",
  slug: "fv-14-azure-alerts-watcher",
  title: "Keep alerts running with Azure Automation",
  mode: "hybrid",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [120, 180],
  sourceAnchors: [
    "src/renderer/features/notifications/AlertsSetupWizard.tsx",
    "src/renderer/features/notifications/WatcherDeployProgress.tsx",
    "src/shared/notifications/setup.ts",
    "resources/New-TenuVaultNotificationWatcher.ps1",
    "resources/notifications/azuredeploy.json",
    "resources/runbooks/Invoke-TenuVaultNotificationCheck.ps1",
  ],
  liveTenants: labTenant,
  livePlan: {
    requiresSubscription: true,
    graphDependencies: [
      graphRead("/auditLogs/directoryAudits"),
      graphRead("/deviceManagement/auditEvents"),
      graphRead("/servicePrincipals/{principalId}/appRoleAssignments"),
    ],
    proposedWrites: [
      "Use the tvdemo-fv14-<runId> prefix for nameable Azure resources within Azure naming limits in the approved lab subscription.",
      "Deploy a dedicated resource group and Automation account with system-assigned identity, watcher runbook, schedules and job schedules.",
      "Grant the identity the reviewed Graph audit application roles and storage RBAC on the dedicated lab container.",
      "Link the watcher, write pause and resume control blobs in the run-owned container, and trigger a watcher check.",
    ],
    rollbackPlan: [
      "Journal the previous app watcher link and control state. Restore them only at the exact journaled lab tenant and storage resource IDs after confirming ownership.",
      "Disable run-owned job schedules and revoke only grants recorded by exact ID in this run's journal.",
      stopOnUncertainRecovery,
    ],
    cleanupPlan: [
      "Remove journaled run-owned grants, job schedules, Automation resources and watcher blobs by exact resource ID or blob path after ownership read-back.",
      "Remove the owned resource group by its exact ID only after listing all children and confirming each is journaled as owned.",
      stopOnUncertainRecovery,
    ],
    verificationPlan: [
      "Read the Automation job, linked schedules and control blobs by exact resource ID or blob path. Compare the job result with the app heartbeat.",
      "Verify pause and resume in successive watcher runs and confirm removal of run-owned resources by exact ID.",
    ],
  },
  intro: {
    eyebrow: "Azure alerts", title: "Watch for changes while offline",
    subtitleLines: ["Set up an Azure Automation watcher for Intune and Conditional Access changes."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "Azure alerts", title: "Check the watcher heartbeat",
    subtitleLines: ["Review the last check and confirm that alert delivery has resumed."],
    durationSeconds: 4,
  },
  mandatoryMasks: [desktopTenantMask],
  steps: [
    liveStep("watcher-setup", "Choose how alerts run while the computer is off.",
      "Open the Azure step in Set up alerts. Keep Azure Storage details off screen and pause capture for any owner sign-in.",
      { role: { role: "radiogroup", name: "While this computer is off" }, timeoutMs: 15000 },
      '[role="radiogroup"][aria-label="While this computer is off"]'),
    liveStep("deploy-watcher", "Deploy the watcher in the lab subscription.",
      "After the pre-write approval, show deployment progress with subscription and resource identifiers outside the frame. Label any shortened wait.",
      { selector: 'ol[aria-label="Azure watcher setup steps"]', timeoutMs: 60000 },
      'ol[aria-label="Azure watcher setup steps"]'),
    liveStep("verify-heartbeat", "Check that the cloud watcher ran.",
      "Compare the app status with the exact Automation job and storage heartbeat. Keep setup output and portal identity details out of the recording.",
      { selector: '#notifications-watcher-sync-heading', timeoutMs: 60000 },
      '[aria-labelledby="notifications-watcher-sync-heading"]'),
    liveStep("pause-resume", "Pause alerts and resume delivery.",
      "Show the paused state after a job sees the change, then resume and verify a later run picked it up.",
      { role: { role: "button", name: "Pause watcher" }, timeoutMs: 60000 },
      '[aria-labelledby="notifications-watcher-sync-heading"]'),
  ],
  posterStep: "verify-heartbeat",
}
