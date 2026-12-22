import { setTimeout as delay } from "node:timers/promises"
export { loadLicensingFixture as loadFixture } from "../lib/fixtures/licensing.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const page$ = "main div.max-w-5xl"
const summary = `${page$} > div:nth-child(2)`
const tenantsCard = `${page$} > div:has(h3:text-is("Tenants"))`
const trialCard = `${page$} section:has(h2:text-matches("^Pro trial"))`
const endTitle = "End the Pro trial now?"
const endDialog = '[role="dialog"]:has(h2:text-is("End the Pro trial now?"))'

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 28) {
  return { id, selector, crop16x9: true, crop9x16: true, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-28",
  slug: "fv-28-licensing",
  title: "Start a Pro trial and activate a license",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "licensing",
  expectedDialogs: [endTitle],
  // The trial offer is this walkthrough's subject. Every other trial, sign-in or license prompt still fails the capture.
  expectedPrompts: ["Try Pro free", "start a free trial"],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["start-trial", "activate-key", "share-license"],
  },
  sourceAnchors: [
    "src/renderer/pages/LicensePage.tsx",
    "src/renderer/components/TenantTrial.tsx",
    "src/renderer/components/CommunityTenantPicker.tsx",
    "src/shared/plans.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Licensing and Pro trials",
    subtitleLines: ["Start a free Pro trial, activate a license key, and share it with your admins."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "One license for the whole admin team",
    subtitleLines: ["Other admins who sign in to the tenant are licensed without a key of their own."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "community-plan", chapter: "Community plan",
      caption: "Open License. This tenant is on Community, the free plan for one tenant with weekly backups.",
      action: "Show the License page with the tenant on Community and the trial offer.",
      ready: ready(`${tenantsCard}:has-text("Community (free)")`), focus: focus("community-license", page$),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "start-trial", chapter: "Try Pro free",
      caption: "Try Pro free starts a 30-day Pro trial for this tenant right away. No card and no email needed.",
      action: "Start the tenant trial and show the trial card.",
      ready: ready(`${trialCard}:has-text("30 days left")`), focus: focus("trial-card", trialCard),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "community-fallback", chapter: "Back to Community",
      caption: "Use Community instead would end the trial early. Keep the trial to stay on Pro.",
      action: "Open the end-trial confirmation and keep the trial.",
      ready: ready(endDialog), focus: focus("end-trial-dialog", endDialog, 16),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "activate-key", chapter: "Activate a license key",
      caption: "After you buy Pro, paste the license key and select Activate. The plan and its tenant allowance appear.",
      action: "Type the license key, activate it and read the Pro summary.",
      ready: ready(`${summary}:has-text("Pro plan active")`), focus: focus("pro-summary", page$),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "share-license", chapter: "Share with your admins",
      caption: "Tick Let other admins in this tenant use this license. They sign in and are licensed, and the key stays here.",
      action: "Share the license with the tenant's other admins.",
      ready: ready(`${tenantsCard} button[role="checkbox"][data-state="checked"]`), focus: focus("share-license", tenantsCard),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
  ],
  posterStep: "activate-key",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const license = page.locator(page$)
  const trial = page.locator(trialCard)
  const confirm = page.getByRole("dialog", { name: endTitle, exact: true })
  const tenants = page.locator(tenantsCard)
  const scrollTo = (/** @type {import("playwright").Locator} */ locator) => locator.evaluate(
    element => element.scrollIntoView({ block: "center", behavior: "smooth" }),
  )

  await step("community-plan", undefined, async () => {
    await license.getByRole("button", { name: "Try Pro free", exact: true }).waitFor()
    await observe()
    await delay(7500)
  })

  await step("start-trial", () => click(license.getByRole("button", { name: "Try Pro free", exact: true }), "Start the Pro trial"), async () => {
    await observe()
    await delay(8000)
  })

  await step("community-fallback", async () => {
    await scrollTo(trial.getByRole("button", { name: "Use Community instead", exact: true }))
    await delay(700)
    await click(trial.getByRole("button", { name: "Use Community instead", exact: true }), "Preview ending the trial")
  }, async () => {
    await observe()
    await delay(7000)
  })

  await step("activate-key", async () => {
    await click(confirm.getByRole("button", { name: "Keep the trial", exact: true }), "Keep the trial")
    await confirm.waitFor({ state: "hidden" })
    const field = license.getByLabel("License key", { exact: true })
    await scrollTo(field)
    await delay(700)
    await click(field, "Paste the license key")
    await field.pressSequentially("TVPRO-CONTOSO-7Q4M-2KXD", { delay: 45 })
    await click(license.getByRole("button", { name: "Activate", exact: true }), "Activate the license key")
    await license.getByText("License activated.", { exact: true }).waitFor()
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }))
    await page.locator("main").evaluate(element => element.scrollTo({ top: 0, behavior: "smooth" }))
  }, async () => {
    await observe()
    await delay(8000)
  })

  await step("share-license", async () => {
    await scrollTo(tenants)
    await delay(700)
    await click(tenants.getByText("Let other admins in this tenant use this license", { exact: true }), "Share the license with the tenant")
  }, async () => {
    await license.getByText("Other admins in this tenant can now use this license after signing in.", { exact: true }).waitFor()
    await observe()
    await delay(7000)
  })
}
