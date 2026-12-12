import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadAppearanceFixture as loadFixture } from "../lib/fixtures/appearance.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const field = "#settings-appearance label:has(> select)"
const light = "html:not(.dark) #settings-appearance select"
const dark = "html.dark #settings-appearance select"

const about = '#settings-about p:text-matches("^TenuVault Desktop")'
const darkAbout = "html.dark " + about

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-49",
  slug: "fv-49-appearance",
  title: "Choose the desktop appearance",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "appearance",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/renderer/lib/appearance.ts",
    "src/renderer/lib/settings-section.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated appearance",
    transcriptLine: "The desktop tenant and example appearance changes are simulated. The selection only changes the disposable demo profile. Nothing was sent, applied to a tenant, or written to the installed app profile.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Choose the desktop appearance",
    subtitleLines: ["Preview System, Light, and Dark and see which one follows your computer."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Choose your preferred appearance",
    subtitleLines: ["Use System to follow your computer’s setting or choose Light or Dark for a fixed appearance."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "find-appearance", chapter: "Appearance in Settings",
      caption: "In Settings, open Appearance. This selector changes how TenuVault looks on this computer.",
      action: "Show the appearance setting and confirm the demo starts on System.",
      ready: ready(field),
      focus: { id: "find-appearance-focus", selector: field, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "follow-system", chapter: "Follow the system theme",
      caption: "Use system setting follows the computer’s appearance. The example changes to dark when the simulated system preference changes.",
      action: "Set the browser’s simulated system preference to Dark.",
      ready: ready(dark),
      focus: { id: "follow-system-focus", selector: field, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "choose-light", chapter: "Use Light",
      caption: "Select Light to keep a light palette even when the computer prefers a dark appearance.",
      action: "Select Light and verify the desktop changes back.",
      ready: ready(light),
      focus: { id: "choose-light-focus", selector: field, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "choose-dark", chapter: "Use Dark",
      caption: "Dark keeps a dark palette in the app regardless of the computer’s preference.",
      action: "Switch the system example back to Light and explicitly select Dark.",
      ready: ready(dark),
      focus: { id: "choose-dark-focus", selector: field, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "compare-dark-settings", chapter: "Compare across sections",
      caption: "The appearance applies throughout the desktop. Open About to see how another Settings section uses the same palette.",
      action: "Open About while Dark remains selected.",
      ready: ready(darkAbout),
      focus: { id: "compare-dark-settings-focus", selector: about, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "restore-system", chapter: "Return to System",
      caption: "Choose Use system setting again to follow the computer. The demo returns to the light system palette.",
      action: "Return to Appearance and restore System in the disposable profile.",
      ready: ready(light),
      focus: { id: "restore-system-focus", selector: field, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "choose-dark",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click }) {
  await step("find-appearance", async () => {
    await page.emulateMedia({ colorScheme: "light" })
    if (await page.locator(field).locator("select").inputValue() !== "system") throw new Error("Expected System in a fresh demo profile.")
  }, () => holdView(page, field))
  await step("follow-system", async () => {
    await page.emulateMedia({ colorScheme: "dark" })
  }, () => holdView(page, field))
  await step("choose-light", async () => {
    await page.locator(field).locator("select").selectOption("light")
  }, () => holdView(page, field))
  await step("choose-dark", async () => {
    await page.emulateMedia({ colorScheme: "light" })
    await page.locator(field).locator("select").selectOption("dark")
  }, () => holdView(page, field))
  await step("compare-dark-settings", async () => {
    await click(page.getByRole("link", { name: "About", exact: true }), "Open About")
  }, () => holdView(page, about))
  await step("restore-system", async () => {
    await click(page.getByRole("link", { name: "Appearance", exact: true }), "Open Appearance")
    await page.locator(field).locator("select").selectOption("system")
  }, () => holdView(page, field))
}
