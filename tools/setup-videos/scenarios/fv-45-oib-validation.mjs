import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadOibValidationFixture as loadFixture } from "../lib/fixtures/oib-manage.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

/** @param {string} role @param {string} name @returns {ReadyAnchor} */
function ready(role, name) {
  return { role: { role, name }, timeoutMs: 12_000, dismissHover: true }
}

const BITLOCKER = "Win - OIB - SC - Device Security - D - BitLocker (OS Disk) - v3.7"
const LAPS = "Win - OIB - SC - Windows LAPS - D - Configuration - v3.7"
const STARTUP = "Require additional authentication at startup"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-45",
  slug: "fv-45-oib-validation",
  title: "Validate OpenIntuneBaseline policies",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "oib-manage",
  expectedDialogs: ["Accept drift"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/oib/PolicyValidation.tsx",
    "src/renderer/components/oib/AcceptanceDialog.tsx",
    "src/renderer/components/oib/ReviewDeploy.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Validate OpenIntuneBaseline policies",
    subtitleLines: ["Check deployed policies setting by setting against the baseline."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Separate accepted drift from mismatches",
    subtitleLines: ["Validation only reads the tenant. Fix drift reviews the change before anything is applied."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "choose-platform", chapter: "Choose a platform",
      caption: "In Policy Validation, choose the platforms to validate. Here, Windows.",
      action: "Select Windows and continue to the results.",
      ready: ready("heading", "Choose the platforms to validate"), holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "validate-all", chapter: "Validate all",
      caption: "Validate all compares each matched policy setting by setting. It only reads the tenant.",
      action: "Run Validate all and read the result cards.",
      ready: ready("button", "Validate all (4)"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "accepted", chapter: "Accepted differences",
      caption: "Accepted shows differences an admin chose to keep, with the reason. They count as matching.",
      action: "Filter on Accepted and open the LAPS details.",
      ready: ready("button", "Hide"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "drift", chapter: "Read the drift",
      caption: "Drift lists value mismatches and settings missing in the tenant, with the OIB and tenant values.",
      action: "Filter on Drift and open the BitLocker details.",
      ready: ready("heading", "Validation results"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "accept-setting", chapter: "Accept one difference",
      caption: "Accept a difference you intend to keep and add a reason. This does not change Intune.",
      action: "Accept the startup authentication difference with a reason.",
      ready: ready("dialog", "Accept drift"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "fix-drift", chapter: "Find the fix",
      caption: "Fix drift opens a review of the remaining differences. Nothing is applied until you confirm.",
      action: "Open Fix drift for the BitLocker policy and stop on the review.",
      ready: ready("heading", "Review the drift fix"), holdSeconds: 3, resultProvenance: "fixture",
    },
  ],
  posterStep: "drift",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })
  const flow = page.locator("[data-flow-shell]")
  const row = (/** @type {string} */ name) => flow.getByRole("listitem").filter({ hasText: name }).first()
  const chip = (/** @type {string} */ label) => flow.getByRole("group", { name: "Filter by result" }).getByRole("button", { name: new RegExp("^" + label + "\\s*\\d+$") })

  await step("choose-platform", undefined, async () => {
    const platforms = page.getByRole("group", { name: "Operating systems" })
    await observe()
    await delay(1800)
    await click(platforms.getByRole("button", { name: /^Windows(?! 365)/ }), "Select Windows")
    await platforms.getByRole("button", { name: /^Windows(?! 365)/, pressed: true }).waitFor()
    await observe()
    await delay(2500)
    await click(button("Continue"), "Continue to the results")
  })

  await step("validate-all", undefined, async () => {
    await flow.getByText("Next: select Validate all", { exact: true }).waitFor()
    await observe()
    await delay(2500)
    await click(button("Validate all (4)"), "Validate all")
    await button("Validate all again (4)").waitFor()
    await observe()
    await delay(4500)
  })

  await step("accepted", async () => {
    await click(chip("Accepted"), "Show accepted results")
    await delay(1000)
    await click(row(LAPS).getByRole("button", { name: "Details", exact: true }), "Open the LAPS details")
  }, async () => {
    await smoothScrollTo(page, row(LAPS))
    await observe()
    await delay(5000)
  })

  await step("drift", async () => {
    await click(chip("Drift"), "Show drift")
    await delay(1000)
    await click(row(BITLOCKER).getByRole("button", { name: "Details", exact: true }), "Open the BitLocker details")
  }, async () => {
    await row(BITLOCKER).getByText("Value mismatches (2)").waitFor()
    await smoothScrollTo(page, row(BITLOCKER).getByText("Value mismatches (2)"))
    await observe()
    await delay(5500)
  })

  await step("accept-setting", () => click(row(BITLOCKER).getByRole("row").filter({ hasText: STARTUP }).getByRole("button", { name: "Accept", exact: true }), "Accept this difference"), async () => {
    const dialog = page.getByRole("dialog", { name: "Accept drift" })
    await observe()
    await delay(1200)
    await dialog.getByRole("textbox", { name: "Reason (optional)" }).fill("Kiosk devices start without a PIN")
    await observe()
    await delay(1200)
    await click(dialog.getByRole("button", { name: "Accept drift", exact: true }), "Accept the difference")
    await dialog.waitFor({ state: "detached" })
    await row(BITLOCKER).getByText("Kiosk devices start without a PIN", { exact: false }).waitFor()
    await smoothScrollTo(page, row(BITLOCKER).getByRole("row").filter({ hasText: STARTUP }))
    await observe()
    await delay(4500)
  })

  await step("fix-drift", async () => {
    await smoothScrollTo(page, row(BITLOCKER))
    await click(row(BITLOCKER).getByRole("button", { name: /Fix drift/ }).first(), "Open Fix drift")
  }, async () => {
    await observe()
    await delay(2500)
    await smoothScrollTo(page, flow.getByText(/^Use the full OIB configuration/))
    await observe()
    await delay(4500)
  })
}
