import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/native-assessment.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-20",
  slug: "fv-20-native-assessment",
  title: "Run a native framework assessment",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "native-assessment",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/FrameworksPage.tsx",
    "src/renderer/pages/NativeFrameworkPage.tsx",
    "src/shared/frameworks/catalog.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated framework assessment data",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for framework assessment data.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Run a native framework assessment",
    subtitleLines: ["Choose a scope and inspect the evidence behind the results."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Use comparison history to track changes in the same scope."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "choose-scope", chapter: "Review assessment scope",
      caption: "This NIST CSF comparison is scoped to Windows. The platform selection controls what evidence is gathered.",
      action: "Review assessment scope.",
      ready: { selector: "section[aria-labelledby=\"native-scope\"]:has(button:text-is(\"Compare again\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "choose-scope", selector: "section[aria-labelledby=\"native-scope\"]:has(button:text-is(\"Compare again\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "run-comparison", chapter: "Compare tenant settings",
      caption: "Run the simulated assessment. The result counts matching, different, missing, and unevaluated capabilities.",
      action: "Compare tenant settings.",
      ready: { selector: "#native-summary", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "run-comparison", selector: "section[aria-labelledby=\"native-summary\"]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-evidence", chapter: "Inspect setting evidence",
      caption: "A capability can remain unevaluated when the comparison could not read the required policy evidence.",
      action: "Inspect setting evidence.",
      ready: { selector: "section[aria-labelledby=\"native-checks\"]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-evidence", selector: "section[aria-labelledby=\"native-checks\"]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-coverage", chapter: "Review collection limits",
      caption: "Open collection coverage to see which sources could not be fully read.",
      action: "Review collection limits.",
      ready: { selector: "details[open]:has(> summary:has-text(\"Collection coverage and limitations\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-coverage", selector: "details[open]:has(> summary:has-text(\"Collection coverage and limitations\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "compare-runs", chapter: "Compare historical evidence",
      caption: "Compare two runs that used the same scope and mapping. The Results panel also offers PDF, CSV, and JSON exports.",
      action: "Compare historical evidence.",
      ready: { selector: "#native-changes", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "compare-runs", selector: "#native-changes", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "choose-scope",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })

  await step("choose-scope", undefined, async () => {
    await page.locator("section[aria-labelledby=\"native-scope\"]:has(button:text-is(\"Compare again\"))").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("run-comparison", async () => {
    await click(button("Compare again"), "Compare tenant settings")
    await page.getByText("Firewall extension coverage", { exact: true }).waitFor()
  }, async () => {
    await page.locator("#native-summary").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("read-evidence", async () => {
    await page.getByText("Firewall extension coverage", { exact: true }).scrollIntoViewIfNeeded()
  }, async () => {
    await page.locator("section[aria-labelledby=\"native-checks\"]").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("read-coverage", async () => {
    await click(page.locator('summary:has-text("Collection coverage and limitations")'), "Review collection limits")
  }, async () => {
    await page.locator("details[open]:has(> summary:has-text(\"Collection coverage and limitations\"))").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("compare-runs", async () => {
    await click(page.getByRole("button", { name: /^Show changes since/ }), "Compare historical evidence")
  }, async () => {
    await page.locator("#native-changes").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })
}
