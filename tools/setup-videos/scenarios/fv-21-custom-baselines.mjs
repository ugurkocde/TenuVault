import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadCustomBaselinesFixture as loadFixture } from "../lib/fixtures/custom-baselines.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: import("playwright").Page, locator: import("playwright").Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

const baselineName = "Contoso Windows standard"
const avPolicy = "Win - OIB - ES - Defender Antivirus - D - AV Configuration"
const list = 'section[aria-label="Baselines"]'
const header = 'section[aria-label="Baseline"]'
const settings = 'section[aria-label="Settings"]'
const history = 'section[aria-label="Version history"]'
const releases = 'section[aria-label="Releases"]'
const rebase = 'section:has(> div h3:text-is("2. Choose what to keep"))'
const deploy = 'section[aria-label="Deploy"]'

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @param {number} [padding] @returns {FocusAnchor} */
function focus(id, selector, padding = 24) {
  return { id, selector, crop16x9: true, crop9x16: true, highlight: false, padding }
}

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-21",
  slug: "fv-21-custom-baselines",
  title: "Edit and update a custom baseline",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "custom-baselines",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["edit-setting", "review-update", "resolve-conflict"],
  },
  sourceAnchors: [
    "src/renderer/pages/BaselinesPage.tsx",
    "src/renderer/features/custom-baselines/BaselineDetail.tsx",
    "src/renderer/features/custom-baselines/VersionEditor.tsx",
    "src/renderer/features/custom-baselines/RebasePanel.tsx",
    "src/renderer/features/custom-baselines/DeployPanel.tsx",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Edit and update a custom baseline",
    subtitleLines: ["Save a new version, then take a newer OpenIntuneBaseline release."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Review the change set before applying",
    subtitleLines: ["Nothing reaches the tenant until you approve and apply a deployment."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-list", chapter: "My baselines",
      caption: "My baselines lists your own baselines, customized from OpenIntuneBaseline or taken from a backup.",
      action: "Read the baseline list and the newer OIB version badge.",
      ready: ready(`${list} li`), focus: focus("baseline-list", list),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "open-baseline", chapter: "Open a baseline",
      caption: "Open a baseline to see its base release, current version and the policies it leaves out.",
      action: "Open the customized OIB baseline and read its provenance.",
      ready: ready(`${header} h2:text-is("${baselineName}")`), focus: focus("baseline-header", header),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "edit-setting", chapter: "Edit a setting",
      caption: "Search the settings and change a value. Saving needs a change note and creates a new version.",
      action: "Find Cloud Block Level, choose Zero Tolerance and save version 3.",
      ready: ready(`${settings} h3:text-matches("^Version 2")`), focus: focus("baseline-settings", settings),
      holdSeconds: 2.5, verticalHoldSeconds: 0.5, resultProvenance: "fixture",
    },
    {
      id: "version-history", chapter: "Version history",
      caption: "History keeps every version with its note. Earlier versions never change.",
      action: "Open History and read the three versions.",
      ready: ready(`${history} li`), focus: focus("baseline-history", history),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
    {
      id: "review-update", chapter: "Review a newer release",
      caption: "In OIB updates, review the changes in the newer release. Your edits carry forward.",
      action: "Compare the baseline with OpenIntuneBaseline Windows v3.7 and expand the antivirus policy.",
      ready: ready(`${releases} button:text-is("Review changes in windows-v3.7")`), focus: focus("baseline-rebase", "main"),
      holdSeconds: 2.5, verticalHoldSeconds: 0.5, resultProvenance: "fixture",
    },
    {
      id: "resolve-conflict", chapter: "Choose what to keep",
      caption: "Both sides changed Cloud Block Level. Choose Keep mine or Take new, then save your decisions.",
      action: "Keep the edited value for the conflicting setting and save the decision.",
      ready: ready(`${rebase} select[aria-label="Choose value"]`), focus: focus("rebase-conflict", rebase),
      holdSeconds: 2.5, verticalHoldSeconds: 0.5, resultProvenance: "fixture",
    },
    {
      id: "deploy-version", chapter: "Review the deployment",
      caption: "Save the updated version, then open Review deployment. New policies start unassigned.",
      action: "Save version 4 and open the deployment options without planning a change set.",
      ready: ready(`${rebase} button:text-is("Save updated version"):enabled`), focus: focus("baseline-deploy", "main"),
      holdSeconds: 2.5, resultProvenance: "fixture",
    },
  ],
  posterStep: "resolve-conflict",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click, observe }) {
  const button = (/** @type {import("playwright").Locator} */ scope, /** @type {string} */ name) => scope.getByRole("button", { name, exact: true })
  const sections = page.getByRole("navigation", { name: "Baseline sections" })
  const editor = page.locator(settings)
  const update = page.locator(rebase)

  await step("open-list", undefined, async () => {
    await observe()
    await delay(5500)
  })

  await step("open-baseline", () => click(page.locator(list).getByRole("link", { name: new RegExp("^" + baselineName) }), "Open the baseline"), async () => {
    await observe()
    await delay(2500)
    const excluded = page.locator(header).locator("summary")
    await click(excluded, "Show the policies left out")
    await page.locator(header).getByText(/Compliance policies are not part of a custom baseline/).waitFor()
    await observe()
    await delay(3500)
  })

  await step("edit-setting", () => smoothScrollTo(page, editor.getByRole("searchbox", { name: "Search settings" })), async () => {
    const search = editor.getByRole("searchbox", { name: "Search settings" })
    await click(search, "Search the settings")
    await search.pressSequentially("cloud block", { delay: 80 })
    const level = editor.getByRole("combobox", { name: "Cloud Block Level", exact: true })
    await level.waitFor()
    await observe()
    await delay(2000)
    await level.selectOption({ label: "Zero Tolerance" })
    await editor.getByText(/^1 change\./).waitFor()
    const note = editor.getByRole("textbox", { name: "Change note (required)" })
    await smoothScrollTo(page, note)
    await click(note, "Write the change note")
    await note.pressSequentially("Block more unknown files for pilot devices.", { delay: 35 })
    await observe()
    await delay(1500)
    await click(button(editor, "Save as version 3"), "Save the new version")
    await editor.getByRole("heading", { name: /^Version 3/ }).waitFor()
    await observe()
    await delay(2500)
  })

  await step("version-history", async () => {
    await smoothScrollTo(page, sections)
    await click(button(sections, "History"), "Open the version history")
  }, async () => {
    await page.locator(history).getByText(/^Block more unknown files for pilot devices\./).first().waitFor()
    await observe()
    await delay(5000)
  })

  await step("review-update", () => click(button(sections, "OIB updates"), "Open OIB updates"), async () => {
    await observe()
    await delay(2000)
    await click(button(page.locator(releases), "Review changes in windows-v3.7"), "Compare with the newer release")
    const policy = update.getByRole("button", { name: new RegExp(avPolicy.replace(/[()]/g, "\\$&")) })
    await policy.waitFor()
    await smoothScrollTo(page, policy)
    await observe()
    await delay(1800)
    await click(policy, "Expand the antivirus policy")
    await update.getByText("conflicting edit", { exact: true }).waitFor()
    await observe()
    await delay(3500)
  })

  await step("resolve-conflict", undefined, async () => {
    const choose = update.getByRole("combobox", { name: "Choose value" })
    await smoothScrollTo(page, choose)
    await observe()
    await delay(2000)
    await choose.selectOption({ label: "Keep mine" })
    await delay(1200)
    await click(button(update, "Save decisions"), "Save the decision")
    await update.getByText("ready", { exact: true }).waitFor()
    await observe()
    await delay(3000)
  })

  await step("deploy-version", undefined, async () => {
    await observe()
    await delay(1500)
    await click(button(update, "Save updated version"), "Save the updated version")
    const review = page.getByRole("button", { name: "Review deployment", exact: true })
    await review.and(page.locator(":enabled")).waitFor()
    await smoothScrollTo(page, review)
    await observe()
    await delay(2200)
    await click(review, "Open the deployment options")
    const panel = page.locator(deploy)
    await panel.getByRole("heading", { name: "Deploy version 4", exact: true }).waitFor()
    await smoothScrollTo(page, panel.getByRole("heading", { name: "Deploy version 4", exact: true }))
    await observe()
    await delay(4000)
  })
}
