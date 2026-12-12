import { extendReadOnlyFixture } from "./batch-read-only.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/portal/audit", ({ apiRoutes }, post) => {
    const user = { name: "Demo Operator", email: "", tenantId: "demo-tenant-a" }
    const entries = [
      { eventType: "RESTORE_COMPLETED", action: "Restore completed", severity: "medium", result: "success",
        resource: { name: "Workstation firewall", type: "Settings Catalog policy" },
        job: {
          operationId: "demo-restore-operation", runId: "demo-restore-run", stage: "restore", status: "completed", counts: { updated: 1 },
          items: [{ folder: "ConfigurationPolicies", outcome: "updated",
            approval: { system: "intune", requestId: "demo-approval", displayName: "Demo Approver", justificationPresent: true },
            verified: [{ operation: "replace", field: "Firewall state" }] }],
        },
      },
      { eventType: "BACKUP_COMPLETED", action: "Backup completed", severity: "low", result: "success", resource: { name: "Daily backup", type: "Backup" } },
      { eventType: "POLICY_REVERTED", action: "Drift reverted", severity: "medium", result: "success", resource: { name: "Workstation pilot", type: "Policy" } },
      { eventType: "GOVERNANCE_FINDING_REVIEWED", action: "Governance finding reviewed", severity: "high", result: "warning", resource: { name: "Review decision", type: "Approval" } },
    ].map((entry, index) => ({ ...entry, user, id: `demo-audit-${index}`, timestamp: `2026-12-09T0${9 - index}:00:00.000Z` }))
    apiRoutes["/api/audit/logs"] = request => {
      const body = post(request)
      if (body.tenantId !== user.tenantId) throw new Error("Unknown audit fixture tenant.")
      const filter = /** @type {{searchQuery?: string, eventTypes?: string[], severities?: string[], results?: string[], startDate?: string, endDate?: string}} */ (body.filter)
      const query = filter.searchQuery?.toLowerCase() ?? ""
      return { data: entries.filter(entry => `${entry.action} ${entry.resource.name} ${user.name}`.toLowerCase().includes(query)
        && (!filter.eventTypes || filter.eventTypes.includes(entry.eventType))
        && (!filter.severities || filter.severities.includes(entry.severity))
        && (!filter.results || filter.results.includes(entry.result))
        && (!filter.startDate || entry.timestamp >= filter.startDate)
        && (!filter.endDate || entry.timestamp <= filter.endDate)) }
    }
    apiRoutes["/api/audit/stats"] = request => {
      if (post(request).tenantId !== user.tenantId) throw new Error("Unknown audit fixture tenant.")
      return { data: { summary: { totalEvents: entries.length, successRate: "75%" } } }
    }
  }, { demoIdentity: true })
}
