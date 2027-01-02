import { describe, expect, it } from "vitest"
import { INTUNE_TYPES, typeForFolder, type Item } from "../src/shared/intune/registry"
import { BACKUP_WARNINGS_NOTE, drillBackupBlocker, drillBackupState, carriesDrillPrefix, comparableCopy, drillBlocker, drillCopyName, drillSummary, drillType, formatAge, formatSeconds, formatStamp, pendingCopies, type DrillItem, type DrillRecord } from "../src/shared/intune/drill"
import { drillFileName, generateDrillPdf } from "../src/shared/intune/drill-pdf"
import { expectInsideGrid, pdfText } from "./pdf-text"

const item = (overrides: Partial<DrillItem> = {}): DrillItem => ({
  path: "backup-2026-11-28-080000/DeviceConfigurations/Wifi.json", folder: "DeviceConfigurations", typeLabel: "device configuration profiles", name: "Wifi",
  sourceId: "src", newId: "new", copyName: "[Drill] Wifi", restoreOutcome: "created", restoreError: null, restoredAt: "2026-11-29T10:00:05Z",
  verifyOutcome: "match", verifyError: null, differences: [], moreDifferences: 0, deleteOutcome: null, deleteMessage: null, deletedAt: null, ...overrides,
})

const record = (items: DrillItem[]): DrillRecord & { id: string } => ({
  id: "00000000-0000-4000-8000-000000000001", status: "completed", error: null, startedAt: "2026-11-29T10:00:00.000Z",
  restoreStartedAt: "2026-11-29T10:00:01.000Z", restoreFinishedAt: "2026-11-29T10:01:01.000Z", verifyFinishedAt: "2026-11-29T10:01:11.000Z", finishedAt: "2026-11-29T10:01:11.000Z",
  restoreSeconds: 60, restoreReportedSeconds: 59, verifySeconds: 10, totalSeconds: 70, backupId: "backup-2026-11-28-080000", backupTakenAt: "2026-11-28T10:00:00.000Z",
  sourceTenantId: "11111111-1111-1111-1111-111111111111", targetTenantId: "11111111-1111-1111-1111-111111111111", appVersion: "0.6.0", plan: "pro", operator: "Admin", prefix: "[Drill]", items,
})

describe("drill scope", () => {
  it("covers Intune configuration that restores as a copy and nothing else", () => {
    const allowed = INTUNE_TYPES.filter((type) => !drillBlocker(type.folder)).map((type) => type.folder)
    expect(allowed).toContain("DeviceConfigurations")
    expect(allowed).toContain("ConfigurationPolicies")
    expect(allowed).toContain("CompliancePolicies")
    for (const folder of ["ConditionalAccessPolicies", "NamedLocations", "Groups", "AuthenticationMethodsPolicy", "AutopilotDevices", "CorporateDeviceIdentifiers", "BuiltInRoleAssignments", "CompliancePolicySettings", "AppleAutomatedEnrollment", "MultiAdminApprovalPolicies", "DeviceCleanupRules"]) {
      expect(allowed, folder).not.toContain(folder)
    }
    expect(drillBlocker("Unknown")).toMatch(/not an Intune type/)
    expect(drillBlocker("DeviceCompliancePolicies")).toBeNull()
    expect(drillType("b/DeviceCompliancePolicies/x.json")?.folder).toBe("CompliancePolicies")
    expect(drillType("b/ConditionalAccessPolicies/x.json")).toBeUndefined()
  })

  it("keeps the reviewed list of drillable types", () => {
    // A new type becomes drillable only after review: update this list on purpose.
    expect(INTUNE_TYPES.filter((type) => !drillBlocker(type.folder)).map((type) => type.folder).sort()).toEqual([
      "AndroidEnrollmentProfiles", "AppCategories", "AppConfigurationPolicies", "AppProtectionAndroid", "AppProtectionIOS", "AppProtectionWindows", "AppleEnrollmentProfiles", "Apps", "AssignmentFilters", "AutopilotProfiles", "Branding", "CompliancePolicies", "ComplianceScripts", "ComplianceSettingsPolicies", "ConfigurationPolicies", "CustomAttributeScripts", "DeviceCategories", "DeviceConfigurations", "DriverUpdateProfiles", "EndpointSecurityIntents", "EnrollmentConfigurations", "FeatureUpdateProfiles", "GroupPolicyConfigurations", "HardwareConfigurations", "IosProvisioningProfiles", "ManagedAppConfigurations", "MicrosoftTunnelConfigurations", "MicrosoftTunnelSites", "NotificationTemplates", "PolicySets", "PowerShellScripts", "QualityUpdatePolicies", "QualityUpdateProfiles", "Remediations", "ReusablePolicySettings", "RoleDefinitions", "ScopeTags", "ShellScripts", "TermsAndConditions", "WindowsInformationProtectionMdm",
    ])
  })

  it("deletes only objects that still carry the drill prefix", () => {
    const type = typeForFolder("ConfigurationPolicies")!
    expect(drillCopyName("Baseline")).toBe("[Drill] Baseline")
    expect(carriesDrillPrefix(type, { name: "[Drill] Baseline" })).toBe(true)
    expect(carriesDrillPrefix(type, { name: "Baseline" })).toBe(false)
    expect(carriesDrillPrefix(type, { name: "[Drill]Baseline" })).toBe(false)
    expect(carriesDrillPrefix(type, {})).toBe(false)
  })
})

