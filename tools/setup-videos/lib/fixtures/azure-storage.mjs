import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureBundle, FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */
/** @typedef {{ storageAccountName: string, resourceGroup: string, location: string }} StorageTarget */

/**
 * Serialized into Electron with the target bound as JSON, so keep it self-contained.
 * The storage account and resource group are the ones the live Portal steps just created.
 * The access check is the fixture result: it confirms only this account and never calls Azure.
 * @param {FixtureHandlers} handlers @param {StorageTarget} target
 */
function customize({ ipcHandlers, apiRoutes }, target) {
  const [account] = /** @type {{ tenantId: string, clientId: string }[]} */ (ipcHandlers["auth:accounts"]())

  // Settings mounts its other panels too. Their fixture responses cover reads only.
  ipcHandlers["proxy:saved"] = () => []
  ipcHandlers["auth:packConsentPlan"] = () => null
  ipcHandlers["pdfBranding:get"] = () => ({ branding: null })
  ipcHandlers["backupReader:status"] = () => ({
    supported: false, available: true, reader: null, services: ["intune", "conditionalAccess", "entra"], setupArguments: "",
  })

  /** @param {FixtureRequest} request */
  function postBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a fixture POST request.")
    return /** @type {Record<string, unknown>} */ (JSON.parse(new TextDecoder().decode(request.body)))
  }
  /** @param {FixtureRequest} request */
  function assertHistoryList(request) {
    const body = postBody(request)
    if (body.action !== "list" || body.tenantId !== account.tenantId) throw new Error("The storage fixture only permits listing restore history.")
  }
  apiRoutes["/api/restore-journal"] = request => {
    assertHistoryList(request)
    return { records: [] }
  }
  apiRoutes["/api/restore-safety"] = request => {
    assertHistoryList(request)
    return { accountIds: [], runs: [] }
  }
  apiRoutes["/api/list-azure-resources"] = request => {
    const body = postBody(request)
    if (body.tenantId !== account.tenantId || body.appId !== account.clientId) throw new Error("Unexpected storage discovery tenant.")
    return { storageAccounts: [{
      name: target.storageAccountName, resourceGroup: target.resourceGroup, location: target.location,
      subscriptionId: "00000000-0000-0000-0000-000000000000",
    }] }
  }
  ipcHandlers["backups:verifyAzureStorage"] = async (tenantId, clientId, accountName) => {
    if (tenantId !== account.tenantId || clientId !== account.clientId || accountName !== target.storageAccountName) {
      throw new Error("Unexpected storage access check target.")
    }
    await new Promise(resolve => setTimeout(resolve, 1200))
  }
}

/** @param {StorageTarget} target @returns {FixtureBundle} */
export function loadAzureStorageFixture(target) {
  if (!/^[a-z0-9]{3,24}$/.test(target?.storageAccountName ?? "")) throw new Error("Invalid storage account name for the desktop fixture.")
  if (!/^[\w().-]{1,90}$/.test(target.resourceGroup ?? "") || target.resourceGroup.endsWith(".")) throw new Error("Invalid resource group for the desktop fixture.")
  if (!/^[a-z0-9]+$/.test(target.location ?? "")) throw new Error("Invalid Azure region for the desktop fixture.")
  const bound = { storageAccountName: target.storageAccountName, resourceGroup: target.resourceGroup, location: target.location }
  const install = /** @type {(handlers: FixtureHandlers) => void} */ (new Function("handlers", `return (${customize.toString()})(handlers, ${JSON.stringify(bound)})`))
  return extendReadOnlyFixture("/portal/settings?section=signin", install)
}
