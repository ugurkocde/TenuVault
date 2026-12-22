import { extendSettingsFixture } from "./settings-base.mjs"

/** @import { FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** @param {FixtureHandlers} handlers */
function customize({ ipcHandlers, apiRoutes }) {
  const [{ tenantId }] = /** @type {{ tenantId: string }[]} */ (ipcHandlers["auth:accounts"]())
  const counts = (/** @type {number} */ medium) => ({ critical: 0, high: 0, medium, low: 0, unknown: 0 })
  const run = (/** @type {string} */ id, /** @type {string} */ finishedAt, /** @type {string} */ summary, /** @type {number} */ medium) => ({
    id, status: "completed", summary, trigger: "manual", startedAt: finishedAt, finishedAt, missedWindows: 0,
    checks: [{ family: "backup", evaluated: true, detail: "Backups read from this device." }], counts: counts(medium), deliveries: [],
  })
  const earlier = run("review-1", "2026-12-08T08:00:00.000Z", "1 open finding.", 1)
  const latest = run("review-2", "2026-12-09T10:00:20.000Z", "No open findings.", 0)
  const finding = {
    id: "finding-1", key: "backup-age", family: "backup", check: "backup-age", severity: "medium", state: "open",
    title: "No backup in the last 24 hours", reason: "The newest backup is from Dec 7, 2026.",
    observedAt: "2026-12-08T08:00:00.000Z", evidenceAt: "2026-12-07T09:00:00.000Z",
    firstSeenAt: "2026-12-08T08:00:00.000Z", lastSeenAt: "2026-12-08T08:00:00.000Z", resolvedAt: null, occurrence: 1,
    owner: null, acknowledgedAt: null, acknowledgedBy: null, link: "/portal/backup", history: [],
  }
  let reviewed = false
  const status = () => ({
    schedule: { enabled: false, intervalHours: 24, lastReviewAt: (reviewed ? latest : earlier).finishedAt, lastAttemptAt: null, lastOutcome: "completed", nextDueAt: null },
    readiness: { state: "disabled", message: "Turn on Review on a schedule to review automatically.", signedIn: true, licensed: true, note: "A review reads the backups on this device and the stored signals. It changes nothing in the tenant." },
    lastRun: reviewed ? latest : earlier, counts: counts(reviewed ? 0 : 1),
    thresholds: { backupWarningHours: 24, backupCriticalHours: 72 }, endpoints: [],
  })
  apiRoutes["/api/health-review"] = (/** @type {FixtureRequest} */ request) => {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a POST request.")
    const { action, tenantId: target } = JSON.parse(new TextDecoder().decode(request.body))
    if (target !== tenantId) throw new Error("Unexpected review tenant.")
    if (action === "get-status") return status()
    if (action === "list-findings") return { findings: reviewed ? [{ ...finding, state: "resolved", resolvedAt: latest.finishedAt }] : [finding] }
    if (action === "run-review") {
      if (reviewed) throw new Error("This walkthrough reviews once.")
      // A review reads every stored backup, so it keeps running while the admin works elsewhere.
      return new Promise(resolve => setTimeout(() => {
        reviewed = true
        resolve({ run: latest })
      }, 9000))
    }
    throw new Error("Unexpected health review action: " + action)
  }
}

export function loadBackgroundTasksFixture() {
  return extendSettingsFixture("/portal/operations/health-review", customize)
}