describe("drill comparison shape", () => {
  it("ignores update ring pause timestamps but still checks the pause settings", () => {
    const type = typeForFolder("DeviceConfigurations")!
    const snapshot = {
      "@odata.type": "#microsoft.graph.windowsUpdateForBusinessConfiguration",
      qualityUpdatesPaused: true, featureUpdatesPaused: true,
      qualityUpdatesPauseStartDate: "2024-11-26", featureUpdatesPauseStartDate: "2024-11-25",
    }
    const live = { ...snapshot, qualityUpdatesPauseStartDate: null, featureUpdatesPauseStartDate: null }
    const { backup, copy } = comparableCopy(type, snapshot, live, false)
    expect(copy).toEqual(backup)
    expect(backup).toMatchObject({ qualityUpdatesPaused: true, featureUpdatesPaused: true })
    const changed = comparableCopy(type, snapshot, { ...live, qualityUpdatesPaused: false }, false)
    expect(changed.copy).not.toEqual(changed.backup)
    expect(snapshot.qualityUpdatesPauseStartDate).toBe("2024-11-26")
    const other = comparableCopy(type, { ...snapshot, "@odata.type": "#microsoft.graph.windows10CustomConfiguration" }, {}, false)
    expect(other.backup.qualityUpdatesPauseStartDate).toBe("2024-11-26")
  })

  it("drops assignments, Graph managed properties and the prefix, and reads other-tenant scope tags as Default", () => {
    const type = typeForFolder("ConfigurationPolicies")!
    const snapshot = { id: "a", name: "Baseline", roleScopeTagIds: ["7"], assignments: [{}], createdDateTime: "x", settingCount: 4, "settings@odata.context": "ctx", settings: [] }
    const live = { id: "b", name: "[Drill] Baseline", roleScopeTagIds: ["0"], assignments: [], createdDateTime: "y", settingCount: 4, settings: [] }
    expect(comparableCopy(type, snapshot, live, true)).toEqual({ backup: { name: "Baseline", roleScopeTagIds: ["0"], settings: [] }, copy: { name: "Baseline", roleScopeTagIds: ["0"], settings: [] } })
    expect(comparableCopy(type, snapshot, live, false).backup.roleScopeTagIds).toEqual(["7"])
  })
})

describe("encrypted settings", () => {
  it("never compares or keeps an encrypted OMA-URI value, whichever side flags it", () => {
    const type = typeForFolder("DeviceConfigurations")!
    const snapshot: Item = { displayName: "Wifi", omaSettings: [{ omaUri: "./a", value: "backup-secret", isEncrypted: true, secretReferenceValueId: "ref" }, { omaUri: "./b", value: "plain" }] }
    const live: Item = { displayName: "[Drill] Wifi", omaSettings: [{ omaUri: "./a", value: "copy-secret" }, { omaUri: "./b", value: "plain" }] }
    const { backup, copy } = comparableCopy(type, snapshot, live, false)
    expect(JSON.stringify([backup, copy])).not.toMatch(/backup-secret|copy-secret|isEncrypted|secretReferenceValueId/)
    expect(backup).toEqual(copy)
    expect((snapshot.omaSettings as Item[])[0]!.value).toBe("backup-secret")
  })
})

