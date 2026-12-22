import { loadManualBackupFixture } from "./manual-backup.mjs"

/** @import { FixtureBundle, FixtureHandlers } from "../electron-host.mjs" */

/**
 * The installer runs in the isolated Electron main process. Each customizer
 * must be self-contained because the host receives its source, not a closure.
 * Customizers run in order, so a later one can replace an earlier handler.
 * @param {string} hash
 * @param {...(handlers: FixtureHandlers) => void} customizers
 * @returns {FixtureBundle}
 */
export function extendReadOnlyFixture(hash, ...customizers) {
  const base = loadManualBackupFixture()
  const install = /** @type {FixtureBundle["install"]} */ (new Function(`
    const handlers = (${base.install.toString()})();
    delete handlers.ipcHandlers["backups:setScope"];
    delete handlers.apiRoutes["/api/backup/start"];
    delete handlers.apiRoutes["/api/backup/status"];
    ${customizers.map(customize => `(${customize.toString()})(handlers);`).join("\n    ")}
    return handlers;
  `))
  return { ...base, hash, install }
}

/**
 * Settings mounts every section at once. These are the reads of the hidden
 * sections (sign-in proxy, consent plan, PDF branding, Backup Reader and the
 * restore write history), all empty or off.
 * @param {FixtureHandlers} handlers
 */
export function customizeSettingsPanels({ ipcHandlers, apiRoutes }) {
  const [{ tenantId }] = /** @type {{ tenantId: string }[]} */ (ipcHandlers["auth:accounts"]())
  ipcHandlers["proxy:saved"] = () => []
  ipcHandlers["auth:packConsentPlan"] = () => null
  ipcHandlers["pdfBranding:get"] = () => ({ branding: null })
  ipcHandlers["backupReader:status"] = () => ({
    supported: false, available: true, reader: null, services: ["intune", "conditionalAccess"], setupArguments: "",
  })
  /** @param {import("../electron-host.mjs").FixtureRequest} request */
  function assertHistoryList(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a history list request.")
    const body = JSON.parse(new TextDecoder().decode(request.body))
    if (body.action !== "list" || body.tenantId !== tenantId) throw new Error("Only the restore history list is available.")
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
