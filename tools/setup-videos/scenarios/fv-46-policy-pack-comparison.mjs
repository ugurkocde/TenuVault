import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/policy-pack-comparison.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-46",
  slug: "fv-46-policy-pack-comparison",
  title: "Compare a policy pack",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "policy-pack-comparison",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/FrameworksPage.tsx",
    "src/shared/frameworks/catalog.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated policy pack comparison data",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for policy pack comparison data.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Compare a policy pack",
    subtitleLines: ["Load a supported policy pack and inspect the comparison evidence."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Keep the comparison report alongside the pack reference."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "choose-pack", chapter: "Choose a policy pack",
      caption: "Use the bundled NCSC comparison here. For another supported pack, import eligible Settings Catalog policy JSON.",
      action: "Choose a policy pack.",
      ready: { selector: "#pack-title", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "choose-pack", selector: "#pack-title", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-pack", chapter: "Inspect the loaded policy mappings",
      caption: "Review the pack’s source, the loaded policies, and their mapped settings before comparing.",
      action: "Inspect the loaded policy mappings.",
      ready: { selector: "details[open]:has(> summary:has-text(\"loaded policies\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-pack", selector: "details[open]:has(> summary:has-text(\"loaded policies\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "run-comparison", chapter: "Compare the pack with the tenant",
      caption: "Run the simulated read-only comparison. The finding flags a different configured value.",
      action: "Compare the pack with the tenant.",
      ready: { selector: "[aria-label=\"Filter assessment findings\"]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "run-comparison", selector: "[aria-label=\"Filter assessment findings\"]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-finding", chapter: "Read recommended and observed values",
      caption: "Open the finding to compare the pack value and the observed tenant policy configuration.",
      action: "Read recommended and observed values.",
      ready: { selector: "details[open]:has(> summary:has-text(\"Configuration: Different\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "inspect-finding", selector: "details[open]:has(> summary:has-text(\"Configuration: Different\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-evidence", chapter: "Review evidence and report formats",
      caption: "Observed policy details show the scope of the evidence. Use the export controls to share the comparison.",
      action: "Review evidence and report formats.",
      ready: { selector: "main p:has-text(\"tenant policies read\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-evidence", selector: "main p:has-text(\"tenant policies read\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "choose-pack",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })

  await step("choose-pack", undefined, async () => {
    await page.locator("#pack-title").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("review-pack", async () => {
    await click(button("Load NCSC Windows 2025"), "Inspect the loaded policy mappings")
    await click(page.locator('summary:has-text("loaded policies")'), "Inspect the loaded policy mapping")
  }, async () => {
    await page.locator("details[open]:has(> summary:has-text(\"loaded policies\"))").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("run-comparison", async () => {
    await click(button("Run comparison"), "Compare the pack with the tenant")
  }, async () => {
    await page.locator("[aria-label=\"Filter assessment findings\"]").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("inspect-finding", async () => {
    await click(page.locator('summary:has-text("Configuration: Different")'), "Read recommended and observed values")
  }, async () => {
    await page.locator("details[open]:has(> summary:has-text(\"Configuration: Different\"))").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("review-evidence", undefined, async () => {
    await page.locator("main p:has-text(\"tenant policies read\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })
}
