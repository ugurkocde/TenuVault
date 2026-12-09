import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
import { waitForReady } from "../lib/electron-host.mjs"
export { loadManualBackupFixture as loadFixture } from "../lib/fixtures/manual-backup.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, MaskAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

/** @type {MaskAnchor} */
const backupPageTenantIdentity = {
  id: "backup-page-tenant-identity", selector: '[aria-label="Select tenant"] > span:first-of-type',
  required: true, padding: 3, reason: "Cover the tenant name in the Backup page picker.",
}
const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

/** @param {FocusAnchor["id"]} id @param {boolean} crop9x16 @param {number} padding @param {boolean} [highlight] @returns {FocusAnchor} */
function dialogFocus(id, crop9x16, padding, highlight = true) {
  return { id, selector: '[role="dialog"]', crop16x9: true, highlight, crop9x16, padding }
}

/** @param {string} role @param {string} name @returns {ReadyAnchor} */
function ready(role, name) {
  return { role: { role, name }, timeoutMs: 12_000, dismissHover: true }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-04",
  slug: "fv-04-manual-backup",
  title: "Run a manual backup",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "manual-backup",
  expectedDialogs: ["Back up Contoso Demo", "Backup Progress", "What's covered in Intune", "Changes in this backup"],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["open-backup-page", "open-run-backup-dialog", "follow-backup-progress", "review-changes"],
  },
  sourceAnchors: [
    "src/portal/app/portal/backup/page.tsx",
    "src/renderer/components/RunBackupDialog.tsx",
    "src/renderer/components/BackupScopePicker.tsx",
    "src/portal/components/backup/coverage-dialog.tsx",
    "src/portal/components/backup/backup-changes-dialog.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated backup",
    transcriptLine: "Silent walkthrough. The manual backup run, progress, and results shown use simulated demo data.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Run a manual backup",
    subtitleLines: ["Choose a scope, follow progress, and review what changed."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Review the backup before relying on it",
    subtitleLines: ["Check unread types and open View Changes for setting-level differences."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-backup-page", chapter: "Backup history",
      caption: "In Backup & Restore, open Backup History and find Run Backup.",
      action: "Show the backup timeline and Run Backup control.",
      ready: ready("heading", "Backup Timeline"),
      focus: {
        id: "backup-overview",
        selector: 'main > div:has(> div h1:text-is("Backup & Restore")):has(h2:text-is("Backup Timeline")):has(button:text-is("Run Backup"))',
        crop9x16: true, padding: 24,
      },
      masks: [backupPageTenantIdentity],
      holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
    {
      id: "open-run-backup-dialog", chapter: "Choose what to back up",
      caption: "Use Custom to inspect the available areas, then choose Everything except apps.",
      action: "Open Run Backup and inspect the backup scope choices.",
      ready: ready("radiogroup", "What to back up"),
      focus: dialogFocus("run-backup-dialog", true, 36, false),
      masks: [backupPageTenantIdentity],
      holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
    {
      id: "follow-backup-progress", chapter: "Follow backup progress",
      caption: "Start the backup. When it finishes, review saved items and any types it could not read.",
      action: "Start the backup and follow the progress through completion.",
      ready: ready("button", "Start backup"),
      focus: dialogFocus("backup-progress-dialog", true, 36, false),
      masks: [backupPageTenantIdentity],
      holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
    {
      id: "review-coverage", chapter: "Review coverage",
      caption: "Open What’s covered and filter to Endpoint security to see which features have limits.",
      action: "Open the coverage catalog and filter to Endpoint security.",
      ready: ready("heading", "What's covered in Intune"),
      focus: dialogFocus("coverage-dialog", false, 48),
      masks: [backupPageTenantIdentity],
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "review-changes", chapter: "Review setting changes",
      caption: "Open View Changes and expand the MFA and Defender policies to compare setting values.",
      action: "Open the completed backup’s changes and inspect both changed policies.",
      ready: ready("button", "CA - Require MFA for Admins Changed, Conditional Access policy, 1 setting"),
      focus: dialogFocus("backup-changes-dialog", true, 48, false),
      masks: [{ ...backupPageTenantIdentity, required: false }],
      holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
  ],
  posterStep: "open-backup-page",
}

/** @param {CaptureContext} ctx */
export async function runFv04Steps({ page, step, click, observe }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  const dialog = page.locator('[role="dialog"]')
  await step("open-backup-page", undefined, async () => {
    await button("Run Backup").waitFor({ state: "visible" })
    await observe()
    await delay(2000)
    const latestScheduled = page.getByRole("button").filter({ has: page.getByText("Scheduled", { exact: true }) }).first()
    await smoothScrollTo(page, latestScheduled)
    await latestScheduled.hover()
    await delay(2000)
    await smoothScrollTo(page, button("Run Backup"))
    await button("Run Backup").hover()
    await delay(1800)
  })

  await step("open-run-backup-dialog", () => click(button("Run Backup"), "Open Run Backup"), async () => {
    await observe()
    await delay(2000)
    await click(dialog.getByRole("radio", { name: /^Custom/ }), "Show custom service areas")
    const areaName = /^Entra ID: Conditional Access\b/
    const area = dialog.getByRole("button", { name: areaName })
    await area.waitFor({ state: "visible" })
    await observe()
    await delay(1800)
    await click(area, "Expand the Conditional Access backup types")
    await dialog.getByRole("button", { name: areaName, expanded: true }).waitFor()
    await observe()
    await delay(2200)
    await click(dialog.getByRole("radio", { name: /^Everything except apps/ }), "Select Everything except apps")
    await dialog.getByRole("button", { name: "Start backup", exact: true }).waitFor({ state: "visible" })
    await observe()
    await delay(2000)
  })

  await step("follow-backup-progress", undefined, async () => {
    await observe()
    await click(button("Start backup"), "Start the simulated backup")
    await dialog.getByText("Reading Intune policies...", { exact: true }).waitFor({ state: "visible" })
    await dialog.getByText("35%", { exact: true }).waitFor({ state: "visible" })
    await observe()
    await delay(1800)
    await dialog.getByText("Reading Conditional Access and Entra ID settings...", { exact: true }).waitFor({ state: "visible" })
    await dialog.getByText("75%", { exact: true }).waitFor({ state: "visible" })
    await observe()
    await delay(1800)
    await waitForReady(page, ready("heading", "Backup Progress"))
    await dialog.getByText("1 type could not be read.", { exact: true }).waitFor({ state: "visible" })
    await observe()
    await delay(2500)
  })
  await click(dialog.getByRole("button", { name: "Close", exact: true }).first(), "Close completed backup progress")
  await dialog.waitFor({ state: "hidden" })

  await step("review-coverage", () => click(button("What's covered"), "Open the coverage catalog"), async () => {
    await dialog.getByRole("button", { name: "All areas", pressed: true, exact: true }).waitFor()
    await observe()
    await delay(2200)
    await click(dialog.getByRole("button", { name: "Endpoint security", exact: true }), "Filter to Endpoint security")
    await dialog.getByRole("button", { name: "Endpoint security", pressed: true, exact: true }).waitFor()
    await observe()
    await delay(2500)
    const reference = "Backed up for reference"
    await click(dialog.getByRole("button", { name: reference, exact: true }), "Show features backed up for reference")
    await dialog.getByRole("button", { name: reference, exact: true, pressed: true }).waitFor()
    await observe()
    await delay(2200)
    await smoothScrollTo(page, dialog.getByText(/^Microsoft Defender for Endpoint and Mobile Threat Defense connectors$/))
    await delay(2200)
  })
  await click(dialog.getByRole("button", { name: "Close", exact: true }), "Close the coverage catalog")
  await dialog.waitFor({ state: "hidden" })

  await step("review-changes", async () => {
    if (!await page.getByText("Coverage incomplete", { exact: true }).count()) {
      await click(button("Refresh"), "Refresh the backup timeline")
    }
    const completed = page.getByRole("button").filter({ hasText: "Coverage incomplete" }).first()
    await click(completed, "Select the completed manual backup")
    await click(button("View Changes"), "View changes for the completed backup")
  }, async () => {
    await observe()
    await delay(1500)
    await click(dialog.getByRole("button", { name: /^CA - Require MFA for Admins Changed/ }), "Expand the changed MFA policy")
    await dialog.getByText("Report-only", { exact: true }).waitFor({ state: "visible" })
    await dialog.getByText("On", { exact: true }).waitFor({ state: "visible" })
    await observe()
    await delay(2200)
    await click(dialog.getByRole("button", { name: /^WIN - Defender Baseline Changed/ }), "Expand the changed Defender policy")
    await dialog.getByText("Cloud protection", { exact: true }).waitFor({ state: "visible" })
    await dialog.getByText("Enabled", { exact: true }).waitFor({ state: "visible" })
    await observe()
    await delay(2000)
  })
}
