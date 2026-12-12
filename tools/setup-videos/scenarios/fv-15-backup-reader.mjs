import { desktopTenantMask, graphRead, labTenant, liveStep, stopOnUncertainRecovery } from "./live-plan-batch-3-4.mjs"

/** @import { LivePlanScenario } from "./live-plan-batch-3-4.mjs" */

/** @type {LivePlanScenario} */
export const scenario = {
  id: "FV-15",
  slug: "fv-15-backup-reader",
  title: "Set up certificate-backed unattended backups",
  mode: "hybrid",
  liveRequired: true,
  liveRequiredWrite: true,
  theme: "app-charcoal-coral",
  targetSeconds: [120, 180],
  sourceAnchors: [
    "src/renderer/components/BackupReaderSettings.tsx",
    "src/renderer/lib/backup-reader-view.ts",
    "resources/New-TenuVaultBackupReader.ps1",
  ],
  liveTenants: labTenant,
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/applications/{applicationId}"),
      graphRead("/servicePrincipals/{principalId}"),
      graphRead("/servicePrincipals/{principalId}/appRoleAssignments"),
      graphRead("/deviceManagement/configurationPolicies"),
    ],
    proposedWrites: [
      "Generate a local certificate and register a single-tenant Entra application and service principal named with the TVDEMO-FV15-<runId> prefix.",
      "Add the certificate public key and grant only the reviewed read-only Graph application roles for selected backup services.",
      "Link the verified Backup Reader to the isolated local schedule and run a test backup.",
    ],
    rollbackPlan: [
      "Restore the prior Backup Reader link and schedule state only for the exact journaled lab tenant and local schedule IDs.",
      "Revoke only Graph app-role assignments this run journaled by exact ID for the owned service principal.",
      stopOnUncertainRecovery,
    ],
    cleanupPlan: [
      "Remove the journaled run-owned certificate credential, service principal, and app registration by exact ID after ownership read-back.",
      "Remove the run-owned local certificate and test backup only by their journaled exact key ID and path.",
      stopOnUncertainRecovery,
    ],
    verificationPlan: [
      "Read the application, service principal, certificate key credential and role assignments by exact ID. Confirm approved read roles and certificate-backed access.",
      "Check the completed backup in the exact journaled run destination without weakening Conditional Access. Read back the owned resources by ID after removal.",
    ],
  },
  intro: {
    eyebrow: "Backup Reader", title: "Keep scheduled backups running",
    subtitleLines: ["Use certificate authentication for unattended read-only backup access."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "Backup Reader", title: "Verify access before scheduling",
    subtitleLines: ["Check the selected services and confirm a completed unattended backup."],
    durationSeconds: 4,
  },
  steps: [
    {
      ...liveStep("generate-certificate", "Generate a certificate in Backup Reader settings.",
        "Select the approved lab tenant and create its local certificate. Keep the saved path, certificate details and identifiers out of the frame.",
        { role: { role: "button", name: "Save certificate" }, timeoutMs: 15000 }, 'button:has-text("Save certificate")'),
      masks: [desktopTenantMask],
    },
    liveStep("register-reader", "Register the read-only app from PowerShell.",
      "After owner sign-in off screen and pre-write approval, show the setup progress. Crop to the status line and hide prompt, certificate and app details.",
      { text: "Done.", timeoutMs: 120000 }, 'pre :text("Done.")'),
    {
      ...liveStep("verify-reader", "Verify the reader against the selected backup services.",
        "Enter the application ID off screen, check the live result and record a completed scheduled backup without exposing its storage details.",
        { role: { role: "button", name: "Verify again" }, timeoutMs: 60000 }, 'button:has-text("Verify again")'),
      masks: [
        desktopTenantMask,
        {
          id: "reader-identifiers",
          selector: 'dd:has(button[aria-label="Copy application ID"]), dd:has(button[aria-label="Copy thumbprint"])',
          required: true,
          allowMultiple: true,
          padding: 4,
          reason: "Cover the application ID and certificate thumbprint.",
        },
      ],
    },
  ],
  posterStep: "verify-reader",
}
