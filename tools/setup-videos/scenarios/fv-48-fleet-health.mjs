import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadFleetHealthFixture as loadFixture } from "../lib/fixtures/fleet-health.mjs"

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

const tagTitle = "Manage Tags for 2 tenants"
const summary = 'div.grid:has(> section:has-text("Tenants connected"))'
const fabrikamCard = 'div.grid > section:has(h2:text-is("Fabrikam"))'
const table = "table:has(th:has-text(\"Drift\"))"
const selectionBar = "[data-selection-bar]"
const tagDialog = '[role="dialog"]:has(h2:has-text("Manage Tags for 2 tenants"))'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-48",
  slug: "fv-48-fleet-health",
  title: "Read fleet health and run a bulk action",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "fleet-health",
  expectedDialogs: [tagTitle],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/OverviewPage.tsx",
    "src/portal/app/portal/tenants/page.tsx",
    "src/portal/components/tenants/tag-management-modal.tsx",
    "src/shared/plans.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Read fleet health",
    subtitleLines: ["Compare every tenant at a glance, then act on several at once."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Work across tenants",
    subtitleLines: ["All tenants shows health side by side. Tenants runs checks and bulk actions on MSP."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "fleet-summary", chapter: "All tenants",
      caption: "All tenants counts connected, signed-in and licensed tenants, and how many back up automatically.",
      action: "Read the summary row of the All tenants overview.",
      ready: ready(summary), focus: focus("fleet-summary", summary, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "tenant-cards", chapter: "Health per tenant",
      caption: "Each card shows the account, license, storage, schedule and last backup. Fabrikam needs attention.",
      action: "Compare the tenant cards and find the failed automatic backup.",
      ready: ready(fabrikamCard + ' :text("Action required")'), focus: focus("fabrikam-card", fabrikamCard, true),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "tenants-list", chapter: "Tenant Management",
      caption: "Tenants lists every tenant. The list view adds plan, last backup and a Drift column.",
      action: "Open Tenants and switch to the list view.",
      ready: ready(table), focus: focus("tenant-table", table),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "check-drift", chapter: "Check drift across tenants",
      caption: "Check all compares each tenant’s two newest backups. It reads backups only and changes nothing.",
      action: "Run Check all and read the drift per tenant.",
      ready: ready(table + ' button:not([disabled]):has-text("Check all")'), focus: focus("drift-results", table),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "select-tenants", chapter: "Select tenants",
      caption: "Select tenants to act on several at once. The bar above shows how many are selected.",
      action: "Select Fabrikam and Northwind.",
      ready: ready(table), focus: focus("selection-bar", selectionBar, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "tag-selected", chapter: "Tag Selected",
      caption: "Tag Selected sets the same tags on every selected tenant. Choose a tag and save.",
      action: "Open Tag Selected, choose Production and save.",
      ready: ready(tagDialog), focus: focus("tag-dialog", tagDialog, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "tags-applied", chapter: "Tags applied",
      caption: "Both tenants now carry the Production tag, saved with each tenant’s details.",
      action: "Read the new tags in the list.",
      ready: { ...ready(table + ' tr:has-text("Northwind"):has-text("Production")'), forbidSelectors: [tagDialog] },
      focus: focus("tags-applied", table),
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "tenant-cards",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const nav = page.locator("aside")
  const rows = page.locator(table + " tbody tr")
  const row = (/** @type {string} */ name) => rows.filter({ hasText: name })

  await step("fleet-summary", undefined, async () => {
    await smoothScrollTo(page, page.getByText("Tenants connected", { exact: true }))
    await delay(4000)
    await smoothScrollTo(page, page.getByText("Automatic backups on", { exact: true }))
    await delay(4500)
  })

  await step("tenant-cards", () => smoothScrollTo(page, page.locator(fabrikamCard)), async () => {
    await smoothScrollTo(page, page.locator(fabrikamCard).getByText(/^Last automatic backup attempt failed/))
    await delay(5000)
    await smoothScrollTo(page, page.locator('div.grid > section:has(h2:text-is("Northwind"))').getByText("No automatic backups", { exact: true }))
    await delay(4500)
  })

  await step("tenants-list", async () => {
    await click(nav.getByRole("link", { name: "Tenants", exact: true }), "Open Tenants")
    await click(page.getByRole("button", { name: "List view", exact: true }), "Switch to the list view")
  }, async () => {
    await smoothScrollTo(page, page.locator(table + " thead"))
    await delay(6000)
  })

  await step("check-drift", undefined, async () => {
    await click(page.locator(table).getByRole("button", { name: "Check all" }), "Check drift on every tenant")
    await row("Northwind").getByText(/change/).first().waitFor({ timeout: 15_000 })
    await page.locator(table + ' button:not([disabled]):has-text("Check all")').waitFor()
    await smoothScrollTo(page, row("Contoso"))
    await delay(4000)
    await smoothScrollTo(page, row("Fabrikam"))
    await delay(3500)
  })

  await step("select-tenants", undefined, async () => {
    await click(page.getByRole("checkbox", { name: "Select Fabrikam", exact: true }), "Select Fabrikam")
    await delay(800)
    await click(page.getByRole("checkbox", { name: "Select Northwind", exact: true }), "Select Northwind")
    await page.locator(selectionBar).getByText("2 tenants selected", { exact: true }).waitFor()
    await smoothScrollTo(page, page.locator(selectionBar).getByRole("button", { name: "Tag Selected" }))
    await delay(4500)
  })

  await step("tag-selected", () => click(page.locator(selectionBar).getByRole("button", { name: "Tag Selected" }), "Open Tag Selected"), async () => {
    const dialog = page.locator(tagDialog)
    await delay(2500)
    await click(dialog.locator("div.grid").getByText("Production", { exact: true }), "Choose the Production tag")
    await dialog.getByText("Current Tags (1)", { exact: true }).waitFor()
    await delay(3000)
    await smoothScrollTo(page, dialog.getByRole("button", { name: "Save Tags", exact: true }))
    await delay(1500)
  })

  await step("tags-applied", async () => {
    await click(page.locator(tagDialog).getByRole("button", { name: "Save Tags", exact: true }), "Save the tags")
    await page.locator(tagDialog).waitFor({ state: "detached" })
  }, async () => {
    await smoothScrollTo(page, row("Fabrikam").getByText("Production", { exact: true }))
    await delay(4000)
    await smoothScrollTo(page, row("Northwind").getByText("Production", { exact: true }))
    await delay(4000)
  })
}
