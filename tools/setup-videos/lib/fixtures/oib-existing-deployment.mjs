import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** @param {FixtureHandlers} handlers @param {(request: FixtureRequest) => Record<string, unknown>} post */
export function installOibManagement({ apiRoutes, ipcHandlers }, post) {
  const tenantId = "demo-tenant-a"
  const platform = "macos"
  const tag = "macos-v2.0"
  const commit = "b".repeat(40)
  const folder = "ConfigurationPolicies"
  const catalog = {
    platform, tag, commit, version: "2.0", reference: "macOS v2.0", source: "OpenIntuneBaseline",
    license: "GPL-3.0", manifest: true, deprecated: [],
    policies: [
      { source: "MACOS/SettingsCatalog/firewall.json", name: "macOS Firewall", scope: "device" },
      { source: "MACOS/SettingsCatalog/encryption.json", name: "macOS Encryption", scope: "device" },
    ].map(policy => ({
      ...policy, folder, version: "2.0", policyType: "SettingsCatalog", previousVersions: [], replacements: [],
      conflicts: [], skuRequirements: "", licenseRequirements: "", status: "active",
    })),
  }
  const healthCheck = ipcHandlers["health:check"]
  const servicesStatus = ipcHandlers["services:status"]
  ipcHandlers["health:check"] = async (...args) => ({
    .../** @type {object} */ (await healthCheck(...args)),
    granted: ["DeviceManagementConfiguration.ReadWrite.All", "GroupMember.Read.All"],
  })
  ipcHandlers["services:status"] = async (...args) => ({
    .../** @type {object} */ (await servicesStatus(...args)),
    optional: [{ id: "groupRead", granted: true, permissions: ["GroupMember.Read.All"], missing: [] }],
  })
  apiRoutes["/api/restore-backup"] = request => {
    const body = post(request)
    if (body.tenantId === tenantId && body.approvalAction === "detect") return { enabled: false }
    if (body.tenantId === tenantId && body.approvalAction === "list") return { records: [] }
    throw new Error("Unexpected OIB approval fixture request.")
  }
  apiRoutes["/api/oib"] = request => {
    const body = post(request)
    if (body.action === "oib-versions") return {
      main: { commit: "a".repeat(40) }, platforms: [{ platform, status: "available" }],
      releases: [{ platform, tag, commit, version: "2.0", channel: "stable", prerelease: false, branch: "main", releaseDate: "2026-11-18" }],
    }
    if (body.action === "oib-downloads") return { downloads: [] }
    if (body.tenantId !== tenantId) throw new Error("Unknown OIB management fixture tenant.")
    switch (body.action) {
      case "oib-load":
      case "oib-compare":
        if (body.platform !== platform || body.tag !== tag || body.commit !== commit) break
        if (body.action === "oib-load") return catalog
        return { tenantId, platform, commit, reference: catalog.reference, comparedAt: "2026-12-09T10:00:00.000Z",
          tenantPolicyCount: 2, deprecated: [], matches: catalog.policies.map((policy, index) => ({
            source: policy.source, status: index === 0 ? "outdated" : "current", method: "name", legacy: [],
            tenantVersion: index === 0 ? "1.0" : "2.0", baselineVersion: "2.0",
            tenant: { id: index === 0 ? "demo-firewall" : "demo-encryption", name: policy.name, folder },
          })) }
      case "oib-runs": return { runs: [] }
      case "oib-backup-options": return { recent: null }
      case "oib-filters": return { filters: [] }
      case "oib-assignment-snapshots": return { snapshots: [] }
      case "oib-validations": return { runs: [] }
    }
    throw new Error("Unexpected OIB management fixture action.")
  }
}

export function loadFixture() {
  return extendReadOnlyFixture("/portal/oib/manage/existing", ({ apiRoutes }, post) => {
    const source = "MACOS/SettingsCatalog/firewall.json"
    const baseline = apiRoutes["/api/oib"]
    let updated = false
    const tenant = { id: "demo-firewall", name: "macOS Firewall", folder: "ConfigurationPolicies" }
    const at = "2026-12-09T10:00:00.000Z"
    const run = { runId: "demo-oib-update", tenantId: "demo-tenant-a", createdAt: at, kind: "deploy", flow: "existing",
      platform: "macos", commit: "b".repeat(40), reference: "macOS v2.0", created: [], failed: [], backupMode: "new",
      backupFolder: "demo-pre-update-backup",
      updated: [{ ...tenant, previousName: tenant.name }] }
    apiRoutes["/api/oib"] = async request => {
      const body = post(request)
      if (body.tenantId === run.tenantId) {
        switch (body.action) {
          case "oib-policy-changes":
            if (body.source !== source || body.targetId !== tenant.id) break
            return { supported: true, tenantPolicyName: tenant.name, unchanged: 2, counts: { changed: 1, added: 0, removed: 0 },
              changed: [{ id: "demo-firewall-state", label: "Firewall state", before: ["Off"], after: ["On"] }], added: [], removed: [] }
          case "oib-review-update": return { reviews: [{ source, name: tenant.name, fingerprint: "demo-review",
            baseKnown: true, kept: 2, updated: 1, conflicts: [], removed: [], warnings: [], blockers: [] }], skipped: [] }
          case "oib-deploy":
            if (!Array.isArray(body.items) || body.items.length !== 1 || body.items[0]?.targetId !== tenant.id || body.items[0]?.mode !== "update") break
            updated = true
            return run
          case "oib-runs": return { runs: updated ? [run] : [] }
          case "oib-compare":
            if (updated) {
              const result = /** @type {{matches: Array<{status: string, tenantVersion: string}>}} */ (await baseline(request))
              return { ...result, matches: result.matches.map(match => ({ ...match, status: "current", tenantVersion: "2.0" })) }
            }
        }
      }
      return baseline(request)
    }
  }, { demoIdentity: true, prepare: installOibManagement })
}
