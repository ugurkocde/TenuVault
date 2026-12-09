import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @param {import("../electron-host.mjs").FixtureHandlers} handlers */
function customize({ apiRoutes }) {
  const latestId = "demo-backup-dec-09"
  const previousId = "demo-backup-dec-08"
  const settings = "ConfigurationPolicies"
  const access = "ConditionalAccessPolicies"
  const profiles = "DeviceConfigurations"
  const inventory = "AutopilotDevices"
  const unread = "TermsAndConditions"
  const unreadReason = "Terms and conditions could not be read during this run."
  const included = [settings, access, profiles, inventory, unread]
  const readableTypes = [settings, access, profiles, inventory]
  const counts = { [settings]: 21, [access]: 9, [profiles]: 4 }
  const scope = { included, excluded: [], description: "Selected backup types" }
  const changes = [
    { folder: settings, id: "demo-bitlocker", change: "added", name: "WIN - BitLocker Encryption Baseline", typeLabel: "Settings catalog" },
    { folder: access, id: "demo-mfa", change: "modified", name: "CA - Require MFA for Admins", typeLabel: "Conditional Access policy",
      fields: [{ field: "state", oldValue: "Report-only", newValue: "On" }] },
    { folder: settings, id: "demo-defender", change: "modified", name: "WIN - Defender Baseline", typeLabel: "Settings catalog",
      fields: [{ field: "Cloud protection", oldValue: "Not configured", newValue: "Enabled" }] },
    { folder: profiles, id: "demo-legacy-wifi", change: "removed", name: "Legacy Wi-Fi Profile", typeLabel: "Device configuration" },
  ]
  const backups = [{
    id: latestId, name: latestId, timestamp: "2026-12-09T09:00:00.000Z", type: "manual", status: "Completed",
    totalPolicies: 34, size: 219_000, duration: 8, counts, coverage: "incomplete", readableTypes, scope,
    failedTypes: [unread], notRead: [unread], notReadReasons: { [unread]: unreadReason }, unknownTypes: [unread],
    changes: { added: 1, modified: 2, removed: 1 }, comparedWith: previousId,
    largeInventory: true, inventoryCount: 1002,
  }, {
    id: previousId, name: previousId, timestamp: "2026-12-08T09:00:00.000Z", type: "scheduled", status: "Completed",
    totalPolicies: 34, size: 210_000, duration: 7, counts: { ...counts, [settings]: 20, [profiles]: 5 },
    coverage: "complete", readableTypes: included, scope, changes: null,
  }]

  /** @param {import("../electron-host.mjs").FixtureRequest} request */
  function readLatest(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a backup history read.")
    const body = JSON.parse(new TextDecoder().decode(request.body))
    if (body.backupId !== latestId) throw new Error("Unexpected demo backup selection.")
    return body
  }

  apiRoutes["/api/list-backups"] = () => ({ backups })
  apiRoutes["/api/backup-changes"] = request => {
    readLatest(request)
    return { changes, unknownTypes: [unread] }
  }
  apiRoutes["/api/list-backup-contents"] = request => {
    const { largePage } = readLatest(request)
    if (largePage !== 0 && largePage !== 1) throw new Error("Unknown inventory page.")
    const pageSize = 1000
    const total = 1002
    const offset = largePage * pageSize
    const count = Math.min(pageSize, total - offset)
    return {
      backupId: latestId, largePage, hasMore: largePage === 0,
      content: {
        metadata: { LargeItems: { [inventory]: { version: 1, complete: true, count: total, shards: 2 } } },
        groups: [{ folder: inventory, label: "Windows Autopilot devices", count: total,
          policies: Array.from({ length: count }, (_value, index) => {
            const name = `Demo device ${String(offset + index + 1).padStart(4, "0")}`
            return { path: `${inventory}/${name}.json`, displayName: name }
          }),
        }],
      },
    }
  }
}

export function loadBackupHistoryFixture() {
  return extendReadOnlyFixture("/portal/backup?tab=backup", customize)
}
