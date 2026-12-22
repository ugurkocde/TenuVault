import { setTimeout as delay } from "node:timers/promises"
export { loadConnectedTenantsFixture as loadFixture } from "../lib/fixtures/connected-tenants.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const content = "main div.p-8.space-y-8"
const grid = `${content} > div.grid`
const card = (/** @type {number} */ id) => `${grid} [data-tenant-card="${id}"]`
const selectionBar = `${content} [data-selection-bar]`
const tagTitle = "Manage Tags for Contoso"
const tagDialog = '[role="dialog"]:has(h2:has-text("Manage Tags for Contoso"))'
const removeTitle = "Remove Northwind Traders from TenuVault?"
const removeDialog = '[role="alertdialog"]:has(h2:text-is("Remove Northwind Traders from TenuVault?")), [role="dialog"]:has(h2:text-is("Remove Northwind Traders from TenuVault?"))'
const switcherMenu = '[role="menu"]:has-text("Connect a tenant")'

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
  id: "FV-23",
  slug: "fv-23-connected-tenants",
  title: "Manage connected tenants",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "connected-tenants",
  expectedDialogs: [tagTitle, removeTitle],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["tenant-overview", "tag-tenant", "switch-tenant"],
  },
  sourceAnchors: [
    "src/portal/app/portal/tenants/page.tsx",
    "src/portal/components/tenants/tag-management-modal.tsx",
    "src/renderer/components/TenantSwitcher.tsx",
    "src/renderer/pages/OverviewPage.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Manage connected tenants",
    subtitleLines: ["Find, tag, select, switch and remove the tenants you work with."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Every tenant in one place",
    subtitleLines: ["Community covers one tenant, Pro two, and MSP the number of tenants you subscribe to."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "tenant-overview", chapter: "Tenant Management",
      caption: "Tenant Management lists every connected tenant with its live counts, backup storage and last sync.",
      action: "Show the three tenants with their status dots and sync state.",
      ready: ready(`${card(3)}:has-text("Northwind Traders")`), focus: focus("tenant-grid", grid),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "search-tenants", chapter: "Find a tenant",
      caption: "Search by name or domain to find one tenant in a long list.",
      action: "Search for a tenant by its domain.",
      ready: ready(`${grid}:not(:has([data-tenant-card="1"]))`), focus: focus("tenant-search", content),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "tag-tenant", chapter: "Tag tenants",
      caption: "Use Manage Tags to group tenants, for example by stage or region.",
      action: "Add tags to Contoso and save them.",
      ready: ready(tagDialog), focus: focus("tag-dialog", tagDialog, 16),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "select-tenants", chapter: "Act on several tenants",
      caption: "Select tenants to back up or tag several at once. Bulk backup needs the MSP plan.",
      action: "Select two tenants and show the selection bar.",
      ready: ready(`${selectionBar}:has-text("2 tenants selected")`), focus: focus("tenant-selection", content),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "switch-tenant", chapter: "Switch tenants",
      caption: "The tenant switcher picks the tenant every page works on, and connects another tenant.",
      action: "Open the tenant switcher in the sidebar.",
      ready: ready(switcherMenu), focus: focus("tenant-switcher", switcherMenu, 120),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "remove-tenant", chapter: "Remove a tenant",
      caption: "Remove a tenant to sign out, stop its schedule and free its license slot. Its backups are kept.",
      action: "Open the remove confirmation for Northwind Traders and cancel it.",
      ready: ready(removeDialog), focus: focus("remove-dialog", removeDialog, 16),
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "tenant-overview",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const main = page.locator(content)
  const search = main.getByRole("textbox", { name: "Search tenants" })
  const tags = page.locator(tagDialog)
  const contoso = page.locator(card(1))

  await step("tenant-overview", undefined, async () => {
    await observe()
    await delay(8000)
  })

  await step("search-tenants", async () => {
    await click(search, "Search the tenants")
    await search.pressSequentially("northwind", { delay: 80 })
  }, async () => {
    await observe()
    await delay(5500)
  })

  await step("tag-tenant", async () => {
    await search.fill("")
    await contoso.waitFor()
    await click(contoso.getByRole("button", { name: "Tenant actions: Contoso", exact: true }), "Open the Contoso actions")
    await click(page.getByRole("menuitem", { name: "Manage Tags" }), "Manage the Contoso tags")
  }, async () => {
    await observe()
    await delay(2500)
    for (const tag of ["Compliance", "Europe"]) {
      await click(tags.locator("div.grid").getByText(tag, { exact: true }), "Add the " + tag + " tag")
      await delay(900)
    }
    await tags.getByText("Current Tags (3)", { exact: true }).waitFor()
    await observe()
    await delay(3000)
  })

  await step("select-tenants", async () => {
    await click(tags.getByRole("button", { name: "Save Tags", exact: true }), "Save the tags")
    await tags.waitFor({ state: "hidden" })
    await contoso.getByText("Europe", { exact: true }).waitFor()
    await delay(1500)
    await click(page.locator(card(2)).getByRole("checkbox", { name: "Select Fabrikam" }), "Select Fabrikam")
    await click(page.locator(card(3)).getByRole("checkbox", { name: "Select Northwind Traders" }), "Select Northwind Traders")
  }, async () => {
    await observe()
    await delay(7000)
  })

  await step("switch-tenant", async () => {
    await page.keyboard.press("Escape")
    await page.locator(selectionBar).getByText("Select tenants to back up or tag several at once").waitFor()
    await click(page.locator('aside button[aria-label^="Switch tenant. Current:"]'), "Open the tenant switcher")
  }, async () => {
    await observe()
    await delay(6500)
  })

  await step("remove-tenant", async () => {
    await page.keyboard.press("Escape")
    await page.locator(switcherMenu).waitFor({ state: "hidden" })
    await click(page.locator(card(3)).getByRole("button", { name: "Tenant actions: Northwind Traders", exact: true }), "Open the Northwind Traders actions")
    await click(page.getByRole("menuitem", { name: "Delete Tenant" }), "Remove Northwind Traders")
  }, async () => {
    await observe()
    await delay(7000)
  })
  const dialog = page.locator(removeDialog)
  await click(dialog.getByRole("button", { name: "Cancel", exact: true }), "Keep the tenant")
  await dialog.waitFor({ state: "hidden" })
}
