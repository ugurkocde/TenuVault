import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
import { loadGovernanceFixture } from "../lib/fixtures/governance.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

export const loadFixture = () => loadGovernanceFixture("/portal/governance/standards")

const libraryCard = 'section[aria-label="Golden standards"]'
const newStandardForm = `${libraryCard} form`
const adoptionsCard = 'section[aria-label="Adoptions"]'
const portfolioCard = 'section[aria-label="Adoption portfolio"]'
const policyExports = JSON.stringify([{
  name: "Edge browser security", platforms: "windows10", technologies: "mdm",
  settings: [
    { settingInstance: { settingDefinitionId: "device_vendor_msft_policy_config_microsoft_edge~policy~microsoft_edge~smartscreen_smartscreenenabled" } },
    { settingInstance: { settingDefinitionId: "device_vendor_msft_policy_config_microsoft_edge~policy~microsoft_edge~smartscreen_preventsmartscreenpromptoverride" } },
  ],
}], null, 2)

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true, forbidSelectors: ["main .animate-pulse"] }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 28) {
  return { id, selector, crop16x9: false, crop9x16: false, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-32",
  slug: "fv-32-golden-standards",
  title: "Publish a golden standard and adopt it per customer",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "governance",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/hubs.ts",
    "src/renderer/features/standards/GoldenStandardsTab.tsx",
    "src/renderer/features/standards/StandardsTab.tsx",
    "src/renderer/features/standards/StandardsLibrary.tsx",
    "src/renderer/features/standards/AdoptionPanel.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Publish and adopt golden standards",
    subtitleLines: ["Publish a versioned standard, then move each customer to it through review."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "A new version never changes a customer by itself",
    subtitleLines: ["Each customer moves through a reviewed change set."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "read-library", chapter: "Golden standards",
      caption: "Golden standards keeps immutable versions with their source and change notes. What changed compares a version with the one before.",
      action: "Read the library and compare Secure Workstation v2 with v1.",
      ready: ready(`${libraryCard}:has-text("Secure Workstation v2")`), focus: focus("standards-library", libraryCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "new-standard", chapter: "New standard",
      caption: "In New standard, enter a key and name, keep Settings Catalog exports as the source, and paste the policy exports.",
      action: "Start the Edge Browser Security standard from Settings Catalog exports.",
      ready: ready(`${newStandardForm}:has-text("New standard")`), focus: focus("new-standard-form", newStandardForm, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "add-parameter", chapter: "Parameters",
      caption: "Tenant-specific values become parameters. Add a parameter appends one entry to the JSON below, which stays editable.",
      action: "Add an integer parameter and write the change notes.",
      ready: ready(newStandardForm), focus: focus("standard-parameters", newStandardForm, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "publish-standard", chapter: "Publish",
      caption: "Select Publish standard. The version is stored without tenant evidence and can be adopted for each customer.",
      action: "Publish the standard and find it in the library.",
      ready: ready(`${newStandardForm} button:text-is("Publish standard")`), focus: focus("published-standard", libraryCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "configure-adoption", chapter: "Adopt for a customer",
      caption: "A customer keeps its adopted version. Configure for the new version starts the upgrade with the customer’s own parameters and overlay.",
      action: "Open the Secure Workstation adoption and configure it for v2.",
      ready: ready(`${adoptionsCard} button:text-is("Configure for Secure Workstation v2")`), focus: focus("adoption-configuration", adoptionsCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "preview-adoption", chapter: "Preview effective settings",
      caption: "Preview effective settings shows the changes per policy. Create change set then sends them through review before anything is written.",
      action: "Preview the effective settings for v2.",
      ready: ready(`${adoptionsCard} button:text-is("Preview effective settings")`), focus: focus("adoption-preview", adoptionsCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "adoption-portfolio", chapter: "Adoption across customers",
      caption: "Load portfolio shows each customer’s adopted version, pending upgrade and deviation. Unassessed deviation is never shown as 0.",
      action: "Load the adoption portfolio.",
      ready: ready(`${portfolioCard}:has(td:text-is("Northwind Traders"))`), focus: focus("adoption-portfolio", portfolioCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "publish-standard",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const library = page.locator(libraryCard)
  const form = page.locator(newStandardForm)
  const adoptions = page.locator(adoptionsCard)
  const portfolio = page.locator(portfolioCard)
  const parameterFields = form.locator("fieldset").filter({ hasText: "Add a parameter" })

  await step("read-library", undefined, async () => {
    await page.getByRole("heading", { name: "Governance", exact: true }).first().waitFor()
    await observe()
    await delay(2400)
    const v2 = library.locator("li").filter({ hasText: "Secure Workstation v2" })
    await click(v2.getByRole("button", { name: "What changed", exact: true }), "Compare v2 with v1")
    await v2.getByText(/^Parameter Screen lock \(minutes\)/).waitFor()
    await observe()
    await delay(3200)
  })

  await step("new-standard", () => smoothScrollTo(page, form), async () => {
    const key = form.getByLabel("Key (lowercase, hyphens)", { exact: true })
    await click(key, "Enter the key")
    await key.pressSequentially("edge-browser-security", { delay: 35 })
    const name = form.getByLabel("Name", { exact: true }).first()
    await click(name, "Enter the name")
    await name.pressSequentially("Edge Browser Security", { delay: 35 })
    const reference = form.getByLabel("Source reference", { exact: true })
    await click(reference, "Enter the source reference")
    await reference.pressSequentially("Settings Catalog exports, Contoso security team", { delay: 20 })
    const policies = form.getByLabel("Policies (JSON array of Settings Catalog exports)", { exact: true })
    await click(policies, "Paste the policy exports")
    await policies.fill(policyExports)
    await observe()
    await delay(2600)
  })

  await step("add-parameter", () => smoothScrollTo(page, parameterFields), async () => {
    const name = parameterFields.getByLabel("Name", { exact: true })
    await click(name, "Enter the parameter name")
    await name.pressSequentially("idle-signout-minutes", { delay: 30 })
    const label = parameterFields.getByLabel("Label", { exact: true })
    await click(label, "Enter the parameter label")
    await label.pressSequentially("Idle sign-out (minutes)", { delay: 30 })
    await parameterFields.locator("label", { has: page.locator('span:text-is("Type")') }).locator("select").selectOption("integer")
    const fallback = parameterFields.getByLabel("Default (optional)", { exact: true })
    await click(fallback, "Enter the default")
    await fallback.pressSequentially("30", { delay: 60 })
    await click(parameterFields.getByRole("button", { name: "Add parameter to the JSON below", exact: true }), "Add the parameter")
    const parameters = form.getByLabel(/^Parameters \(JSON array/)
    await page.waitForFunction(
      element => element instanceof HTMLTextAreaElement && element.value.includes("idle-signout-minutes"),
      await parameters.elementHandle(), { timeout: 10_000 },
    )
    await smoothScrollTo(page, parameters)
    await observe()
    await delay(2800)
    const notes = form.getByLabel("Change notes", { exact: true })
    await smoothScrollTo(page, notes)
    await click(notes, "Write the change notes")
    await notes.pressSequentially("SmartScreen on and enforced for every managed browser.", { delay: 22 })
    await observe()
    await delay(1600)
  })

  await step("publish-standard", undefined, async () => {
    await observe()
    await click(form.getByRole("button", { name: "Publish standard", exact: true }), "Publish the standard")
    await library.locator("li").filter({ hasText: "Edge Browser Security v1" }).waitFor()
    await smoothScrollTo(page, library.locator("li").filter({ hasText: "Edge Browser Security v1" }))
    await observe()
    await delay(3200)
  })

  await step("configure-adoption", async () => {
    await smoothScrollTo(page, adoptions)
    await click(adoptions.getByRole("button", { name: /^Secure Workstation/ }), "Open the Secure Workstation adoption")
    await adoptions.getByRole("button", { name: "Configure for Secure Workstation v2", exact: true }).waitFor()
  }, async () => {
    const configure = adoptions.getByRole("button", { name: "Configure for Secure Workstation v2", exact: true })
    await smoothScrollTo(page, configure)
    await observe()
    await delay(1800)
    await click(configure, "Configure the adoption for v2")
    await adoptions.getByText(/Configured: v2\./).waitFor()
    await smoothScrollTo(page, adoptions.getByText(/Configured: v2\./))
    await observe()
    await delay(2600)
    await smoothScrollTo(page, adoptions.getByText("Customer policy for each standard policy", { exact: true }))
    await observe()
    await delay(2800)
  })

  await step("preview-adoption", () => smoothScrollTo(page, adoptions.getByRole("button", { name: "Preview effective settings", exact: true })), async () => {
    await observe()
    await click(adoptions.getByRole("button", { name: "Preview effective settings", exact: true }), "Preview the effective settings")
    await adoptions.getByText(/Nothing is written until a change set is approved/).waitFor()
    await smoothScrollTo(page, adoptions.getByText("Changes from the adopted version", { exact: true }))
    await observe()
    await delay(3000)
    await smoothScrollTo(page, adoptions.getByRole("button", { name: "Create change set", exact: true }))
    await observe()
    await delay(2800)
  })

  await step("adoption-portfolio", async () => {
    await smoothScrollTo(page, portfolio)
    await click(portfolio.getByRole("button", { name: "Load portfolio", exact: true }), "Load the adoption portfolio")
    await portfolio.getByRole("cell", { name: "Northwind Traders" }).waitFor()
  }, async () => {
    await smoothScrollTo(page, portfolio.locator("table"))
    await observe()
    await delay(3200)
  })
}
