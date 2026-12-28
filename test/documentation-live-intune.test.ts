import { resolve } from "node:path"
import JSZip from "jszip"
import { afterEach, expect, it } from "vitest"
import { collectIntune } from "../src/main/documentation/live-intune"
import type { LiveReader } from "../src/main/documentation/live-reader"
import { renderLiveDocument } from "../src/main/documentation/live-render"
import { resetSettingsCatalog, setSettingsCatalogSource } from "../src/main/settings-catalog/catalog"
import type { Item } from "../src/shared/intune/registry"

const groupId = "00000000-0000-0000-0000-000000000001"
const secret = "NEVER_PRINT_X92"
const target = (kind: string, fields: Item = {}) => ({ target: { "@odata.type": "#microsoft.graph." + kind + "AssignmentTarget", ...fields } })
function fixture(data: Record<string, Item[]>, controller = new AbortController()) {
  const calls: string[] = []
  const progress: Parameters<LiveReader["progress"]>[0][] = []
  const reader: LiveReader = {
    tenantId: "tenant", signal: controller.signal, progress: event => progress.push(event),
    list: async path => {
      calls.push(path)
      return data[path.split("?")[0]!] ?? []
    },
    get: async (path): Promise<Item> => {
      calls.push(path)
      if (path.startsWith("groups/")) return { id: groupId, displayName: "Engineering" }
      return path === "deviceManagement/settings" ? { secureByDefault: true } : {}
    },
  }
  return { reader, calls, progress }
}
afterEach(resetSettingsCatalog)

