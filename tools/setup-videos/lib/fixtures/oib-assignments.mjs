import { extendReadOnlyFixture } from "./batch-read-only.mjs"
import { installOibManagement } from "./oib-existing-deployment.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/portal/oib/manage/assignments", ({ apiRoutes }, post) => {
    const baseline = apiRoutes["/api/oib"]
    const pilot = { id: "demo-group-pilot", displayName: "Demo Pilot Devices", kind: "security", dynamic: false }
    const current = "demo-group-current"
    const target = { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: current }
    apiRoutes["/api/oib"] = request => {
      const body = post(request)
      if (body.tenantId === "demo-tenant-a") {
        switch (body.action) {
          case "oib-assignment-snapshot": return { policies: [], checkedAt: "2026-12-09T10:00:00.000Z" }
          case "oib-assignments-read":
            if (!Array.isArray(body.items)) break
            return { groupsReadable: true, groupNames: { [current]: "Demo Workstations", [pilot.id]: pilot.displayName },
              policies: body.items.map(({ source, targetId }) => ({
                source, targetId, name: targetId === "demo-firewall" ? "macOS Firewall" : "macOS Encryption",
                folder: "ConfigurationPolicies", assignments: [{ target }], inherited: 0,
              })) }
          case "oib-groups": return { readable: true, groups: String(body.query).toLowerCase().startsWith("demo pilot") ? [pilot] : [] }
          case "oib-group-lookup": return { readable: true, groups: Array.isArray(body.ids) && body.ids.includes(pilot.id) ? [pilot] : [], missing: [] }
          case "oib-group-counts": return { counts: { [pilot.id]: { devices: 12, users: 0, groups: 0 } } }
        }
      }
      return baseline(request)
    }
  }, { demoIdentity: true, prepare: installOibManagement })
}
