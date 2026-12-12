import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/oib-validation.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-45",
  slug: "fv-45-oib-validation",
  title: "Validate OpenIntuneBaseline policies",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "oib-validation",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/oib/PolicyValidation.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated validation results",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for validation results.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Validate OpenIntuneBaseline policies",
    subtitleLines: ["Compare deployed settings with the baseline and read the results."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Review a mismatch and its scope before starting a fix."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "choose-platform", chapter: "Choose the platform to validate",
      caption: "Policy Validation reads deployed policies and compares individual settings with the baseline.",
      action: "Choose the platform to validate.",
      ready: { selector: "[role=\"group\"][aria-label=\"Operating systems\"]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "choose-platform", selector: "[role=\"group\"][aria-label=\"Operating systems\"]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "load-deployment", chapter: "Find deployed policies",
      caption: "Choose macOS and continue to find the policies that can be validated.",
      action: "Find deployed policies.",
      ready: { selector: "button:text-is(\"Validate all (2)\"):enabled", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "load-deployment", selector: "button:text-is(\"Validate all (2)\"):enabled", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "validate-settings", chapter: "Review validation results",
      caption: "Run the simulated validation. Accepted differences count with matching policies, while unaccepted drift is reported separately.",
      action: "Review validation results.",
      ready: { selector: "button:text-is(\"Validate all again (2)\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "validate-settings", selector: "button:text-is(\"Validate all again (2)\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-accepted", chapter: "Read accepted drift",
      caption: "The encryption difference was accepted for a pilot rollout. The recorded reason appears next to the setting.",
      action: "Read accepted drift.",
      ready: { selector: "table:has-text(\"Pilot rollout exception\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-accepted", selector: "table:has-text(\"Pilot rollout exception\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-mismatch", chapter: "Inspect an actual mismatch",
      caption: "The firewall still differs from the baseline. Fix drift opens a Pro or MSP review where you can choose how to proceed.",
      action: "Inspect an actual mismatch.",
      ready: { selector: "table:has-text(\"Firewall state\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-mismatch", selector: "table:has-text(\"Firewall state\")", highlight: false },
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
    await delay(8_800)
  })

  await step("load-deployment", async () => {
    await click(page.getByRole("button", { name: /^macOS/ }), "Find deployed policies")
    await click(button("Continue"), "Find the matching deployed policies")
  }, async () => {
    await page.locator("button:text-is(\"Validate all (2)\"):enabled").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("validate-settings", async () => {
    await click(button("Validate all (2)"), "Review validation results")
  }, async () => {
    await page.locator("button:text-is(\"Validate all again (2)\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("read-accepted", async () => {
    await click(page.locator('main li:has(> div p:has-text("macOS Encryption"))').getByRole("button", { name: "Details", exact: true }), "Read accepted drift")
  }, async () => {
    await page.locator("table:has-text(\"Pilot rollout exception\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("read-mismatch", async () => {
    await click(page.locator('main li:has(> div p:has-text("macOS Firewall"))').getByRole("button", { name: "Details", exact: true }), "Inspect an actual mismatch")
  }, async () => {
    await page.locator("table:has-text(\"Firewall state\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })
}