it("documents live settings, nested choices, assignments, compliance actions and templates with a safe projection", async () => {
  setSettingsCatalogSource(resolve("resources/settings-catalog"))
  const camera = "com.apple.applicationaccess_allowcamera"
  const { reader, calls, progress } = fixture({
    "deviceManagement/assignmentFilters": [{ id: "f", displayName: "Corporate", rule: secret }],
    "deviceManagement/configurationPolicies": [{ id: "p", name: "Settings", settingCount: 1, templateReference: { templateDisplayName: "Endpoint security" } }],
    "deviceManagement/configurationPolicies/p/settings": [{ settingInstance: {
      settingDefinitionId: camera, choiceSettingValue: { value: camera + "_true", children: [
        { settingDefinitionId: "linux_distribution_alloweddistros_item_$type", choiceSettingValue: { value: "linux_distribution_alloweddistros_item_$type_2" } },
        { settingDefinitionId: "off", simpleSettingValue: { value: false } },
        { settingDefinitionId: "zero", simpleSettingValue: { value: 0 } },
        { settingDefinitionId: "blank", simpleSettingValue: { value: null } },
        { settingDefinitionId: "secret", simpleSettingValue: { value: secret } },
      ] },
    } }],
    "deviceManagement/configurationPolicies/p/assignments": [
      target("group", { groupId, deviceAndAppManagementAssignmentFilterId: "f", deviceAndAppManagementAssignmentFilterType: "include" }),
      target("exclusionGroup", { groupId }), target("allLicensedUsers"), target("allDevices"),
    ],
    "deviceManagement/groupPolicyConfigurations": [{ id: "admx", assignments: [] }],
    "deviceManagement/groupPolicyConfigurations/admx/definitionValues": [
      { definition: { id: "d", displayName: "Lock screen" }, enabled: false, presentationValues: [{ value: secret }] },
    ],
    "deviceManagement/deviceCompliancePolicies": [{ id: "c", passwordMinimumLength: 8, assignments: [],
      scheduledActionsForRule: [{ scheduledActionConfigurations: [{ actionType: "block", gracePeriodHours: 0 }] }] }],
    "deviceManagement/deviceHealthScripts": [{ id: "health", assignments: [target("allDevices", {
      deviceAndAppManagementAssignmentFilterId: "00000000-0000-0000-0000-000000000000", deviceAndAppManagementAssignmentFilterType: "none",
    })] }],
    "deviceManagement/deviceManagementScripts": [{ id: "s", displayName: "Script", runAs32Bit: false, scriptContent: secret, assignments: [] }],
    "deviceManagement/deviceConfigurations": [{ id: "d", cameraBlocked: false, omaSettings: [{ value: secret }], assignments: [] }],
    "deviceAppManagement/mobileApps": [{ id: "a", displayName: "Test", publisher: "Contoso", installCommandLine: secret, categories: [],
      assignments: [{ ...target("group", { groupId }), intent: "required" }] }],
    "deviceManagement/roleAssignments": [{ id: "r", displayName: "Help desk", members: [secret], roleDefinition: { displayName: "Operator" } }],
  })
  const sections = await collectIntune(reader)
  const item = (folder: string) => sections.find(s => s.folder === folder)!.items[0]!
  // Count each property with withheld data once, including OMA and ADMX
  // collections whose sizes or enabled flags are displayed.
  const gaps = ["AssignmentFilters", "DeviceConfigurations", "GroupPolicyConfigurations", "Apps", "PowerShellScripts"]
  expect(sections.filter(s => s.status === "partial").map(s => s.folder)).toEqual(gaps)
  expect(sections.filter(s => s.status === "unavailable")).toEqual([])
  for (const folder of gaps) expect(item(folder).omitted).toBe(1)
  expect(progress.filter(event => event.processed === undefined)).toEqual([
    ...sections.map(({ label }, completed) => ({ label, completed, total: sections.length })),
    { label: sections.at(-1)!.label, completed: sections.length, total: sections.length },
  ])
  expect(item("ConfigurationPolicies").fields).toContainEqual(expect.objectContaining({ label: "1 Allow Camera", value: "True" }))
  expect(item("ConfigurationPolicies").fields.map(f => f.value)).toEqual(expect.arrayContaining(["2", "false", "0", "Unset", "Value withheld", "Endpoint security"]))
  expect(item("ConfigurationPolicies").assignments).toEqual([
    "Include group · Engineering (" + groupId + ") · Filter include · Corporate (f)",
    "Exclude group · Engineering (" + groupId + ")", "Include All users", "Include All devices",
  ])
  expect(item("GroupPolicyConfigurations").fields).toContainEqual({ label: "Lock screen", value: "false" })
  expect(item("CompliancePolicies").fields).toContainEqual({ label: "Noncompliance action", value: "Block · 0 hours" })
  expect(item("Remediations").assignments).toEqual(["Include All devices"])
  expect(item("Apps").assignments[0]).toContain("required")
  expect(item("RoleAssignments").fields).toContainEqual({ label: "Role", value: "Operator" })
  expect(calls.filter(path => path.startsWith("groups/"))).toEqual(["groups/" + groupId + "?$select=id,displayName"])
  expect(calls.join(" ")).not.toMatch(/getOma|plainText|scriptContent|managedDevices|users\/|autopilotDeviceIdentities|https:/i)
  expect(JSON.stringify(sections)).not.toContain(secret)
})

it("keeps empty OMA collections and templates without presentation values complete", async () => {
  const { reader } = fixture({
    "deviceManagement/deviceConfigurations": [{ id: "custom", omaSettings: [] }],
    "deviceManagement/groupPolicyConfigurations": [{ id: "template" }],
    "deviceManagement/groupPolicyConfigurations/template/definitionValues": [
      { definition: { id: "id", displayName: "Setting" }, enabled: false, presentationValues: [] },
    ],
  })
  const sections = await collectIntune(reader)
  for (const folder of ["DeviceConfigurations", "GroupPolicyConfigurations"]) {
    const section = sections.find(s => s.folder === folder)!
    expect(section.status).toBe("complete")
    expect(section.items[0]!.fields.some(f => f.coverage)).toBe(false)
    expect(section.items[0]!.omitted).toBeUndefined()
  }
})

it("preserves day, week, month and year periods without interpreting them as enum names", async () => {
  const periods = ["P7D", "P1W", "P1M", "P1Y", "P2Y6M3DT4H30M0.5S", "PT12H", "PT0S"]
  const { reader } = fixture({
    "deviceAppManagement/iosManagedAppProtections": periods.map((periodBeforePinReset, i) => ({ id: "p" + i, periodBeforePinReset })),
  })
  const section = (await collectIntune(reader)).find(s => s.folder === "AppProtectionIOS")!
  expect(section.items.map(i => i.fields.find(f => f.label === "Period before PIN reset")?.value)).toEqual(periods)
})

