import { extendReadOnlyFixture } from "./batch-read-only.mjs"
import { installSettingsReads } from "./restore-write-history.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/portal/settings?section=transfer", ({ ipcHandlers, apiRoutes }, post) => {
    const importId = "demo-settings-file"
    const transferPreview = {
      importId, exportedAt: "2026-12-09T09:00:00.000Z", appVersion: "0.6.5", skipped: [],
      groups: [
        { id: "app", title: "This computer", connected: true, items: [
          { id: "app:retentionDays", label: "Keep backups for", current: "30 days", next: "90 days", status: "change", selected: true },
          { id: "app:appearance", label: "Appearance", current: "Use system setting", next: "Dark", status: "change", selected: true },
        ] },
        { id: "demo-tenant-a", title: "Demo Tenant A", connected: true, items: [
          { id: "demo-tenant-a:schedule", label: "Backup schedule", current: "Off", next: "Daily at 02:00", status: "change",
            selected: false, warning: "Check whether another computer already runs these backups." },
        ] },
        { id: "demo-tenant-b", title: "Demo Tenant B", connected: false, items: [],
          notice: "This tenant is not connected on this computer, so its settings are skipped.",
          setup: { tenantId: "demo-tenant-b", name: "Demo Tenant B", clientId: "demo-client-b", storage: { kind: "local" } },
        },
      ],
    }
    ipcHandlers["settings:import"] = () => transferPreview
    ipcHandlers["settings:preview"] = id => {
      if (id !== importId) throw new Error("Unknown settings fixture file.")
      return transferPreview
    }
    apiRoutes["/api/restore-journal"] = request => {
      const body = post(request)
      if (body.action !== "list" || body.tenantId !== "demo-tenant-a") throw new Error("Unexpected journal fixture action.")
      return { records: [] }
    }
  }, { demoIdentity: true, prepare: installSettingsReads })
}
