import { flagshipCut, graphRead, liveStep } from "./live-plan-anchors.mjs"

/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-02",
  slug: "fv-02-onboarding",
  title: "Connect a tenant and run the first backup",
  mode: "hybrid",
  theme: "app-charcoal-coral",
  targetSeconds: [120, 180],
  sourceAnchors: [
    "src/renderer/components/ActivationScreen.tsx",
    "src/renderer/pages/OnboardingPage.tsx",
    "src/renderer/components/ConnectTenantSetup.tsx",
    "src/renderer/components/StorageChooser.tsx",
    "docs-site/src/content/docs/getting-started/connect-tenant.mdx",
  ],
  livePlan: {
    requiresSubscription: false,
    graphDependencies: [
      graphRead("/organization"),
      graphRead("/servicePrincipals"),
      graphRead("/deviceManagement/configurationPolicies"),
    ],
    proposedWrites: [
      "Use the dedicated lab connection and local backup storage for the walkthrough.",
      "If consent is needed, have the owner grant only the reviewed backup permissions for the lab app.",
      "Save the tenant connection and write the first backup to the run's isolated local destination.",
    ],
    rollbackPlan: [
      "Record existing consent grants and connection state before changing either.",
      "Undo only grants added by this run and restore the prior local connection and storage settings.",
    ],
    cleanupPlan: [
      "Remove only newly created consent grants or local backup artifacts recorded by exact ID or path.",
      "Retain the lab app registration and any grants that predate the run.",
    ],
    verificationPlan: [
      "Confirm the lab tenant and Intune backup access before starting the first backup.",
      "Read the finished backup manifest from the isolated destination and verify the selected service and captured items.",
      "Compare consent and connection state with the recorded baseline after rollback.",
    ],
  },
  intro: {
    eyebrow: "Getting started", title: "Connect your first tenant",
    subtitleLines: ["Check access, choose storage, and run a backup."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "First backup", title: "Review your first backup",
    subtitleLines: ["Open Backup history to inspect what was saved."], durationSeconds: 4,
  },
  steps: [
    liveStep("welcome", "Start the setup walkthrough.",
      "Open the welcome screen and select the reviewed lab connection path.",
      { role: { role: "heading", name: "Welcome to TenuVault" }, timeoutMs: 12000 }, "h1"),
    liveStep("check", "Check access for the selected backup services.",
      "Resume capture after the owner completes sign-in and any reviewed consent off-screen. Keep connection details collapsed.",
      { selector: "#setup-step-4", timeoutMs: 20000 }, "#setup-step-4"),
    liveStep("storage", "Choose local storage for this backup.",
      "Select the isolated local destination and review the Start first backup action.",
      { role: { role: "button", name: "Start first backup" }, timeoutMs: 12000 }, 'button:has-text("Start first backup")'),
    {
      ...liveStep("backup", "Confirm the first backup completed.",
        "Check the live result after the local backup finishes and confirm the saved manifest.",
        { role: { role: "heading", name: "Your first backup is done" }, timeoutMs: 120000 }, "#setup-step-3"),
      masks: [{
        id: "connected-tenant", selector: "#setup-step-3 + p", required: true,
        reason: "Cover the connected tenant named in the backup result subtitle.",
      }],
    },
  ],
  posterStep: "backup",
  verticalCut: flagshipCut(["check", "storage", "backup"]),
}
