import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadBackupHistoryFixture as loadFixture } from "../lib/fixtures/backup-history.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, MaskAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

const timeline = 'div:has(> div > h2:text-is("Backup Timeline"))'
const newestChips = `${timeline} button:has-text("Coverage incomplete") > div:first-child > div:last-child`
const coverageNotice = '[data-notice-tone]:has(span:text-is("1 type could not be read."))'
const inventory = 'div:has(> p:text-matches("^Large inventory, page [12]$")):has(button:text-is("Next page"))'
const comparisonTitle = "Changes in this backup"
const coverageTitle = "What's covered in Intune"

/** @type {MaskAnchor} */
const backupPicker = {
  id: "backup-page-tenant-identity", selector: '[aria-label="Select tenant"] > span:first-of-type',
  required: false, padding: 3, reason: "Cover the tenant name whenever the Backup page picker is in view.",
}

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 28) {
  return { id, selector, crop16x9: true, crop9x16: true, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-38",
  slug: "fv-38-backup-history",
  title: "Inspect backup history and compare contents",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "backup-history",
  expectedDialogs: [coverageTitle, comparisonTitle],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["open-history", "review-backup-coverage", "compare-settings"],
  },
  sourceAnchors: [
    "src/portal/app/portal/backup/page.tsx",
    "src/portal/components/backup/coverage-dialog.tsx",
    "src/portal/components/backup/backup-changes-dialog.tsx",
    "src/portal/components/backup/large-inventory.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated backup history",
    transcriptLine: "Silent walkthrough. The backup history, coverage, setting changes, and inventory shown use simulated demo data.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Inspect and compare backups",
    subtitleLines: ["Read the timeline, check coverage, and review saved changes."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Read coverage before comparing",
    subtitleLines: ["Check the types that could be read, then inspect the settings and inventory you need."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-history", chapter: "Backup timeline",
      caption: "In Backup History, read the run dates, triggers, item counts, and changes since the earlier backup.",
      action: "Compare the two timeline entries and point out the coverage badge on the newest one.",
      ready: ready(`${timeline}:has-text("Coverage incomplete")`), focus: focus("backup-timeline", newestChips),
      masks: [backupPicker], holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
    {
      id: "review-backup-coverage", chapter: "Coverage of this run",
      caption: "Open the latest backup and expand Details to see which type it could not read.",
      action: "Select the newest backup, expand the coverage warning, and inspect its reason.",
      ready: ready(coverageNotice), focus: focus("backup-coverage-notice", coverageNotice),
      masks: [backupPicker], holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
    {
      id: "open-coverage-catalog", chapter: "Coverage catalog",
      caption: "Use What’s covered to look up general requirements and features saved for reference.",
      action: "Open the coverage catalog, filter by area, and inspect the reference-only entries.",
      ready: { role: { role: "heading", name: coverageTitle }, timeoutMs: 12_000, dismissHover: true },
      focus: focus("coverage-catalog", '[role="dialog"]', 48), masks: [backupPicker],
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "compare-settings", chapter: "Compare policy settings",
      caption: "View Changes compares this run with the previous backup. Expand a changed policy to read its before and after values.",
      action: "Verify the earlier comparison date and expand the MFA and Defender policy settings.",
      ready: { role: { role: "button", name: "CA - Require MFA for Admins Changed, Conditional Access policy, 1 setting" }, timeoutMs: 12_000, dismissHover: true },
      focus: focus("backup-comparison", '[role="dialog"]', 16), masks: [backupPicker],
      holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
    {
      id: "preview-inventory", chapter: "Preview saved inventory",
      caption: "Open the Autopilot inventory group and use Next page to browse saved device names.",
      action: "Preview the first and second pages of the saved Autopilot inventory.",
      ready: ready(`${inventory}:has(summary:text-is("Windows Autopilot devices: 1,002 objects"))`),
      focus: focus("large-inventory-preview", inventory), masks: [backupPicker],
      holdSeconds: 2.5, verticalHoldSeconds: 0.25, resultProvenance: "fixture",
    },
  ],
  posterStep: "compare-settings",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const timelineCard = page.locator(timeline)
  const latest = timelineCard.getByRole("button").filter({ hasText: "Coverage incomplete" })
  const notice = page.locator(coverageNotice)
  const catalog = page.getByRole("dialog", { name: coverageTitle, exact: true })
  const comparison = page.getByRole("dialog", { name: comparisonTitle, exact: true })
  const inventoryPanel = page.locator(inventory)
  const autopilot = inventoryPanel.locator("summary").filter({ hasText: "Windows Autopilot devices" })
  const previous = timelineCard.getByRole("button").filter({ has: page.getByText("Scheduled", { exact: true }) })

  await step("open-history", undefined, async () => {
    await page.getByRole("button", { name: "Backup History", exact: true }).waitFor()
    await smoothScrollTo(page, previous.getByText("Scheduled", { exact: true }))
    await observe()
    await delay(3900)
    await smoothScrollTo(page, latest.getByText("Coverage incomplete", { exact: true }))
    await observe()
    await delay(4000)
  })

  await step("review-backup-coverage", async () => {
    await click(latest, "Select the newest backup in the timeline")
    await smoothScrollTo(page, notice)
  }, async () => {
    await observe()
    await delay(3300)
    await click(notice.getByRole("button", { name: "Details: 1 type could not be read.", exact: true }), "Show the type that could not be read")
    await notice.getByText(/Terms and conditions could not be read during this run/).waitFor()
    await observe()
    await delay(4800)
  })

  await step("open-coverage-catalog", () => click(page.getByRole("button", { name: "What's covered", exact: true }), "Open the general coverage catalog"), async () => {
    await observe()
    await delay(3100)
    const area = "Endpoint security"
    await click(catalog.getByRole("button", { name: area, exact: true }), "Filter to Endpoint security")
    await catalog.getByRole("button", { name: area, exact: true, pressed: true }).waitFor()
    await observe()
    await delay(3200)
    const reference = "Backed up for reference"
    await click(catalog.getByRole("button", { name: reference, exact: true }), "Show features backed up for reference")
    await catalog.getByRole("button", { name: reference, exact: true, pressed: true }).waitFor()
    await observe()
    await delay(3500)
  })
  await click(catalog.getByRole("button", { name: "Close", exact: true }), "Close the coverage catalog")
  await catalog.waitFor({ state: "hidden" })

  await step("compare-settings", () => click(page.getByRole("button", { name: "View Changes", exact: true }), "Compare the newest backup with the previous one"), async () => {
    await comparison.getByText(/compared with Dec 8, 2026/).waitFor()
    await comparison.getByText("1 type not compared.", { exact: true }).waitFor()
    await observe()
    await delay(2000)
    await click(comparison.getByRole("button", { name: /^CA - Require MFA for Admins Changed/ }), "Expand the changed MFA policy")
    await comparison.getByText("Report-only", { exact: true }).waitFor()
    await comparison.getByText("On", { exact: true }).waitFor()
    await observe()
    await delay(2800)
    await click(comparison.getByRole("button", { name: /^WIN - Defender Baseline Changed/ }), "Expand Defender settings")
    await comparison.getByText("Cloud protection", { exact: true }).waitFor()
    await comparison.getByText("Enabled", { exact: true }).waitFor()
    await observe()
    await delay(3100)
  })
  await click(comparison.getByRole("button", { name: "Close", exact: true }), "Close the comparison")
  await comparison.waitFor({ state: "hidden" })

  await step("preview-inventory", () => smoothScrollTo(page, inventoryPanel), async () => {
    await click(autopilot, "Open the saved Autopilot inventory")
    await inventoryPanel.getByText("Demo device 0001", { exact: true }).waitFor()
    await observe()
    await delay(3800)
    await click(inventoryPanel.getByRole("button", { name: "Next page", exact: true }), "Show the next inventory page")
    await inventoryPanel.getByText("Large inventory, page 2", { exact: true }).waitFor()
    await autopilot.waitFor()
    if (await inventoryPanel.locator("details:not([open])").count()) {
      await click(autopilot, "Expand the next page of device names")
    }
    await inventoryPanel.getByText("Demo device 1001", { exact: true }).waitFor()
    await observe()
    await delay(3800)
  })
}
