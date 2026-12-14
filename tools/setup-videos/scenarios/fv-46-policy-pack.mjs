import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadPolicyPackFixture as loadFixture } from "../lib/fixtures/policy-pack.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

const pack = 'section[aria-labelledby="pack-title"]'
const compare = 'section[aria-labelledby="compare-title"]'
const chips = '[role="group"][aria-label="Filter assessment findings"]'

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 15_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 24) {
  return { id, selector, crop16x9: true, crop9x16: false, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-46",
  slug: "fv-46-policy-pack",
  title: "Compare a policy pack",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "policy-pack",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/FrameworksPage.tsx",
    "src/shared/frameworks/catalog.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Compare a policy pack",
    subtitleLines: ["Load the UK NCSC Windows pack and compare it with your Settings Catalog policies."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Configuration evidence for review",
    subtitleLines: ["A match does not prove assignment or enforcement. Compare again after policy changes."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "load-pack", chapter: "Choose your policy pack",
      caption: "Open UK NCSC Device Security Guidance and select Load NCSC Windows 2025.",
      action: "Load the bundled NCSC Windows pack.",
      ready: ready(`${pack} button:text-is("Load NCSC Windows 2025")`), focus: focus("pack-load", pack),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "review-pack", chapter: "Review the pack",
      caption: "The source version is filled in. Expand the loaded policies and remove a profile you do not use.",
      action: "Read the source version and the nine loaded policies.",
      ready: ready(`${pack} summary:has-text("Review 9 loaded policies")`), focus: focus("pack-review", pack),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "run-comparison", chapter: "Compare with your tenant",
      caption: "Select Run comparison. TenuVault reads your Settings Catalog policies and their assignments.",
      action: "Start the comparison and wait for the findings.",
      ready: ready(`${compare} button:text-is("Run comparison")`), focus: focus("pack-run", compare),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "read-results", chapter: "Read the findings",
      caption: "Each setting is Present, Missing, Different or Review. The header counts the tenant policies read.",
      action: "Read the result filters and the number of policies read.",
      ready: ready(`${compare} ${chips}`), focus: focus("pack-results", compare),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "inspect-different", chapter: "Inspect a difference",
      caption: "Select Different and expand a finding. The recommended value sits next to your policy and its targeting.",
      action: "Filter to Different and expand the cloud block level finding.",
      ready: ready(`${chips} button:has-text("Different")`), focus: focus("pack-different", compare),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "review-findings", chapter: "Review findings",
      caption: "Review means the pack holds two values for a setting. Decide which one applies to your devices.",
      action: "Filter to Review and read the alternative values.",
      ready: ready(`${chips} button:has-text("Review")`), focus: focus("pack-review-findings", compare),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "search-findings", chapter: "Search the findings",
      caption: "Search a setting or policy name. The counts on each filter follow the search.",
      action: "Search for BitLocker and filter to Missing.",
      ready: ready('input[aria-label="Search findings"]'), focus: focus("pack-search", compare),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "export-results", chapter: "Export the result",
      caption: "The NCSC pack is for comparison and reports. Export a PDF report, CSV or JSON.",
      action: "Read the comparison-only note and the export buttons.",
      ready: ready(`${compare} button:has-text("PDF report")`), focus: focus("pack-export", compare),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "inspect-different",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const packSection = page.locator(pack)
  const compareSection = page.locator(compare)
  const filters = compareSection.locator(chips)
  const chip = (/** @type {string} */ label) => filters.getByRole("button").filter({ hasText: new RegExp("^" + label + "\\s*\\d+$") })
  /** @param {string} settingId */
  const finding = settingId => compareSection.locator("details").filter({ has: page.getByText(settingId, { exact: true }) }).first()

  await step("load-pack", undefined, async () => {
    await packSection.getByText("No pack loaded", { exact: true }).waitFor()
    await observe()
    await delay(2500)
    await click(packSection.getByRole("button", { name: "Load NCSC Windows 2025", exact: true }), "Load the NCSC Windows pack")
    await packSection.getByText("9 policies loaded", { exact: true }).waitFor({ timeout: 15_000 })
    await observe()
    await delay(3000)
  })

  await step("review-pack", () => smoothScrollTo(page, packSection.getByLabel("Source version / profile")), async () => {
    await observe()
    await delay(2500)
    const review = packSection.locator("summary").filter({ hasText: "Review 9 loaded policies" })
    await click(review, "Expand the loaded policies")
    await packSection.getByRole("button", { name: "Remove NCSC - Windows - Defender Antivirus", exact: true }).waitFor()
    await smoothScrollTo(page, packSection.getByRole("button", { name: "Remove NCSC - Windows - Microsoft Edge", exact: true }))
    await observe()
    await delay(4000)
    await click(review, "Close the loaded policies")
  })

  await step("run-comparison", () => smoothScrollTo(page, compareSection.getByRole("heading", { name: "2. Compare with your tenant" })), async () => {
    await observe()
    await delay(1500)
    await click(compareSection.getByRole("button", { name: "Run comparison", exact: true }), "Run the comparison")
    await compareSection.getByText(/^Reading tenant policies and comparing settings in the background\./).waitFor()
    await observe()
    await filters.waitFor({ timeout: 20_000 })
    await observe()
    await delay(1500)
  })

  await step("read-results", () => smoothScrollTo(page, compareSection.getByRole("heading", { name: "2. Compare with your tenant" })), async () => {
    await compareSection.getByText(/^34 tenant policies read · /).waitFor()
    await observe()
    await delay(5500)
  })

  await step("inspect-different", () => click(chip("Different"), "Filter to Different"), async () => {
    const row = finding("device_vendor_msft_policy_config_defender_cloudblocklevel")
    await click(row.locator("summary").first(), "Expand the cloud block level finding")
    await row.getByText("Observed policies and configuration", { exact: true }).first().waitFor()
    await smoothScrollTo(page, row.getByText("Targeting: Assigned", { exact: true }).first())
    await observe()
    await delay(5500)
  })

  await step("review-findings", async () => {
    await smoothScrollTo(page, filters)
    await click(chip("Review"), "Filter to Review")
  }, async () => {
    await finding("device_vendor_msft_policy_config_defender_submitsamplesconsent").waitFor()
    await observe()
    await delay(5000)
  })

  await step("search-findings", () => smoothScrollTo(page, filters), async () => {
    const search = page.getByLabel("Search findings")
    await click(search, "Select the search box")
    await search.pressSequentially("bitlocker", { delay: 90 })
    await click(chip("Missing"), "Filter to Missing")
    await compareSection.getByText(/^\d+ of 187 findings$/).waitFor()
    await finding("device_vendor_msft_bitlocker_fixeddrivesrequireencryption").waitFor()
    await observe()
    await delay(5000)
  })

  await step("export-results", () => smoothScrollTo(page, compareSection.getByText(/^This pack is available for comparison and reports only\./)), async () => {
    await compareSection.getByRole("button", { name: /PDF report/ }).waitFor()
    await observe()
    await delay(5000)
  })
}
