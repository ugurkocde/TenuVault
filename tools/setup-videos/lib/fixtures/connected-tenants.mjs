import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers } from "../electron-host.mjs" */

/**
 * Three tenants on one MSP license: Contoso is signed in and healthy, Fabrikam
 * keeps its backups in Azure and needs a new sign-in, and Northwind Traders
 * could not sync. Tags are saved to the local tenant list only.
 * @param {FixtureHandlers} handlers
 */
function customizeConnectedTenants({ ipcHandlers, storage }) {
  const [contoso] = JSON.parse(/** @type {string} */ (storage.get("tenuvault_tenants")))
  const tenantId = contoso.credentials.tenantId
  const fabrikamId = "11111111-2222-4333-8444-555555555571"
  const northwindId = "11111111-2222-4333-8444-555555555581"
  const lastSync = "2026-12-09T09:00:00.000Z"
  const tenants = [
    { ...contoso, tags: ["Production"], region: "westeurope", lastSync, syncStatus: "success",
      policies: { compliance: 6, configuration: 34, apps: 0 } },
    { ...contoso, id: 2, name: "Fabrikam", domain: "fabrikam.example", status: "warning", tags: ["Pilot"], region: "northeurope",
      configCount: 21, policies: { compliance: 4, configuration: 21, apps: 0 }, lastSync: "2026-12-06T02:00:00.000Z", syncStatus: "success",
      credentials: { ...contoso.credentials, tenantId: fabrikamId, appId: "11111111-2222-4333-8444-555555555572" },
      resources: { subscriptionId: "11111111-2222-4333-8444-555555555573", resourceGroupName: "rg-tenuvault",
        storageAccountName: "stfabrikambackups", automationAccountName: "" } },
    { ...contoso, id: 3, name: "Northwind Traders", domain: "northwind.example", status: "critical", tags: [], region: "eastus",
      configCount: 12, policies: { compliance: 2, configuration: 12, apps: 0 }, lastSync: "2026-12-02T02:00:00.000Z", syncStatus: "error",
      credentials: { ...contoso.credentials, tenantId: northwindId, appId: "11111111-2222-4333-8444-555555555582" },
      resources: { ...contoso.resources, storageAccountName: "tvlocal-northwind" } },
  ]
  storage.set("tenuvault_tenants", JSON.stringify(tenants))
  /** @param {string} id @param {boolean} signedIn */
  const licensed = (id, signedIn) => ({
    tenantId: id, signedIn, activated: true, entitled: true, source: "key", plan: "msp", tenants: 10,
    expiresAt: "2026-12-23T10:00:00.000Z", validUntil: "2027-06-30T10:00:00.000Z", trial: false, shared: true,
    shareNeedsSignIn: false, displayKey: null, message: null, licenseGroup: "contoso-msp",
  })
  const license = {
    tenantTrialsEnabled: true, hasKey: true, keyState: "active", keyMessage: null, keyHint: "****8RTW", persisted: true, offline: false,
    message: null, plan: "msp", tenantLimit: 10, validUntil: "2027-06-30T10:00:00.000Z", communityTenantId: null,
    tenants: [licensed(tenantId, true), licensed(fabrikamId, false), licensed(northwindId, false)],
  }
  ipcHandlers["license:status"] = () => license
}

export function loadConnectedTenantsFixture() {
  return extendReadOnlyFixture("/portal/tenants", customizeConnectedTenants)
}
