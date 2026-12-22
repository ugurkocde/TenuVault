import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"
export { loadBackgroundTasksFixture as loadFixture } from "../lib/fixtures/background-tasks.mjs"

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

const schedule = '[aria-labelledby="health-schedule-heading"]'
const reviewNow = schedule + ' button:not([disabled]):has-text("Review now")'
const activity = 'section[aria-label="Background activity"]'
const done = activity + ':has(h2:has-text("Done"))'
const trayOptions = '#settings-background:not([hidden]) label:has-text("when I close the window")'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-52",
  slug: "fv-52-background-tasks",
  title: "Monitor background tasks",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "background-tasks",
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/BackgroundTasksPanel.tsx",
    "src/renderer/features/health-review/HealthReviewTab.tsx",
    "src/renderer/pages/SettingsPage.tsx",
    "src/main/tray.ts",
  ],
  intro: {
    eyebrow: "TenuVault Desktop", title: "Monitor background tasks",
    subtitleLines: ["Keep working while reviews, reports and scans run in the background."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Work keeps running",
    subtitleLines: ["Background activity shows running and finished tasks on every page."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "health-review", chapter: "A task that takes a while",
      caption: "In Operations, a health review reads every stored backup. The last review found one open finding.",
      action: "Read the last review and its open finding.",
      ready: ready(reviewNow), focus: focus("health-review", schedule),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "start-review", chapter: "Run in the background",
      caption: "Select Review now. Background activity shows the running task, and you can move on to another page.",
      action: "Start the review, then open Settings while it runs.",
      ready: ready(reviewNow), focus: focus("activity-running", activity, true),
      holdSeconds: 1.5, resultProvenance: "fixture",
    },
    {
      id: "task-done", chapter: "Finished tasks",
      caption: "When it finishes, the panel marks it done and a notice links to the result.",
      action: "Read the finished task in Background activity.",
      ready: ready(done), focus: focus("activity-done", activity, true),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "view-results", chapter: "View results",
      caption: "View results opens the page with the new review. The open finding is resolved.",
      action: "Open the result from the panel.",
      ready: ready(done + ' a:text-is("View results")'), focus: focus("review-result", schedule),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "clear", chapter: "Hide or clear",
      caption: "Hide folds the panel away. Clear removes finished tasks. Failures stay until you dismiss them.",
      action: "Hide, show and clear the panel.",
      ready: ready(done), focus: focus("activity-clear", "main"),
      holdSeconds: 1.5, resultProvenance: "fixture",
    },
    {
      id: "tray", chapter: "Keep running in the tray",
      caption: "In Settings, Background backups keeps TenuVault running in the tray or menu bar when you close the window.",
      action: "Open Background backups and read the tray options.",
      ready: ready(trayOptions), focus: focus("tray-options", "#settings-background"),
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "task-done",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const aside = page.locator("aside")
  const panel = page.locator(activity)

  await step("health-review", undefined, async () => {
    await smoothScrollTo(page, page.getByText("Last review", { exact: true }))
    await delay(4000)
    await smoothScrollTo(page, page.getByText("No backup in the last 24 hours", { exact: true }))
    await delay(4500)
  })

  await step("start-review", () => smoothScrollTo(page, page.locator(reviewNow)), async () => {
    await click(page.locator(reviewNow), "Review now")
    await panel.getByText("Reviewing backups of Contoso").waitFor()
    await delay(3000)
    await click(aside.getByRole("link", { name: "Settings", exact: true }), "Open Settings while the review runs")
    await panel.getByText("Reviewing backups of Contoso").waitFor()
    await delay(2500)
  })

  await step("task-done", () => page.locator(done).waitFor({ timeout: 15_000 }), async () => {
    await smoothScrollTo(page, panel.getByText("Health review", { exact: true }))
    await delay(5500)
  })

  await step("view-results", undefined, async () => {
    await click(panel.getByRole("link", { name: "View results", exact: true }).first(), "View the review results")
    await page.locator(schedule).waitFor()
    await page.getByText("No open findings.", { exact: false }).first().waitFor()
    await smoothScrollTo(page, page.getByText("Last review", { exact: true }))
    await delay(5000)
  })

  await step("clear", undefined, async () => {
    await click(panel.getByRole("button", { name: "Hide background tasks", exact: true }), "Hide the panel")
    await delay(2500)
    await click(panel.getByRole("button", { name: "Show background tasks", exact: true }), "Show the panel again")
    await delay(2000)
    await click(panel.getByRole("button", { name: "Clear", exact: true }), "Clear finished tasks")
    await panel.waitFor({ state: "detached" })
    await delay(2500)
  })

  await step("tray", async () => {
    await click(aside.getByRole("link", { name: "Settings", exact: true }), "Open Settings")
    await click(page.getByRole("navigation", { name: "Settings sections", exact: true }).getByRole("link", { name: "Background backups", exact: true }), "Open Background backups")
  }, async () => {
    await smoothScrollTo(page, page.locator(trayOptions))
    await delay(6500)
  })
}
