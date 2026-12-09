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
const scopeChoices = '[role="radiogroup"][aria-label="What to back up"]'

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
      focus: { id: "backup-overview", selector: "main > div:has(h1):has(h2)", crop9x16: true, padding: 24 },
      masks: [backupPageTenantIdentity],
      holdSeconds: 9, verticalHoldSeconds: 4, resultProvenance: "fixture",
    },
    {
      id: "open-run-backup-dialog", chapter: "Choose what to back up",
      caption: "Use Custom to inspect the available areas, then choose Everything except apps.",
      action: "Open Run Backup and inspect the backup scope choices.",
      ready: ready("radiogroup", "What to back up"),
      focus: { id: "backup-scope-choices", selector: scopeChoices, crop16x9: true, crop9x16: true,
        padding: 48, zoomScale: 3, minReadableWidth: 1400 },
      masks: [backupPageTenantIdentity],
      holdSeconds: 10, verticalHoldSeconds: 3, resultProvenance: "fixture",
    },
    {
      id: "follow-backup-progress", chapter: "Follow backup progress",
      caption: "Start the backup. When it finishes, review saved items and any types it could not read.",
      action: "Start the backup and follow the progress through completion.",
      ready: ready("button", "Start backup"),
      focus: dialogFocus("backup-progress-dialog", true, 36, false),
      masks: [backupPageTenantIdentity],
      holdSeconds: 10, verticalHoldSeconds: 4, resultProvenance: "fixture",
    },
    {
      id: "review-coverage", chapter: "Review coverage",
      caption: "Open What’s covered and filter to Endpoint security to see which features have limits.",
      action: "Open the coverage catalog and filter to Endpoint security.",
      ready: ready("heading", "What's covered in Intune"),
      focus: dialogFocus("coverage-dialog", false, 48),
      masks: [backupPageTenantIdentity],
      holdSeconds: 11, resultProvenance: "fixture",
    },
    {
      id: "review-changes", chapter: "Review setting changes",
      caption: "Select the completed backup, open View Changes, and expand a changed policy.",
      action: "Open the completed backup’s changes and expand the MFA policy.",
      ready: ready("button", "CA - Require MFA for Admins Changed, Conditional Access policy, 1 setting"),
      focus: dialogFocus("backup-changes-dialog", true, 48, false),
      masks: [{ ...backupPageTenantIdentity, required: false }],
      holdSeconds: 11, verticalHoldSeconds: 4, resultProvenance: "fixture",
    },
  ],
  posterStep: "open-backup-page",
}

/** @param {CaptureContext} ctx */
export async function runFv04Steps({ page, step, click, observe }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  const dialog = page.locator('[role="dialog"]')
  // Keep the real scope controls readable in the 358px embed. The fixed top
  // keeps the options in place when Custom expands the service list beneath them.
  const scopeStyle = await page.addStyleTag({ content: `
    [role="dialog"]:has(${scopeChoices}) {
      max-width: 640px; top: 54px; translate: -50% 0;
    }
    ${scopeChoices} {
      grid-template-columns: 1.3fr 1fr 1fr;
    }
    ${scopeChoices} > label {
      padding: 10px;
    }
    ${scopeChoices} > label > span > span:first-child {
      font-size: 26px; line-height: 1.1;
    }
    ${scopeChoices} + div button > span:first-child {
      font-size: 22px; line-height: 1.2;
    }
  ` })
  await step("open-backup-page", undefined, async () => {
    await button("Run Backup").waitFor({ state: "visible" })
    await delay(700)
  })

  await step("open-run-backup-dialog", () => click(button("Run Backup"), "Open Run Backup"), async () => {
    await click(dialog.getByRole("radio", { name: /^Custom/ }), "Show custom service areas")
    await dialog.getByRole("button", { name: /^Intune:/ }).first().waitFor({ state: "visible" })
    await observe()
    await delay(1550)
    await click(dialog.getByRole("radio", { name: /^Everything except apps/ }), "Select Everything except apps")
    await delay(950)
  })

  await step("follow-backup-progress", () => scopeStyle.evaluate(style => {
    style.parentNode?.removeChild(style)
  }), async () => {
    await observe()
    await click(button("Start backup"), "Start the simulated backup")
    await dialog.getByText("Reading Intune policies...", { exact: true }).waitFor({ state: "visible" })
    await observe()
    await dialog.getByText("Reading Conditional Access and Entra ID settings...", { exact: true }).waitFor({ state: "visible" })
    await observe()
    await waitForReady(page, ready("heading", "Backup Progress"))
    await dialog.getByText("1 type could not be read.", { exact: true }).waitFor({ state: "visible" })
    await delay(1100)
  })
  await click(dialog.getByRole("button", { name: "Close", exact: true }).first(), "Close completed backup progress")
  await dialog.waitFor({ state: "hidden" })

  await step("review-coverage", () => click(button("What's covered"), "Open the coverage catalog"), async () => {
    await click(dialog.getByRole("button", { name: "Endpoint security", exact: true }), "Filter to Endpoint security")
    await dialog.getByRole("button", { name: "Endpoint security", pressed: true, exact: true }).waitFor()
    await delay(1900)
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
    await click(dialog.getByRole("button", { name: /^CA - Require MFA for Admins Changed/ }), "Expand the changed MFA policy")
    await dialog.getByText("Report-only", { exact: true }).waitFor({ state: "visible" })
    await delay(1500)
  })
}
