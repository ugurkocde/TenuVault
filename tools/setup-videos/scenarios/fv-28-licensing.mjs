import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/licensing.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-28",
  slug: "fv-28-licensing",
  title: "Understand Community, trial, and Pro licensing",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "licensing",
  expectedDialogs: ["Choose your Community tenant"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/LicensePage.tsx",
    "src/renderer/components/TenantTrial.tsx",
    "src/renderer/components/CommunityTenantPicker.tsx",
    "src/shared/plans.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated license, trial, and key activation",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for license, trial, and key activation.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Understand Community, trial, and Pro licensing",
    subtitleLines: ["Review the active tenant, a Pro trial, and organization coverage."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Check which tenants a license covers on the License page."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "review-community", chapter: "Choose the Community tenant",
      caption: "Community covers one tenant. Review the pending selection and choose the tenant that will continue.",
      action: "Choose the Community tenant.",
      ready: { selector: "[role=\"dialog\"]:has-text(\"Choose your Community tenant\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-community", selector: "[role=\"dialog\"]:has-text(\"Choose your Community tenant\")", highlight: false },
      masks: [{ id: "community-tenant-identities", selector: "[role=\"dialog\"] button:text-matches(\"^Demo Tenant [AB]$\")", required: true, padding: 3, allowMultiple: true, reason: "Cover tenant identities in the Community tenant picker." }],
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "choose-community", chapter: "Continue on Community",
      caption: "With the active Community tenant chosen, the License page shows the no-card trial option.",
      action: "Continue on Community.",
      ready: { selector: "main button:text-is(\"Resume Pro trial\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "choose-community", selector: "main button:text-is(\"Resume Pro trial\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "start-trial", chapter: "Resume a simulated Pro trial",
      caption: "Resume a simulated no-card, no-email trial for one tenant and read when it ends.",
      action: "Resume a simulated Pro trial.",
      ready: { selector: "main h2:has-text(\"Pro trial\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "start-trial", selector: "main h2:has-text(\"Pro trial\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "activate-pro", chapter: "Activate a demo Pro key",
      caption: "Use a demo key to move to Pro. The simulated Pro plan covers two tenants.",
      action: "Activate a demo Pro key.",
      ready: { selector: "main :text-is(\"DEMO-XXXX-XXXX-PRO\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "activate-pro", selector: "main :text-is(\"DEMO-XXXX-XXXX-PRO\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-org-license", chapter: "Review organization coverage",
      caption: "Tenant rows show activation for the local key and a tenant licensed through its organization. MSP supports larger portfolios.",
      action: "Review organization coverage.",
      ready: { selector: "main :text-is(\"Active through your organization (Pro)\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "review-org-license", selector: "main :text-is(\"Active through your organization (Pro)\")", highlight: false },
      masks: [{ id: "license-tenant-ids", selector: "main p.font-mono:text-matches(\"^demo-tenant-[ab]$\")", required: false, padding: 3, allowMultiple: true, reason: "Cover tenant IDs in the license table." }],
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "review-community",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })

  await step("review-community", undefined, async () => {
    await page.locator("[role=\"dialog\"]:has-text(\"Choose your Community tenant\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("choose-community", async () => {
    await click(button("Demo Tenant A"), "Continue on Community")
  }, async () => {
    await page.locator("main button:text-is(\"Resume Pro trial\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("start-trial", async () => {
    await click(button("Resume Pro trial"), "Resume a simulated Pro trial")
  }, async () => {
    await page.locator("main h2:has-text(\"Pro trial\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("activate-pro", async () => {
    await page.getByLabel("License key", { exact: true }).fill("DEMO-XXXX-XXXX-PRO")
    await click(button("Activate"), "Simulate Pro activation")
  }, async () => {
    await page.locator("main :text-is(\"DEMO-XXXX-XXXX-PRO\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })

  await step("review-org-license", undefined, async () => {
    await page.locator("main :text-is(\"Active through your organization (Pro)\")").first().scrollIntoViewIfNeeded()
    await delay(8_800)
  })
}
