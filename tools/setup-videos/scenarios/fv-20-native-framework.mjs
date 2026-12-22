import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadNativeFrameworkFixture as loadFixture } from "../lib/fixtures/native-framework.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

const scopeCard = 'section[aria-labelledby="native-scope"]'
const summary = 'section[aria-labelledby="native-summary"]'
const evidence = 'section[aria-labelledby="native-checks"]'
const coverage = 'details:has(> summary:has-text("Collection coverage and limitations"))'
const history = 'section[aria-labelledby="native-history"]'
const changes = 'section[aria-labelledby="native-changes"]'

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 15_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 24) {
  return { id, selector, crop16x9: true, crop9x16: true, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-20",
  slug: "fv-20-native-framework",
  title: "Run a framework comparison",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "native-framework",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["run-comparison", "inspect-different", "compare-runs"],
  },
  sourceAnchors: [
    "src/renderer/pages/FrameworksPage.tsx",
    "src/renderer/pages/NativeFrameworkPage.tsx",
    "src/shared/frameworks/catalog.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Run a framework comparison",
    subtitleLines: ["Compare your tenant with Cyber Essentials and read the evidence."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Configuration evidence, not certification",
    subtitleLines: ["Unknown results and read gaps stay visible. Compare again after policy changes."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "choose-scope", chapter: "Choose the scope",
      caption: "Open a framework and choose the platforms in scope. Here, Windows, macOS and Conditional Access.",
      action: "Read the scope and open About this comparison.",
      ready: ready(`${scopeCard} button:text-is("Compare again")`), focus: focus("framework-scope", scopeCard),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "run-comparison", chapter: "Run the comparison",
      caption: "Select Compare again. TenuVault only reads the tenant while it compares its policies.",
      action: "Start a comparison and follow its progress until the results load.",
      ready: ready(`${scopeCard} button:text-is("Compare again")`), focus: focus("framework-run", "main"),
      holdSeconds: 2.5, verticalHoldSeconds: 0.5, resultProvenance: "fixture",
    },
    {
      id: "read-results", chapter: "Read the results",
      caption: "Each capability counts once: Matches, Different, Missing, Unknown or Outside scope.",
      action: "Read the result counts, the baseline score and the coverage note.",
      ready: ready(`${summary} [role="group"][aria-label="Filter evidence by result"]`), focus: focus("framework-results", summary),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "inspect-different", chapter: "Inspect a difference",
      caption: "Select Different to see the expected and observed value, and the policy that sets it.",
      action: "Filter to Different and read the BitLocker evidence.",
      ready: ready(`${summary} button[aria-pressed]:has-text("Different")`), focus: focus("framework-different", evidence),
      holdSeconds: 2.5, verticalHoldSeconds: 0.5, resultProvenance: "fixture",
    },
    {
      id: "unknown-results", chapter: "Unknown results",
      caption: "Unknown lists what could not be checked, including requirements without a policy detector.",
      action: "Filter to Unknown and read the reasons.",
      ready: ready(`${summary} button[aria-pressed]:has-text("Unknown")`), focus: focus("framework-unknown", evidence),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "collection-gaps", chapter: "Collection coverage",
      caption: "Collection coverage shows which policy types were read. A read gap stays visible here.",
      action: "Open Collection coverage and limitations and read the incomplete type.",
      ready: ready(coverage), focus: focus("framework-coverage", coverage),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "compare-runs", chapter: "Compare with history",
      caption: "In Comparison history, select Show changes since to see which observations changed.",
      action: "Compare the new run with the previous one and expand a changed setting.",
      ready: ready(`${history} li`), focus: focus("framework-changes", "main"),
      holdSeconds: 2.5, verticalHoldSeconds: 0.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "inspect-different",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const scopeSection = page.locator(scopeCard)
  const results = page.locator(summary)
  const checks = page.locator(evidence)
  const card = (/** @type {string} */ label) => results.getByRole("group", { name: "Filter evidence by result" }).getByRole("button").filter({ hasText: label })

  await step("choose-scope", undefined, async () => {
    await scopeSection.getByRole("button", { name: "Conditional Access", pressed: true }).waitFor()
    await observe()
    await delay(3000)
    const about = page.locator("summary").filter({ hasText: "About this comparison" })
    await click(about, "Open About this comparison")
    await page.getByText(/^Selected Intune configuration and optional Conditional Access policies only/).waitFor()
    await observe()
    await delay(3500)
    await click(about, "Close About this comparison")
  })

  await step("run-comparison", undefined, async () => {
    await observe()
    await delay(1200)
    await click(scopeSection.getByRole("button", { name: "Compare again", exact: true }), "Start the comparison")
    const overlay = page.getByRole("region", { name: "Comparison in progress" })
    await overlay.waitFor()
    await overlay.getByText("Reading Conditional Access policies", { exact: true }).waitFor({ timeout: 15_000 })
    await observe()
    await overlay.waitFor({ state: "hidden", timeout: 20_000 })
    await results.getByText(/Partial collection/).waitFor()
    await observe()
    await delay(2000)
  })

  await step("read-results", () => smoothScrollTo(page, results.getByRole("heading", { name: "Results", exact: true })), async () => {
    await results.getByText(/^Baseline score:/).getByText(/coverage/).waitFor()
    await observe()
    await delay(5500)
  })

  await step("inspect-different", () => click(card("Different"), "Filter to Different"), async () => {
    const check = checks.getByText("XTS-AES 128-bit", { exact: true })
    await check.waitFor()
    await smoothScrollTo(page, check)
    await observe()
    await delay(5500)
  })

  await step("unknown-results", async () => {
    await smoothScrollTo(page, results.getByRole("group", { name: "Filter evidence by result" }))
    await click(card("Unknown"), "Filter to Unknown")
  }, async () => {
    const reason = checks.getByText("Needs account evidence outside Intune and Conditional Access policies.", { exact: true })
    await reason.waitFor()
    await smoothScrollTo(page, checks.getByText(/^Administrative templates could not be read, so/))
    await observe()
    await delay(2500)
    await smoothScrollTo(page, reason)
    await observe()
    await delay(3000)
  })

  await step("collection-gaps", () => smoothScrollTo(page, page.locator(coverage)), async () => {
    await click(page.locator(coverage).locator("summary"), "Open collection coverage")
    await page.locator(coverage).getByText(/^Administrative templates could not be read: the request was refused\./).waitFor()
    await smoothScrollTo(page, page.locator(coverage).getByText(/^Administrative templates: Incomplete/))
    await observe()
    await delay(5000)
  })

  await step("compare-runs", () => smoothScrollTo(page, page.locator(history)), async () => {
    await observe()
    await delay(2200)
    await click(page.locator(history).getByRole("button", { name: /^Show changes since/ }).first(), "Show changes since the previous comparison")
    const changed = page.locator(changes)
    await changed.getByRole("heading", { name: "3 changed setting observations" }).waitFor()
    await smoothScrollTo(page, changed.getByRole("heading", { name: "3 changed setting observations" }))
    await click(changed.locator("summary").filter({ hasText: "BitLocker encryption of the OS drive" }), "Expand the BitLocker change")
    await changed.getByText(/^Different: XTS-AES 128-bit/).waitFor()
    await observe()
    await delay(4500)
  })
}
