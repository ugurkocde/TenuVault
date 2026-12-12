import { setTimeout as delay } from "node:timers/promises"
export { loadFixture } from "../lib/fixtures/custom-baselines.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-21",
  slug: "fv-21-custom-baselines",
  title: "Version, rebase, and deploy a custom baseline",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "custom-baselines",
  expectedDialogs: ["Plan this deployment?"],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/pages/BaselinesPage.tsx",
    "src/renderer/features/custom-baselines/BaselineDetail.tsx",
    "src/renderer/features/custom-baselines/VersionEditor.tsx",
    "src/renderer/features/custom-baselines/RebasePanel.tsx",
    "src/renderer/features/custom-baselines/DeployPanel.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated custom baseline and deploy preview",
    transcriptLine: "Silent walkthrough. This walkthrough uses simulated demo data for custom baseline and deploy preview.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Version, rebase, and deploy a custom baseline",
    subtitleLines: ["Compare versions, resolve an upstream conflict, and review a change set."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Next step",
    subtitleLines: ["Review the planned operation before approving any deployment."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: "aside button[aria-label^=\"Switch tenant. Current:\"] > span:nth-of-type(2)",
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "find-baseline", chapter: "Find the baseline",
      caption: "Start in My baselines. Customize OpenIntuneBaseline or start with a complete tenant snapshot.",
      action: "Find the baseline.",
      ready: { selector: "section[aria-label=\"Create a baseline\"]", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "find-baseline", selector: "section[aria-label=\"Create a baseline\"]", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-current", chapter: "Inspect the current draft",
      caption: "Version 2 records a shorter idle lock timeout and the change note explains why.",
      action: "Inspect the current draft.",
      ready: { selector: "section[aria-label=\"Settings\"]:has(h3:has-text(\"Version 2\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "inspect-current", selector: "section[aria-label=\"Settings\"]:has(h3:has-text(\"Version 2\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "read-older-version", chapter: "Compare the earlier version",
      caption: "Use the version selector to read version 1. Return to the current version to work from the latest draft.",
      action: "Compare the earlier version.",
      ready: { selector: "section[aria-label=\"Settings\"]:has(h3:has-text(\"Version 1\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "read-older-version", selector: "section[aria-label=\"Settings\"]:has(h3:has-text(\"Version 1\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "open-rebase", chapter: "Review the upstream change",
      caption: "Rebase compares the original release, your version, and the new release. Here they changed the same setting.",
      action: "Review the upstream change.",
      ready: { selector: "table:has(th:text-is(\"New release\"))", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "open-rebase", selector: "table:has(th:text-is(\"New release\"))", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "resolve-conflict", chapter: "Choose the baseline value",
      caption: "Keep the local idle timeout and save a new version based on the updated release.",
      action: "Choose the baseline value.",
      ready: { selector: 'section[aria-label="Baseline"]:has-text("current v3")', timeoutMs: 12_000, dismissHover: true },
      focus: { id: "resolve-conflict", selector: 'section[aria-label="Baseline"]', highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "plan-deployment", chapter: "Review the deployment change set",
      caption: "Plan a simulated deployment. Review the recorded operation and its setting diff before approval or apply.",
      action: "Review the deployment change set.",
      ready: { selector: "section[aria-label=\"Operations\"]:has-text(\"Difference recorded\")", timeoutMs: 12_000, dismissHover: true },
      focus: { id: "plan-deployment", selector: "section[aria-label=\"Operations\"]:has-text(\"Difference recorded\")", highlight: false },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "find-baseline",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const button = (/** @type {string} */ name) => page.getByRole("button", { name, exact: true })

  await step("find-baseline", undefined, async () => {
    await page.locator("section[aria-label=\"Create a baseline\"]").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("inspect-current", async () => {
    await click(page.getByRole("link", { name: /^Workstation standard/ }), "Inspect the current draft")
  }, async () => {
    await page.locator("section[aria-label=\"Settings\"]:has(h3:has-text(\"Version 2\"))").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("read-older-version", async () => {
    await page.locator('section[aria-label="Settings"] select').selectOption("1")
  }, async () => {
    await page.locator("section[aria-label=\"Settings\"]:has(h3:has-text(\"Version 1\"))").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("open-rebase", async () => {
    await page.locator('section[aria-label="Settings"] select').selectOption("2")
    await click(button("OIB updates"), "Review the upstream change")
    await click(button("Review changes in macos-v2.0"), "Review the new OIB release")
    await click(page.getByRole("button", { name: /Workstation lock screen/ }), "Expand the conflicting setting")
  }, async () => {
    await page.locator("table:has(th:text-is(\"New release\"))").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("resolve-conflict", async () => {
    await page.getByLabel("Choose value").selectOption("local")
    await click(button("Save decisions"), "Save the rebase decision")
    await click(button("Save updated version"), "Save the rebased baseline as version 3")
  }, async () => {
    await page.locator('section[aria-label="Baseline"]').scrollIntoViewIfNeeded()
    await delay(7_000)
  })

  await step("plan-deployment", async () => {
    await click(button("Deploy"), "Review the deployment change set")
    await click(button("Plan deployment into Demo Tenant A"), "Open deployment planning")
    await click(button("Plan deployment"), "Create a simulated change set")
    await click(page.getByRole("button", { name: /update Workstation lock screen/i }), "Expand the planned operation")
  }, async () => {
    await page.locator("section[aria-label=\"Operations\"]:has-text(\"Difference recorded\")").first().scrollIntoViewIfNeeded()
    await delay(7_000)
  })
}
