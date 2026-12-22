import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
import { loadGovernanceFixture } from "../lib/fixtures/governance.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

export const loadFixture = () => loadGovernanceFixture("/portal/governance/customizations")

const customizationsCard = 'section[aria-label="Organization customizations"]'
const registerCard = 'section[aria-label="Accepted deviations"]'
const newTitle = "XTS-AES 128-bit on older laptops"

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
  id: "FV-31",
  slug: "fv-31-deviations",
  title: "Document customizations and review accepted deviations",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "governance",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/hubs.ts",
    "src/renderer/features/standards/CustomizationsTab.tsx",
    "src/renderer/features/standards/CustomizationsPanel.tsx",
    "src/renderer/features/governance/DeviationsTab.tsx",
    "src/renderer/features/governance/model.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Document what you do differently",
    subtitleLines: ["Record a customization, then review every accepted deviation in one register."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Re-review expired deviations first",
    subtitleLines: ["Change a decision on its owning screen. The register itself changes nothing."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "read-customizations", chapter: "Customizations",
      caption: "Customizations records where this tenant deliberately differs from its baseline, with the reason, owner and re-review date.",
      action: "Read the documented customizations.",
      ready: ready(`${customizationsCard}:has-text("Camera allowed on kiosk devices")`), focus: focus("customization-records", customizationsCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "document-customization", chapter: "Document a customization",
      caption: "Fill in the title, setting, reason and owner, add a re-review date, and select Document customization. The tenant is not changed.",
      action: "Document the BitLocker encryption method used on older laptops.",
      ready: ready(`${customizationsCard} form`), focus: focus("new-customization", customizationsCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "change-owner", chapter: "Change owner",
      caption: "Change owner saves a new version of the record. Retire ends it and keeps its history.",
      action: "Give the meeting room screen lock a new owner.",
      ready: ready(`${customizationsCard} li:has-text("Longer screen lock on meeting room PCs")`), focus: focus("revised-customization", customizationsCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "open-register", chapter: "Accepted deviations",
      caption: "Accepted deviations lists customizations, reviewed hygiene findings and approved standard exceptions in one read-only register.",
      action: "Open Accepted deviations and read the entries.",
      ready: ready(`${registerCard}:has-text("7 of 7 deviations shown.")`), focus: focus("deviation-register", registerCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "expired-only", chapter: "Expired first",
      caption: "Expired entries sort first. Expired only shows what needs a new decision on its owning screen.",
      action: "Show only the expired deviations.",
      ready: ready(`${registerCard}:has-text("2 of 7 deviations shown.")`), focus: focus("expired-deviations", registerCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "filter-kind", chapter: "Filter and export",
      caption: "Filter by kind, then select Export CSV or Export JSON to save the register as shown.",
      action: "Show the hygiene reviews and find the export buttons.",
      ready: ready(`${registerCard}:has-text("2 of 7 deviations shown.")`), focus: focus("hygiene-review-deviations", registerCard, 20),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "open-register",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const panel = page.locator(customizationsCard)
  const register = page.locator(registerCard)
  /** @param {string} label */
  const field = label => panel.getByLabel(label, { exact: true })

  await step("read-customizations", undefined, async () => {
    await page.getByRole("heading", { name: "Governance", exact: true }).first().waitFor()
    await observe()
    await delay(2400)
    await smoothScrollTo(page, panel.getByText("Camera allowed on kiosk devices", { exact: true }))
    await observe()
    await delay(2800)
    await smoothScrollTo(page, panel.getByText("USB storage allowed for imaging", { exact: true }))
    await observe()
    await delay(2400)
  })

  await step("document-customization", () => smoothScrollTo(page, field("Title")), async () => {
    await observe()
    await click(field("Title"), "Enter a title")
    await field("Title").pressSequentially(newTitle, { delay: 30 })
    await click(field("Setting definition ID"), "Enter the setting definition ID")
    await field("Setting definition ID").pressSequentially("device_vendor_msft_bitlocker_encryptionmethodbydrivetype_osencryptiontype", { delay: 12 })
    await click(field("Policy name (optional)"), "Enter the policy name")
    await field("Policy name (optional)").pressSequentially("WIN - BitLocker Laptops", { delay: 25 })
    await click(field("Organization value (optional)"), "Enter the organization value")
    await field("Organization value (optional)").pressSequentially("XTS-AES 128-bit", { delay: 25 })
    await click(field("Reason"), "Enter the reason")
    await field("Reason").pressSequentially("Older laptops slow down with 256-bit encryption.", { delay: 22 })
    await click(field("Owner"), "Enter the owner")
    await field("Owner").pressSequentially("Endpoint team", { delay: 30 })
    await field("Re-review by (optional)").fill("2027-06-30")
    await observe()
    await delay(1600)
    await click(panel.getByRole("button", { name: "Document customization", exact: true }), "Document the customization")
    await panel.locator("li").filter({ hasText: newTitle }).waitFor()
    await smoothScrollTo(page, panel.locator("li").filter({ hasText: newTitle }))
    await observe()
    await delay(3000)
  })

  await step("change-owner", () => smoothScrollTo(page, panel.locator("li").filter({ hasText: "Longer screen lock on meeting room PCs" })), async () => {
    const record = panel.locator("li").filter({ hasText: "Longer screen lock on meeting room PCs" })
    await observe()
    await delay(1200)
    await click(record.getByRole("button", { name: "Change owner", exact: true }), "Change the owner")
    const owner = record.getByLabel("New owner")
    await owner.fill("")
    await owner.pressSequentially("Facilities IT", { delay: 45 })
    await click(record.getByRole("button", { name: "Save", exact: true }), "Save the new owner")
    await record.getByText(/Owner: Facilities IT\. Version 2\./).waitFor()
    await observe()
    await delay(2800)
  })

  await step("open-register", async () => {
    await smoothScrollTo(page, page.locator('nav[aria-label="Governance sections"]'))
    await click(page.locator('nav[aria-label="Governance sections"]').getByRole("link", { name: "Accepted deviations" }), "Open Accepted deviations")
    await register.waitFor()
  }, async () => {
    await observe()
    await delay(2600)
    await smoothScrollTo(page, register.locator("li").first())
    await observe()
    await delay(3000)
    await smoothScrollTo(page, register.locator("li").filter({ hasText: newTitle }))
    await observe()
    await delay(2600)
  })

  await step("expired-only", async () => {
    await smoothScrollTo(page, register.getByText("Expired only", { exact: true }))
    await click(register.getByLabel("Expired only"), "Show expired deviations only")
  }, async () => {
    await smoothScrollTo(page, register.locator("ul"))
    await observe()
    await delay(3000)
  })

  await step("filter-kind", async () => {
    await click(register.getByLabel("Expired only"), "Show all deviations again")
    await register.getByLabel("Kind").selectOption("hygiene-review")
  }, async () => {
    await observe()
    await delay(2800)
    await smoothScrollTo(page, register.getByRole("button", { name: "Export CSV" }))
    await observe()
    await delay(2600)
  })
}
