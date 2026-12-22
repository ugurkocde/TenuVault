import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** Serialized into Electron with the common signed-in fixture, widened to an MSP fleet of three.
 * @param {FixtureHandlers} fixture
 */
function customize({ ipcHandlers, apiRoutes, storage }) {
  const [contosoAccount] = /** @type {{ tenantId: string, clientId: string, username: string, name: string }[]} */ (ipcHandlers["auth:accounts"]())
  const [contoso] = JSON.parse(storage.get("tenuvault_tenants") ?? "[]")
  const { clientId } = contosoAccount
  const fabrikamId = "22222222-3333-4444-8555-666666666662"
  const northwindId = "33333333-4444-4555-8666-777777777773"
  const tenant = (/** @type {number} */ id, /** @type {string} */ name, /** @type {string} */ domain, /** @type {string} */ tenantId, /** @type {string} */ storageAccountName, /** @type {number} */ configCount) => ({
    ...contoso, id, name, domain, configCount, tags: [],
    policies: { compliance: 0, configuration: configCount, apps: 0 },
    credentials: { ...contoso.credentials, tenantId },
    resources: { ...contoso.resources, storageAccountName },
  })
  const tenants = [
    { ...contoso, tags: ["Production"] },
    tenant(2, "Fabrikam", "fabrikam.example", fabrikamId, "tvlocal-fabrikam", 27),
    tenant(3, "Northwind", "northwind.example", northwindId, "tvlocal-northwind", 19),
  ]
  storage.set("tenuvault_tenants", JSON.stringify(tenants))
  const storageNames = new Map(tenants.map(entry => [entry.credentials.tenantId, entry.resources.storageAccountName]))

  const accounts = [
    contosoAccount,
    { tenantId: fabrikamId, clientId, username: "it@fabrikam.example", name: "Fabrikam IT" },
    { tenantId: northwindId, clientId, username: "admin@northwind.example", name: "Northwind Admin" },
  ]
  ipcHandlers["auth:accounts"] = () => accounts
  const baseLicense = /** @type {Record<string, unknown>} */ (ipcHandlers["license:status"]())
  const license = {
    ...baseLicense, plan: "msp", tenantLimit: 5,
    tenants: accounts.map(({ tenantId }) => ({
      tenantId, signedIn: true, activated: true, entitled: true, source: "key", plan: "msp", expiresAt: "2027-01-09T10:00:00.000Z",
    })),
  }
  ipcHandlers["license:status"] = () => license

  const schedule = (/** @type {string} */ tenantId, /** @type {Record<string, unknown>} */ extra) => ({
    tenantId, enabled: true, frequency: "daily", time: "02:00", since: "2026-11-01T10:00:00.000Z",
    lastRunAt: "2026-12-09T02:00:00.000Z", lastAttemptAt: "2026-12-09T02:00:00.000Z", lastStatus: "Completed",
    attempts: 0, nextRunAt: "2026-12-10T02:00:00.000Z", ...extra,
  })
  ipcHandlers["schedules:list"] = () => [
    schedule(contosoAccount.tenantId, {}),
    schedule(fabrikamId, { frequency: "weekly", weekday: 1, lastStatus: "Failed", lastRunAt: "2026-11-30T02:00:00.000Z", lastAttemptAt: "2026-12-07T02:00:00.000Z", nextRunAt: "2026-12-14T02:00:00.000Z" }),
  ]

  /** @param {FixtureRequest} request */
  const body = request => {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a POST request.")
    return /** @type {Record<string, unknown>} */ (JSON.parse(new TextDecoder().decode(request.body)))
  }
  // Tags are saved with each tenant's details, in its own backup storage.
  apiRoutes["/api/tenant-metadata/save"] = request => {
    const { tenantId, storageAccountName } = body(request)
    if (typeof tenantId !== "string" || storageNames.get(tenantId) !== storageAccountName) throw new Error("Invalid tenant details target.")
    return { success: true }
  }
  // Check all compares each tenant's two newest backups. It only reads.
  const drift = new Map([
    [contosoAccount.tenantId, { total: 4, critical: 1 }],
    [fabrikamId, { total: 0, critical: 0 }],
    [northwindId, { total: 2, critical: 0 }],
  ])
  apiRoutes["/api/detect-drifts"] = request => {
    const { tenantId, storageAccountName, bulk } = body(request)
    const summary = typeof tenantId === "string" ? drift.get(tenantId) : undefined
    if (!summary || bulk !== true || storageNames.get(tenantId) !== storageAccountName) throw new Error("Unexpected drift check.")
    return new Promise(resolve => setTimeout(() => resolve({ summary, drifts: [] }), 700))
  }
}

export function loadFleetHealthFixture() {
  return extendReadOnlyFixture("/portal/overview", customize)
}
