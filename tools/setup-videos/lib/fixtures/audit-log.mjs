import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/**
 * A week of TenuVault's own operation history for Contoso: backups, a restore
 * with approval and item details, a drift revert and governance decisions. The
 * list honors the page's search and filters. Cleanup only reports its outcome.
 * @param {FixtureHandlers} handlers
 */
function customizeAuditLog({ apiRoutes }) {
  const admin = { id: "contoso-admin", name: "Contoso Admin", email: "admin@contoso.example" }
  const operator = { id: "contoso-operator", name: "Contoso Operator", email: "operator@contoso.example" }
  const context = { ipAddress: "local", userAgent: "TenuVault Desktop" }
  /** @param {string} id @param {string} timestamp @param {string} eventType @param {string} severity @param {string} result @param {typeof admin} user @param {string} action @param {{ type: string, name: string }} resource @param {Record<string, unknown>} [extra] */
  const entry = (id, timestamp, eventType, severity, result, user, action, resource, extra = {}) => ({
    id, timestamp, eventType, severity, result, user, action, context, resource: { id: id + "-resource", ...resource }, ...extra,
  })
  const restoreJob = {
    operationId: "restore-20261208-1620", runId: "run-20261208-07", sourceBackupId: "backup-dec-08", stage: "terminal",
    status: "warnings", trigger: "manual", counts: { updated: 2, skipped: 1 },
    items: [
      { folder: "ConditionalAccessPolicies", sourceId: "ca-require-mfa-admins", targetId: "ca-require-mfa-admins", outcome: "updated",
        approval: { system: "tenuvault", requestId: "approval-1208-02", displayName: "Contoso Security Lead", decisionAt: "2026-12-08T16:12:00.000Z", justificationPresent: true },
        steps: [{ kind: "content", outcome: "applied" }], applied: [{ operation: "update", field: "state" }], verified: [{ operation: "update", field: "state" }] },
      { folder: "ConfigurationPolicies", sourceId: "win-defender-baseline", targetId: "win-defender-baseline", outcome: "updated",
        steps: [{ kind: "content", outcome: "applied" }, { kind: "assignments", outcome: "applied" }], applied: [{ operation: "update", field: "Cloud protection" }] },
      { folder: "DeviceConfigurations", sourceId: "legacy-wifi-profile", outcome: "skipped", reason: "TARGET_NOT_FOUND" },
    ],
  }
  const entries = [
    entry("evt-09", "2026-12-09T09:00:00.000Z", "BACKUP_COMPLETED", "INFO", "SUCCESS", admin, "Backup completed: 34 policies saved", { type: "backup", name: "Manual backup, Dec 9" }),
    entry("evt-08", "2026-12-08T16:20:00.000Z", "RESTORE_COMPLETED", "WARNING", "PARTIAL", admin, "Restore from the Dec 8 backup", { type: "policy", name: "3 selected policies" }, { job: restoreJob }),
    entry("evt-07", "2026-12-08T11:05:00.000Z", "POLICY_REVERTED", "INFO", "SUCCESS", operator, "Drift reverted to the saved settings", { type: "policy", name: "WIN - Defender Baseline" }),
    entry("evt-06", "2026-12-07T14:30:00.000Z", "GOVERNANCE_FINDING_REVIEWED", "INFO", "SUCCESS", admin, "Finding reviewed: duplicate compliance policy", { type: "policy", name: "Windows - Compliance (old)" }),
    entry("evt-05", "2026-12-07T02:00:00.000Z", "BACKUP_FAILED", "ERROR", "FAILURE", operator, "Scheduled backup failed: storage could not be reached", { type: "backup", name: "Daily backup, Dec 7" }),
    entry("evt-04", "2026-12-06T10:40:00.000Z", "CHANGE_SET_APPROVED", "INFO", "SUCCESS", admin, "Change set approved: Windows hardening", { type: "configuration", name: "Windows hardening, 4 changes" }),
    entry("evt-03", "2026-12-05T02:00:00.000Z", "BACKUP_COMPLETED", "INFO", "SUCCESS", operator, "Backup completed: 33 policies saved", { type: "backup", name: "Daily backup, Dec 5" }),
    entry("evt-02", "2026-12-04T10:12:00.000Z", "POLICY_DRIFT_DETECTED", "WARNING", "SUCCESS", operator, "Drift detected in 2 policies", { type: "policy", name: "Drift scan, Dec 4" }),
    entry("evt-01", "2026-12-03T08:30:00.000Z", "REPORT_SENT", "INFO", "SUCCESS", admin, "Change report sent", { type: "configuration", name: "Weekly change report" }),
  ]

  /** @param {FixtureRequest} request */
  function read(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected an audit read.")
    const body = JSON.parse(new TextDecoder().decode(request.body))
    if (body.storageAccountName !== "tvlocal-contoso") throw new Error("Unexpected audit storage.")
    return body
  }
  apiRoutes["/api/audit/logs"] = request => {
    const { filter = {} } = read(request)
    const query = typeof filter.searchQuery === "string" ? filter.searchQuery.toLowerCase() : ""
    /** @param {unknown} list @param {string} value */
    const matches = (list, value) => !Array.isArray(list) || list.length === 0 || list.includes(value)
    const data = entries.filter(item => matches(filter.eventTypes, item.eventType) && matches(filter.severities, item.severity)
      && matches(filter.results, item.result)
      && (!query || [item.action, item.user.name, item.user.email, item.resource.name].some(text => text.toLowerCase().includes(query))))
    return { data, pendingCount: 0, pendingDurable: false }
  }
  apiRoutes["/api/audit/stats"] = request => {
    read(request)
    const succeeded = entries.filter(item => item.result === "SUCCESS").length
    return { data: { summary: { totalEvents: entries.length, successRate: Math.round(succeeded / entries.length * 100) + "%" } } }
  }
  apiRoutes["/api/audit/cleanup"] = request => {
    const { retentionDays } = read(request)
    if (retentionDays !== 90) throw new Error("Unexpected audit retention.")
    return { success: true, message: "Removed 12 entries older than 90 days." }
  }
}

export function loadAuditLogFixture() {
  return extendReadOnlyFixture("/portal/audit", customizeAuditLog)
}
