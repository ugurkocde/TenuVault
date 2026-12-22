import { clientId } from "./manual-backup.mjs"
import { extendSettingsFixture } from "./settings-base.mjs"

/** @param {import("../electron-host.mjs").FixtureHandlers} handlers */
function customize({ ipcHandlers }) {
  const [account] = /** @type {{ tenantId: string, clientId: string, username: string, name: string }[]} */ (ipcHandlers["auth:accounts"]())
  const { tenantId, clientId } = account
  const connection = {
    version: 1, method: "ownApp", clientId, origin: "wizard",
    createdAt: "2026-11-02T09:00:00.000Z", updatedAt: "2026-11-02T09:00:00.000Z",
  }
  ipcHandlers["auth:connection"] = id => {
    if (id !== tenantId) throw new Error("Unexpected tenant connection read.")
    return connection
  }
  let signIns = 0
  // Sign in again: Microsoft answers for the same account after a short wait.
  ipcHandlers["auth:reauthenticate"] = (id, app) => {
    if (id !== tenantId || app !== clientId) throw new Error("Unexpected sign-in target.")
    if (++signIns > 1) throw new Error("This walkthrough signs in again only once.")
    return new Promise(resolve => setTimeout(() => resolve(account), 1500))
  }

  const checkedAt = "2026-12-09T10:00:00.000Z"
  const verified = { state: "verified", at: "2026-12-09T09:00:00.000Z", mode: "delegated", notVerified: [] }
  const service = (/** @type {string} */ id, /** @type {string} */ label) => ({
    id, label, enabled: true, access: "backup", hasTypes: true, permissions: "present", missing: [], verified, areas: [],
  })
  const report = {
    tenantId, clientId, evaluatedAt: checkedAt,
    graph: { state: "healthy", checkedAt }, storage: { state: "local", checkedAt: null },
    reader: { state: "notSetUp", checkedAt: null },
    services: [service("intune", "Intune"), service("entra", "Entra ID"), service("conditionalAccess", "Entra Conditional Access")],
    coverage: [
      { service: "intune", folders: ["ConfigurationPolicies"], readable: ["ConfigurationPolicies"] },
      { service: "entra", folders: ["ConditionalAccessPolicies"], readable: ["ConditionalAccessPolicies"] },
    ],
    granted: ["DeviceManagementConfiguration.Read.All", "Policy.Read.All"],
    changes: [], since: null,
  }
  let checks = 0
  ipcHandlers["health:check"] = () => {
    checks++
    return checks > 1 ? new Promise(resolve => setTimeout(() => resolve(report), 1200)) : report
  }
  ipcHandlers["health:report"] = () => report
  ipcHandlers["services:status"] = () => ({
    tenantId, checkedAt, needsAccess: [],
    modules: report.services.map(({ id, enabled, access }) => ({ id, enabled, access, areas: [] })),
  })
}

export function loadTenantReconnectFixture() {
  const fixture = extendSettingsFixture("/portal/settings?section=signin", customize)
  // Use the overlay's secondary ID alias for the synthetic client ID, like the services walkthrough.
  return { ...fixture, replacements: { ...fixture.replacements, subscriptionId: clientId } }
}
