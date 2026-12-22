import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadOibExistingFixture as loadFixture } from "../lib/fixtures/oib-manage.mjs"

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

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-43",
  slug: "fv-43-oib-existing-deployment",
  title: "Update an existing OpenIntuneBaseline deployment",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "oib-manage",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/oib/ExistingDeployment.tsx",
    "src/renderer/components/oib/PolicySettings.tsx",
    "src/renderer/components/oib/ReviewDeploy.tsx",
    "src/renderer/components/oib/match-ui.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Update an existing OpenIntuneBaseline deployment",
    subtitleLines: ["Compare the tenant with the selected OIB version, then review the update."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Review before you update",
    subtitleLines: ["Check what changes, keep the settings you need, and choose a backup."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "choose-platform", chapter: "Choose a platform",
      caption: "In Existing deployment, choose the platform to compare. Here, Windows.",
      action: "Select Windows on the Platforms step.",
      ready: ready("heading", "Platforms"), holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "compare", chapter: "Compare the tenant",
      caption: "Compare matches tenant policies by OIBID or name. The cards count each status.",
      action: "Run Compare and read the status cards.",
      ready: ready("button", "Update available (1)"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "show-what-changes", chapter: "Show what changes",
      caption: "Filter on Update available. Show what changes reads the tenant policy and compares it setting by setting.",
      action: "Open Show what changes on the BitLocker policy.",
      ready: ready("heading", "Changed (2)"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "choose-update", chapter: "Choose how to update",
      caption: "Select the policy. Update the existing policy in place keeps its assignments.",
      action: "Select the BitLocker policy and keep Update the existing policy in place.",
      ready: ready("radio", "Update the existing policy in place"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "accepted-version", chapter: "Accepted versions",
      caption: "Accepted lists versions an admin chose to keep, with the reason. Undo returns them to the list.",
      action: "Filter on Accepted and read the kept LAPS version.",
      ready: ready("button", "Accepted (1)"), holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "select-new", chapter: "Add the new policy",
      caption: "Select all missing and outdated adds the new Edge policy. Then open Review deployment.",
      action: "Select the remaining new policy and open the review.",
      ready: ready("button", "Review deployment (2)"), holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-update", chapter: "Review the update",
      caption: "Choose Replace the existing policy, then keep or take each setting changed on both sides.",
      action: "Choose Replace the existing policy and keep the tenant value for startup authentication.",
      ready: ready("heading", "Review the deployment"), holdSeconds: 3, resultProvenance: "fixture",
    },
  ],
  posterStep: "show-what-changes",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const button = (/** @type {string | RegExp} */ name) => page.getByRole("button", { name, exact: typeof name === "string" })
  const flow = page.locator("[data-flow-shell]")
  const row = (/** @type {string} */ name) => flow.getByRole("listitem").filter({ hasText: name }).first()

  await step("choose-platform", undefined, async () => {
    const platforms = page.getByRole("group", { name: "Operating systems" })
    await observe()
    await delay(1800)
    await click(platforms.getByRole("button", { name: /^Windows(?! 365)/ }), "Select Windows")
    await platforms.getByRole("button", { name: /^Windows(?! 365)/, pressed: true }).waitFor()
    await observe()
    await delay(3500)
  })

  await step("compare", () => click(button("Compare"), "Compare with the selected version"), async () => {
    await observe()
    await delay(5500)
  })

  await step("show-what-changes", async () => {
    await click(button("Update available (1)"), "Show policies with an update")
    await delay(1500)
    await click(row(BITLOCKER).getByRole("button", { name: "Show what changes" }), "Show what changes")
  }, async () => {
    await smoothScrollTo(page, flow.getByRole("heading", { name: /^Added by OIB/ }))
    await observe()
    await delay(5500)
  })

  await step("choose-update", () => click(row(BITLOCKER).getByRole("checkbox", { name: "Select " + BITLOCKER }), "Select the BitLocker policy"), async () => {
    await flow.getByRole("radio", { name: "Update the existing policy in place", checked: true }).waitFor()
    await smoothScrollTo(page, flow.getByText("How to update", { exact: true }))
    await observe()
    await delay(4500)
  })

  await step("accepted-version", () => click(button("Accepted (1)"), "Show accepted versions"), async () => {
    await row(LAPS).getByRole("button", { name: "Undo" }).waitFor()
    await observe()
    await delay(5000)
  })

  await step("select-new", async () => {
    await click(button("All (5)"), "Show every policy")
    await click(button("Select all missing and outdated (1)"), "Select the new policy")
  }, async () => {
    await flow.getByRole("checkbox", { name: /Microsoft Edge - U - Extensions/, checked: true }).waitFor()
    await smoothScrollTo(page, row("Microsoft Edge - U - Extensions"))
    await observe()
    await delay(3500)
  })

  await step("review-update", () => click(button("Review deployment (2)"), "Open the deployment review"), async () => {
    await observe()
    await delay(2500)
    const replace = flow.getByRole("radio", { name: "Replace the existing policy" })
    await smoothScrollTo(page, replace)
    await click(replace, "Replace the existing policy")
    const choice = flow.getByRole("combobox", { name: "Choice for Require additional authentication at startup" })
    await choice.waitFor()
    await smoothScrollTo(page, choice)
    await observe()
    await delay(1500)
    await choice.selectOption("local")
    await observe()
    await delay(4500)
  })
}
