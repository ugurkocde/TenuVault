import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ ipcHandlers, apiRoutes, readBody, accounts: [account] }) {
  const collectedAt = "2026-12-08T09:00:00.000Z"
  const ipcPreferences = /** @type {Record<string, unknown>} */ (ipcHandlers["preferences:get"]())
  ipcHandlers["preferences:get"] = () => ({ ...ipcPreferences, keepRunningInTray: true })
  ipcHandlers["app:info"] = () => ({ version: "0.6.5", platform: "win32", trayIconLoaded: true })

  const scan = {
    id: "demo-background-scan", backupId: "demo-background-backup", collectedAt, createdAt: "2026-12-09T10:00:00.000Z",
    completeness: "complete", notCollected: [], covered: ["ConfigurationPolicies"], unknowns: [], itemCount: 14,
    unreadableItems: 0, groupResolution: { state: "none", reason: null }, counts: { definite: 0, possible: 0 },
  }
  let finished = false
  let scanning = false
  const listing = () => ({ scans: finished ? [scan] : [], findings: [], rules: [], total: 0 })
  apiRoutes["/api/hygiene"] = request => {
    const body = readBody(request)
    if (body.tenantId !== account.tenantId) throw new Error("Unknown demo background task tenant.")
    if (body.action === "list") return listing()
    if (body.action === "scan" && !scanning && !finished) {
      // The renderer owns the task card. This deferred response drives its real running
      // and completed states using saved synthetic evidence and no background worker.
      scanning = true
      return new Promise(resolve => setTimeout(() => {
        finished = true
        scanning = false
        resolve(listing())
      }, 11_000))
    }
    throw new Error("Unexpected demo background task action.")
  }
}

export function loadBackgroundTasksFixture() {
  return loadBatch4Fixture("/portal/governance/hygiene", customize, { settings: true })
}
