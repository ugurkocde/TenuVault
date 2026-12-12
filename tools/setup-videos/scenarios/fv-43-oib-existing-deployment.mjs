import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/oib-existing-deployment.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-43",
  slug: "fv-43-oib-existing-deployment",
  title: "Update an existing OpenIntuneBaseline deployment",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "oib-existing-deployment",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/oib/ExistingDeployment.tsx",
    "src/renderer/components/oib/PolicySettings.tsx",
    "src/renderer/components/oib/ReviewDeploy.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated OpenIntuneBaseline update",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for OpenIntuneBaseline update.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Update an existing OpenIntuneBaseline deployment",
    subtitleLines: ["Compare policy versions and review an in-place update."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Compare the deployment again after updating the selected policy."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "choose-platform", chapter: "Choose the platform",
      caption: "Existing Deployment compares the tenant’s deployed policies with the selected OIB release.",
      action: "Choose the platform.",
      ready: { selector: "[role=\"group\"][aria-label=\"Operating systems\"]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "choose-platform", selector: "[role=\"group\"][aria-label=\"Operating systems\"]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "compare-deployments", chapter: "Compare deployed versions",
      caption: "Filter to policies with updates. The matched policy has an older version in this simulated tenant.",
      action: "Compare deployed versions.",
      ready: { selector: "[role=\"group\"][aria-label=\"Filter policies\"] button[aria-pressed=true]:has-text(\"Update available\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "compare-deployments", selector: "[role=\"group\"][aria-label=\"Filter policies\"] button[aria-pressed=true]:has-text(\"Update available\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-settings", chapter: "Inspect the setting diff",
      caption: "Show what changes compares the tenant’s current firewall value with the selected OIB release.",
      action: "Inspect the setting diff.",
      ready: { selector: "table:has(th:text-is(\"In the tenant now\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-settings", selector: "table:has(th:text-is(\"In the tenant now\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-update", chapter: "Review an in-place update",
      caption: "Select the firewall policy. An in-place update carries its existing assignments forward.",
      action: "Review an in-place update.",
      ready: { selector: "section[aria-label=\"Review customizations\"]:has-text(\"updated from the new version\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-update", selector: "section[aria-label=\"Review customizations\"]:has-text(\"updated from the new version\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "confirm-update", chapter: "Confirm the simulated update",
      caption: "Review backup options. This fixture uses the simulated backup choice and updates only one policy.",
      action: "Confirm the simulated update.",
      ready: { selector: "h3:text-is(\"Confirm the deployment\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "confirm-update", selector: "h3:text-is(\"Confirm the deployment\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-result", chapter: "Read the simulated result",
      caption: "The simulated run records one policy updated in place. Compare again to verify its version.",
      action: "Read the simulated result.",
      ready: { selector: "main :text-is(\"macOS Firewall: updated in place to macOS Firewall\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-result", selector: "main :text-is(\"macOS Firewall: updated in place to macOS Firewall\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "choose-platform",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })

  await step("choose-platform", undefined, async () => {
    await page.locator("[role=\"group\"][aria-label=\"Operating systems\"]").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("compare-deployments", async () => {
    await click(page.getByRole("button", { name: /^macOS/ }), "Compare deployed versions")
    await click(button("Compare"), "Compare deployed versions")
    await click(page.getByRole("button", { name: /^Update available/ }), "Filter to available updates")
  }, async () => {
    await page.locator("[role=\"group\"][aria-label=\"Filter policies\"] button[aria-pressed=true]:has-text(\"Update available\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("read-settings", async () => {
    await click(button("Show what changes"), "Inspect the setting diff")
  }, async () => {
    await page.locator("table:has(th:text-is(\"In the tenant now\"))").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("review-update", async () => {
    await click(page.getByRole("checkbox", { name: "Select macOS Firewall" }), "Review an in-place update")
    await click(button("Review deployment (1)"), "Review the selected update")
  }, async () => {
    await page.locator("section[aria-label=\"Review customizations\"]:has-text(\"updated from the new version\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("confirm-update", async () => {
    await click(page.getByRole("radio", { name: /^Replace the existing policy/ }), "Choose an in-place replacement")
    await click(button("Continue"), "Confirm the simulated update")
  }, async () => {
    await page.locator("h3:text-is(\"Confirm the deployment\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("read-result", async () => {
    await click(page.getByRole("checkbox", { name: /Apply the reviewed settings/ }), "Read the simulated result")
    await click(button("Back up and deploy"), "Run the simulated deployment")
  }, async () => {
    await page.locator("main :text-is(\"macOS Firewall: updated in place to macOS Firewall\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })
}
