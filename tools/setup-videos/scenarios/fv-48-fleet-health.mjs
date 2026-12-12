import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/fleet-health.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-48",
  slug: "fv-48-fleet-health",
  title: "Review fleet health and a bulk action",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "fleet-health",
  expectedDialogs: ["Start backups?"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/OverviewPage.tsx",
    "src/portal/app/portal/tenants/page.tsx",
    "src/shared/plans.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated fleet health and bulk action preview",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for fleet health and bulk action preview.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review fleet health and a bulk action",
    subtitleLines: ["Compare tenant coverage and review a bulk backup."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Check the selected tenants before confirming a bulk action."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "read-fleet-coverage", chapter: "Read fleet coverage",
      caption: "All tenants summarizes how many tenants are signed in, licensed, and covered by automatic backups.",
      action: "Read fleet coverage.",
      ready: { selector: "main :text-is(\"Tenants connected\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-fleet-coverage", selector: "main :text-is(\"Tenants connected\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "compare-health", chapter: "Compare tenant health",
      caption: "Compare the schedule and last-run state with the tenant that still needs a sign-in.",
      action: "Compare tenant health.",
      ready: { selector: "main button:has(h2:text-is(\"Demo Tenant C\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "compare-health", selector: "main button:has(h2:text-is(\"Demo Tenant C\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "select-tenants", chapter: "Select eligible tenants",
      caption: "Open Tenant Management and select the two signed-in demo tenants for a bulk backup review.",
      action: "Select eligible tenants.",
      ready: { selector: "[data-selection-bar]:has-text(\"2 tenants selected\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "select-tenants", selector: "[data-selection-bar]:has-text(\"2 tenants selected\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-bulk-action", chapter: "Review the bulk backup",
      caption: "Backup Selected opens the simulated review. The confirmation says backups would run one at a time.",
      action: "Review the bulk backup.",
      ready: { selector: "[role=\"alertdialog\"]:has-text(\"Start backups?\"), [role=\"dialog\"]:has-text(\"Start backups?\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-bulk-action", selector: "[role=\"alertdialog\"]:has-text(\"Start backups?\"), [role=\"dialog\"]:has-text(\"Start backups?\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "cancel-review", chapter: "Close the review",
      caption: "Cancel to return to the selected tenants. This walkthrough stops before starting any backup.",
      action: "Close the review.",
      ready: { selector: "[data-selection-bar]:has-text(\"2 tenants selected\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "cancel-review", selector: "[data-selection-bar]:has-text(\"2 tenants selected\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-fleet-coverage",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  const link = (/** @type {string} */ name) => page.getByRole("link", { name, exact: true })

  await step("read-fleet-coverage", undefined, async () => {
    await page.locator("main :text-is(\"Tenants connected\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("compare-health", async () => {
    await page.getByText("Not signed in", { exact: true }).last().scrollIntoViewIfNeeded()
  }, async () => {
    await page.locator("main button:has(h2:text-is(\"Demo Tenant C\"))").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("select-tenants", async () => {
    await click(link("Tenants"), "Select eligible tenants")
    await click(page.getByRole("checkbox", { name: "Select Demo Tenant A", exact: true }).first(), "Select the first demo tenant")
    await click(page.getByRole("checkbox", { name: "Select Demo Tenant B", exact: true }).first(), "Select the second demo tenant")
  }, async () => {
    await page.locator("[data-selection-bar]:has-text(\"2 tenants selected\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("review-bulk-action", async () => {
    await click(button("Backup Selected"), "Review the bulk backup")
  }, async () => {
    await page.locator("[role=\"alertdialog\"]:has-text(\"Start backups?\"), [role=\"dialog\"]:has-text(\"Start backups?\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("cancel-review", async () => {
    await click(button("Cancel"), "Close the review")
  }, async () => {
    await page.locator("[data-selection-bar]:has-text(\"2 tenants selected\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })
}
