import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureBundle, FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/**
 * Settings keeps every section mounted, so each one reads its state on load.
 * Serialized into Electron with the common signed-in Pro fixture.
 * @param {FixtureHandlers} fixture
 */
function customizeSettingsBase({ ipcHandlers, apiRoutes }) {
  const [{ tenantId, clientId }] = /** @type {{ tenantId: string, clientId: string }[]} */ (ipcHandlers["auth:accounts"]())
  // Sign-in shows each tenant's sign-in method, so the connection names one.
  ipcHandlers["auth:connection"] = () => ({
    version: 1, method: "ownApp", clientId, origin: "wizard",
    createdAt: "2026-11-02T09:00:00.000Z", updatedAt: "2026-11-02T09:00:00.000Z",
  })
  ipcHandlers["backups:copies"] = (_tenant, request) => {
    if (/** @type {{action?: string}} */ (request)?.action !== "status") throw new Error("Unexpected copy change")
    return { pending: 0, failed: 0 }
  }
  ipcHandlers["proxy:saved"] = () => []
  ipcHandlers["auth:packConsentPlan"] = () => null
  ipcHandlers["pdfBranding:get"] = () => ({ branding: null })
  ipcHandlers["backupReader:status"] = () => ({
    supported: false, available: true, reader: null, services: ["intune", "conditionalAccess"], setupArguments: "",
  })
  /** @param {FixtureRequest} request */
  function assertHistoryList(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a history list request.")
    const body = JSON.parse(new TextDecoder().decode(request.body))
    if (body.action !== "list" || body.tenantId !== tenantId) throw new Error("Only listing the restore history is permitted.")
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

/**
 * A Settings fixture: the shared read-only base, the Settings handlers, then the scenario's own.
 * The customizer must be self-contained because the host receives its source, not a closure.
 * @param {string} hash
 * @param {(handlers: FixtureHandlers) => void} customize
 * @returns {FixtureBundle}
 */
export function extendSettingsFixture(hash, customize) {
  const composed = /** @type {(handlers: FixtureHandlers) => void} */ (new Function("handlers", `
    (${customizeSettingsBase.toString()})(handlers);
    (${customize.toString()})(handlers);
  `))
  return extendReadOnlyFixture(hash, composed)
}
