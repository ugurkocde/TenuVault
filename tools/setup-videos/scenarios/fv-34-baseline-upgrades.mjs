import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadBaselineUpgradesFixture as loadFixture } from "../lib/fixtures/baseline-upgrades.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const install = "section[aria-label=\"Installed baselines\"] li"
const comparison = "section[aria-label=\"Upgrade\"] ul[aria-label=\"Policies\"] table"
const conflict = "section[aria-label=\"Upgrade\"] tr:has(select[aria-label=\"Choose value\"])"
const kept = "section[aria-label=\"Upgrade\"] tr:has-text(\"Restart grace period\")"
const apply = "[role=\"dialog\"]:has-text(\"Apply this change set\")"
const approved = "section[aria-label=\"Upgrade\"] button:text-is(\"Apply to tenant\")"
const operations = "section[aria-label=\"Upgrade\"] section[aria-label=\"Operations\"]"
const verify = "section[aria-label=\"Upgrade\"] p:text-is(\"Read-back matched the planned settings.\")"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-34",
  slug: "fv-34-baseline-upgrades",
  title: "Review a three-way baseline upgrade",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "baseline-upgrades",
  expectedDialogs: ["Apply this change set"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/features/baseline-upgrades/BaselineUpgradesTab.tsx",
    "src/renderer/features/baseline-upgrades/UpgradeDetail.tsx",
    "src/renderer/features/shared/ChangeSetFlow.tsx",
    "src/renderer/features/shared/ConfirmWriteDialog.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated upgrade apply",
    transcriptLine: "The comparison, approval, apply confirmation, and read-back results are simulated fixtures. Nothing was sent, applied, or written to any tenant.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Review a three-way baseline upgrade",
    subtitleLines: ["Compare installed, tenant, and release values before reviewing an upgrade."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Review the result of every operation",
    subtitleLines: ["Check the pre-change backup and confirm that each changed policy was verified."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "inspect-install", chapter: "Installed baseline",
      caption: "Baseline Upgrades starts from a recorded baseline source. Check the installed reference, customization version, and newer release.",
      action: "Show the tracked Windows installation and the available release.",
      ready: ready(install),
      focus: { id: "inspect-install-focus", selector: install, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "compare-three-values", chapter: "Installed, tenant, release",
      caption: "Open the upgrade review and expand the policy. For screen lock, the tenant and release both changed the installed value.",
      action: "Open the stored review and expand the three-way comparison.",
      ready: ready(comparison),
      focus: { id: "compare-three-values-focus", selector: comparison, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "choose-conflict-value", chapter: "Resolve a conflict",
      caption: "For the conflicting screen lock timeout, choose the tenant value or the release value. This draft keeps the tenant value.",
      action: "Select the local value in the unsaved review.",
      ready: ready(conflict),
      focus: { id: "choose-conflict-value-focus", selector: conflict, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "verify-local-override", chapter: "Keep a documented override",
      caption: "The release did not change the restart grace period. The tenant’s documented override carries forward automatically.",
      action: "Compare the unchanged upstream value with the tenant override.",
      ready: ready(kept),
      focus: { id: "verify-local-override-focus", selector: kept, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "review-apply-confirmation", chapter: "Apply confirmation",
      caption: "This separate approved example shows the target and pre-change backup confirmation. Review those details before a real apply.",
      action: "Open the approved example and show the confirmation without submitting.",
      ready: ready(apply),
      focus: { id: "review-apply-confirmation-focus", selector: apply, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-verification", chapter: "Read-back results",
      caption: "After an apply, check each result. This previously saved example shows one verified policy and the evidence captured before the write.",
      action: "Close the confirmation and expand the stored read-back result.",
      ready: ready(verify),
      focus: { id: "read-verification-focus", selector: operations, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "compare-three-values",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click }) {
  await step("inspect-install", undefined, () => holdView(page, install))
  await step("compare-three-values", async () => {
    await click(page.getByRole("button", { name: /Windows baseline 1.3 review/ }), "Open the stored upgrade review")
    await click(page.getByRole("list", { name: "Policies" }).getByRole("button", { name: /Windows device restrictions/ }), "Expand the compared policy")
  }, () => holdView(page, comparison))
  await step("choose-conflict-value", async () => {
    await page.getByLabel("Choose value", { exact: true }).selectOption("local")
  }, () => holdView(page, conflict))
  await step("verify-local-override", undefined, () => holdView(page, kept))
  await step("review-apply-confirmation", async () => {
    await click(page.getByRole("button", { name: /Windows baseline approved example/ }), "Open the stored approval")
    await click(page.locator(approved), "Show the apply confirmation")
  }, () => holdView(page, apply))
  await step("read-verification", async () => {
    await page.keyboard.press("Escape")
    await click(page.getByRole("button", { name: /Windows baseline 1.2 read-back/ }), "Open the saved results")
    await click(page.locator(operations).getByRole("button", { name: /Windows device restrictions/ }), "Read the operation outcome")
  }, () => holdView(page, operations))
}
