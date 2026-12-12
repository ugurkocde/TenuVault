import { extendReadOnlyFixture } from "./batch-read-only.mjs"
import { installDemoTenants } from "./connected-tenants.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/portal/overview", ({ ipcHandlers }) => {
    ipcHandlers["schedules:list"] = () => [{
      tenantId: "demo-tenant-a", enabled: true, frequency: "daily", times: ["09:00"], timeZone: "UTC",
      lastStatus: "Completed", lastRunAt: "2026-12-09T09:00:00.000Z", nextRunAt: "2026-12-10T09:00:00.000Z",
    }]
  }, { demoIdentity: true, prepare: installDemoTenants })
}
