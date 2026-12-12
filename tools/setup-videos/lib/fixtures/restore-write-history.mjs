import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** @param {FixtureHandlers} handlers @param {(request: FixtureRequest) => Record<string, unknown>} post */
export function installSettingsReads({ ipcHandlers, apiRoutes }, post) {
  // Settings mounts every panel, including those outside the selected section.
  ipcHandlers["proxy:saved"] = () => []
  ipcHandlers["auth:packConsentPlan"] = () => null
  ipcHandlers["pdfBranding:get"] = () => ({ branding: null })
  ipcHandlers["backupReader:status"] = () => ({
    supported: false, available: true, reader: null, services: ["intune", "conditionalAccess", "entra"], setupArguments: "",
  })
  apiRoutes["/api/restore-safety"] = request => {
    const body = post(request)
    if (body.action !== "list" || body.tenantId !== "demo-tenant-a") throw new Error("Restore safety fixture only supports list.")
    return { accountIds: [], runs: [] }
  }
}

export function loadFixture() {
  return extendReadOnlyFixture("/portal/settings?section=storage", ({ apiRoutes }, post) => {
    delete apiRoutes["/api/restore-backup"]
    delete apiRoutes["/api/tenant-metadata/save"]
    apiRoutes["/api/restore-journal"] = request => {
      const body = post(request)
      if (body.action !== "list" || body.tenantId !== "demo-tenant-a") throw new Error("Restore journal fixture only supports list.")
      return { records: [
        { key: "demo-write-finished", tenant: body.tenantId, at: "2026-12-09T09:00:00.000Z",
          label: "Workstation firewall", state: "complete", method: "POST", path: "/beta/deviceManagement/configurationPolicies", objectId: "demo-firewall" },
        { key: "demo-write-interrupted", tenant: body.tenantId, at: "2026-12-09T09:15:00.000Z",
          label: "Workstation encryption", state: "uncertain", method: "POST", path: "/beta/deviceManagement/configurationPolicies" },
      ] }
    }
  }, { demoIdentity: true, prepare: installSettingsReads })
}
