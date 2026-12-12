import { setTimeout as delay } from "node:timers/promises"
export { loadScheduledBackupsFixture as loadFixture } from "../lib/fixtures/scheduled-backups.mjs"

/** @import { CaptureContext } from "../lib/electron-host.mjs" */
/** @import { FocusAnchor, ReadyAnchor, ScenarioSpec } from "../types.ts" */

/** @param {string} selector @returns {ReadyAnchor} */
function ready(selector) {
  return { selector, timeoutMs: 12_000, dismissHover: true }
}

/** @param {string} id @param {string} selector @returns {FocusAnchor} */
function focus(id, selector) {
  return { id, selector, crop16x9: false, crop9x16: true, highlight: false, padding: 28 }
}

const runners = '[role="radiogroup"][aria-label="Where automatic backups run"]'
const scheduleFields = 'fieldset:has(#schedule-frequency)'
const nextRuns = 'div:has(> p:text-is("Next runs"))'
const closedApp = '#settings-background div:has(> label:has-text("Run scheduled backups when TenuVault is closed"))'
const retention = '#settings-background div:has(> label[for="retention"])'

/** @type {ScenarioSpec} */
export const scenario = {
  id: "FV-05",
  slug: "fv-05-scheduled-backups",
  title: "Schedule local backups",
  mode: "fixture",
  theme: "app-charcoal-coral",
  fixture: "scheduled-backups",
  expectedDialogs: [],
  targetSeconds: [60, 120],
  verticalCut: {
    enabled: true, internalOnly: true, targetSeconds: [20, 45], introSeconds: 2, outroSeconds: 2,
    stepIds: ["preview-daily-times", "inspect-closed-app-runner", "inspect-retention"],
  },
  sourceAnchors: [
    "src/portal/app/portal/backup/page.tsx",
    "src/renderer/components/BackupSchedulePanel.tsx",
    "src/renderer/components/ScheduleFields.tsx",
    "src/renderer/pages/SettingsPage.tsx",
    "src/shared/plans.ts",
  ],
  disclosure: {
    badgeText: "Desktop demo · Simulated schedule and runner",
    transcriptLine: "Silent walkthrough using a simulated Pro schedule, Windows runner status, and retention setting. The daily recurrence is an unsaved draft. The demo installs no runner and changes no settings.",
  },
  intro: {
    eyebrow: "TenuVault Desktop", title: "Schedule local backups",
    subtitleLines: ["Review recurrence, closed-app backups, and retention."], durationSeconds: 4,
  },
  outro: {
    eyebrow: "TenuVault Desktop", title: "Review your next run",
    subtitleLines: ["Check the schedule, runner status, and how long backups are kept."], durationSeconds: 5,
  },
  mandatoryMasks: [{
    id: "sidebar-tenant-identity", selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
    required: true, padding: 3, reason: "Cover the name and domain in the fixed desktop tenant switcher.",
  }],
  steps: [
    {
      id: "open-local-schedule", chapter: "Choose where backups run",
      caption: "In Backup, open Schedule and find On this computer under Automatic backups.",
      action: "Show the local runner selected on the Schedule tab.",
      ready: ready(runners), focus: focus("runner-choice", runners),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-weekly-schedule", chapter: "Weekly recurrence",
      caption: "This example runs on Mondays at 9:00. Community supports one weekly run.",
      action: "Inspect the simulated saved weekly schedule.",
      ready: ready('#schedule-frequency-weekly[aria-checked="true"]'), focus: focus("weekly-recurrence", scheduleFields),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "preview-daily-times", chapter: "Draft multiple daily times",
      caption: "On Pro or MSP, choose Daily and Add time. These changes are a draft until you select Save.",
      action: "Preview a daily schedule with two times without saving.",
      ready: ready('#schedule-frequency-daily[aria-checked="true"]'), focus: focus("daily-recurrence", scheduleFields),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "inspect-next-runs", chapter: "Preview upcoming runs",
      caption: "Use Next runs to confirm when the draft would run in the selected time zone.",
      action: "Show the preview dates for the unsaved daily recurrence.",
      ready: ready(nextRuns), focus: focus("next-runs-preview", nextRuns),
      holdSeconds: 2, resultProvenance: "fixture",
    },
    {
      id: "inspect-closed-app-runner", chapter: "Closed-app runner",
      caption: "Background backups shows a simulated active Windows runner. The computer must be awake and you must be signed in.",
      action: "Follow the Settings link and inspect the simulated Task Scheduler status.",
      ready: ready(closedApp + ' [role="status"]:has-text("Active: Windows Task Scheduler")'),
      focus: focus("closed-app-status", closedApp),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
    {
      id: "inspect-retention", chapter: "Backup retention",
      caption: "This Pro example keeps 90 days. Cleanup runs after a successful backup and always keeps the newest backup.",
      action: "Show the staged retention choice and the cleanup rule.",
      ready: ready("#settings-background #retention"), focus: focus("retention-control", retention),
      holdSeconds: 2, verticalHoldSeconds: 1, resultProvenance: "fixture",
    },
  ],
  posterStep: "open-local-schedule",
}

/** @param {CaptureContext} ctx */
export async function runSteps({ page, step, click }) {
  const scrollTo = (/** @type {import("playwright").Locator} */ locator) => locator.evaluate(
    element => element.scrollIntoView({ block: "center" }),
  )
  const schedule = page.locator(scheduleFields)
  const time2 = schedule.getByLabel("Time 2", { exact: true })
  const retentionSelect = page.getByLabel("Keep backups for", { exact: true })

  await step("open-local-schedule", () => scrollTo(page.locator(runners)), async () => {
    await page.getByRole("radio", { name: /^On this computer/, checked: true }).waitFor()
    await delay(7000)
  })

  await step("inspect-weekly-schedule", () => scrollTo(schedule), async () => {
    await schedule.getByRole("button", { name: "Monday", pressed: true, exact: true }).waitFor()
    await delay(7500)
  })

  await step("preview-daily-times", async () => {
    await click(schedule.getByRole("radio", { name: "Daily", exact: true }), "Preview a daily recurrence")
    await click(schedule.getByRole("button", { name: "Add time", exact: true }), "Add another time to the draft")
    await time2.waitFor()
    await scrollTo(schedule)
  }, async () => {
    await page.getByRole("button", { name: "Save", exact: true }).and(page.locator(":enabled")).waitFor()
    await delay(8500)
  })

  await step("inspect-next-runs", () => scrollTo(page.locator(nextRuns)), async () => {
    await page.locator(nextRuns).getByRole("listitem").first().waitFor()
    await delay(7500)
  })

  await step("inspect-closed-app-runner", async () => {
    await click(page.getByRole("link", { name: "Settings > Background backups", exact: true }), "Open Background backups settings")
    await page.locator(closedApp).waitFor()
    await scrollTo(page.locator(closedApp))
  }, async () => {
    await page.getByRole("checkbox", { name: "Run scheduled backups when TenuVault is closed", checked: true }).waitFor()
    await delay(8500)
  })

  await step("inspect-retention", () => scrollTo(retentionSelect), async () => {
    if (await retentionSelect.inputValue() !== "90") throw new Error("Expected the simulated 90-day retention setting.")
    await delay(8000)
  })
}