it("preserves app protection controls, ISO durations and Autopilot locales and discloses withheld settings", async () => {
  const { reader } = fixture({
    "deviceAppManagement/androidManagedAppProtections": [{ id: "android", screenCaptureBlocked: true, encryptAppData: true,
      appActionIfDeviceComplianceRequired: "wipe", requiredAndroidSafetyNetDeviceAttestationType: "basicIntegrity" }],
    "deviceAppManagement/iosManagedAppProtections": [{ id: "ios", deviceComplianceRequired: true, appActionIfDeviceComplianceRequired: "wipe",
      periodOfflineBeforeAccessCheck: "PT12H", periodOnlineBeforeAccessCheck: "PT30M", periodOfflineBeforeWipeIsEnforced: "P30D",
      periodBeforePinReset: "PT0S", minimumWipeOsVersion: "17.1", faceIdBlocked: false, appDataEncryptionType: "whenDeviceLocked", purviewContentEvaluationRequired: "notRequired",
      managedBrowser: "microsoftEdge", disableAppPinIfDevicePinIsSet: true, exemptedAppProtocols: [{ value: secret }] }],
    "deviceAppManagement/windowsManagedAppProtections": [{ id: "windows", periodOfflineBeforeAccessCheck: "P1DT2H30M",
      maximumWarningOsVersion: "11.0", allowedOutboundDataTransferDestinationApps: [secret], allowedInboundDataTransferSourceApps: "none" }],
    "deviceManagement/windowsAutopilotDeploymentProfiles": [{ id: "auto", language: "en-US", locale: "os-default", deviceNameTemplate: secret,
      outOfBoxExperienceSettings: { hideEULA: true, userType: "standard" }, outOfBoxExperienceSetting: { privacySettingsHidden: true } }],
    "deviceAppManagement/mobileApps": [{ id: "app", publisher: "Contoso", isAssigned: false, categories: [], assignments: [] }],
  })
  const sections = (await collectIntune(reader)).filter(s => s.folder.startsWith("AppProtection") || ["AutopilotProfiles", "Apps"].includes(s.folder))
  const fields = (id: string) => Object.fromEntries(sections.flatMap(s => s.items).find(i => i.id === id)!.fields.map(f => [f.label, f.value]))
  expect(fields("android")).toMatchObject({ "Screen capture blocked": "true", "Encrypt app data": "true",
    "App action if device compliance required": "Wipe", "Required android safety net device attestation type": "Basic integrity" })
  expect(fields("ios")).toMatchObject({ "Device compliance required": "true", "Period offline before access check": "PT12H",
    "Period online before access check": "PT30M", "Period offline before wipe is enforced": "P30D", "Period before PIN reset": "PT0S",
    "Minimum wipe OS version": "17.1", "Face ID blocked": "false", "App data encryption type": "When device locked",
    "Managed browser": "Microsoft edge", "Disable app PIN if device PIN is set": "true", "Exempted app protocols (count)": "1" })
  expect(fields("ios")["Purview content evaluation required"]).toBe("Not required")
  expect(fields("windows")).toMatchObject({ "Period offline before access check": "P1DT2H30M", "Maximum warning OS version": "11.0",
    "Allowed inbound data transfer source apps": "None", "Allowed outbound data transfer destination apps (count)": "1" })
  expect(fields("auto")).toMatchObject({ Language: "en-US", Locale: "os-default", "Out of box experience setting privacy settings hidden": "true" })
  for (const section of sections.filter(s => s.folder.startsWith("AppProtection"))) expect(section.status).toBe("complete")
  expect(sections.find(s => s.folder === "AutopilotProfiles")).toMatchObject({ status: "partial", items: [{ omitted: 1 }] })
  expect(sections.find(s => s.folder === "Apps")).toMatchObject({ status: "complete", selectedFieldsOnly: true })
  const doc = { tenantId: "tenant", tenantName: "Sample", collectedAt: "now", generatedAt: "now",
    sections: sections.map(s => ({ ...s, workload: "intune" as const })) }
  let html = ""
  await renderLiveDocument(doc, "pdf", undefined, reader.signal, async markup => { html = markup; return Buffer.from("%PDF-test") })
  const word = await JSZip.loadAsync(await renderLiveDocument(doc, "docx", undefined, reader.signal))
  for (const body of [html, await word.file("word/document.xml")!.async("string")]) {
    for (const label of ["Screen capture blocked", "Encrypt app data", "Wipe", "PT12H", "en-US", "Top-level properties omitted", "Selected fields only"])
      expect(body).toContain(label)
    expect(body).not.toContain(secret)
  }
})

