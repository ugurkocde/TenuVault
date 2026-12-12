import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureBundle, FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */
/** @typedef {{ tenantId: string, clientId: string, username: string, name: string }} DemoAccount */
/** @typedef {DemoAccount & { tenantName: string }} PortfolioAccount */
/** @typedef {FixtureHandlers & {
 *   readBody: (request: FixtureRequest) => Record<string, unknown>,
 *   accounts: PortfolioAccount[],
 * }} Batch4Handlers */

/**
 * Shared setup for the Batch 4 fixtures. It is serialized into Electron just like the
 * Batch 1 installers, so both installers and customizations must be self-contained.
 * @param {FixtureHandlers} handlers
 * @param {{settings?: boolean, portfolio?: boolean}} options
 * @returns {Batch4Handlers}
 */
function prepare({ ipcHandlers, apiRoutes, storage }, { settings, portfolio }) {
  const [account] = /** @type {DemoAccount[]} */ (ipcHandlers["auth:accounts"]())
  const { tenantId } = account
  const accounts = [{ ...account, tenantName: "Contoso Demo" }]
  // The renderer echoes its loaded profile through the in-memory storage handler on
  // mount. These walkthroughs never remove a profile or save its tenant metadata.
  delete ipcHandlers["storage:remove"]
  delete apiRoutes["/api/tenant-metadata/save"]
  delete apiRoutes["/api/backup-changes"]

  /** @param {FixtureRequest} request */
  function readBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected an offline demo POST request.")
    return /** @type {Record<string, unknown>} */ (JSON.parse(new TextDecoder().decode(request.body)))
  }

  if (portfolio) {
    const tenants = JSON.parse(storage.get("tenuvault_tenants") ?? "[]")
    const [tenant] = tenants
    const baseLicense = /** @type {{ tenants: Record<string, unknown>[] }} */ (ipcHandlers["license:status"]())
    for (const { id, suffix, tenantName, domain } of [
      { id: 2, suffix: "7", tenantName: "Fabrikam Inc", domain: "fabrikam.example" },
      { id: 3, suffix: "8", tenantName: "Northwind Traders", domain: "northwind.example" },
    ]) {
      const otherId = tenantId.slice(0, -1) + suffix
      accounts.push({ ...account, tenantId: otherId, tenantName, username: "admin@" + domain })
      tenants.push({
        ...tenant, id, name: tenantName, domain,
        credentials: { ...tenant.credentials, tenantId: otherId },
        resources: { ...tenant.resources, storageAccountName: "tvlocal-" + domain.split(".")[0] + "-demo" },
      })
    }
    storage.set("tenuvault_tenants", JSON.stringify(tenants))
    ipcHandlers["auth:accounts"] = () => accounts
    ipcHandlers["license:status"] = () => ({
      ...baseLicense, plan: "msp", tenantLimit: 10,
      tenants: accounts.map(({ tenantId }) => ({ ...baseLicense.tenants[0], tenantId, plan: "msp" })),
    })
  }

  if (settings) {
    // The Settings page mounts hidden panels and they also read these local states.
    ipcHandlers["auth:connection"] = requestedTenant => {
      if (requestedTenant !== tenantId) throw new Error("Unknown demo connection.")
      return {
        version: 1, method: "ownApp", origin: "wizard", clientId: account.clientId,
        createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
        graphScopes: ["DeviceManagementConfiguration.Read.All"],
      }
    }
    ipcHandlers["proxy:saved"] = () => []
    ipcHandlers["auth:packConsentPlan"] = () => null
    ipcHandlers["pdfBranding:get"] = () => ({ branding: null })
    ipcHandlers["backupReader:status"] = () => ({
      supported: false, available: true, reader: null,
      services: ["intune", "conditionalAccess", "entra"], setupArguments: "",
    })
    /** @param {FixtureRequest} request */
    function listRestoreHistory(request) {
      const body = readBody(request)
      if (body.action !== "list" || body.tenantId !== tenantId) {
        throw new Error("The demo only permits listing its restore history.")
      }
    }
    apiRoutes["/api/restore-journal"] = request => {
      listRestoreHistory(request)
      return { records: [] }
    }
    apiRoutes["/api/restore-safety"] = request => {
      listRestoreHistory(request)
      return { accountIds: [], runs: [] }
    }
  }

  return { ipcHandlers, apiRoutes, storage, readBody, accounts }
}

/**
 * @param {string} hash
 * @param {(handlers: Batch4Handlers) => void} customize
 * @param {{settings?: boolean, portfolio?: boolean}} [options]
 * @returns {FixtureBundle}
 */
export function loadBatch4Fixture(hash, customize, options = {}) {
  const base = extendReadOnlyFixture(hash, () => undefined)
  const install = /** @type {FixtureBundle["install"]} */ (new Function(`
    const handlers = (${base.install.toString()})();
    const demo = (${prepare.toString()})(handlers, ${JSON.stringify(options)});
    (${customize.toString()})(demo);
    return handlers;
  `))
  return { ...base, install }
}
