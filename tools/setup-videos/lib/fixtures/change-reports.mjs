import { extendReadOnlyFixture } from "./batch-read-only.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/portal/reports/changes", ({ apiRoutes, ipcHandlers }, post) => {
    const from = { id: "fv04-backup-20261208", timestamp: "2026-12-08T09:00:00.000Z" }
    const to = { id: "fv04-backup-20261209", timestamp: "2026-12-09T10:00:00.000Z" }
    const counts = { added: 0, modified: 1, deleted: 0, critical: 0, attributed: 1 }
    const listed = {
      id: "demo-report", title: "Workstation configuration changes", summary: "1 changed policy",
      createdAt: to.timestamp, trigger: "manual", from, to, counts, audit: "included", values: true,
    }
    const report = {
      schemaVersion: 1, tenantId: "demo-tenant-a", tenantName: "Demo Tenant A",
      generatedAt: to.timestamp, trigger: "manual", from, to, summary: counts,
      audit: { status: "included", note: null, actors: true }, values: true, warnings: [],
      items: [{
        id: "demo-firewall", name: "Workstation firewall", type: "Settings Catalog policy", severity: "medium", change: "modified",
        settings: [{ name: "Firewall state", path: "firewallState", before: "Off", after: "On" }],
        moreSettings: 0, activity: [{ at: to.timestamp, change: "modified", who: "Demo Operator", activity: "Updated policy", source: "Intune" }],
      }],
      otherActivity: [], moreActivity: 0,
    }
    const sent = { at: to.timestamp, ok: true, recipients: 1, attachment: "markdown", error: null, automatic: false }
    let generated = false
    let delivered = false
    const listBackups = apiRoutes["/api/list-backups"]
    apiRoutes["/api/list-backups"] = async request => {
      const result = /** @type {{backups: object[]}} */ (await listBackups(request))
      return { backups: [{ ...result.backups[0], ...to }, ...result.backups] }
    }
    apiRoutes["/api/reports"] = request => {
      const body = post(request)
      if (body.tenantId !== report.tenantId) throw new Error("Unknown report fixture tenant.")
      if (body.action === "get-status") return {
        licensed: true, runtimeNote: "Simulated email delivery. No message is sent.",
        reports: generated ? [{ ...listed, lastSend: delivered ? sent : null }] : [],
        settings: {
          recipients: [{ type: "group", groupId: "demo-report-readers", displayName: "Demo Report Readers" }],
          afterScheduledBackup: true, skipEmpty: true, includeValues: true, includeActors: true, attachment: "markdown", lastAutomatic: null,
        },
      }
      if (body.action === "generate" && body.baseline === from.id && body.comparison === to.id) {
        generated = true
        return { report: listed }
      }
      if (generated && body.reportId === listed.id) {
        if (body.action === "get-report") return { report, sends: delivered ? [sent] : [] }
        if (body.action === "send") { delivered = true; return { send: sent } }
        if (body.action === "get-export" && body.format === "markdown") {
          return { fileName: "Demo change report.md", data: "# Simulated change report\n\nWorkstation firewall: Off → On.", encoding: "utf8" }
        }
      }
      throw new Error("Unexpected report fixture action.")
    }
    ipcHandlers["reports:saveFile"] = (data, name, encoding) => {
      if (name !== "Demo change report.md" || encoding !== "utf8" || typeof data !== "string" || !data.startsWith("# Simulated change report")) {
        throw new Error("Unexpected report fixture export file.")
      }
      return { saved: true }
    }
  }, { demoIdentity: true })
}
