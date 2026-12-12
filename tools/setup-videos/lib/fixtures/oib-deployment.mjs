import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureBundle, FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** @param {FixtureHandlers} handlers */
function installOibDeployment({ apiRoutes, ipcHandlers }) {
  const tenantId = "11111111-2222-4333-8444-555555555551"
  const clientId = "11111111-2222-4333-8444-555555555552"
  const pilot = { id: "group-demo-macos-pilot", displayName: "macOS Pilot Devices", kind: "security", dynamic: false }
  const mainCommit = "a".repeat(40)
  const releaseTag = "macos-v2.0"
  const releaseCommit = "b".repeat(40)
  const versions = {
    main: { commit: mainCommit },
    platforms: [{ platform: "macos", status: "available" }],
    releases: [{
      platform: "macos", tag: releaseTag, commit: releaseCommit, version: "2.0",
      channel: "stable", prerelease: false, branch: "main", releaseDate: "2026-11-18",
    }],
  }
  const catalog = {
    platform: "macos", tag: releaseTag, commit: releaseCommit, version: "2.0",
    reference: "macOS v2.0", source: "OpenIntuneBaseline", license: "GPL-3.0",
    manifest: true, deprecated: [],
    policies: [
      { source: "MACOS/SettingsCatalog/disk-encryption.json", name: "macOS – Disk Encryption", folder: "ConfigurationPolicies", policyType: "SettingsCatalog" },
      { source: "MACOS/SettingsCatalog/firewall.json", name: "macOS – Firewall", folder: "ConfigurationPolicies", policyType: "SettingsCatalog" },
      { source: "MACOS/CompliancePolicies/device-compliance.json", name: "macOS – Device Compliance", folder: "DeviceCompliancePolicies", policyType: "CompliancePolicies" },
    ].map(policy => ({
      ...policy, scope: "device", previousVersions: [], replacements: [], conflicts: [],
      skuRequirements: "", licenseRequirements: "", status: "active",
    })),
  }
  const compliance = catalog.policies[2]
  const comparison = {
    tenantId, platform: catalog.platform, commit: catalog.commit, reference: catalog.reference,
    comparedAt: "2026-12-09T10:00:00.000Z", tenantPolicyCount: 34, deprecated: [],
    matches: [
      { source: catalog.policies[0].source, status: "missing", legacy: [] },
      { source: catalog.policies[1].source, status: "missing", legacy: [] },
      { source: compliance.source, status: "current", method: "name", legacy: [],
        tenant: { id: "policy-demo-compliance", name: compliance.name, folder: compliance.folder } },
    ],
  }

  const healthCheck = ipcHandlers["health:check"]
  const servicesStatus = ipcHandlers["services:status"]
  ipcHandlers["health:check"] = async (...args) => ({
    .../** @type {object} */ (await healthCheck(...args)),
    granted: ["DeviceManagementConfiguration.ReadWrite.All"],
  })
  ipcHandlers["services:status"] = async (...args) => ({
    .../** @type {object} */ (await servicesStatus(...args)),
    optional: [{ id: "groupRead", granted: true, permissions: ["GroupMember.Read.All"], missing: [] }],
  })

  /** @param {FixtureRequest} request */
  function postBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected an OIB fixture POST request.")
    return /** @type {Record<string, unknown>} */ (JSON.parse(new TextDecoder().decode(request.body)))
  }

  apiRoutes["/api/restore-backup"] = request => {
    const body = postBody(request)
    if (body.tenantId !== tenantId) throw new Error("Unknown OIB approval fixture tenant.")
    if (body.approvalAction === "detect") return { enabled: false }
    if (body.approvalAction === "list") return { records: [] }
    throw new Error("Read-only OIB fixture forbids this approval action.")
  }
  apiRoutes["/api/oib"] = request => {
    const body = postBody(request)
    if (body.action === "oib-versions") return versions
    if (body.action === "oib-downloads") return { downloads: [] }
    if (body.tenantId !== tenantId || (body.appId !== undefined && body.appId !== clientId)) {
      throw new Error("Unknown OIB fixture tenant.")
    }
    switch (body.action) {
      case "oib-load":
      case "oib-compare":
        if (body.platform !== catalog.platform || body.tag !== catalog.tag || body.commit !== catalog.commit) {
          throw new Error("Unknown OIB fixture release.")
        }
        return body.action === "oib-load" ? catalog : comparison
      case "oib-runs": return { runs: [] }
      case "oib-backup-options": return { recent: null }
      case "oib-filters": return { filters: [] }
      case "oib-groups": {
        const query = typeof body.query === "string" ? body.query.trim().toLowerCase() : ""
        return { readable: true, groups: query && pilot.displayName.toLowerCase().startsWith(query) ? [pilot] : [] }
      }
      case "oib-group-lookup": {
        const ids = Array.isArray(body.ids) ? body.ids : []
        return { readable: true, groups: ids.includes(pilot.id) ? [pilot] : [], missing: ids.filter(id => id !== pilot.id) }
      }
      case "oib-group-counts": {
        const ids = Array.isArray(body.ids) ? body.ids : []
        return { counts: ids.includes(pilot.id) ? { [pilot.id]: { users: 0, devices: 12, groups: 0 } } : {} }
      }
      default: throw new Error("Read-only OIB fixture forbids action: " + String(body.action))
    }
  }
}

/** @returns {FixtureBundle} */
export function loadOibDeploymentFixture() {
  return extendReadOnlyFixture("/portal/oib/deploy", installOibDeployment)
}
