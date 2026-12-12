import { extendReadOnlyFixture } from "./batch-read-only.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/portal/settings-explorer", ({ apiRoutes }, post) => {
    const setting = {
      id: "device_demo_firewall", name: "Firewall state", category: "Endpoint security / Firewall",
      description: "Controls whether the device firewall is enabled.", options: ["On", "Off"],
    }
    const other = { ...setting, id: "device_demo_firewall_notifications", name: "Firewall notifications" }
    apiRoutes["/api/oib"] = request => {
      const body = post(request)
      switch (body.action) {
        case "settings-explorer-categories": return { available: true, categories: [setting.category] }
        case "settings-explorer-search": {
          if (body.configured && body.tenantId !== "demo-tenant-a") throw new Error("Unknown scan fixture tenant.")
          const query = String(body.query ?? "").toLowerCase()
          const entries = (body.configured ? [setting] : [setting, other]).filter(entry =>
            entry.name.toLowerCase().includes(query) && (!body.category || body.category === entry.category)
            && (!body.scope || body.scope === "Device"))
          return { available: true, page: 0, total: entries.length, entries, scanned: true }
        }
        case "settings-explorer-get":
          if (body.id === setting.id) return setting
          if (body.id === other.id) return other
          break
        case "settings-explorer-usage":
          if (body.tenantId !== "demo-tenant-a" || body.id !== setting.id) break
          return {
            scannedAt: "2026-12-09T09:30:00.000Z", partial: false,
            policies: [
              { id: "demo-standard", name: "Workstation standard", assignment: "assigned", values: ["On"], folder: "ConfigurationPolicies", oib: true },
              { id: "demo-pilot", name: "Workstation pilot", assignment: "assigned", values: ["Off"], folder: "ConfigurationPolicies", oib: false },
            ],
          }
      }
      throw new Error("Unexpected Settings Explorer fixture action.")
    }
  }, { demoIdentity: true })
}
