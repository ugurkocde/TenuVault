import { clientId } from "./manual-backup.mjs"
import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** Serialized into Electron with the common signed-in Pro fixture.
 * @param {FixtureHandlers} fixture
 */
function customizeServicesPermissions({ ipcHandlers, apiRoutes }) {
  const [{ tenantId, clientId }] = /** @type {{ tenantId: string, clientId: string }[]} */ (ipcHandlers["auth:accounts"]())
  const checkedAt = "2026-12-09T10:00:00.000Z"
  const noBackup = { state: "noBackup", notVerified: [] }
  const intune = {
    id: "intune", label: "Intune", enabled: true, access: "backup", hasTypes: true,
    permissions: "present", missing: [],
    verified: { state: "verified", at: "2026-12-08T09:00:00.000Z", mode: "delegated", notVerified: [] },
    areas: [],
  }
  const entra = {
    id: "entra", label: "Entra ID", enabled: false, access: "backup", hasTypes: true,
    permissions: "unknown", missing: [], verified: noBackup, areas: [],
  }
  const conditionalAccess = {
    id: "conditionalAccess", label: "Entra Conditional Access", enabled: true, access: "backup", hasTypes: true,
    permissions: "missing", missing: ["Policy.Read.All"], verified: noBackup, areas: [],
  }
  const report = {
    tenantId, clientId, evaluatedAt: checkedAt,
    graph: { state: "healthy", checkedAt }, storage: { state: "local", checkedAt: null },
    reader: { state: "notSetUp", checkedAt: null },
    services: [intune, entra, conditionalAccess],
    coverage: [
      { service: "intune", folders: ["ConfigurationPolicies"], readable: ["ConfigurationPolicies"] },
      { service: "entra", folders: ["ConditionalAccessPolicies"], readable: [], issues: { ConditionalAccessPolicies: "permission" } },
    ],
    granted: ["DeviceManagementConfiguration.Read.All"],
    changes: [], since: null,
  }
  ipcHandlers["health:check"] = () => report
  ipcHandlers["health:report"] = () => report
  ipcHandlers["services:status"] = () => ({
    tenantId, checkedAt, needsAccess: ["entra"],
    modules: report.services.map(({ id, enabled, access }) => ({ id, enabled, access, areas: [] })),
  })
  // Closing the preview clears its own transient UI. No external sign-in was started.
  ipcHandlers["services:cancelAddition"] = id => {
    if (id !== tenantId) throw new Error("Unexpected services demo tenant.")
  }

  // Settings also mounts hidden panels that read connection and restore history.
  ipcHandlers["proxy:saved"] = () => []
  ipcHandlers["auth:packConsentPlan"] = () => null
  ipcHandlers["pdfBranding:get"] = () => ({ branding: null })
  ipcHandlers["backupReader:status"] = () => ({
    supported: false, available: true, reader: null, services: ["intune", "conditionalAccess"], setupArguments: "",
  })
  /** @param {FixtureRequest} request */
  function assertHistoryList(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a demo history list request.")
    const body = JSON.parse(new TextDecoder().decode(request.body))
    if (body.action !== "list" || body.tenantId !== tenantId) throw new Error("The demo only permits listing its restore history.")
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

export function loadServicesPermissionsFixture() {
  const fixture = extendReadOnlyFixture("/portal/settings?section=services", customizeServicesPermissions)
  // Use the overlay's secondary ID alias for the synthetic client ID printed by the dialog.
  return { ...fixture, replacements: { ...fixture.replacements, subscriptionId: clientId } }
}
