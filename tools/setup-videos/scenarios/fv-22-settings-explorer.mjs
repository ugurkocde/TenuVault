import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadSettingsExplorerFixture as loadFixture } from "../lib/fixtures/settings-explorer.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

const search = 'section[aria-label="Catalog search"]'
const details = 'section[aria-label="Setting details"]'
const usage = `${details} section:has(> div > h3:text-is("Where this is configured in your tenant"))`
const setting = "Allow Realtime Monitoring"

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 24) {
  return { id, selector, crop16x9: true, crop9x16: true, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-22",
  slug: "fv-22-settings-explorer",
  title: "Find a setting in Settings Explorer",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "settings-explorer",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["search-catalog", "open-setting", "scan-tenant"],
  },
  sourceAnchors: [
    "src/renderer/pages/SettingsExplorerPage.tsx",
    "src/shared/intune/settings-explorer.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Find a setting in Settings Explorer",
    subtitleLines: ["Search the catalog, then see which policies configure a setting."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Check values before you change a policy",
    subtitleLines: ["The scan only reads the tenant. Rescan after policy changes."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "search-catalog", chapter: "Search the catalog",
      caption: "Open Settings Explorer and search the catalog. Every word must match the name, description, category or ID.",
      action: "Type a search for real-time protection settings and read the results.",
      ready: ready(`${search} ul[aria-label="Settings"] li`),
      focus: focus("settings-search", search),
      holdSeconds: 2.5, verticalHoldSeconds: 0.5, resultProvenance: "fixture",
    },
    {
      id: "filter-platform", chapter: "Narrow by platform",
      caption: "Choose a platform to narrow the list. Here, only Windows device settings stay.",
      action: "Filter the results to Windows device settings.",
      ready: ready(`${search} select[aria-label="Platform"]`),
      focus: focus("settings-platform", search),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "open-setting", chapter: "Read a setting",
      caption: "Select a setting to read its description, full category path, options and setting ID.",
      action: "Open Allow Realtime Monitoring and read its details.",
      ready: ready(`${details} h2:text-is("${setting}")`),
      focus: focus("setting-details", details),
      holdSeconds: 2.5, verticalHoldSeconds: 0.5, resultProvenance: "fixture",
    },
    {
      id: "scan-tenant", chapter: "Scan the tenant",
      caption: "Select Scan tenant to see which policies configure this setting. The scan only reads the tenant.",
      action: "Scan the tenant and read the policies, values and assignment status.",
      ready: ready(`${usage} button:text-is("Scan tenant")`),
      focus: focus("setting-usage", usage),
      holdSeconds: 2.5, verticalHoldSeconds: 0.5, resultProvenance: "fixture",
    },
    {
      id: "spot-difference", chapter: "Spot a different value",
      caption: "A row marked Different value sets something other than the most common value. Review it in Intune.",
      action: "Point out the kiosk policy that turns real-time monitoring off.",
      ready: ready(`${usage} li:has-text("Different value")`),
      focus: focus("setting-difference", `${usage} ul`),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "configured-only", chapter: "Show configured settings",
      caption: "Turn on Configured in tenant to list only the settings the saved scan found in your policies.",
      action: "Clear the search, turn on Configured in tenant and read the shorter list.",
      ready: ready(`${search} ul[aria-label="Settings"] li`),
      focus: focus("configured-settings", search),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "scan-tenant",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const catalog = page.locator(search)
  const list = catalog.getByRole("list", { name: "Settings", exact: true })
  const query = catalog.getByRole("searchbox", { name: "Search settings", exact: true })
  const platform = catalog.getByRole("combobox", { name: "Platform", exact: true })
  const panel = page.locator(details)
  const tenantUsage = page.locator(usage)
  const count = (/** @type {number} */ total) => catalog.getByRole("status").filter({ hasText: new RegExp("^" + total + " settings$") }).waitFor()

  await step("search-catalog", undefined, async () => {
    await observe()
    await delay(1500)
    await click(query, "Focus the catalog search")
    await query.pressSequentially("real-time", { delay: 90 })
    await count(6)
    await observe()
    await delay(4500)
  })

  await step("filter-platform", undefined, async () => {
    await observe()
    await delay(1500)
    await platform.selectOption({ label: "Windows device" })
    await count(4)
    await observe()
    await delay(4500)
  })

  await step("open-setting", () => click(list.getByRole("button", { name: new RegExp("^" + setting) }), "Open the setting"), async () => {
    await panel.getByRole("heading", { name: "Options", exact: true }).waitFor()
    await observe()
    await delay(3200)
    await smoothScrollTo(page, panel.getByRole("heading", { name: "Setting ID", exact: true }))
    await observe()
    await delay(3000)
  })

  await step("scan-tenant", () => smoothScrollTo(page, tenantUsage), async () => {
    await observe()
    await delay(2200)
    await click(tenantUsage.getByRole("button", { name: "Scan tenant", exact: true }), "Scan the tenant")
    await tenantUsage.getByText("Contoso - Kiosk Exceptions", { exact: true }).waitFor({ timeout: 15_000 })
    await smoothScrollTo(page, tenantUsage.getByText(/^OpenIntuneBaseline: set to/))
    await observe()
    await delay(4500)
  })

  await step("spot-difference", () => smoothScrollTo(page, tenantUsage.getByText("Unassigned", { exact: true })), async () => {
    await observe()
    await delay(5000)
  })

  await step("configured-only", async () => {
    await smoothScrollTo(page, query)
    await click(query, "Select the search box")
    await query.fill("")
    await platform.selectOption({ label: "All platforms" })
    await count(10)
  }, async () => {
    await observe()
    await delay(1500)
    await click(catalog.getByRole("checkbox", { name: "Configured in tenant" }), "Turn on Configured in tenant")
    await count(3)
    await observe()
    await delay(4500)
  })
}
