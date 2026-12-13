import { setTimeout as delay } from "node:timers/promises"
export { loadAuditLogFixture as loadFixture } from "../lib/fixtures/audit-log.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const content = "main div.max-w-7xl"
const header = `${content} > div:has(h1:text-is("Audit Log"))`
const table = `${content} > div:has(table)`
const restoreRow = `${table} tr:has-text("Restore from the Dec 8 backup")`
const cleanupTitle = "Remove old operation history?"
const cleanupDialog = '[role="alertdialog"]:has(h2:text-is("Remove old operation history?")), [role="dialog"]:has(h2:text-is("Remove old operation history?"))'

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
  id: "FV-26",
  slug: "fv-26-audit-log",
  title: "Review the audit log",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "audit-log",
  expectedDialogs: [cleanupTitle],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["filter-severity", "job-details", "export-log"],
  },
  sourceAnchors: [
    "src/portal/app/portal/audit/page.tsx",
    "src/portal/lib/audit/export.ts",
    "src/portal/lib/audit/types.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review the audit log",
    subtitleLines: ["Search TenuVault’s own operation history, inspect job details, and export it."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Who did what, and with what result",
    subtitleLines: ["Use the Microsoft Entra and Intune audit logs for activity outside TenuVault."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-audit", chapter: "Operation history",
      caption: "Open Audit Log. It lists the backups, restores, reverts and decisions TenuVault recorded for this tenant.",
      action: "Show the audit log with its statistics and the latest events.",
      ready: ready(`${table}:has-text("Backup completed: 34 policies saved")`), focus: focus("audit-overview", content),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "search-log", chapter: "Search",
      caption: "Search by user, action or resource. Here, every operation on the Defender baseline.",
      action: "Search the history for a policy name.",
      ready: ready(`${table}:has-text("Drift reverted to the saved settings")`), focus: focus("audit-search", content),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "filter-severity", chapter: "Filter by severity",
      caption: "Use Filters to narrow by date, event type, severity and result. Warnings and errors show what needs a look.",
      action: "Clear the search and filter to warning and error events.",
      ready: ready(`${table}:has-text("Scheduled backup failed")`), focus: focus("audit-filters", content),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "job-details", chapter: "Job details",
      caption: "Job details of a restore list each item, its outcome and who approved it.",
      action: "Expand the job details of the restore with warnings.",
      ready: ready(`${restoreRow} details[open]`), focus: focus("restore-job-details", restoreRow, 20),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "export-log", chapter: "Export",
      caption: "Export saves the filtered list as JSON or CSV, with tokens and secrets removed.",
      action: "Open the Export menu and show both formats.",
      ready: ready('[role="menu"]:has-text("Export as CSV")'), focus: focus("audit-export", header),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "cleanup", chapter: "Remove old entries",
      caption: "Remove entries older than 90 days from this tenant’s storage. Confirm first, because it cannot be undone.",
      action: "Confirm the cleanup of entries older than 90 days and read the result.",
      ready: ready(cleanupDialog), focus: focus("cleanup-dialog", cleanupDialog, 16),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "cleanup-done", chapter: "Cleanup result",
      caption: "TenuVault reports how many entries it removed and reloads the history.",
      action: "Remove the old entries and read the result.",
      ready: { text: "Removed 12 entries older than 90 days.", timeoutMs: 12_000, dismissHover: true },
      focus: focus("cleanup-result", "body", 0), holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "job-details",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const main = page.locator(content)
  const search = main.getByRole("searchbox", { name: "Search by user, action, or resource" })
  const searchButton = main.getByRole("button", { name: "Search", exact: true })
  // The table, not the card list that replaces it on narrow windows.
  const rows = page.locator(`${table} table`)
  const restore = page.locator(restoreRow)
  const scrollTo = (/** @type {import("playwright").Locator} */ locator) => locator.evaluate(
    element => element.scrollIntoView({ block: "center", behavior: "smooth" }),
  )

  await step("open-audit", undefined, async () => {
    await observe()
    await delay(7500)
  })

  await step("search-log", async () => {
    await click(search, "Search the audit log")
    await search.pressSequentially("Defender", { delay: 70 })
    await click(searchButton, "Run the search")
  }, async () => {
    await rows.getByText("Restore from the Dec 8 backup", { exact: true }).waitFor({ state: "hidden" })
    await observe()
    await delay(6000)
  })

  await step("filter-severity", async () => {
    await search.fill("")
    await click(searchButton, "Clear the search")
    await rows.getByText("Change report sent", { exact: true }).waitFor()
    await click(main.getByRole("button", { name: "Filters", exact: false }), "Show the filters")
    const severity = main.locator('div:has(> label:text-is("Severity")) select')
    await click(severity.locator('option[value="WARNING"]'), "Filter to warnings and errors")
    await severity.selectOption(["WARNING", "ERROR"])
  }, async () => {
    await rows.getByText("Change report sent", { exact: true }).waitFor({ state: "hidden" })
    await observe()
    await delay(7000)
  })

  await step("job-details", async () => {
    await scrollTo(restore)
    await delay(600)
    await click(restore.getByText("Job details", { exact: true }), "Expand the restore job details")
    await scrollTo(restore)
  }, async () => {
    await restore.getByText("Contoso Security Lead", { exact: false }).waitFor()
    await observe()
    await delay(8500)
  })

  await step("export-log", async () => {
    await page.locator("main").evaluate(element => element.scrollTo({ top: 0, behavior: "smooth" }))
    await delay(800)
    await click(main.getByRole("button", { name: "Export", exact: true }), "Open the Export menu")
  }, async () => {
    await observe()
    await delay(5000)
    await page.keyboard.press("Escape")
    await page.getByRole("menu").waitFor({ state: "hidden" })
  })

  await step("cleanup", () => click(main.getByRole("button", { name: "Remove entries older than 90 days", exact: true }), "Remove entries older than 90 days"), async () => {
    await observe()
    await delay(5500)
  })

  await step("cleanup-done", () => click(page.locator(cleanupDialog).getByRole("button", { name: "Remove entries", exact: true }), "Confirm the cleanup"), async () => {
    await observe()
    await delay(3800)
  })
}
