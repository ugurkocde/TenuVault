import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadChangeReportsFixture as loadFixture } from "../lib/fixtures/change-reports.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {boolean} [landscape] @returns {FocusAnchor} */
function focus(id, selector, landscape = false) {
  return { id, selector, crop16x9: landscape, crop9x16: true, highlight: false, padding: 28 }
}

const newReport = '[aria-labelledby="new-report-heading"]'
const list = '[aria-labelledby="reports-list-heading"]'
const reportTitle = "Contoso changes, Dec 7 to Dec 8"
const openRow = list + ' li:has(button[aria-expanded="true"]:has-text("Contoso changes, Dec 7 to Dec 8"))'
const changed = openRow + ' section[aria-label="Changed items"]'
const deleted = openRow + ' section[aria-label="Deleted items"]'
const added = openRow + ' section[aria-label="Added items"]'
const exportMenu = '[role="menu"]:has([role="menuitem"]:has-text("PDF report"))'
const email = "#report-email-settings"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-18",
  slug: "fv-18-change-reports",
  title: "Create and share change reports",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "change-reports",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/reports/ChangeReportsTab.tsx",
    "src/renderer/features/reports/ReportView.tsx",
    "src/shared/reports/change-report.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Create and share change reports",
    subtitleLines: ["See what changed between two backups, and who changed it."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "A report after every scheduled backup",
    subtitleLines: ["Export reports as PDF, Markdown or JSON, or send them by email automatically."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-reports", chapter: "Change reports",
      caption: "In Reports, Change reports compares two backups. Since the previous backup picks the two newest.",
      action: "Read the period choice and the stored reports.",
      ready: ready(newReport + ' p:has-text("From ")'), focus: focus("new-report", newReport, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "generate", chapter: "Generate a report",
      caption: "Select Generate report. It runs in the background and opens when it is ready.",
      action: "Generate the report for the two newest backups.",
      ready: ready(newReport + ' button:not([disabled]):has-text("Generate report")'), focus: focus("report-summary", openRow),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "who-changed", chapter: "Who changed what",
      caption: "Each changed item lists the settings before and after, and who made the change from the audit logs.",
      action: "Read the changed Conditional Access and Defender items.",
      ready: ready(changed), focus: focus("changed-items", changed, true),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "added-deleted", chapter: "Added and deleted items",
      caption: "Deleted items name the backup that still holds them. Added items list every setting they brought.",
      action: "Read the deleted and added items.",
      ready: ready(added), focus: focus("added-items", openRow + ' section:is([aria-label="Deleted items"], [aria-label="Added items"])', true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "export", chapter: "Export",
      caption: "Export saves the report as a PDF, as Markdown for a wiki, or as JSON.",
      action: "Open the Export menu and close it without saving.",
      ready: ready(openRow + ' [role="group"][aria-label="Report actions"]'), focus: focus("export-menu", openRow + ' [role="group"][aria-label="Report actions"]'),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "email", chapter: "Email and automation",
      caption: "Under Email and automation, add recipients and make a report after every scheduled backup.",
      action: "Read the recipients and the automatic report settings.",
      ready: ready(email + ' input#report-recipients'), focus: focus("email-settings", email, true),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "who-changed",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const tile = page.locator(newReport)
  const reports = page.locator(list)
  const row = page.locator(openRow)

  await step("open-reports", undefined, async () => {
    await smoothScrollTo(page, tile.getByRole("radio", { name: "Since the previous backup", exact: true }))
    await delay(4000)
    await smoothScrollTo(page, tile.locator("p").filter({ hasText: /^From / }))
    await delay(3500)
    await smoothScrollTo(page, reports.getByText(/after a scheduled backup/))
    await delay(4000)
  })

  await step("generate", () => smoothScrollTo(page, tile), async () => {
    await click(tile.getByRole("button", { name: "Generate report", exact: true }), "Generate the report")
    await tile.getByRole("button", { name: "Generating in background", exact: true }).waitFor()
    await delay(1500)
    await page.locator(changed).waitFor({ timeout: 15_000 })
    await smoothScrollTo(page, row.getByText(/^2 changed, 1 added, 1 deleted/))
    await delay(5500)
  })

  await step("who-changed", () => smoothScrollTo(page, page.locator(changed).getByText("CA - Require MFA for Admins")), async () => {
    await delay(3500)
    await smoothScrollTo(page, page.locator(changed).getByText(/^Updated by Contoso Admin/).first())
    await delay(4000)
    await smoothScrollTo(page, page.locator(changed).getByText("Cloud protection", { exact: true }))
    await delay(4000)
  })

  await step("added-deleted", () => smoothScrollTo(page, page.locator(deleted).getByText("Legacy Wi-Fi Profile")), async () => {
    await delay(3500)
    await smoothScrollTo(page, page.locator(deleted).getByText(/^The previous version is in backup/))
    await delay(3500)
    await smoothScrollTo(page, page.locator(added).getByText("WIN - BitLocker Encryption Baseline"))
    await delay(4000)
  })

  await step("export", () => smoothScrollTo(page, row.getByRole("group", { name: "Report actions", exact: true })), async () => {
    await click(row.getByRole("button", { name: "Export " + reportTitle, exact: true }).first(), "Open the Export menu")
    const menu = page.locator(exportMenu)
    await menu.waitFor()
    for (const name of ["PDF report", "Markdown", "JSON"]) {
      await smoothScrollTo(page, menu.getByRole("menuitem", { name, exact: true }))
      await delay(1300)
    }
    await delay(1500)
    await page.keyboard.press("Escape")
    await menu.waitFor({ state: "hidden" })
    await delay(1500)
  })

  await step("email", () => smoothScrollTo(page, page.locator(email)), async () => {
    await delay(3000)
    await smoothScrollTo(page, page.locator(email + " input#report-recipients"))
    await delay(3500)
    await smoothScrollTo(page, page.locator(email + ' label:has-text("Make a report after every scheduled backup")'))
    await delay(4500)
  })
}
