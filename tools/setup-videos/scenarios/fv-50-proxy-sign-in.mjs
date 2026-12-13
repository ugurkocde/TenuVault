import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadProxySignInFixture as loadFixture } from "../lib/fixtures/proxy-sign-in.mjs"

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
const panel = "#settings-signin"
const cards = panel + " .space-y-6"
const tenantsCard = cards + ' > div:has(h3:has-text("Tenants"))'
const proxyCard = cards + ' > div:has(h3:has-text("Proxy sign-in"))'
const forgotten = '[role="status"] :text("Proxy sign-in forgotten.")'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-50",
  slug: "fv-50-proxy-sign-in",
  title: "Review and forget proxy sign-in",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "proxy-sign-in",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/SettingsPage.tsx",
    "src/shared/ipc.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review and forget proxy sign-in",
    subtitleLines: ["See which proxy sign-ins TenuVault keeps, and remove them."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Sign in to the proxy again when asked",
    subtitleLines: ["The next time the proxy requires a sign-in, TenuVault asks for it again."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-signin", chapter: "Open Sign-in",
      caption: "In Settings, open Sign-in. The Proxy sign-in card appears below Tenants when a proxy sign-in is kept.",
      action: "Open the Sign-in section and find the Proxy sign-in card.",
      ready: ready(nav + ' a[aria-current="page"]:has-text("About")'), focus: focus("signin-section", panel),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-saved", chapter: "Saved and session sign-ins",
      caption: "Each line names the proxy and the user name. Saved on this computer survives a restart, the other lasts until TenuVault quits.",
      action: "Read the two proxy entries and where each one is kept.",
      ready: ready(proxyCard + ' li:has-text("until TenuVault quits")'), focus: focus("proxy-entries", proxyCard, true),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "forget", chapter: "Forget proxy sign-in",
      caption: "Select Forget proxy sign-in to remove them. TenuVault asks again the next time the proxy requires it.",
      action: "Forget the proxy sign-ins and read the confirmation.",
      ready: ready(forgotten), focus: focus("forget-confirmation", panel),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "card-gone", chapter: "Nothing kept",
      caption: "With nothing kept, the Proxy sign-in card no longer shows. Only the tenant sign-ins remain.",
      action: "Show the Sign-in section without the Proxy sign-in card.",
      ready: { ...ready(tenantsCard), forbidSelectors: [proxyCard] }, focus: focus("signin-after", tenantsCard),
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "read-saved",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const sections = page.getByRole("navigation", { name: "Settings sections", exact: true })
  const card = page.locator(proxyCard)

  await step("open-signin", undefined, async () => {
    await delay(1500)
    await click(sections.getByRole("link", { name: "Sign-in", exact: true }), "Open the Sign-in section")
    await card.waitFor()
    await delay(4000)
    await smoothScrollTo(page, card)
    await delay(6000)
  })

  await step("read-saved", undefined, async () => {
    await smoothScrollTo(page, card.locator("li").first())
    await delay(5500)
    await smoothScrollTo(page, card.locator("li").last())
    await delay(6000)
  })

  await step("forget", () => click(card.getByRole("button", { name: "Forget proxy sign-in", exact: true }), "Forget the proxy sign-ins"), async () => {
    await card.waitFor({ state: "detached" })
    await delay(5500)
  })

  await step("card-gone", () => page.locator(forgotten).waitFor({ state: "detached", timeout: 10_000 }), async () => {
    await smoothScrollTo(page, page.locator(tenantsCard))
    await delay(10_000)
  })
}
