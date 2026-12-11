import { graphRead, liveStep } from "./live-plan-anchors.mjs"

/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-10",
  slug: "fv-10-cloud-backups-azure",
  title: "Schedule cloud backups in Azure",
  mode: "live",
  theme: "app-charcoal-coral",
  targetSeconds: [120, 180],
  sourceAnchors: [
    "src/renderer/components/CloudBackupSettings.tsx",
    "src/renderer/components/BackupSchedulePanel.tsx",
    "src/shared/cloud-backup.ts",
    "resources/New-TenuVaultCloudBackup.ps1",
    "resources/cloud-backup/azuredeploy.json",
    "resources/runbooks/Invoke-TenuVaultBackup.ps1",
    "docs-site/src/content/docs/backups/schedules.mdx",
  ],
  livePlan: {
    requiresSubscription: true,
    graphDependencies: [
      graphRead("/organization"),
      graphRead("/servicePrincipals/{principalId}/appRoleAssignments"),
      graphRead("/deviceManagement/configurationPolicies"),
    ],
    proposedWrites: [
      "Provision a run-owned Azure Automation account with managed identity, runbook, and schedule in the allowed lab subscription.",
      "Grant the run-owned identity the reviewed Graph application roles and scoped storage rights for the isolated lab destination.",
      "Save the setup output locally and run the lab backup once to collect live status.",
    ],
    rollbackPlan: [
      "Capture the prior local schedule link and storage configuration.",
      "Disable the new schedule, revoke the run's grants, and restore the prior local cloud setup.",
    ],
    cleanupPlan: [
      "Delete only journaled run-owned Azure resources, role assignments, and backup artifacts, after exact-ID ownership checks.",
      "Preserve the pre-existing storage account and any resources not explicitly owned by the run.",
    ],
    verificationPlan: [
      "Read the schedule link, Automation job result, and backup manifest independently in the allowed lab subscription.",
      "Verify the app reports the same cloud run and label any elapsed wait removed in editing.",
      "Read back prior local configuration and confirm each cleaned resource is absent by scoped ID.",
    ],
  },
  intro: {
    eyebrow: "Cloud backups", title: "Run backups in Azure",
    subtitleLines: ["Link an Azure Automation schedule and check a completed run."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "Cloud backups", title: "Check the latest cloud run",
    subtitleLines: ["Open Azure Automation or refresh status in the app."], durationSeconds: 4,
  },
  steps: [
    liveStep("handoff", "Open the Azure setup guide from backup schedules.",
      "Choose In Azure and review the runbook setup for the isolated lab subscription.",
      { text: "In Azure, no computer needed", timeoutMs: 15000 }, 'button:has-text("In Azure")'),
    {
      ...liveStep("schedule", "Review the linked schedule in Azure.",
        "After the authorized lab deployment, import the setup output with identifiers hidden and check the linked schedule.",
        { role: { role: "button", name: "Open schedule in Azure" }, timeoutMs: 15000 }, 'button:has-text("Open schedule in Azure")'),
      masks: [{
        id: "azure-schedule-resources", selector: 'dt:has-text("Runs in Azure") ~ dd.text-xs', required: true,
        reason: "Cover the Automation account, resource group, schedule, and storage names.",
      }],
    },
    {
      ...liveStep("last-run", "Verify the last backup status.",
        "Read the completed Azure Automation job and compare it with the cloud status and backup manifest.",
        { text: "Last cloud backup", timeoutMs: 30000 }, 'dt:has-text("Last cloud backup") + dd'),
      masks: [{
        id: "azure-resource-names", selector: 'dt:has-text("Runs in Azure") ~ dd.text-xs', required: true,
        reason: "Cover the Automation account, resource group, schedule, and storage names.",
      }],
    },
  ],
  posterStep: "last-run",
}
