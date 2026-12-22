import { customizeSettingsPanels, extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers } from "../electron-host.mjs" */

/**
 * Import and export with a settings file from another admin. Export and Open
 * return at once without a file dialog, and Apply only reports the outcome.
 * @param {FixtureHandlers} handlers
 */
function customizeSettingsTransfer({ ipcHandlers }) {
  const [{ tenantId }] = /** @type {{ tenantId: string }[]} */ (ipcHandlers["auth:accounts"]())
  const importId = "contoso-handoff"
  const fabrikam = {
    tenantId: "11111111-2222-4333-8444-555555555561", name: "Fabrikam", clientId: "11111111-2222-4333-8444-555555555562",
    storage: { kind: "azure", storageAccountName: "stfabrikambackups", subscriptionId: "11111111-2222-4333-8444-555555555563", resourceGroupName: "rg-tenuvault", location: "westeurope" },
  }
  const items = {
    retention: { id: "app:retentionDays", label: "Keep backups for", current: "30 days", next: "90 days", status: "change", selected: true },
    nightly: { id: "app:nightlyUpdates", label: "Get nightly builds", current: "Off", next: "On", status: "change", selected: false,
      warning: "This switches this computer between stable releases and nightly builds." },
    tray: { id: "app:keepRunningInTray", label: "Keep running in the menu bar/tray when I close the window", current: "Off", next: "Off", status: "same", selected: false },
    branding: { id: "app:pdfBranding", label: "PDF branding", current: "TenuVault design", next: "Contoso Ltd", status: "change", selected: true,
      note: "Changes the company name, the logo (added) and both colors." },
    conditionalAccess: { id: tenantId + ":service:conditionalAccess", label: "Entra ID: Conditional Access", current: "Off", next: "On", status: "change", selected: true },
    scope: { id: tenantId + ":backupScope", label: "What is backed up", current: "Everything except apps", next: "Everything", status: "change", selected: true,
      note: "Starts backing up: Apps, App protection policies." },
    schedule: { id: tenantId + ":schedule", label: "Backup schedule", current: "Off", next: "Daily at 02:00", status: "change", selected: false,
      warning: "If another computer also runs this schedule, the tenant is backed up twice. Usually one computer, or cloud backups, runs the schedule." },
  }
  const preview = {
    importId, exportedAt: "2026-12-09T08:15:00.000Z", appVersion: "0.7.0", skipped: [],
    groups: [
      { id: "app", title: "This computer", connected: true, items: [items.retention, items.nightly, items.tray, items.branding] },
      { id: tenantId, title: "Contoso", detail: "contoso.example", connected: true, items: [items.conditionalAccess, items.scope, items.schedule] },
      { id: fabrikam.tenantId, title: "Fabrikam", connected: false, items: [], setup: fabrikam,
        notice: "This tenant is not connected on this computer, so its settings are skipped." },
    ],
  }
  ipcHandlers["settings:export"] = options => {
    const { app, tenantIds, connection } = /** @type {{ app?: unknown, tenantIds?: unknown, connection?: unknown }} */ (options ?? {})
    if (app !== true || connection !== true || !Array.isArray(tenantIds) || tenantIds.join() !== tenantId) {
      throw new Error("Unexpected settings export.")
    }
    return { saved: true, path: "tenuvault-settings-2026-12-09.json" }
  }
  ipcHandlers["settings:import"] = () => preview
  ipcHandlers["settings:apply"] = (id, itemIds) => {
    if (id !== importId || !Array.isArray(itemIds)) throw new Error("Unknown settings file.")
    const applied = Object.values(items).filter(item => itemIds.includes(item.id))
    if (applied.length !== itemIds.length || applied.some(item => item.status !== "change")) throw new Error("Unexpected settings to apply.")
    return {
      items: applied.map(item => ({ id: item.id, group: item.id.startsWith("app:") ? "app" : tenantId, label: item.label, outcome: "applied" })),
      servicesEnabled: itemIds.includes(items.conditionalAccess.id) ? { [tenantId]: ["conditionalAccess"] } : {},
    }
  }
}

export function loadSettingsTransferFixture() {
  return extendReadOnlyFixture("/portal/settings?section=transfer", customizeSettingsPanels, customizeSettingsTransfer)
}
