import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadAppAppearanceFixture as loadFixture } from "../lib/fixtures/app-appearance.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {boolean} [landscape] @returns {FocusAnchor} */
function focus(id, selector, landscape = false) {
  return { id, selector, crop16x9: landscape, crop9x16: true, highlight: false, padding: 28 }
}

const nav = 'nav[aria-label="Settings sections"]'
const card = "#settings-appearance"
const select = card + " select"
// Nav and section together, so the zoom keeps the section list in view.
const layout = 'div:has(> nav[aria-label="Settings sections"])'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-49",
  slug: "fv-49-app-appearance",
  title: "Choose app appearance",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "app-appearance",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/renderer/lib/appearance.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Choose app appearance",
    subtitleLines: ["Switch TenuVault between your system theme, Light and Dark."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Your theme, on this computer",
    subtitleLines: ["The appearance applies right away and stays on this computer only."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-settings", chapter: "Settings sections",
      caption: "Open Settings. The sections on the left include Appearance near the bottom.",
      action: "Show the Settings sections list on the Sign-in section.",
      ready: ready(nav + ' a[aria-current="page"]:has-text("Sign-in")'), focus: focus("settings-sections", nav),
      holdSeconds: 1.5, resultProvenance: "fixture",
    },
    {
      id: "open-appearance", chapter: "Open Appearance",
      caption: "Select Appearance. Use system setting follows the theme of Windows or macOS.",
      action: "Open the Appearance section and read the current choice.",
      ready: ready(card + ':not([hidden]) select'), focus: focus("appearance-card", layout, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "choose-dark", chapter: "Dark",
      caption: "Choose Dark. TenuVault switches at once, without a restart.",
      action: "Select Dark in the Appearance list.",
      ready: ready("html.dark " + select), focus: focus("appearance-dark", layout, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "browse-dark", chapter: "Dark across the app",
      caption: "Every page uses the dark theme, including the other Settings sections.",
      action: "Open the Sign-in section to show the dark theme on another page.",
      ready: ready("html.dark " + nav + ' a[aria-current="page"]:has-text("Sign-in")'),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "choose-light", chapter: "Light",
      caption: "Back in Appearance, choose Light to keep the light theme whatever the system uses.",
      action: "Return to Appearance and select Light.",
      ready: ready("html:not(.dark) " + card + ':not([hidden]) select'), focus: focus("appearance-light", layout, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "choose-system", chapter: "Follow the system",
      caption: "Choose Use system setting to follow the operating system again. The choice is saved on this computer only.",
      action: "Select Use system setting.",
      ready: ready(card + ':not([hidden]) select'), focus: focus("appearance-system", layout, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "choose-dark",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const sections = page.getByRole("navigation", { name: "Settings sections", exact: true })
  const appearance = sections.getByRole("link", { name: "Appearance", exact: true })
  const signIn = sections.getByRole("link", { name: "Sign-in", exact: true })
  const picker = page.locator(select)
  /** @param {"system" | "light" | "dark"} value */
  const choose = async value => {
    await smoothScrollTo(page, picker)
    await delay(400)
    await picker.selectOption(value)
    await page.waitForFunction(() => localStorage.getItem("tenuvault-appearance") !== null)
  }

  await step("open-settings", undefined, async () => {
    await delay(6000)
  })

  await step("open-appearance", () => click(appearance, "Open the Appearance section"), async () => {
    if (await picker.inputValue() !== "system") throw new Error("Appearance did not start on the system setting.")
    await smoothScrollTo(page, picker)
    await delay(7500)
  })

  await step("choose-dark", () => choose("dark"), async () => {
    await observe()
    await delay(7000)
  })

  await step("browse-dark", () => click(signIn, "Open the Sign-in section"), async () => {
    await delay(4000)
    await smoothScrollTo(page, sections)
    await delay(4000)
  })

  await step("choose-light", async () => {
    await click(appearance, "Return to Appearance")
    await choose("light")
  }, async () => {
    await delay(7000)
  })

  await step("choose-system", async () => {
    await choose("system")
    await page.waitForFunction(() => localStorage.getItem("tenuvault-appearance") === "system")
  }, async () => {
    if (await picker.inputValue() !== "system") throw new Error("Appearance did not return to the system setting.")
    await delay(7500)
  })
}
