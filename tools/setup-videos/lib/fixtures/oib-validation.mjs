import { extendReadOnlyFixture } from "./batch-read-only.mjs"
import { installOibManagement } from "./oib-existing-deployment.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/portal/oib/validate", ({ apiRoutes }, post) => {
    const baseline = apiRoutes["/api/oib"]
    const at = "2026-12-09T10:00:00.000Z"
    const accepted = { id: "demo-accepted", acceptedAt: at, reason: "Pilot rollout exception" }
    const firewall = { settingDefinitionId: "device_demo_firewall", label: "Firewall state", path: "firewall",
      oibValue: '"On"', tenantValue: '"Off"', tenantValueHash: "demo-firewall-value" }
    const encryption = { settingDefinitionId: "device_demo_encryption", label: "Disk encryption", path: "encryption",
      oibValue: '"Required"', tenantValue: '"Pilot only"', accepted }
    const run = {
      runId: "demo-validation", tenantId: "demo-tenant-a", platform: "macos", commit: "b".repeat(40),
      reference: "macOS v2.0", validatedAt: at, validationVersion: 1, selection: "all",
      results: [
        { source: "MACOS/SettingsCatalog/firewall.json", targetId: "demo-firewall", name: "macOS Firewall", status: "drifted",
          result: { matched: 2, totalOib: 3, mismatches: [firewall], accepted: [], oibOnly: [], tenantOnly: [] } },
        { source: "MACOS/SettingsCatalog/encryption.json", targetId: "demo-encryption", name: "macOS Encryption", status: "accepted",
          result: { matched: 3, totalOib: 3, mismatches: [encryption], oibOnly: [], tenantOnly: [] } },
      ],
    }
    apiRoutes["/api/oib"] = request => {
      const body = post(request)
      if (body.tenantId === run.tenantId) {
        if (body.action === "oib-validations") return { runs: [run] }
        if (body.action === "oib-validate" && body.selection === "all" && body.platform === run.platform && body.commit === run.commit) {
          return { ...run, saved: true }
        }
      }
      return baseline(request)
    }
  }, { demoIdentity: true, prepare: installOibManagement })
}