it("recognizes template versions, flag sets and repeated role permissions without suppressing real coverage gaps", async () => {
  const resourceActions = [{ allowedResourceActions: ["Device.Read"], notAllowedResourceActions: ["Device.Write"] }]
  const { reader } = fixture({
    "deviceManagement/configurationPolicies": [{ id: "p", settingCount: 0, technologies: "mdm,microsoftSense",
      templateReference: { templateFamily: "endpointSecurityAntivirus", templateDisplayName: "Defender", templateDisplayVersion: "Version 23H2" } }],
    "deviceManagement/roleDefinitions": [{ id: "r", rolePermissions: [{ resourceActions }], permissions: [{ actions: ["Device.Read"], resourceActions }] },
      { id: "missing", permissions: [{ actions: ["https://example.test/" + secret] }] }],
  })
  const sections = await collectIntune(reader)
  const catalog = sections.find(s => s.folder === "ConfigurationPolicies")!
  expect(catalog.status).toBe("complete")
  expect(catalog.items[0]?.fields).toEqual(expect.arrayContaining([
    { label: "Template display version", value: "Version 23H2" }, { label: "Technologies", value: "MDM, Microsoft sense" },
  ]))
  const roles = sections.find(s => s.folder === "RoleDefinitions")!
  const role = roles.items.find(i => i.id === "r")!
  expect(role.omitted).toBeUndefined()
  expect(role.fields.filter(f => ["Allowed", "Excluded"].includes(f.label))).toEqual([
    { label: "Allowed", value: "Device.Read" }, { label: "Excluded", value: "Device.Write" },
  ])
  expect(roles.items.find(i => i.id === "missing")?.omitted).toBe(1)
  expect(roles.status).toBe("partial")
  expect(JSON.stringify(roles)).not.toContain(secret)
})

it("counts unsupported settings across families, including custom collectors, without printing their names", async () => {
  const { reader } = fixture({
    "deviceManagement/roleAssignments": [{ id: "r", roleDefinition: { displayName: "Help desk" }, members: [secret], unlisted: 0 }],
    "deviceManagement/deviceCategories": [{ id: "c", unlisted: false }],
    "deviceManagement/windowsAutopilotDeploymentProfiles": [{ id: "p", language: secret, outOfBoxExperienceSettings: { hideEULA: false, unlisted: true } }],
    "deviceManagement/configurationPolicies": [{ id: "s", settingCount: 0, templateReference: { templateFamily: "none", unlisted: secret } }],
    "deviceAppManagement/androidManagedAppProtections": [{ id: "a", unlisted: secret, appActionIfUnlisted: "CANARY" }],
  })
  const sections = await collectIntune(reader)
  for (const [folder, omitted] of Object.entries({ RoleAssignments: 1, DeviceCategories: 1, AutopilotProfiles: 2, ConfigurationPolicies: 1, AppProtectionAndroid: 2 })) {
    expect(sections.find(s => s.folder === folder)).toMatchObject({ status: "partial", items: [{ omitted }] })
  }
  expect(JSON.stringify(sections)).not.toMatch(/unlisted|CANARY|NEVER_PRINT_X92/i)
})

