import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/audit-log.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-26",
  slug: "fv-26-audit-log",
  title: "Inspect and export operation history",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "audit-log",
  expectedDialogs: ["Remove old operation history?"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/portal/app/portal/audit/page.tsx",
    "src/portal/lib/audit/export.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated operation history data",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for operation history data.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Inspect and export operation history",
    subtitleLines: ["Filter operation history and inspect a run’s recorded details."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Select an export format for the filtered history."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "read-history", chapter: "Read recent operations",
      caption: "Audit Log records TenuVault operations such as backups, restores, drift actions, and approvals.",
      action: "Read recent operations.",
      ready: { selector: "main table:has-text(\"Restore completed\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-history", selector: "main table:has-text(\"Restore completed\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "open-filters", chapter: "Narrow by date and result",
      caption: "Open Filters to see the event type, severity, and result selectors. Use the date range to bound the investigation.",
      action: "Narrow by date and result.",
      ready: { selector: "main select:has(option:text-is(\"All Severities\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "open-filters", selector: "main select:has(option:text-is(\"All Severities\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-restore", chapter: "Find a restore run",
      caption: "Search for the restore, then identify the matching operation by its action and resource.",
      action: "Find a restore run.",
      ready: { selector: "main table:has-text(\"Restore completed\"):not(:has-text(\"Backup completed\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "find-restore", selector: "main table:has-text(\"Restore completed\"):not(:has-text(\"Backup completed\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-job", chapter: "Inspect job details",
      caption: "Job details show the outcome, per-item verification, and recorded approval.",
      action: "Inspect job details.",
      ready: { selector: "main table details[open]:has-text(\"Demo Approver\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-job", selector: "main table details[open]:has-text(\"Demo Approver\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-export", chapter: "Review export formats",
      caption: "Export through JSON or CSV to keep a copy of the filtered history.",
      action: "Review export formats.",
      ready: { selector: "[role=\"menu\"]:has-text(\"Export as CSV\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-export", selector: "[role=\"menu\"]:has-text(\"Export as CSV\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-cleanup", chapter: "Review the retention cleanup",
      caption: "The cleanup confirmation applies to entries older than 90 days. Stop before removing them.",
      action: "Review the retention cleanup.",
      ready: { selector: "[role=\"alertdialog\"]:has-text(\"Remove old operation history?\"), [role=\"dialog\"]:has-text(\"Remove old operation history?\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-cleanup", selector: "[role=\"alertdialog\"]:has-text(\"Remove old operation history?\"), [role=\"dialog\"]:has-text(\"Remove old operation history?\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-history",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })

  await step("read-history", undefined, async () => {
    await page.locator("main table:has-text(\"Restore completed\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("open-filters", async () => {
    await click(button("Filters"), "Narrow by date and result")
  }, async () => {
    await page.locator("main select:has(option:text-is(\"All Severities\"))").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("find-restore", async () => {
    await page.getByRole("searchbox", { name: "Search by user, action, or resource" }).fill("Restore")
    await click(button("Search"), "Search the audit history")
  }, async () => {
    await page.locator("main table:has-text(\"Restore completed\"):not(:has-text(\"Backup completed\"))").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("read-job", async () => {
    await click(page.locator('main table summary:text-is("Job details")'), "Inspect job details")
  }, async () => {
    await page.locator("main table details[open]:has-text(\"Demo Approver\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("review-export", async () => {
    await click(button("Export"), "Review export formats")
  }, async () => {
    await page.locator("[role=\"menu\"]:has-text(\"Export as CSV\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("review-cleanup", async () => {
    await page.keyboard.press("Escape")
    await click(button("Remove entries older than 90 days"), "Review cleanup")
  }, async () => {
    await page.locator("[role=\"alertdialog\"]:has-text(\"Remove old operation history?\"), [role=\"dialog\"]:has-text(\"Remove old operation history?\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })
}
