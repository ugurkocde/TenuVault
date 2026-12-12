import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers } from "../electron-host.mjs" */

/** @param {FixtureHandlers} handlers */
export function installDemoTenants({ storage, ipcHandlers, apiRoutes }) {
  const [first] = JSON.parse(storage.get("tenuvault_tenants") ?? "[]")
  const tenants = [
    { ...first, tags: ["Workstations"] },
    { ...first, id: 2, name: "Demo Tenant B", status: "healthy", tags: ["Pilot"],
      credentials: { ...first.credentials, tenantId: "demo-tenant-b", appId: "demo-client-b" },
      resources: { ...first.resources, storageAccountName: "tvlocal-demo-b" } },
    { ...first, id: 3, name: "Demo Tenant C", status: "warning", tags: ["Pilot"], configCount: 0,
      credentials: { ...first.credentials, tenantId: "demo-tenant-c", appId: "demo-client-c" },
      resources: { ...first.resources, storageAccountName: "tvlocal-demo-c" } },
  ]
  storage.set("tenuvault_tenants", JSON.stringify(tenants))
  ipcHandlers["auth:accounts"] = () => tenants.slice(0, 2).map(tenant => ({
    tenantId: tenant.credentials.tenantId, clientId: tenant.credentials.appId, username: "Demo Admin", name: "Demo Admin",
  }))
  const connection = ipcHandlers["auth:connection"]
  ipcHandlers["auth:connection"] = (tenantId, ...args) => {
    if (tenantId === "demo-tenant-c") return null
    if (tenantId === "demo-tenant-b") return { tenantId, clientId: "demo-client-b", username: "Demo Admin", name: "Demo Admin", graphScopes: [] }
    return connection(tenantId, ...args)
  }
  ipcHandlers["license:status"] = () => ({
    tenantTrialsEnabled: false, hasKey: true, keyState: "active", persisted: true, offline: false,
    plan: "msp", tenantLimit: 5, communityTenantId: null,
    tenants: tenants.slice(0, 2).map(tenant => ({
      tenantId: tenant.credentials.tenantId, signedIn: true, activated: true, entitled: true, source: "key", plan: "msp",
    })),
  })
  delete apiRoutes["/api/tenant-metadata/save"]
}

export function loadFixture() {
  return extendReadOnlyFixture("/portal/tenants", installDemoTenants, { demoIdentity: true })
}