describe("drill summary", () => {
  it("counts outcomes, rates and the backup age", () => {
    const items = [item(), item({ verifyOutcome: "differs" }), item({ restoreOutcome: "failed", newId: null, verifyOutcome: "notRestored" }), item({ verifyOutcome: "missing", deleteOutcome: "gone" })]
    expect(drillSummary(record(items))).toEqual({ items: 4, created: 3, failed: 1, matched: 1, differs: 1, unverified: 1, deleted: 1, pendingCopies: 2, itemsPerMinute: 3, backupAgeHours: 24 })
    expect(pendingCopies(items)).toHaveLength(2)
    expect(drillSummary({ ...record([]), restoreSeconds: null, backupTakenAt: null })).toMatchObject({ itemsPerMinute: null, backupAgeHours: null })
  })

  it("formats durations for people", () => {
    expect(formatSeconds(null)).toBe("Not measured")
    expect(formatSeconds(4.4)).toBe("4 s")
    expect(formatSeconds(120)).toBe("2 min")
    expect(formatSeconds(185)).toBe("3 min 5 s")
    expect(formatAge(null)).toBe("Unknown")
    expect(formatAge(0.4)).toBe("24 min")
    expect(formatAge(26)).toBe("26 h")
    expect(formatStamp("2026-11-29T15:08:12.345Z")).toBe("2026-11-29 15:08:12 UTC")
    expect(formatStamp(null)).toBe("Not recorded")
  })
})

describe("drill PDF log", () => {
  it("prints IDs, times, findings and limits inside the page grid", () => {
    const items = [
      item(),
      item({ name: "Compliance", newId: null, copyName: null, restoreOutcome: "failed", restoreError: "Graph refused the copy", verifyOutcome: "notRestored" }),
      item({ name: "Differs", newId: "new-2", verifyOutcome: "differs", differences: [{ field: "passwordRequired", backup: "true", copy: "false" }], moreDifferences: 3, deleteOutcome: "deleted", deletedAt: "2026-11-29T11:00:00Z" }),
    ]
    const drill = record(items)
    const bytes = generateDrillPdf(drill, { exportedAt: "2026-11-29T12:00:00.000Z", sourceName: "Contoso", targetName: "Contoso" })
    const text = pdfText(bytes)
    for (const expected of [drill.id, drill.backupId, "new-2", "1 min", "10 s", "Graph refused the copy", "passwordRequired", "3 more differences", "What this drill does not prove", "Deleted", "Still in the tenant"]) expect(text).toContain(expected)
    expectInsideGrid(bytes, { header: ["Recovery drill log", "Contoso"], footer: "TenuVault | Recovery drill log", coverFooter: ["TenuVault | Recovery drill log", "Drill evidence, not a recovery guarantee"] })
    expect(drillFileName(drill)).toBe("recovery-drill-2026-11-29-10-00-00")
    // The same record exported at the same time yields the same bytes.
    expect(Buffer.from(generateDrillPdf(drill, { exportedAt: "2026-11-29T12:00:00.000Z", sourceName: "Contoso", targetName: "Contoso" })).equals(Buffer.from(bytes))).toBe(true)
  })

  it("records in the PDF log that the source backup had warnings", () => {
    const options = { exportedAt: "2026-11-29T12:00:00.000Z", sourceName: "Contoso", targetName: "Contoso" }
    expect(pdfText(generateDrillPdf({ ...record([item()]), backupHadWarnings: true }, options))).toContain("Completed with warnings")
    expect(pdfText(generateDrillPdf({ ...record([item()]), backupHadWarnings: true }, options))).toContain("This backup completed with warnings.")
    expect(pdfText(generateDrillPdf(record([item()]), options))).not.toContain("completed with warnings")
  })

  it("reports a drill that did not finish", () => {
    const text = pdfText(generateDrillPdf({ ...record([]), status: "failed", error: "Storage unavailable" }, { exportedAt: "2026-11-29T12:00:00.000Z" }))
    expect(text).toContain("Storage unavailable")
    expect(text).toContain("This drill created no copies.")
  })
})

describe("drill source backup", () => {
  it("accepts complete backups and backups that completed with warnings, and nothing else", () => {
    for (const status of ["Success", "success", "Completed"]) expect(drillBackupState(status)).toBe("complete")
    for (const status of ["CompletedWithWarnings", "completedwithwarnings"]) expect(drillBackupState(status)).toBe("warnings")
    for (const status of ["Cancelled", "Failed", "Running", "incomplete", "unknown", "unavailable", "", undefined, null]) {
      expect(drillBackupState(status), String(status)).toBe("refused")
      expect(drillBackupBlocker(status), String(status)).toMatch(/needs a backup that finished/)
    }
    expect(drillBackupBlocker("CompletedWithWarnings")).toBeNull()
    expect(BACKUP_WARNINGS_NOTE).toBe("This backup completed with warnings. Some items may be missing.")
  })
})
