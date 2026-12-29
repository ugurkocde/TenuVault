import { ENTRA_5C_TYPES } from "../src/shared/intune/entra"
import { describe, expect, it } from "vitest"
import { reportEmail } from "../src/main/features/reports"
import { buildChangeReport, changeReportJson, changeReportMarkdown, describeAssignment, describeValue, limitReport, matchAuditEvents, publicAuditNote, reportFileName, reportTitle, summaryLine, type ReportAudit } from "../src/shared/reports/change-report"
import { buildChangeReportDocument } from "../src/shared/reports/change-report-html"
import { documentItem, redactedChanges } from "../src/portal/app/api/detect-drifts/route"
import { mapAuditEvent } from "../src/shared/notifications/audit"
import { mapEntraAuditEvent } from "../src/shared/notifications/entra"
import type { Drift, DriftResult } from "../src/shared/intune/drift"
import { periodPair, parseAddresses } from "../src/renderer/features/reports/api"
import type { BackupSummary } from "../src/portal/components/backup/types"

const TENANT = "11111111-1111-1111-1111-111111111111"

const base = { tenant: "Current Tenant", tenantId: "current-tenant", detectedAt: "2026-11-06T07:00:00Z", fromBackup: "backup-2026-11-05-020000", toBackup: "backup-2026-11-06-020000", description: "", impact: "", affectedPolicies: 1, affectedDevices: 0, backupFile: "ConfigurationPolicies/Policy.json" }

function drift(overrides: Partial<Drift>): Drift {
  return { id: `drift-${Math.random()}`, severity: "info", type: "Settings Catalog policy", configName: "Policy", configId: "id", changeType: "modified", ...base, ...overrides } as Drift
}

function result(drifts: Drift[]): DriftResult {
  return {
    drifts,
    summary: { total: drifts.length, critical: 0, warning: 0, info: 0, added: 0, modified: 0, deleted: 0, affectedTenants: 1 },
    lastScan: "2026-11-06T07:00:00Z",
    backupsAnalyzed: 2,
    baseline: { id: "backup-2026-11-05-020000", timestamp: "2026-11-05T02:00:00.000Z", trigger: "scheduled", status: "Success" },
    comparison: { id: "backup-2026-11-06-020000", timestamp: "2026-11-06T02:00:00.000Z", trigger: "scheduled", status: "Success" },
    warnings: [],
    stats: { compared: drifts.length, unchanged: 0 },
    settingNames: { settings: { device_vendor_msft_policy_config_defender_allowcloudprotection: "Allow Cloud Protection" }, options: { device_vendor_msft_policy_config_defender_allowcloudprotection_1: "Allowed" } },
  }
}

const options = { tenantId: TENANT, tenantName: "Contoso", generatedAt: "2026-11-06T07:05:00Z", trigger: "manual" as const, includeValues: true, includeActors: true }

function auditEvent(id: string, at: string, resourceId: string | null, name: string | null, upn = "admin@contoso.test", operation = "Patch") {
  return { ...mapAuditEvent({ id, activityDateTime: at, activity: `${operation} DeviceManagementConfigurationPolicy`, activityOperationType: operation, activityResult: "Success", category: "DeviceConfiguration", actor: { userPrincipalName: upn }, resources: [{ displayName: name, resourceId, type: "DeviceManagementConfigurationPolicy" }] })!, source: "Intune" }
}

it("includes unread types in the report summary and every export when no changes were found", () => {
  const report = buildChangeReport({ ...result([]), unknownTypes: ["CompliancePolicies"] }, { changes: [], note: null }, options)
  const notice = "Types not compared: Compliance Policies."
  expect(summaryLine(report)).toBe(notice)
  expect(changeReportMarkdown(report)).toContain(notice)
  expect(buildChangeReportDocument(report).html).toContain(notice)
  expect(JSON.parse(changeReportJson(report)).comparison.unknownTypes).toEqual(["CompliancePolicies"])
})