it("documents compliance settings and single-platform enrollment restrictions in both formats", async () => {
  const { reader } = fixture({
    "deviceManagement/deviceCompliancePolicies": [
      { id: "apple", "@odata.type": "#microsoft.graph.iosCompliancePolicy", passcodeRequired: true, passcodeMinimumLength: 8,
        passcodeBlockSimple: true, passcodeMinutesOfInactivityBeforeLock: 5, managedEmailProfileRequired: true, securityBlockJailbrokenDevices: true },
      { id: "android", "@odata.type": "#microsoft.graph.androidWorkProfileCompliancePolicy", securityRequireVerifyApps: true,
        securityDisableUsbDebugging: true, securityRequireSafetyNetAttestationBasicIntegrity: true, minAndroidSecurityPatchLevel: "2026-03-01",
        workProfileRequirePassword: true, workProfilePasswordMinimumLength: 7 },
      { id: "windows", "@odata.type": "#microsoft.graph.windows10CompliancePolicy", tpmRequired: true, rtpEnabled: false,
        memoryIntegrityEnabled: true, validOperatingSystemBuildRanges: [{ description: secret }] },
      { id: "mac", "@odata.type": "#microsoft.graph.macOSCompliancePolicy", firewallEnableStealthMode: true, systemIntegrityProtectionEnabled: true },
    ],
    "deviceManagement/deviceEnrollmentConfigurations": [
      { id: "enrollment", "@odata.type": "#microsoft.graph.deviceEnrollmentPlatformRestrictionConfiguration", priority: 2,
        platformType: "windows", platformRestriction: { platformBlocked: false, personalDeviceEnrollmentBlocked: true, osMinimumVersion: "10.0" } },
    ],
  })
  const sections = (await collectIntune(reader)).filter(s => ["CompliancePolicies", "EnrollmentConfigurations"].includes(s.folder))
  for (const section of sections) expect(section.status).toBe("complete")
  const fields = (id: string) => Object.fromEntries(sections.flatMap(s => s.items).find(i => i.id === id)!.fields.map(f => [f.label, f.value]))
  expect(fields("apple")).toMatchObject({ "Passcode required": "true", "Passcode minimum length": "8", "Passcode block simple": "true",
    "Passcode minutes of inactivity before lock": "5", "Managed email profile required": "true", "Security block jailbroken devices": "true" })
  expect(fields("android")).toMatchObject({ "Security require verify apps": "true", "Security disable USB debugging": "true",
    "Security require safety net attestation basic integrity": "true", "Min android security patch level": "2026-03-01",
    "Work profile require password": "true", "Work profile password minimum length": "7" })
  expect(fields("windows")).toMatchObject({ "TPM required": "true", "Real-time protection enabled": "false", "Memory integrity enabled": "true",
    "Valid operating system build ranges (count)": "1" })
  expect(fields("mac")).toMatchObject({ "Firewall enable stealth mode": "true", "System integrity protection enabled": "true" })
  expect(fields("enrollment")).toMatchObject({ "Platform type": "Windows", "Windows · Platform blocked": "false",
    "Windows · Personal device enrollment blocked": "true", "Windows · OS minimum version": "10.0" })
  const doc = { tenantId: "tenant", tenantName: "Sample", collectedAt: "now", generatedAt: "now",
    sections: sections.map(s => ({ ...s, workload: "intune" as const })) }
  let html = ""
  await renderLiveDocument(doc, "pdf", undefined, reader.signal, async markup => { html = markup; return Buffer.from("%PDF-test") })
  const word = await JSZip.loadAsync(await renderLiveDocument(doc, "docx", undefined, reader.signal))
  for (const body of [html, await word.file("word/document.xml")!.async("string")]) {
    for (const label of ["Passcode required", "Security disable USB debugging", "TPM required", "Windows · Platform blocked"]) expect(body).toContain(label)
    expect(body).not.toContain(secret)
  }
})

