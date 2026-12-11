import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/settings-explorer.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-22",
  slug: "fv-22-settings-explorer",
  title: "Find configured settings and divergent values",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "settings-explorer",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsExplorerPage.tsx",
    "src/shared/intune/settings-explorer.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated catalog and scan timestamp",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for catalog and scan timestamp.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Find configured settings and divergent values",
    subtitleLines: ["Search the catalog and see where a setting is configured."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Check the saved scan time before investigating a policy in Intune."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "browse-catalog", chapter: "Browse the catalog",
      caption: "Search by keyword, or narrow the catalog by category and platform.",
      action: "Browse the catalog.",
      ready: { selector: "section[aria-label=\"Catalog search\"] ul[aria-busy=false]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "browse-catalog", selector: "section[aria-label=\"Catalog search\"] ul[aria-busy=false]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "search-settings", chapter: "Search by keyword",
      caption: "Search for firewall and see matching catalog definitions.",
      action: "Search by keyword.",
      ready: { selector: "ul[aria-label=\"Settings\"][aria-busy=false]:has-text(\"Firewall notifications\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "search-settings", selector: "ul[aria-label=\"Settings\"][aria-busy=false]:has-text(\"Firewall notifications\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "filter-tenant", chapter: "Filter to configured settings",
      caption: "Configured in tenant narrows the results to settings in the saved tenant scan.",
      action: "Filter to configured settings.",
      ready: { selector: "ul[aria-label=\"Settings\"][aria-busy=false]:not(:has-text(\"Firewall notifications\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "filter-tenant", selector: "ul[aria-label=\"Settings\"][aria-busy=false]:not(:has-text(\"Firewall notifications\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-usage", chapter: "Read saved usage",
      caption: "The simulated scan timestamp shows how old the evidence is. The standard and pilot policies configure different values.",
      action: "Read saved usage.",
      ready: { selector: "section[aria-label=\"Setting details\"]:has-text(\"Saved scan:\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "inspect-usage", selector: "section[aria-label=\"Setting details\"]:has-text(\"Saved scan:\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-admin-link", chapter: "Find the source policy",
      caption: "Review the policy links. Use the Intune link in normal use to inspect the policy in the admin center.",
      action: "Find the source policy.",
      ready: { selector: "li:has-text(\"Workstation pilot\"):has(a)", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "find-admin-link", selector: "li:has-text(\"Workstation pilot\"):has(a)", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "browse-catalog",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {

  await step("browse-catalog", undefined, async () => {
    await page.locator("section[aria-label=\"Catalog search\"] ul[aria-busy=false]").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("search-settings", async () => {
    await page.getByRole("searchbox", { name: "Search settings" }).fill("firewall")
    await page.waitForURL(/q=firewall/)
  }, async () => {
    await page.locator("ul[aria-label=\"Settings\"][aria-busy=false]:has-text(\"Firewall notifications\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("filter-tenant", async () => {
    await click(page.getByRole("checkbox", { name: "Configured in tenant" }), "Filter to settings in the saved scan")
  }, async () => {
    await page.locator("ul[aria-label=\"Settings\"][aria-busy=false]:not(:has-text(\"Firewall notifications\"))").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("inspect-usage", async () => {
    await click(page.getByRole("button", { name: /^Firewall state/ }), "Read saved usage")
  }, async () => {
    await page.locator("section[aria-label=\"Setting details\"]:has-text(\"Saved scan:\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("find-admin-link", undefined, async () => {
    await page.locator("li:has-text(\"Workstation pilot\"):has(a)").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })
}
