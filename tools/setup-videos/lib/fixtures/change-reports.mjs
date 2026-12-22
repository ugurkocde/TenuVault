import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/** Serialized into Electron with the common signed-in Pro fixture.
 * @param {FixtureHandlers} fixture
 */
function customize({ ipcHandlers, apiRoutes }) {
  const [{ tenantId }] = /** @type {{ tenantId: string }[]} */ (ipcHandlers["auth:accounts"]())
  /** @param {FixtureRequest} request */
  const body = request => {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a POST request.")
    const value = JSON.parse(new TextDecoder().decode(request.body))
    if (value.tenantId !== tenantId) throw new Error("Unexpected report tenant.")
    return value
  }
  const ref = (/** @type {string} */ id, /** @type {string} */ timestamp) => ({ id, timestamp, trigger: "scheduled", status: "Completed" })
  // Backup IDs show in the report ("The previous version is in backup ..."), so give them readable names.
  const rename = (/** @type {unknown} */ id) => typeof id === "string" ? id.replace(/^fv04-backup-(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3-0900") : id
  const listBackups = apiRoutes["/api/list-backups"]
  apiRoutes["/api/list-backups"] = request => {
    const { backups } = /** @type {{ backups: Record<string, unknown>[] }} */ (listBackups(request))
    return { backups: backups.map(backup => ({ ...backup, id: rename(backup.id), comparedWith: rename(backup.comparedWith) })) }
  }
  const dec6 = ref("2026-12-06-0900", "2026-12-06T09:00:00.000Z")
  const dec7 = ref("2026-12-07-0900", "2026-12-07T09:00:00.000Z")
  const dec8 = ref("2026-12-08-0900", "2026-12-08T09:00:00.000Z")
  const intune = "Intune audit log"
  const entra = "Entra audit log"
  const items = [
    {
      change: "deleted", type: "Device configuration", name: "Legacy Wi-Fi Profile", id: "legacy-wifi", severity: "warning",
      settings: [{ name: "Network name (SSID)", path: "ssid", before: "CONTOSO-LEGACY", after: null }], moreSettings: 0,
      activity: [{ at: "2026-12-07T15:12:00.000Z", change: "deleted", who: "operator@contoso.example", activity: "Delete DeviceConfiguration", source: intune }],
      restoreFrom: dec7.id,
    },
    {
      change: "modified", type: "Conditional Access policy", name: "CA - Require MFA for Admins", id: "admin-mfa", severity: "critical",
      settings: [{ name: "State", path: "state", before: "Report-only", after: "On" }], moreSettings: 0,
      activity: [{ at: "2026-12-07T13:40:00.000Z", change: "updated", who: "Contoso Admin", activity: "Update conditional access policy", source: entra }],
    },
    {
      change: "modified", type: "Settings catalog", name: "WIN - Defender Baseline", id: "defender", severity: "warning",
      settings: [
        { name: "Cloud protection", path: "allowCloudProtection", before: "Not configured", after: "Enabled" },
        { name: "Submit samples consent", path: "submitSamplesConsent", before: "Always prompt", after: "Send safe samples automatically" },
      ], moreSettings: 0,
      activity: [{ at: "2026-12-07T10:05:00.000Z", change: "updated", who: "Contoso Admin", activity: "Patch DeviceManagementConfigurationPolicy", source: intune }],
    },
    {
      change: "added", type: "Settings catalog", name: "WIN - BitLocker Encryption Baseline", id: "bitlocker", severity: "info",
      settings: [
        { name: "Require device encryption", path: "requireDeviceEncryption", before: null, after: "Enabled" },
        { name: "Encryption method for OS drives", path: "encryptionMethodOs", before: null, after: "XTS-AES 256-bit" },
      ], moreSettings: 0,
      activity: [{ at: "2026-12-07T09:30:00.000Z", change: "created", who: "operator@contoso.example", activity: "Create DeviceManagementConfigurationPolicy", source: intune }],
    },
  ]
  const summary = { added: 1, modified: 2, deleted: 1, critical: 1, attributed: 4 }
  const newReport = {
    schemaVersion: 1, tenantId, tenantName: "Contoso", generatedAt: "2026-12-09T10:00:00.000Z", trigger: "manual",
    from: dec7, to: dec8, summary, comparison: { ordinary: "complete", inventory: [] }, items,
    otherActivity: [], moreActivity: 0, audit: { status: "included", note: null, actors: true }, values: true, warnings: [],
  }
  const listed = (/** @type {{ id: string } & Record<string, unknown>} */ extra) => ({
    audit: "included", values: true, lastSend: null, trigger: "manual", ...extra,
  })
  const newListed = listed({
    id: "report-dec-08", title: "Contoso changes, Dec 7 to Dec 8", summary: "2 changed, 1 added, 1 deleted; 4 of 4 with matching audit events.",
    createdAt: newReport.generatedAt, from: dec7, to: dec8, counts: summary,
  })
  const olderListed = listed({
    id: "report-dec-07", title: "Contoso changes, Dec 6 to Dec 7", summary: "1 changed; 1 of 1 with matching audit events.",
    createdAt: "2026-12-07T09:05:00.000Z", trigger: "scheduled", from: dec6, to: dec7,
    counts: { added: 0, modified: 1, deleted: 0, critical: 0, attributed: 1 },
    lastSend: { at: "2026-12-07T09:06:00.000Z", ok: true, recipients: 2, attachment: "pdf", error: null, automatic: true },
  })
  const reports = [olderListed]
  const settings = {
    recipients: [{ type: "address", address: "admin@contoso.example" }, { type: "address", address: "it@fabrikam.example" }],
    afterScheduledBackup: true, skipEmpty: true, includeValues: true, includeActors: true, attachment: "pdf",
    lastAutomatic: { at: "2026-12-07T09:06:00.000Z", backup: dec7.id, outcome: "sent", message: "Sent to 2 recipients.", reportId: olderListed.id },
  }
  let generated = false
  apiRoutes["/api/reports"] = request => {
    const { action, reportId, baseline, comparison } = body(request)
    if (action === "get-status") {
      return { licensed: true, runtimeNote: "Reports are sent by email from this computer with your Microsoft sign-in.", settings, reports: [...reports] }
    }
    if (action === "generate") {
      if (generated || baseline !== dec7.id || comparison !== dec8.id) throw new Error("Unexpected report generation.")
      generated = true
      // Reading both backups and the audit logs takes a moment, so the report runs as a background task.
      return new Promise(resolve => setTimeout(() => {
        reports.unshift(newListed)
        resolve({ report: newListed })
      }, 3000))
    }
    if (action === "get-report" && reportId === newListed.id && generated) return { report: newReport, sends: [] }
    throw new Error("Unexpected report action: " + action)
  }
}

export function loadChangeReportsFixture() {
  return extendReadOnlyFixture("/portal/reports/changes", customize)
}
