import { holdView, ready, sidebarTenantMask } from "./batch-4-capture.mjs"
export { loadBackgroundTasksFixture as loadFixture } from "../lib/fixtures/background-tasks.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */

const start = "button:text-is(\"Scan latest backup\")"
const activity = "section[aria-label=\"Background activity\"]"
const running = "section[aria-label=\"Background activity\"] [role=\"progressbar\"][aria-label=\"Hygiene scan in progress\"]"
const done = "section[aria-label=\"Background activity\"] a:text-is(\"View results\")"
const compact = "section[aria-label=\"Background activity\"] button[aria-label=\"Show background tasks\"]"
const tray = "#settings-background label:text-matches(\"^Keep running in the tray\")"
const cleared = "section[aria-label=\"Latest hygiene scan\"] :text-is(\"Complete collection\")"

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-52",
  slug: "fv-52-background-tasks",
  title: "Monitor desktop background activity",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "background-tasks",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  sourceAnchors: [
    "src/renderer/components/BackgroundTasksPanel.tsx",
    "src/main/tray.ts",
    "src/renderer/pages/SettingsPage.tsx",
    "src/renderer/features/hygiene/HygieneTab.tsx",
    "src/renderer/lib/background-tasks.tsx",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated background activity",
    transcriptLine: "The scan, progress, and results are simulated. No scan contacted a tenant and nothing was sent, applied, or written. The installed system tray action is described in the walkthrough.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Monitor desktop background activity",
    subtitleLines: ["Start a sample task, find its result, and locate the tray preference."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Return to TenuVault from the tray",
    subtitleLines: ["On a supported installed build, choose Open TenuVault from the system tray or menu bar."], durationSeconds: 5,
  },
  mandatoryMasks: [sidebarTenantMask],
  steps: [
    {
      id: "find-background-work", chapter: "Start a task",
      caption: "Tasks such as a hygiene scan can run in the background. Start from the screen that owns the task and look for the floating activity panel.",
      action: "Show the scan control before starting the simulated task.",
      ready: ready(start),
      focus: { id: "find-background-work-focus", selector: start, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "watch-running-task", chapter: "Running activity",
      caption: "The activity panel shows the running task, its status, and a link back to the screen that started it.",
      action: "Start the simulated scan and wait for the running card.",
      ready: ready(start),
      focus: { id: "watch-running-task-focus", selector: activity, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-finished-task", chapter: "Completed activity",
      caption: "When the task finishes, View results opens its owning screen for the right tenant. The card stays available until it clears or expires.",
      action: "Wait for the simulated scan to complete and show its result link.",
      ready: ready(done),
      focus: { id: "inspect-finished-task-focus", selector: activity, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "collapse-task-panel", chapter: "Collapse or expand",
      caption: "Use the chevron to collapse the panel while retaining its header. Expand it again to see the task cards.",
      action: "Collapse the completed task panel.",
      ready: ready(compact),
      focus: { id: "collapse-task-panel-focus", selector: activity, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "clear-finished", chapter: "Clear completed activity",
      caption: "Clear dismisses completed entries from the panel. The saved scan result stays in Conflicts and hygiene.",
      action: "Expand the panel, clear the finished activity, and show the retained scan.",
      ready: ready(cleared),
      focus: { id: "clear-finished-focus", selector: cleared, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "find-tray-preference", chapter: "Reopen from the tray",
      caption: "In Background backups, find Keep running in the tray. On an installed build, Open TenuVault in the tray reopens the window.",
      action: "Open the desktop tray preference and show its simulated saved state.",
      ready: ready(tray),
      focus: { id: "find-tray-preference-focus", selector: tray, padding: 24 },
      holdSeconds: 2, resultProvenance: "fixture",
    },
  ],
  posterStep: "inspect-finished-task",
}

/** @param {CaptureContext} context */
export async function runSteps({ page, step, click, observe }) {
  await step("find-background-work", undefined, () => holdView(page, start))
  await step("watch-running-task", async () => {
    await page.locator(start).waitFor()
  }, async () => {
    await click(page.locator(start), "Start the simulated background scan")
    await page.locator(running).waitFor({ state: "visible" })
    await observe()
    await holdView(page, activity)
  })
  await step("inspect-finished-task", undefined, () => holdView(page, activity))
  await step("collapse-task-panel", async () => {
    await click(page.getByRole("button", { name: "Hide background tasks", exact: true }), "Collapse background activity")
  }, () => holdView(page, activity))
  await step("clear-finished", async () => {
    await click(page.getByRole("button", { name: "Show background tasks", exact: true }), "Expand background activity")
    await click(page.locator(activity).getByRole("button", { name: "Clear", exact: true }), "Clear completed activity")
    await page.locator(activity).waitFor({ state: "hidden" })
  }, () => holdView(page, cleared))
  await step("find-tray-preference", async () => {
    await click(page.getByRole("link", { name: "Settings", exact: true }), "Open Settings")
    await click(page.getByRole("link", { name: "Background backups", exact: true }), "Open Background backups")
  }, () => holdView(page, tray))
}