it("identifies each incomplete configuration without exposing unsupported properties or Wi-Fi credentials", async () => {
  const { reader } = fixture({
    "deviceManagement/deviceConfigurations": [
      { id: "ios", "@odata.type": "#microsoft.graph.iosGeneralDeviceConfiguration", airDropBlocked: true, description: secret,
        roleScopeTagIds: ["0"], createdDateTime: "today", lastModifiedDateTime: "today", version: 3, supportsScopeTags: false,
        unconfigured: "notConfigured", blank: " ", missing: null, empty: [], emptyObject: {}, "field@odata.context": secret },
      { id: "unknown", "@odata.type": "#microsoft.graph.newDeviceConfiguration", unsupportedText: secret,
        unsupportedZero: 0, unsupportedFlag: false, unsupportedObject: { a: secret, b: true } },
      { id: "wifi", "@odata.type": "#microsoft.graph.windowsWifiConfiguration", wifiSecurityType: "wpa2Personal",
        connectAutomatically: true, preSharedKey: secret, ssid: secret },
      { id: "health", "@odata.type": "#microsoft.graph.windowsHealthMonitoringConfiguration",
        configDeviceHealthMonitoringScope: "bootPerformance, windowsUpdates", configDeviceHealthMonitoringCustomScope: secret },
      { id: "updates", "@odata.type": "#microsoft.graph.windowsUpdateForBusinessConfiguration", qualityUpdatesPauseStartDate: "2026-03-01" },
      { id: "general", "@odata.type": "#microsoft.graph.windows10GeneralConfiguration", defenderMonitorFileActivity: "monitorAllFiles" },
    ],
    "deviceManagement/deviceEnrollmentConfigurations": [
      { id: "nested", platformType: "windows", platformRestriction: { platformBlocked: false, unsupportedChild: secret } },
    ],
  })
  const sections = await collectIntune(reader)
  const devices = sections.find(s => s.folder === "DeviceConfigurations")!
  expect(devices.status).toBe("partial")
  const item = (id: string) => devices.items.find(i => i.id === id)!
  expect(item("ios").fields).toContainEqual({ label: "Air drop blocked", value: "true" })
  expect(item("ios").omitted).toBeUndefined()
  expect(item("unknown").omitted).toBe(4)
  expect(item("unknown").fields).toContainEqual({ label: "Top-level properties omitted", value: "4", coverage: true })
  expect(item("wifi").fields).toContainEqual({ label: "Connect automatically", value: "true" })
  expect(item("wifi").omitted).toBe(2)
  expect(item("health").fields).toContainEqual({ label: "Device health monitoring scope", value: "Boot performance, Windows updates" })
  expect(item("health").omitted).toBe(1)
  expect(item("updates").fields).toContainEqual({ label: "Quality updates pause start date", value: "2026-03-01" })
  expect(item("general").fields).toContainEqual({ label: "Defender monitor file activity", value: "Monitor all files" })
  expect(sections.find(s => s.folder === "EnrollmentConfigurations")).toMatchObject({ status: "partial", items: [{ omitted: 1 }] })
  expect(JSON.stringify(sections)).not.toMatch(/NEVER_PRINT_X92|unsupportedText|unsupportedZero|unsupportedFlag|unsupportedObject|unsupportedChild|preSharedKey|ssid/i)
})

it("keeps denied, partial and successful empty collections distinct and continues after errors", async () => {
  const { reader } = fixture({
    "deviceManagement/configurationPolicies": [{ id: "p", name: "Policy" }],
    "deviceManagement/configurationPolicies/p/assignments": [target("allDevices")],
    "deviceAppManagement/mobileApps": [{ id: "a", assignments: [], categories: [] }],
  })
  const list = reader.list
  reader.list = async path => {
    if (path.includes("deviceConfigurations") || path.endsWith("/settings")) throw Object.assign(Error(secret), { status: 403 })
    return list(path)
  }
  const result = await collectIntune(reader)
  const section = (folder: string) => result.find(s => s.folder === folder)!
  expect(section("DeviceConfigurations")).toMatchObject({ status: "unavailable", items: [], warnings: ["Access denied by Microsoft Graph."] })
  expect(section("ConfigurationPolicies")).toMatchObject({ status: "partial", items: [{ assignments: ["Include All devices"] }] })
  expect(section("CompliancePolicies")).toMatchObject({ status: "complete", items: [], warnings: [] })
  expect(section("Apps").items).toHaveLength(1)
  expect(JSON.stringify(result)).not.toContain(secret)
})

it("bounds child requests, follows incomplete expansions and stops on cancellation", async () => {
  const controller = new AbortController()
  const { reader, calls } = fixture({
    "deviceManagement/deviceConfigurations": Array.from({ length: 10 }, (_, i) => ({ id: String(i), assignments: [], "assignments@odata.nextLink": secret })),
  }, controller)
  let active = 0, peak = 0
  const list = reader.list
  reader.list = async path => {
    if (path.includes("groupPolicyConfigurations")) controller.abort(Error("Cancelled"))
    peak = Math.max(++active, peak)
    await Promise.resolve()
    active--
    return list(path)
  }
  await expect(collectIntune(reader)).rejects.toThrow("Cancelled")
  expect(peak).toBe(4)
  expect(calls.filter(p => p.endsWith("/assignments"))).toHaveLength(10)
  expect(calls.join(" ")).not.toContain(secret)
  expect(calls.at(-1)).toContain("groupPolicyConfigurations")
})

