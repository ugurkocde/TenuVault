import { desktopTenantMask, graphRead, liveStep, stopOnUncertainRecovery, twoLabTenants } from "./live-plan-batch-3-4.mjs"

/** @import { LivePlanScenario } from "./live-plan-batch-3-4.mjs" */

/** @type {LivePlanScenario} */
export const scenario = {
  id: "FV-42",
  slug: "fv-42-restore-win32-app",
  title: "Restore a captured Win32 app",
  mode: "live",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [120, 180],
  sourceAnchors: [
    "src/renderer/features/app-backup/RestoreAppDialog.tsx",
    "docs-site/src/content/docs/apps/app-backup.md",
  ],
  liveTenants: twoLabTenants,
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/deviceAppManagement/mobileApps/{appId}"),
      graphRead("/deviceAppManagement/mobileApps/{appId}/assignments"),
      graphRead("/deviceAppManagement/mobileApps/{appId}/microsoft.graph.win32LobApp/contentVersions/{versionId}/files/{fileId}"),
    ],
    proposedWrites: [
      "Create one unassigned Intune Win32 app named with TVDEMO-FV42-<runId> in the disposable destination lab, distinct from the source tenant.",
      "Create its content version and file, upload the stored installer to the run's staged blob, commit it, and publish the app.",
    ],
    rollbackPlan: [
      "Stop the run's upload and reconcile the exact journaled draft app, content version and file IDs before retry or rollback.",
      "Reverse the write only for an exact owned destination app ID after ownership read-back.",
      stopOnUncertainRecovery,
    ],
    cleanupPlan: [
      "Delete only the run-owned draft or published app by exact journaled ID after ownership read-back, including its owned content through the app resource.",
      stopOnUncertainRecovery,
    ],
    verificationPlan: [
      "Read the destination app, committed content file and assignments by exact ID. Confirm the installer published and the app has zero assignments.",
      "Confirm removal by the same exact app ID and reconcile any interrupted upload against its journaled content IDs.",
    ],
  },
  intro: {
    eyebrow: "App Backup", title: "Restore a Win32 app and installer",
    subtitleLines: ["Review the captured version and publish an unassigned copy in the demo destination."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "App Backup", title: "Review the restored app",
    subtitleLines: ["Confirm the installer published before adding assignments."],
    durationSeconds: 4,
  },
  mandatoryMasks: [desktopTenantMask],
  steps: [
    liveStep("review-version", "Review the captured app version and its settings.",
      "Open Restore to tenant from the saved Win32 version. Keep command details collapsed and confirm the stored installer and settings are eligible.",
      { selector: 'section[aria-label="App settings"]', timeoutMs: 15000 },
      'section[aria-label="App settings"]'),
    {
      ...liveStep("confirm-target", "Confirm the lab destination and the new unassigned app.",
        "Pause capture for owner sign-in. After verifying both lab tenants and obtaining approval, enter the run-owned name and review the confirmation.",
        { role: { role: "button", name: "Restore unassigned app" }, timeoutMs: 30000 },
        '[role="dialog"]'),
      masks: [{
        id: "app-restore-destination",
        selector: '#restore-target, [role="dialog"] label:has-text("Create this app in") strong',
        required: true, allowMultiple: true, padding: 4,
        reason: "Cover the destination tenant name in the picker and confirmation.",
      }],
    },
    liveStep("watch-upload", "Follow installer upload and verification.",
      "Show the genuine upload status with account controls out of frame. If interrupted, reconcile the owned draft ID before resuming the same operation.",
      { selector: '[role="status"]:has(button:has-text("Stop restore"))', timeoutMs: 60000 },
      '[role="status"]:has(button:has-text("Stop restore"))'),
    {
      ...liveStep("verify-app", "Verify the installer published without assignments.",
        "Read back the exact app, content and assignments. Keep the destination label and admin center identity out of the result shot.",
        { role: { role: "button", name: "Open restored app" }, timeoutMs: 120000 },
        '[role="dialog"] [role="status"]'),
      masks: [{
        id: "restored-app-destination", selector: '[role="dialog"] [role="status"] div > p:first-child',
        required: true, padding: 4, reason: "Cover the result line that names the destination tenant.",
      }],
    },
  ],
  posterStep: "review-version",
}