describe("matchAuditEvents", () => {
  const entry = drift({ configId: "Policy-ID", configName: "New name", previousName: "Old name", fromBackupTimestamp: "2026-11-05T10:00:00Z" })
  const at = "2026-11-05T11:00:00Z"

  it("matches the ID regardless of name or case", () => {
    const event = auditEvent("by-id", at, "policy-id", "Different name")
    expect(matchAuditEvents(entry, [event], {})).toEqual([event])
  })

  it("matches a current or previous name only when the event has no ID", () => {
    const current = auditEvent("current", at, null, "NEW NAME")
    const previous = auditEvent("previous", at, null, "Old name")
    const other = auditEvent("other", at, "different-id", "New name")
    expect(matchAuditEvents(entry, [current, other, previous], {})).toEqual([current, previous])
  })

  it("ignores matching events from another audit source", () => {
    const event = { ...auditEvent("other-source", at, "policy-id", "New name"), source: "Conditional Access" }
    expect(matchAuditEvents(entry, [event], {})).toEqual([])
  })

  it("excludes events at or before the entry's baseline when category baselines apply", () => {
    const early = auditEvent("early", "2026-11-05T09:00:00Z", "policy-id", null)
    const boundary = auditEvent("boundary", entry.fromBackupTimestamp!, "policy-id", null)
    const later = auditEvent("later", at, "policy-id", null)
    expect(matchAuditEvents(entry, [early, boundary, later], { baselineByFolder: { ConfigurationPolicies: entry.fromBackup } })).toEqual([later])
    expect(matchAuditEvents(entry, [early, boundary, later], {})).toEqual([early, boundary, later])
  })
})

