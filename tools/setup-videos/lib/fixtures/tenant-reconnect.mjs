import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ ipcHandlers }) {
  const report = /** @type {Record<string, unknown>} */ (ipcHandlers["health:check"]())
  const readScopes = ["DeviceManagementConfiguration.Read.All"]
  const intune = {
    id: "intune", label: "Intune", enabled: true, access: "backup", hasTypes: true,
    permissions: "present", missing: [], areas: [],
    verified: { state: "verified", at: "2026-12-08T09:00:00.000Z", mode: "delegated", notVerified: [] },
  }
  ipcHandlers["health:check"] = () => ({ ...report, services: [intune], granted: readScopes })
  ipcHandlers["health:report"] = ipcHandlers["health:check"]
}

export function loadTenantReconnectFixture() {
  return loadBatch4Fixture("/portal/settings?section=signin", customize, { settings: true })
}
