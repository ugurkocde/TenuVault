/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-09",
  slug: "fv-09-app-backup",
  title: "Capture an Intune Win32 installer",
  mode: "live",
  theme: "app-charcoal-coral",
  targetSeconds: [120, 180],
  verticalCut: {
    enabled: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["approve-windows-access", "verify-retained-installer"],
  },
  sourceAnchors: [
    "src/renderer/pages/AppBackupPage.tsx",
    "src/renderer/features/app-backup/IntuneAppsView.tsx",
    "src/renderer/features/app-backup/AssignmentCheckPanel.tsx",
  ],
  intro: {
    eyebrow: "Windows desktop",
    title: "Capture an Intune Win32 installer",
    subtitleLines: ["Use App Backup on a Windows PC enrolled in the selected tenant."],
    durationSeconds: 4,
  },
  outro: {
    eyebrow: "App Backup",
    title: "Verify the retained installer",
    subtitleLines: ["Use Backups to find the encrypted installer and its capture details."],
    durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "identifiers",
    selector: "windows-capture-identifiers",
    required: true,
    allowMultiple: true,
    reason: "Cover tenant, account, device and app identifiers throughout each clip.",
  }],
  steps: [
    {
      id: "check-eligibility",
      chapter: "Check device and app eligibility",
      caption: "In App Backup, choose a system-context Win32 app and review the enrollment and assignment checks for this PC.",
      action: "Show the app details and the device eligibility result for the selected lab tenant.",
      ready: { text: "Recheck assignments", timeoutMs: 12000 },
      resultProvenance: "live",
    },
    {
      id: "approve-windows-access",
      chapter: "Approve Windows access",
      caption: "Choose Start backup, then approve the Windows prompt on the enrolled PC.",
      action: "Show Start backup and the transition to capture after the operator approves Windows access.",
      ready: { text: "Start backup", timeoutMs: 12000 },
      focus: { id: "start-backup", crop9x16: true, highlight: false },
      resultProvenance: "live",
    },
    {
      id: "capture-installer",
      chapter: "Capture the installer",
      caption: "Keep App Backup open while the installer downloads and the capture is verified.",
      action: "Show capture progress, then wait for the installer and settings to be saved.",
      ready: { text: "App Backup", timeoutMs: 12000 },
      resultProvenance: "live",
    },
    {
      id: "verify-retained-installer",
      chapter: "Verify the retained installer",
      caption: "Open Backups and check that the new entry is listed as a captured Intune installer.",
      action: "Show the completed capture in Backups and verify that the stored installer is available.",
      ready: { text: "Backups", timeoutMs: 12000 },
      focus: { id: "retained-installer", crop9x16: true, highlight: false },
      resultProvenance: "live",
    },
  ],
  posterStep: "verify-retained-installer",
}
