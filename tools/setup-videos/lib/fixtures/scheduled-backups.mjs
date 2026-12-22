import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** Serialized into Electron with the common signed-in Pro fixture.
 * @param {FixtureHandlers} fixture
 */
function customizeScheduledBackups({ ipcHandlers, apiRoutes }) {
  const [{ tenantId }] = /** @type {{ tenantId: string }[]} */ (ipcHandlers["auth:accounts"]())
  const schedule = {
    tenantId, enabled: true, frequency: "weekly", time: "09:00", weekday: 1,
    since: "2026-12-01T10:00:00.000Z", lastRunAt: "2026-12-07T09:00:00.000Z",
    lastAttemptAt: "2026-12-07T09:00:00.000Z", lastStatus: "Completed",
    attempts: 0, nextRunAt: "2026-12-14T09:00:00.000Z",
  }
  ipcHandlers["schedules:list"] = () => [schedule]
  ipcHandlers["preferences:get"] = () => ({
    closedAppBackups: true, startAtLogin: false, keepRunningInTray: false, retentionDays: 90,
    firstBackupNoteSeen: true, autoUpdate: false, nightlyUpdates: false, autoUpdateManaged: false,
  })
  // Read an example Windows state even if the capture host is Linux.
  ipcHandlers["app:info"] = () => ({ version: "0.6.5", platform: "win32", trayIconLoaded: false })
  ipcHandlers["backgroundLaunch:status"] = () => ({ supported: true, installed: true, active: true })
  ipcHandlers["backupReader:status"] = () => ({
    supported: true, available: true, reader: null, services: ["intune", "conditionalAccess", "entra"], setupArguments: "",
  })

  // Settings also mounts hidden panels that read connection and restore history.
  ipcHandlers["proxy:saved"] = () => []
  ipcHandlers["auth:packConsentPlan"] = () => null
  ipcHandlers["pdfBranding:get"] = () => ({ branding: null })
  /** @param {FixtureRequest} request */
  function assertHistoryList(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a demo history list request.")
    const body = JSON.parse(new TextDecoder().decode(request.body))
    if (body.action !== "list" || body.tenantId !== tenantId) throw new Error("The demo only permits listing its restore history.")
  }
  apiRoutes["/api/restore-journal"] = request => {
    assertHistoryList(request)
    return { records: [] }
  }
  apiRoutes["/api/restore-safety"] = request => {
    assertHistoryList(request)
    return { accountIds: [], runs: [] }
  }
}

export function loadScheduledBackupsFixture() {
  return extendReadOnlyFixture("/portal/backup?tab=schedule", customizeScheduledBackups)
}