describe("change report model", () => {
  it("redacts bearer tokens and JWTs in JSON exports", () => {
    const jwt = "eyJabcdefgh.ijklmnop.qrstuv"
    const report = buildChangeReport(result([drift({ configName: "Policy Bearer test-secret", changes: [{ field: "description", oldValue: "Readable text", newValue: jwt }] })]), { changes: [] }, options)
    const json = changeReportJson(report)
    expect(JSON.parse(json).items[0]).toMatchObject({
      name: "Policy [redacted]", settings: [expect.objectContaining({ before: "Readable text", after: "[redacted]" })],
    })
    expect(json).not.toContain(jwt)
  })

  const drifts = [
    drift({ configId: "p-1", configName: "Defender", changes: [{ field: "settings[device_vendor_msft_policy_config_defender_allowcloudprotection].settingInstance.choiceSettingValue.value", oldValue: "device_vendor_msft_policy_config_defender_allowcloudprotection_0", newValue: "device_vendor_msft_policy_config_defender_allowcloudprotection_1" }] }),
    drift({ configId: "p-2", configName: "Old policy", changeType: "deleted", severity: "warning", changes: [{ field: "passwordMinimumLength", oldValue: 8, newValue: undefined }, { field: "displayName", oldValue: "Old policy", newValue: undefined }] }),
    drift({ configId: "p-3", configName: "New profile", changeType: "added", changes: [{ field: "assignments[0]", oldValue: undefined, newValue: { target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: "g-1" } } }] }),
  ]
  const audit: ReportAudit = {
    changes: [
      auditEvent("a1", "2026-11-05T10:00:00Z", "p-1", "Defender"),
      auditEvent("a2", "2026-11-05T11:00:00Z", null, "Old policy", "other@contoso.test", "Delete"),
      auditEvent("a3", "2026-11-05T12:00:00Z", "x-9", "Undone change"),
    ],
  }

  it("matches audit events to items by ID, by name only when the event names no ID, and keeps the rest as other activity", () => {
    const report = buildChangeReport(result(drifts), audit, options)
    expect(report.items.map((item) => [item.change, item.name, item.activity.map((event) => event.who)])).toEqual([
      ["deleted", "Old policy", ["other@contoso.test"]],
      ["modified", "Defender", ["admin@contoso.test"]],
      ["added", "New profile", []],
    ])
    expect(report.otherActivity).toEqual([expect.objectContaining({ target: "Undone change", who: "admin@contoso.test" })])
    expect(report.summary).toEqual({ added: 1, modified: 1, deleted: 1, critical: 0, attributed: 2 })
    expect(summaryLine(report)).toBe("1 changed, 1 added, 1 deleted; 2 of 3 with matching audit events.")
  })

  it.each([1, 3])("keeps the newest 50 audit events per item and counts %i older events", overflow => {
    const changes = Array.from({ length: 50 + overflow }, (_, index) =>
      auditEvent(`a-${index}`, new Date(Date.UTC(2026, 10, 5, 10, index)).toISOString(), "p-1", "Defender"),
    )
    const report = buildChangeReport(result(drifts), { changes: [...changes.slice().reverse(), audit.changes[1]!] }, options)
    const defender = report.items.find(item => item.id === "p-1")!
    const old = report.items.find(item => item.id === "p-2")!
    expect(defender.activity).toHaveLength(50)
    expect(defender.activity.map(event => event.at)).toEqual(changes.slice(overflow).map(event => event.at))
    expect(defender.moreActivity).toBe(overflow)
    expect(old.activity).toHaveLength(1)
    expect(old).not.toHaveProperty("moreActivity")
    expect(report.otherActivity).toEqual([])
    const events = overflow === 1 ? "event is" : "events are"
    expect(changeReportMarkdown(report)).toContain(`- ${overflow} older audit ${events} not listed`)
    expect(buildChangeReportDocument(report).html).toContain(`<p class="more">${overflow} older ${events} not listed.</p>`)
  })

  it("counts older events of an item in the language of the document", async () => {
    const { documentLanguage } = await import("../src/main/language")
    const changes = Array.from({ length: 53 }, (_, index) => auditEvent(`a-${index}`, new Date(Date.UTC(2026, 10, 5, 10, index)).toISOString(), "p-1", "Defender"))
    const report = buildChangeReport(result(drifts), { changes }, options)
    const inGerman = await documentLanguage("de")
    expect(inGerman(() => buildChangeReportDocument(report).html)).toContain('<p class="more">3 \u00e4ltere Ereignisse sind nicht aufgef\u00fchrt.</p>')
  })

  for (const resourceId of [null, "shared-id"]) it(`attributes matching IDs and names only within the type's audit service (${resourceId ?? "name"})`, () => {
    const intune = auditEvent("intune", "2026-11-05T10:00:00Z", resourceId, "Finance")
    const conditionalAccess = { ...intune, auditId: "ca", source: "Conditional Access", actorUpn: "ca-admin@contoso.test" }
    const report = buildChangeReport(result([
      drift({ type: "Authentication contexts", configId: "shared-id", configName: "Finance", backupFile: "AuthenticationContexts/Finance.json" }),
      drift({ configId: "shared-id", configName: "Finance", backupFile: "ConfigurationPolicies/Finance.json" }),
      drift({ type: "Conditional Access policies", configId: "shared-id", configName: "Finance", backupFile: "ConditionalAccessPolicies/Finance.json" }),
    ]), { changes: [intune, conditionalAccess] }, options)
    expect(report.items.find(item => item.type === "Authentication contexts")?.activity).toEqual([])
    expect(report.items.find(item => item.type === "Settings Catalog policy")?.activity).toEqual([expect.objectContaining({ source: "Intune", who: "admin@contoso.test" })])
    expect(report.items.find(item => item.type === "Conditional Access policies")?.activity).toEqual([expect.objectContaining({ source: "Conditional Access", who: "ca-admin@contoso.test" })])
    expect(report.summary.attributed).toBe(2)
  })

  it("keeps Governance attribution separate from matching Intune and Conditional Access events", () => {
    const intune = auditEvent("intune", "2026-11-05T10:00:00Z", "shared-id", "Finance")
    const report = buildChangeReport(result(ENTRA_5C_TYPES.map(type => drift({ type: type.label, configId: "shared-id", configName: "Finance", backupFile: `${type.folder}/Finance.json` }))), { changes: [intune, { ...intune, auditId: "ca", source: "Conditional Access" }] }, options)
    expect(report.items).toHaveLength(11)
    expect(report.items.every(item => item.activity.length === 0)).toBe(true)
    expect(report.summary.attributed).toBe(0)
    expect(report.otherActivity).toHaveLength(2)
  })



  it("leaves actors unknown for Entra configuration and unknown types without a backup path", () => {
    const report = buildChangeReport(result([
      drift({ type: "Authentication contexts", configId: "id", configName: "Finance", backupFile: undefined }),
      drift({ type: "Unknown configuration", configId: "id", configName: "Finance", backupFile: undefined }),
    ]), { changes: [auditEvent("intune", "2026-11-05T10:00:00Z", "id", "Finance")] }, options)
    expect(report.items.every(item => item.activity.length === 0)).toBe(true)
    expect(report.summary.attributed).toBe(0)
    expect(report.otherActivity).toHaveLength(1)
  })

  it("shows readable setting names and values, and leaves the item name out of a documented item", () => {
    const report = buildChangeReport(result(drifts), audit, options)
    const defender = report.items.find((item) => item.name === "Defender")!
    expect(defender.settings).toEqual([expect.objectContaining({ name: "Allow Cloud Protection", before: "0", after: "Allowed" })])
    const deleted = report.items.find((item) => item.change === "deleted")!
    expect(deleted.settings.map((setting) => [setting.name, setting.before, setting.after])).toEqual([["Password minimum length", "8", null]])
    expect(deleted.restoreFrom).toBe("backup-2026-11-05-020000")
    const added = report.items.find((item) => item.change === "added")!
    expect(added.settings[0]!.after).toBe("Included group g-1")
  })

  it("leaves values and actors out when asked", () => {
    const report = buildChangeReport(result(drifts), audit, { ...options, includeValues: false, includeActors: false })
    expect(report.items.flatMap((item) => item.settings).every((setting) => setting.before === null && setting.after === null)).toBe(true)
    expect(report.items.flatMap((item) => item.activity).every((event) => event.who === null)).toBe(true)
    expect(report.audit.actors).toBe(false)
    expect(changeReportMarkdown(report)).not.toContain("admin@contoso.test")
    expect(changeReportMarkdown(report)).toContain("Setting values are left out")
  })

  it("says who is unknown when the audit log could not be read", () => {
    const report = buildChangeReport(result(drifts), { error: "Microsoft Graph returned 403." }, options)
    expect(report.audit).toEqual({ status: "unavailable", note: "Microsoft Graph returned 403.", actors: true })
    expect(summaryLine(report)).toBe("1 changed, 1 added, 1 deleted. Who made them is unknown: the audit log could not be read.")
  })

  it("never stores or exports a raw Graph error as the audit note", () => {
    const raw = `The Intune audit log could not be read: Microsoft Graph returned 429: { "_version": 3, "Message": "An error has occurred - Operation ID (for customer support): 00000000-0000-0000-0000-000000000000 - Activity ID: 29bdbd1d - Url: https://proxy.amsub0502.manage.microsoft.com/StatelessAuditingFEService/98cf933b/deviceManagement/auditEvents?api-version=5022-08-30&$filter=activityDateTime", "CustomApiErrorPhrase": "", "RetryAfter": null, "ErrorSourceService": "", "HttpHeaders": "{}" }`
    const report = buildChangeReport(result(drifts), { error: raw }, options)
    expect(report.audit.note).toBe("Microsoft Graph throttled the audit log request (429). Generate the report again in a few minutes.")
    expect(changeReportMarkdown(report)).not.toContain("proxy.")
    expect(buildChangeReportDocument({ ...report, audit: { ...report.audit, note: raw } }).html).not.toContain("proxy.")
    expect(publicAuditNote("Your account needs an Intune role that can read audit logs.")).toBe("Your account needs an Intune role that can read audit logs.")
    expect(publicAuditNote(null)).toBeNull()
  })

  it("cleans short prefixed raw errors and the JSON export of a stored report", () => {
    expect(publicAuditNote(`The Intune audit log could not be read: Microsoft Graph returned 500: {"error":"bad","tenantId":"98cf933b-ffff-9653-1071-110617354693"}`)).toBe("Microsoft Graph returned 500.")
    expect(publicAuditNote("Could not read the log for tenant 98cf933b-ffff-9653-1071-110617354693 today.")).toBe("The audit log could not be read.")
    const legacy = buildChangeReport(result(drifts), { changes: [] }, options)
    const stored = { ...legacy, audit: { status: "unavailable" as const, actors: true, note: `The Intune audit log could not be read: Microsoft Graph returned 503: {"error":"x","tenantId":"98cf933b-ffff-9653-1071-110617354693","url":"https://proxy.example.invalid/auditEvents?$filter=activityDateTime"}` } }
    for (const exported of [changeReportJson(stored), changeReportMarkdown(stored), buildChangeReportDocument(stored).html]) {
      expect(exported).not.toContain("98cf933b")
      expect(exported).not.toContain("proxy.example.invalid")
      expect(exported).toContain("Microsoft Graph returned 503.")
    }
  })

  it("words a throttled audit read for email in a cloud report, and keeps the in-app advice on the desktop", () => {
    const throttled = "The Intune audit log could not be read: Microsoft Graph throttled the request (429). Generate the report again in a few minutes."
    const desktop = buildChangeReport(result(drifts), { error: throttled }, options)
    expect(desktop.audit.note).toBe(throttled)
    expect(desktop).not.toHaveProperty("cloud")
    expect(summaryLine(desktop)).toBe("1 changed, 1 added, 1 deleted. Who made them is unknown: the audit log could not be read.")
    const cloud = buildChangeReport(result(drifts), { error: throttled }, { ...options, cloud: true })
    expect(cloud.cloud).toBe(true)
    expect(cloud.audit.note).toBe("Microsoft Graph throttled the Intune audit log request.")
    expect(summaryLine(cloud)).toBe("1 changed, 1 added, 1 deleted. Who made them is unknown: the audit log could not be read.")
    expect(summaryLine(cloud, { reason: true })).toBe("1 changed, 1 added, 1 deleted. Who made them is unknown. Microsoft Graph throttled the Intune audit log request.")
    // A stored cloud report with a raw throttled error is cleaned the same way in every export.
    const stored = { ...cloud, audit: { ...cloud.audit, note: `Microsoft Graph returned 429: {"_version":3,"Message":"Operation ID: 1"}` } }
    for (const exported of [changeReportJson(stored), changeReportMarkdown(stored), buildChangeReportDocument(stored).html]) {
      expect(exported).toContain("Microsoft Graph throttled the Intune audit log request.")
      expect(exported).not.toMatch(/again/i)
    }
    expect(publicAuditNote(stored.audit.note)).toBe("Microsoft Graph throttled the audit log request (429). Generate the report again in a few minutes.")
  })

  it("names the report after the tenant and the backup days", () => {
    const report = buildChangeReport(result([]), { changes: [] }, options)
    expect(reportTitle(report)).toBe("Changes in Contoso, 5 Nov 2026 to 6 Nov 2026")
    expect(reportFileName(report)).toBe("change-report-contoso-2026-11-06")
    expect(summaryLine(report)).toBe("No changes between the two backups.")
  })

  it("escapes tenant text in Markdown so it cannot add links, HTML or table cells", () => {
    const hostile = drift({ configId: "p-9", configName: "<img src=x onerror=alert(1)> [link](https://evil.test) | cell", changes: [{ field: "description2", oldValue: "a|b", newValue: "<b>c</b>" }] })
    const markdown = changeReportMarkdown(buildChangeReport(result([hostile]), { changes: [] }, options))
    // CommonMark reads a backslash-escaped character literally, so only unescaped ones could become markup.
    expect(markdown).not.toMatch(/(?<!\\)[<[]/)
    expect(markdown).not.toContain("](https")
    expect(markdown).toContain("\\<img src=x onerror=alert\\(1\\)\\> \\[link\\]\\(https://evil.test\\) \\| cell")
    expect(markdown).toContain("| Description2 | a\\|b | \\<b\\>c\\</b\\> |")
  })

  it("describes assignments and OMA-URI settings as one line", () => {
    expect(describeAssignment({ target: { "@odata.type": "#microsoft.graph.exclusionGroupAssignmentTarget", groupId: "g-2" } })).toBe("Excluded group g-2")
    expect(describeAssignment({ target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget", deviceAndAppManagementAssignmentFilterId: "f-1", deviceAndAppManagementAssignmentFilterType: "include" } })).toBe("All devices (filter include f-1)")
    expect(describeValue("omaSettings[Foo]", { omaUri: "./Device/Vendor/MSFT/Foo", value: 1 })).toBe("./Device/Vendor/MSFT/Foo = 1")
  })
})

describe("documented and redacted items", () => {
  it("lists every setting of a new Settings Catalog policy, redacting secret values", () => {
    const rows = documentItem({
      id: "p", name: "Wi-Fi", settings: [
        { id: "0", settingInstance: { settingDefinitionId: "device_vendor_msft_policy_config_defender_allowcloudprotection", choiceSettingValue: { value: "device_vendor_msft_policy_config_defender_allowcloudprotection_1", children: [] } } },
        { id: "1", settingInstance: { settingDefinitionId: "vendor_msft_wifi_key", simpleSettingValue: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationSecretSettingValue", value: "hunter2" } } },
      ],
      omaSettings: [{ displayName: "PSK", omaUri: "./Vendor/Wifi", isEncrypted: true, value: "plaintext-key" }],
    }, "added")
    expect(JSON.stringify(rows)).not.toContain("hunter2")
    expect(JSON.stringify(rows)).not.toContain("plaintext-key")
    expect(rows.map((row) => row.field)).toEqual(expect.arrayContaining(["name", "settings[device_vendor_msft_policy_config_defender_allowcloudprotection]", "settings[vendor_msft_wifi_key]", "omaSettings[PSK]"]))
    expect(rows.every((row) => row.oldValue === undefined)).toBe(true)
  })

  it("documents every row, so a report can count the settings it does not list", () => {
    const content = Object.fromEntries(Array.from({ length: 450 }, (_, index) => [`setting${index}`, index]))
    const rows = documentItem({ displayName: "Big", ...content }, "added")
    expect(rows).toHaveLength(451)
    const report = buildChangeReport(result([drift({ configId: "big", configName: "Big", changeType: "added", changes: rows })]), { changes: [] }, options)
    expect(report.items[0]!.settings).toHaveLength(300)
    expect(report.items[0]!.moreSettings).toBe(150)
  })

  it("shows a changed secret as one Secret values row without its value", () => {
    const before = { passwordMinimumLength: 8, wifiPassword: "old-secret" }
    const after = { passwordMinimumLength: 10, wifiPassword: "new-secret" }
    const rows = redactedChanges(before, after)
    expect(JSON.stringify(rows)).not.toMatch(/old-secret|new-secret/)
    expect(rows.map((row) => row.field)).toEqual(["passwordMinimumLength", "secretValues"])
    expect(redactedChanges({ a: 1 }, { a: 2 }).map((row) => row.field)).toEqual(["a"])
  })
})

describe("change report PDF document", () => {
  const hostile = drift({ configId: "p-9", configName: "</style><script>alert(1)</script>", changes: [{ field: "x", oldValue: "1", newValue: "2" }] })
  const report = buildChangeReport(result([hostile]), { changes: [] }, options)

  it("escapes every value and loads nothing", () => {
    const { html, print } = buildChangeReportDocument(report)
    expect(html).not.toContain("<script>")
    expect(html).toContain("&lt;/style&gt;&lt;script&gt;")
    expect(html).toContain(`content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"`)
    expect(html).not.toMatch(/src="(?!data:)/)
    expect(print).toMatchObject({ pageSize: "A4", printBackground: true })
  })

  it("names TenuVault unless the report is white labelled", () => {
    expect(buildChangeReportDocument(report).html).toContain("TenuVault | Change report")
    const branded = buildChangeReportDocument(report, { branding: { companyName: "Fabrikam IT", footerText: "Fabrikam IT, confidential" } }).html
    expect(branded).not.toContain("TenuVault")
    expect(branded).toContain("Fabrikam IT")
  })
})

describe("audit events name their objects", () => {
  it("labels a live-shaped event by its activityType when activity is null", () => {
    const mapped = mapAuditEvent({ id: "live-1", activityDateTime: "2026-11-06T09:32:33Z", displayName: "Update device compliance policy and associated ScheduledActionForRule.", componentName: "DeviceCompliancePolicy", activity: null, activityType: "Patch DeviceCompliancePolicy", activityOperationType: "Patch", activityResult: "Success", category: "Compliance", actor: { applicationDisplayName: "Example app" }, resources: [{ displayName: "TV-ALERTS-TEST compliance", resourceId: "cp-1", type: "Windows10CompliancePolicy" }] })
    expect(mapped?.activity).toBe("Patch DeviceCompliancePolicy")
    expect(mapped?.actorAppName).toBe("Example app")
  })


  it("keep the ID of the named object for matching: the policy on an assignment event, the Entra target", () => {
    expect(mapAuditEvent({ id: "1", activityDateTime: "2026-11-05T10:00:00Z", activityOperationType: "Patch", activityResult: "Success", resources: [{ resourceId: "assignment-1" }, { displayName: "A", resourceId: "p-1" }] })?.resourceId).toBe("p-1")
    expect(mapEntraAuditEvent({ id: "2", activityDateTime: "2026-11-05T10:00:00Z", activityDisplayName: "Update conditional access policy", operationType: "Update", result: "success", loggedByService: "Conditional Access", targetResources: [{ id: "ca-1", displayName: "Require MFA" }] })?.resourceId).toBe("ca-1")
  })
})

describe("report periods", () => {
  const backup = (id: string, timestamp: string, status = "Success") => ({ id, timestamp, status, type: "scheduled" }) as BackupSummary
  const backups = [
    backup("b6", "2026-11-06T02:00:00Z"),
    backup("b5w", "2026-11-05T12:00:00Z", "CompletedWithWarnings"),
    backup("b5", "2026-11-05T02:00:00Z"),
    backup("b1", "2026-10-30T02:00:00Z"),
    backup("b0", "2026-10-20T02:00:00Z"),
  ]

  it("compares the newest complete backup with the one before it, or with the newest at least N days older", () => {
    expect(periodPair(backups, "previous")).toEqual({ baseline: "b5", comparison: "b6" })
    expect(periodPair(backups, "7")).toEqual({ baseline: "b1", comparison: "b6" })
    expect(periodPair(backups, "30")).toEqual({ baseline: "b0", comparison: "b6" })
    expect(periodPair(backups.slice(0, 2), "previous")).toBeNull()
  })

  it("reads comma, semicolon and space separated addresses", () => {
    expect(parseAddresses(" a@contoso.com; b@fabrikam.com,c@x.io ")).toEqual([
      { type: "address", address: "a@contoso.com" },
      { type: "address", address: "b@fabrikam.com" },
      { type: "address", address: "c@x.io" },
    ])
  })
})


it.each(["complete", "incomplete", "not-performed"] as const)("exports inventory coverage and counts through Markdown, JSON and the PDF document: %s", status => {
  const input = { ...result([]), largeFolders: ["Users"] }
  const report = buildChangeReport(input, { changes: [] }, options, [{ folder: "Users", status, added: 2, modified: 1, deleted: 3, unchanged: 4, examined: 10 }])
  expect(report.summary).toMatchObject({ added: 0, modified: 0, deleted: 0 })
  expect(summaryLine(report)).toContain("6 inventory changes")
  for (const rendered of [changeReportMarkdown(report), buildChangeReportDocument(report).html]) {
    expect(rendered).toContain("Users inventory:")
    expect(rendered).toContain("2 added, 1 changed, 3 deleted, 4 unchanged")
    expect(rendered).not.toContain("No changes between")
    expect(rendered).not.toContain("No items were added")
    if (status !== "complete") expect(rendered).toContain(status === "incomplete" ? "comparison was incomplete" : "comparison was not performed")
  }
  expect(JSON.parse(changeReportJson(report)).comparison.inventory[0]).toMatchObject({ folder: "Users", status, added: 2 })
})
it("never calls an unperformed or incomplete comparison unchanged", () => {
  const report = buildChangeReport({ ...result([]), largeFolders: ["Groups"] }, { changes: [] }, options)
  expect(summaryLine(report)).toContain("was not performed")
  const incomplete = buildChangeReport({ ...result([]), warnings: [{ file: "policy.json", backup: "older", message: "unreadable" }] }, { changes: [] }, options)
  expect(summaryLine(incomplete)).toContain("ordinary comparison was incomplete")
  const { comparison: _comparison, ...legacy } = report
  expect(summaryLine(legacy)).toContain("coverage was not recorded")
})

describe("report privacy and coverage in every output", () => {
  const events = [
    auditEvent("old", "2026-11-05T10:00:00Z", "id", null, "alice@contoso.test"),
    auditEvent("new", "2026-11-06T01:00:00Z", "id", null, "bob@contoso.test"),
  ]
  const modified = drift({ changes: [{ field: "passwordMinimumLength", oldValue: 8, newValue: 12 }] })

  it("names the latest actor in the email, not the first", () => {
    const report = buildChangeReport(result([modified]), { changes: events }, options)
    expect(report.items[0]!.activity.map((event) => event.who)).toEqual(["alice@contoso.test", "bob@contoso.test"])
    const { html } = reportEmail({ report }, null)
    expect(html).toContain("bob@contoso.test")
    expect(html).not.toContain("alice@contoso.test")
  })

  it("blanks who, before and after under stricter settings and never adds them back", () => {
    const full = buildChangeReport(result([modified]), { changes: events }, options)
    const limited = limitReport(full, { includeValues: false, includeActors: false })
    expect(limited).toMatchObject({ values: false, audit: { actors: false } })
    expect(limited.items[0]!.activity.every((event) => event.who === null)).toBe(true)
    expect(limited.items[0]!.settings[0]).toMatchObject({ name: "Password minimum length", before: null, after: null })
    const outputs = [changeReportMarkdown(limited), changeReportJson(limited), buildChangeReportDocument(limited).html, reportEmail({ report: limited }, null).html]
    for (const output of outputs) expect(output).not.toMatch(/alice@|bob@/)
    expect(full.items[0]!.activity[0]!.who).toBe("alice@contoso.test")
    expect(limitReport(full, { includeValues: true, includeActors: true })).toBe(full)
    const bare = buildChangeReport(result([modified]), { changes: events }, { ...options, includeValues: false, includeActors: false })
    expect(limitReport(bare, { includeValues: true, includeActors: true })).toEqual(bare)
  })

  it("does not claim no audit event matched when the audit log was read only in part", () => {
    const partial = buildChangeReport(result([modified]), { changes: [], note: "The Intune audit log was not read to the end of this window, so some changes may have no actors.", incomplete: true }, options)
    const complete = buildChangeReport(result([modified]), { changes: [], note: null }, options)
    expect(partial.audit).toMatchObject({ status: "included", incomplete: true })
    for (const output of [changeReportMarkdown(partial), buildChangeReportDocument(partial).html]) {
      expect(output).toContain("No matching audit event in the part of the audit log that could be read")
      expect(output).not.toContain("No matching audit event in this window")
    }
    for (const output of [changeReportMarkdown(complete), buildChangeReportDocument(complete).html]) expect(output).toContain("No matching audit event in this window")
    expect(complete.audit).not.toHaveProperty("incomplete")
  })

  it("headlines an incomplete comparison as incomplete in the summary, Markdown, PDF document and email", () => {
    const unread = { ...result([]), warnings: [{ file: "policy.json", backup: "older", message: "unreadable" }] }
    const report = buildChangeReport(unread, { changes: [] }, options)
    expect(report.comparison?.inventory).toEqual([])
    const headline = "The ordinary comparison was incomplete."
    expect(summaryLine(report)).toBe(headline)
    expect(changeReportMarkdown(report)).toContain(`- Summary: ${headline}`)
    expect(buildChangeReportDocument(report).html).toContain(`<p class="lead">${headline}</p>`)
    expect(reportEmail({ report }, null).html).toContain(headline)
    for (const output of [changeReportMarkdown(report), buildChangeReportDocument(report).html]) expect(output).not.toContain("No changes between the two backups")
  })
})

it("reports ordinary masked settings added, removed and changed without disclosing their values", () => {
  const field = "fileVaultRecoveryKeyEscrowLocationDescription"
  const snapshot = { [field]: "private value" }
  expect(documentItem(snapshot, "added")).toContainEqual({ field, oldValue: undefined, newValue: "[redacted]" })
  expect(documentItem(snapshot, "deleted")).toContainEqual({ field, oldValue: "[redacted]", newValue: undefined })
  expect(redactedChanges(snapshot, { [field]: null })).toContainEqual({ field, oldValue: "[redacted]", newValue: null })
  expect(redactedChanges({ value: "[redacted]" }, { value: null })).toEqual([{ field: "value", oldValue: "[redacted]", newValue: null }])
})

it("excludes only service-projected fields from a report comparison", async () => {
  const { serviceComparison, SERVICE_REDACTED } = await import("../src/shared/redaction")
  const before = { wifiPassword: SERVICE_REDACTED, state: "on" }
  const after = { wifiPassword: "value", state: "off" }
  expect(redactedChanges(...serviceComparison(true, before, after)).map(row => row.field)).toEqual(["state"])
  expect(redactedChanges(...serviceComparison(true, { items: [SERVICE_REDACTED] }, { items: [] }))).toEqual([])
  expect(redactedChanges(...serviceComparison(false, before, after)).map(row => row.field)).toEqual(["state", "secretValues"])
})