it("retries unsupported expansions and preserves unresolved group IDs without directory inventories", async () => {
  const { reader, calls } = fixture({
    "deviceAppManagement/policySets": [{ id: "p", displayName: "Policies" }],
    "deviceAppManagement/policySets/p/items": [{ id: "i" }],
    "deviceAppManagement/policySets/p/assignments": [target("group", { groupId })],
    "deviceManagement/roleAssignments": [{ id: groupId, displayName: "Support", roleDefinition: null }],
  })
  const { get, list } = reader
  reader.list = async path => {
    if (path.startsWith("deviceAppManagement/policySets?")) throw Object.assign(Error(secret), { status: 400 })
    return list(path)
  }
  reader.get = async path => {
    if (path.startsWith("groups/")) throw Object.assign(Error(secret), { status: 403 })
    if (path.startsWith("deviceManagement/roleAssignments/")) return { id: groupId, displayName: "Support", roleDefinition: { displayName: "Help desk" } }
    return get(path)
  }
  const sections = await collectIntune(reader)
  const policies = sections.find(s => s.folder === "PolicySets")!
  expect(policies.status).toBe("partial")
  expect(policies.items[0]?.assignments).toEqual(["Include group · " + groupId + " (name not captured)"])
  expect(calls).toContain("deviceAppManagement/policySets/p/items")
  expect(sections.find(s => s.folder === "RoleAssignments")?.items[0]?.fields).toContainEqual({ label: "Role", value: "Help desk" })
  expect(JSON.stringify(sections)).not.toContain(secret)
})

it("counts finished Settings Catalog rows without exposing data or reporting every request", async () => {
  const policies = Array.from({ length: 301 }, (_, i) => ({ id: String(i), name: secret }))
  const { reader, calls, progress } = fixture({ "deviceManagement/configurationPolicies": policies })
  const list = reader.list
  let finished = 0
  reader.list = async path => {
    const rows = await list(path)
    if (path.endsWith("/settings") && path.startsWith("deviceManagement/configurationPolicies/")) {
      finished++
      if (finished === 1) throw Error(secret)
    }
    return rows
  }
  const counts: number[] = []
  reader.progress = event => {
    if (event.itemsTotal === policies.length) counts.push(finished)
    progress.push(event)
  }
  const sections = await collectIntune(reader)
  const catalog = sections.find(s => s.folder === "ConfigurationPolicies")!
  expect(catalog.status).toBe("partial")
  const updates = progress.filter(e => e.label === catalog.label && e.processed !== undefined)
  expect(updates.every((e, i) => e.processed! <= counts[i]!)).toBe(true)
  expect(updates.length).toBeLessThanOrEqual(101)
  expect(updates.length).toBeGreaterThan(2)
  expect(updates[0]).toMatchObject({ processed: 0, itemsTotal: policies.length })
  expect(updates.at(-1)).toMatchObject({ processed: policies.length, itemsTotal: policies.length })
  expect(updates.every(e => e.completed === sections.indexOf(catalog))).toBe(true)
  expect(progress).toContainEqual(expect.objectContaining({ processed: 0, itemsTotal: 0 }))
  expect(JSON.stringify(progress)).not.toContain(secret)
  expect(calls.filter(path => path.endsWith("/settings") && path.startsWith("deviceManagement/configurationPolicies/"))).toHaveLength(policies.length)
})

it("stops progress when a child read is cancelled", async () => {
  const controller = new AbortController()
  const { reader, progress } = fixture({ "deviceManagement/configurationPolicies": [{ id: "p" }] }, controller)
  const list = reader.list
  reader.list = async path => {
    if (path.endsWith("/p/settings")) controller.abort()
    return list(path)
  }
  await expect(collectIntune(reader)).rejects.toMatchObject({ name: "AbortError" })
  expect(progress.at(-1)).toMatchObject({ processed: 0, itemsTotal: 1 })
})
