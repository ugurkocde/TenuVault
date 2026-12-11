import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/settings-transfer.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {import("../types.ts").MaskAnchor} */
const sidebarMask = {
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-27",
  slug: "fv-27-settings-transfer",
  title: "Hand off settings to another admin",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "settings-transfer",
  expectedDialogs: ["Export settings", "Review settings from the file"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/SettingsTransfer.tsx",
    "src/renderer/pages/OnboardingPage.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated settings file import",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for settings file import.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Hand off settings to another admin",
    subtitleLines: ["Prepare a selective handoff and review a received settings file."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Review the selected changes before applying a settings file."], durationSeconds: 5,
  },
  steps: [
    {
      id: "find-transfer", chapter: "Find import and export",
      caption: "Open Import and export in Settings to prepare a JSON handoff.",
      action: "Find import and export.",
      ready: { selector: "#settings-transfer:has(button:text-is(\"Export settings\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "find-transfer", selector: "#settings-transfer:has(button:text-is(\"Export settings\"))", highlight: false },
      masks: [sidebarMask],
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-export", chapter: "Choose what the file contains",
      caption: "Pick this computer and the relevant tenants. Include connection details only when the receiving admin needs them.",
      action: "Choose what the file contains.",
      ready: { selector: "[role=\"dialog\"]:has-text(\"Include connection details\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-export", selector: "[role=\"dialog\"]:has-text(\"Include connection details\")", highlight: false },
      masks: [sidebarMask, { id: "export-tenant-identity", selector: "[role=\"dialog\"] fieldset label:has(button[aria-label=\"Demo Tenant A\"]) > span", required: true, padding: 3, reason: "Cover the tenant identity in the settings export picker." }],
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "simulate-import", chapter: "Preview a simulated file import",
      caption: "Import settings opens the review. Compare current and proposed values before choosing what to apply.",
      action: "Preview a simulated file import.",
      ready: { selector: "[role=\"dialog\"] section[aria-label=\"This computer\"]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "simulate-import", selector: "[role=\"dialog\"] section[aria-label=\"This computer\"]", highlight: false },
      masks: [sidebarMask],
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "select-settings", chapter: "Make selective choices",
      caption: "Clear Appearance and leave the retention change selected. Review the schedule warning before enabling another runner.",
      action: "Make selective choices.",
      ready: { selector: "[role=\"dialog\"] li:has(label:text-is(\"Appearance\")) button[aria-checked=false]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "select-settings", selector: "[role=\"dialog\"] li:has(label:text-is(\"Appearance\")) button[aria-checked=false]", highlight: false },
      masks: [sidebarMask],
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "open-setup", chapter: "Start setup from the file",
      caption: "For a tenant this computer has never connected, use Connect this tenant to open setup. The administrator signs in separately.",
      action: "Start setup from the file.",
      ready: { selector: "main :text-is(\"From a setup file\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "open-setup", selector: "main :text-is(\"From a setup file\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "find-transfer",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })

  await step("find-transfer", undefined, async () => {
    await page.locator("#settings-transfer:has(button:text-is(\"Export settings\"))").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("review-export", async () => {
    await click(button("Export settings"), "Choose what the file contains")
  }, async () => {
    await page.locator("[role=\"dialog\"]:has-text(\"Include connection details\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("simulate-import", async () => {
    await click(button("Cancel"), "Preview a simulated file import")
    await click(button("Import settings"), "Open the simulated settings file")
  }, async () => {
    await page.locator("[role=\"dialog\"] section[aria-label=\"This computer\"]").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("select-settings", async () => {
    await page.getByRole("checkbox", { name: "Appearance", exact: true }).uncheck()
  }, async () => {
    await page.locator("[role=\"dialog\"] li:has(label:text-is(\"Appearance\")) button[aria-checked=false]").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("open-setup", async () => {
    await click(button("Connect this tenant"), "Start setup from the file")
  }, async () => {
    await page.locator("main :text-is(\"From a setup file\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })
}
