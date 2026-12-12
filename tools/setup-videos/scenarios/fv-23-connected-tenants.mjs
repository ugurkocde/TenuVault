import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/connected-tenants.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-23",
  slug: "fv-23-connected-tenants",
  title: "Manage connected tenants",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "connected-tenants",
  expectedDialogs: ["Manage Tags for Demo Tenant B", "Remove Demo Tenant C from TenuVault?"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/OverviewPage.tsx",
    "src/portal/app/portal/tenants/page.tsx",
    "src/portal/components/tenants/tag-management-modal.tsx",
    "src/renderer/components/TenantSwitcher.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated tenant data and connection states",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for tenant data and connection states.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Manage connected tenants",
    subtitleLines: ["Find, tag, and switch between tenant connections."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Use All tenants to find connections that need attention."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-tenants", chapter: "Find tenant management",
      caption: "Tenant Management lists connected tenants. Connect tenant starts the setup flow.",
      action: "Find tenant management.",
      ready: { selector: "main h1:text-is(\"Tenant Management\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "open-tenants", selector: "main h1:text-is(\"Tenant Management\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "filter-tenants", chapter: "Search tenant rows",
      caption: "Filter by name to narrow the list to your pilot tenant.",
      action: "Search tenant rows.",
      ready: { selector: "main h3:has-text(\"Demo Tenant B\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "filter-tenants", selector: "main h3:has-text(\"Demo Tenant B\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-tags", chapter: "Organize with tags",
      caption: "Manage Tags shows the tenant’s existing tags and lets you draft changes.",
      action: "Organize with tags.",
      ready: { selector: "[role=\"dialog\"]:has-text(\"Manage Tags for Demo Tenant B\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-tags", selector: "[role=\"dialog\"]:has-text(\"Manage Tags for Demo Tenant B\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "switch-tenant", chapter: "Switch the active tenant",
      caption: "Choose a tenant from the sidebar. It becomes the active tenant for tenant-scoped pages.",
      action: "Switch the active tenant.",
      ready: { selector: "aside button[aria-label^=\"Switch tenant. Current: Demo Tenant B\"]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "switch-tenant", selector: "main h1:text-is(\"Tenant Management\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-disconnected", chapter: "Review connection coverage",
      caption: "All tenants shows which connection needs a sign-in. Reconnect from the Sign-in section in Settings.",
      action: "Review connection coverage.",
      ready: { selector: "main button:has(h2:text-is(\"Demo Tenant C\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "inspect-disconnected", selector: "main button:has(h2:text-is(\"Demo Tenant C\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-removal", chapter: "Review the effect of removing a tenant",
      caption: "Removing a tenant signs it out, stops its scheduled backups, and frees its license slot. Existing backups stay in storage.",
      action: "Inspect the removal confirmation for the disconnected demo tenant.",
      ready: { selector: ':is([role="dialog"], [role="alertdialog"]):has-text("Remove Demo Tenant C from TenuVault?")', timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-removal", selector: ':is([role="dialog"], [role="alertdialog"]):has-text("Remove Demo Tenant C from TenuVault?")', highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "open-tenants",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  const link = (/** @type {string} */ name) => page.getByRole("link", { name, exact: true })
  const menuItem = (/** @type {string} */ name) => page.getByRole("menuitem", { name, exact: true })

  await step("open-tenants", undefined, async () => {
    await page.locator("main h1:text-is(\"Tenant Management\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("filter-tenants", async () => {
    await page.getByRole("textbox", { name: "Search tenants" }).fill("Demo Tenant B")
  }, async () => {
    await page.locator("main h3:has-text(\"Demo Tenant B\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("review-tags", async () => {
    await click(button("Tenant actions: Demo Tenant B"), "Organize with tags")
    await click(menuItem("Manage Tags"), "Open tag management")
  }, async () => {
    await page.locator("[role=\"dialog\"]:has-text(\"Manage Tags for Demo Tenant B\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("switch-tenant", async () => {
    await click(button("Cancel"), "Switch the active tenant")
    await click(page.getByRole("button", { name: /^Switch tenant/ }), "Open the tenant switcher")
    await click(page.getByRole("menuitem", { name: /^Demo Tenant B/ }), "Switch to the pilot tenant")
  }, async () => {
    await page.locator("aside button[aria-label^=\"Switch tenant. Current: Demo Tenant B\"]").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("inspect-disconnected", async () => {
    await click(link("All tenants"), "Review connection coverage")
  }, async () => {
    await page.locator("main button:has(h2:text-is(\"Demo Tenant C\"))").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("review-removal", async () => {
    await click(link("Tenants"), "Return to Tenant Management")
    await page.getByRole("textbox", { name: "Search tenants" }).fill("Demo Tenant C")
    await click(button("Tenant actions: Demo Tenant C"), "Open actions for the disconnected tenant")
    await click(menuItem("Delete Tenant"), "Review tenant removal")
  }, async () => {
    await delay(7_000)
  })
}
