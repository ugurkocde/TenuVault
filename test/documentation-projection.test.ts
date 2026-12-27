import { graphUserPolicy, graphWorkloadPolicy } from "./fixtures/directory-graph-v1"
import { afterEach, expect, it, vi } from "vitest"
import { resolve } from "node:path"
import { projectSections } from "../src/main/documentation/projection"
import { resetSettingsCatalog, setSettingsCatalogSource } from "../src/main/settings-catalog/catalog"
import { INTUNE_TYPES, type Item } from "../src/shared/intune/registry"
import { expandedEntraScope } from "../src/shared/intune/entra-scope"

const canary = "NEVER_PRINT_X92"
const signal = new AbortController().signal
const run = (items: Record<string, Item[]>, groupNames = new Map<string, string>()) =>
  projectSections({ snapshots: new Map(Object.entries(items)), groupNames, signal })
const simple = (settingDefinitionId: string, value: string | number | boolean | null) => ({ settingDefinitionId, simpleSettingValue: { value } })
const target = (kind: string, extra: Item = {}) => ({ target: { "@odata.type": "#microsoft.graph." + kind + "AssignmentTarget", ...extra } })

afterEach(() => {
  resetSettingsCatalog()
  vi.unstubAllGlobals()
})

it("admits every release registry folder, including verified zeroes, and excludes unregistered or lab-only data", async () => {
  const folders = INTUNE_TYPES.map(type => type.folder)
  const { sections } = await run({ ...Object.fromEntries(folders.map(key => [key, []])), Users: [{ id: canary }], [canary]: [] })
  if (!expandedEntraScope) expect(sections.map(s => s.folder)).toEqual(folders)
  expect(sections.every(s => s.status === "complete" && !s.items.length && !s.warnings.length)).toBe(true)
  expect(JSON.stringify(sections)).not.toContain(canary)
  expect((await run({})).sections).toEqual([])
})

it("uses the bundled en-US option names and hash offline, preserving nested groups and distinct values", async () => {
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("offline") }))
  setSettingsCatalogSource(resolve("resources/settings-catalog"))
  const camera = "com.apple.applicationaccess_allowcamera"
  const policy = { id: "p", name: "東京 🚀\u0000\u202e Köln", settings: [{ settingInstance: {
    settingDefinitionId: camera, choiceSettingValue: { value: camera + "_true", children: [{
      settingDefinitionId: "nested", groupSettingCollectionValue: [{ children: [simple("zero", 0), simple("off", false), simple("blank", null)] }],
    }] },
  } }], assignments: [] }
  const result = await run({ ConfigurationPolicies: [policy] })
  expect(result.catalogHash).toMatch(/^[a-f0-9]{64}$/)
  expect(result.sections[0]?.status).toBe("complete")
  expect(result.sections[0]?.warnings).toEqual([])
  const item = result.sections[0]!.items[0]!
  expect(item.name).toBe("東京 🚀 Köln")
  expect(item.fields).toMatchObject([
    { label: "1 Allow Camera", value: "True" }, { label: "1.1[1] nested", value: "Group" },
    { label: "1.1[1].1 zero", value: "0" }, { label: "1.1[1].2 off", value: "false" }, { label: "1.1[1].3 blank", value: "Unset" },
  ])
  expect(fetch).not.toHaveBeenCalled()
})

it("keeps assignment actions, built-ins and filters independent of directory and inline names", async () => {
  const { sections } = await run({
    AssignmentFilters: [{ id: "f", displayName: "Corporate", rule: canary }],
    Groups: [{ id: "g", displayName: "Directory" }],
    Apps: [{ id: "p", assignments: [
      target("group", { groupId: "g", displayName: canary, deviceAndAppManagementAssignmentFilterType: "include", deviceAndAppManagementAssignmentFilterId: "f" }),
      target("exclusionGroup", { groupId: "x", deviceAndAppManagementAssignmentFilterType: "exclude", deviceAndAppManagementAssignmentFilterId: "y" }),
      target("allLicensedUsers"), target("allDevices"),
    ] }],
  }, new Map([["g", "Assigned"]]))
  expect(sections.find(s => s.folder === "Apps")?.items[0]?.assignments).toEqual([
    "Include group · Assigned (g) · Filter include · Corporate (f)",
    "Exclude group · x (name not captured) · Filter exclude · y (name not captured)",
    "Include All users", "Include All devices",
  ])
  expect(JSON.stringify(sections)).not.toContain(canary)
})

it("resolves CA against its own run and reference data, retaining exclusions, special targets and unknown IDs", async () => {
  const groups = [{ id: "g", displayName: "Original", members: [canary] }]
  const result = await run({
    Groups: groups, NamedLocations: [{ id: "l", displayName: "Campus" }], AuthenticationStrengths: [{ id: "s", displayName: "Strong" }],
    ConditionalAccessPolicies: [{ id: "p", state: "enabledForReportingButNotEnforced", conditions: {
      users: { includeUsers: ["All"], excludeGroups: ["g", "missing"], excludeUsers: ["u"], includeRoles: ["62e90394-69f5-4237-9190-012177145e10"] },
      applications: { includeApplications: ["00000003-0000-0000-c000-000000000000"], excludeApplications: ["a"] },
      locations: { includeLocations: ["AllTrusted"], excludeLocations: ["l"] },
      devices: { deviceFilter: { mode: "exclude", rule: canary } },
    }, grantControls: { authenticationStrength: { id: "s", displayName: canary }, builtInControls: ["mfa"] } }],
  }, new Map([["missing", canary], ["g", canary]]))
  groups[0]!.displayName = "Later"
  const policy = result.sections.find(s => s.folder === "ConditionalAccessPolicies")!.items[0]!
  for (const shown of ["Report-only", "Include users · All", "Exclude groups · Original (g)", "missing (name not captured)", "Exclude users · u (name not captured)", "Exclude applications · a (name not captured)", "Global Administrator", "Microsoft Graph", "reference name v1", "AllTrusted", "Campus (l)", "Strong (s)", "mfa"]) {
    expect(JSON.stringify(policy)).toContain(shown)
  }
  expect(JSON.stringify(result)).not.toContain(canary)
})

it("withholds secret and opaque values even in otherwise permitted containers across all families", async () => {
  const source: Item = { id: "a", displayName: "Bearer " + canary, description: canary, error: canary, password: canary,
    assignments: [], scriptContent: canary, detectionScriptContent: canary, omaSettings: [{ value: canary }], token: canary, fileData: canary,
    payloadJson: canary, settings: [simple("wifiPassword", 929292), simple("other", canary),
      { settingDefinitionId: "safe", simpleSettingValue: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationSecretSettingValue", value: 929292 } },
      { settingDefinitionId: "another", choiceSettingValue: { value: canary } },
      { settingDefinitionId: "test", simpleSettingValue: { value: { raw: canary } } }],
    relationships: [{ commandLine: canary }], apps: [{ name: canary }], platform: canary, members: [canary], serialNumber: canary, privateKey: canary,
  }
  const result = await run(Object.fromEntries(INTUNE_TYPES.map(t => [t.folder, [source]])))
  expect(JSON.stringify(result)).not.toMatch(/NEVER_PRINT_X92|929292/)
  expect(JSON.stringify(result)).toContain("Value withheld")
  expect(JSON.stringify(result)).toContain("using recorded IDs")
})

it("distinguishes legacy unread, missing, malformed, incomplete and confirmed empty assignments", async () => {
  const cases: Item[] = [{ assignments: [], "assignments@odata.context": canary }, {}, { assignments: [null] }, { assignments: [], assignmentsIncomplete: true }]
  for (const input of cases) {
    const section = (await run({ ConfigurationPolicies: [{ id: "p", settings: [], ...input }] })).sections[0]!
    expect(section.status).toBe("partial")
    expect(JSON.stringify(section)).not.toContain("No assignments")
  }
  expect((await run({ Apps: [{ id: "p", assignments: [] }] })).sections[0]?.items[0]?.assignments).toEqual(["No assignments"])
})

it("bounds depth, width and text, omits malformed objects and honours cancellation", async () => {
  let nested: Item = simple("end", canary)
  for (let i = 0; i < 500; i++) nested = { settingDefinitionId: "branch", groupSettingValue: { children: [nested] } }
  const { sections } = await run({ ConfigurationPolicies: [
    { id: "p", name: "😀".repeat(300), settings: [nested, ...Array(2000).fill(simple("a", 1))], assignments: [] },
    { id: { raw: canary } },
  ] })
  expect(sections[0]?.status).toBe("partial")
  expect(sections[0]?.items).toHaveLength(1)
  expect(sections[0]?.items[0]?.fields.length).toBeLessThanOrEqual(512)
  expect([...sections[0]!.items[0]!.name]).toHaveLength(160)
  expect(JSON.stringify(sections)).not.toContain(canary)
  await expect(projectSections({ snapshots: new Map(), groupNames: new Map(), signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" })
})

it("shows app relationships and enrollment group references without profile credentials or app payloads", async () => {
  const result = await run({
    Apps: [
      { id: "a", assignments: [], relationships: [{ "@odata.type": "#microsoft.graph.mobileAppDependency", targetId: "b", targetDisplayName: canary }] },
      { id: "b", displayName: "Helper", assignments: [], installCommandLine: canary },
    ],
    AppleAutomatedEnrollment: [{ id: "token", enrollmentProfiles: [{ adminAccountPassword: canary, enrollmentTimeAzureAdGroupIds: ["g"] }] }],
  }, new Map([["g", "Onboarding"]]))
  expect(JSON.stringify(result)).toContain("Helper (b)")
  expect(JSON.stringify(result)).toContain("Onboarding (g)")
  expect(JSON.stringify(result)).not.toContain(canary)
})

it("marks malformed CA targets partial and never resolves ambiguous names", async () => {
  const result = await run({
    Groups: [{ id: "g", displayName: "One" }, { id: "g", displayName: "Two" }],
    ConditionalAccessPolicies: [{ id: "p", state: "enabled", conditions: {
      users: { includeGroups: ["g"], excludeUsers: [{ value: canary }] }, applications: canary,
    } }],
  })
  const policy = result.sections.find(s => s.folder === "ConditionalAccessPolicies")!
  expect(policy.status).toBe("partial")
  expect(JSON.stringify(policy)).toContain("g (name not captured)")
  expect(JSON.stringify(policy)).not.toContain(canary)
})

const blockPolicy = {
  id: "p", state: "enabled", ...graphUserPolicy,
  grantControls: {
    operator: "OR", builtInControls: ["block"], termsOfUse: [], customAuthenticationFactors: [],
    "authenticationStrength@odata.context": canary, authenticationStrength: null,
  },
  sessionControls: null,
}

it("discloses missing details on legacy strength references without preventing comparisons or schedules", async () => {
  const section = (await run({ ConditionalAccessPolicies: [{
    ...blockPolicy, grantControls: { operator: "OR", authenticationStrength: { id: "legacy" } },
  }] })).sections[0]!
  expect(section.status).toBe("complete")
  expect(section.items[0]?.fields).toContainEqual({ label: "Authentication strength details", value: "Not fully captured", coverage: true })
})

it("keeps an expanded authentication strength complete without treating its Graph metadata as controls", async () => {
  const strength = {
    id: "s", policyType: "builtIn", requirementsSatisfied: "mfa", displayName: "Multifactor authentication",
    allowedCombinations: ["fido2", "password,sms"], "combinationConfigurations@odata.context": canary,
    "combinationConfigurations@odata.count": 1, combinationConfigurations: [{ allowedAAGUIDs: [canary] }],
  }
  const capture = async (extra: Item) => (await run({ ConditionalAccessPolicies: [{
    ...blockPolicy, conditions: { users: { includeUsers: ["AllAgentIdUsers"] }, applications: { includeApplications: ["All"] } },
    grantControls: { operator: "OR", builtInControls: [], "authenticationStrength@odata.context": canary,
      authenticationStrength: { ...strength, ...extra } },
  }] })).sections[0]!
  const section = await capture({})
  expect(section.status).toBe("complete")
  expect(section.warnings).toEqual([])
  expect(section.items[0]?.assignments).toContain("Include users · AllAgentIdUsers")
  expect(section.items[0]?.fields).toEqual(expect.arrayContaining([
    expect.objectContaining({ label: "Allowed combination", value: "FIDO2" }),
    expect.objectContaining({ label: "Combination restrictions (count)", value: "1" }),
  ]))
  const unsupported: Item[] = [{ "combinationConfigurations@odata.nextLink": canary }, { "unsupported@odata.context": canary },
    { allowedCombinations: [canary] }, { futureControl: true }]
  for (const extra of unsupported) {
    const partial = await capture(extra)
    expect(partial.status).toBe("partial")
    expect(JSON.stringify(partial)).not.toContain(canary)
  }
  expect(JSON.stringify(section)).not.toContain(canary)
})

it("accepts v1 user and workload policy shapes without treating empty properties or OData metadata as controls", async () => {
  const section = (await run({ ConditionalAccessPolicies: [
    { ...blockPolicy, displayName: "Standard", description: canary, templateId: canary,
      createdDateTime: canary, modifiedDateTime: canary, deletedDateTime: null,
      "@odata.context": canary, "@odata.type": canary, "@odata.etag": canary, unused: [], empty: {} },
    { ...blockPolicy, id: "w", ...graphWorkloadPolicy, sessionControls: { newer: null, extras: [], empty: {} } },
  ] })).sections[0]!
  expect(section.status).toBe("complete")
  expect(JSON.stringify(section)).toContain("ServicePrincipalsInMyTenant")
  expect(JSON.stringify(section)).not.toContain(canary)
})

it("shows flow restrictions, insider risk, custom factor counts and session details alongside a block", async () => {
  const section = (await run({ ConditionalAccessPolicies: [{
    ...blockPolicy,
    conditions: {
      ...graphUserPolicy.conditions, users: { includeUsers: ["All"] },
      authenticationFlows: { transferMethods: "deviceCodeFlow, authenticationTransfer" }, insiderRiskLevels: "elevated",
    },
    grantControls: { ...blockPolicy.grantControls, customAuthenticationFactors: [canary] },
    sessionControls: {
      disableResilienceDefaults: false, continuousAccessEvaluation: { mode: "strictLocation" },
      signInFrequency: { isEnabled: true, type: "hours", value: 4, authenticationType: "primaryAndSecondaryAuthentication", frequencyInterval: "timeBased" },
      cloudAppSecurity: { isEnabled: true, cloudAppSecurityType: "blockDownloads" },
    },
  }] })).sections[0]!
  expect(section.status).toBe("complete")
  const item = section.items[0]!
  expect(item.assignments).toContain("Include users · All")
  expect(Object.fromEntries(item.fields.map(f => [f.label, f.value]))).toMatchObject({
    "Authentication flows · Transfer methods": "deviceCodeFlow, authenticationTransfer",
    "Insider risk levels": "elevated", "Grant control": "block", "Custom authentication factors (count)": "1",
    "Continuous access evaluation mode": "strictLocation", "Disable resilience defaults": "false",
    "Sign in frequency authentication type": "primaryAndSecondaryAuthentication", "Sign in frequency value": "4",
    "Cloud app security type": "blockDownloads",
  })
  expect(JSON.stringify(section)).not.toContain(canary)
})

it("flags undocumented CA restrictions on the item and section without printing keys or values", async () => {
  const unknown = { [canary + "Password"]: { secret: canary } }
  const changes: Item[] = [
    unknown, { [canary]: false }, { [canary]: 0 },
    { conditions: { ...blockPolicy.conditions, ...unknown } },
    { conditions: { ...blockPolicy.conditions, authenticationFlows: { transferMethods: canary } } },
    { conditions: { ...blockPolicy.conditions, users: { includeUsers: ["All"], [canary]: false } } },
    { grantControls: { ...blockPolicy.grantControls, ...unknown } },
    { sessionControls: { [canary]: 0 } },
    { sessionControls: { continuousAccessEvaluation: { mode: "disabled", ...unknown } } },
    { conditions: { ...blockPolicy.conditions, authenticationFlows: {} } },
    { conditions: { ...blockPolicy.conditions, applications: {} } },
    { conditions: null }, { sessionControls: canary },
  ]
  for (const change of changes) {
    const section = (await run({ ConditionalAccessPolicies: [{ ...blockPolicy, ...change }] })).sections[0]!
    expect(section.status).toBe("partial")
    expect(section.warnings).toHaveLength(1)
    expect(section.items[0]?.fields[0]).toEqual({ label: "Coverage", value: "Policy scope or controls may be incomplete.", coverage: true })
    expect(JSON.stringify(section)).not.toContain(canary)
  }
})

it("distinguishes captured, withheld and absent names while keeping inventory coverage informational", async () => {
  const section = (await run({ DeviceConfigurations: [
    { id: "p", displayName: "Win <Prod> policy", cameraBlocked: true, usbBlocked: false, assignments: [], [canary]: canary, privateKey: canary },
    { id: "q", displayName: "Bearer " + canary, assignments: [] }, { id: "r", assignments: [] },
  ] })).sections[0]!
  expect(section.status).toBe("complete")
  expect(section.warnings).toEqual([])
  expect(section.items.map(i => i.name)).toEqual(["Win <Prod> policy", "Name withheld", "Name not captured"])
  expect(section.items[0]?.fields).toEqual([
    { label: "Camera blocked", value: "true" }, { label: "USB blocked", value: "false" },
    { label: "Top-level properties omitted", value: "2", coverage: true },
  ])
  expect(section.items[1]?.fields).toContainEqual({ label: "Coverage", value: "Inventory only", coverage: true })
  expect(JSON.stringify(section)).not.toMatch(/NEVER_PRINT_X92|privateKey/)
})

it("keeps unsupported target types and unrecognized intent out of comparison keys", async () => {
  const result = await run({ Apps: [{ id: "p", assignments: [{ ...target(canary), intent: canary }] }] })
  expect(result.sections[0]?.status).toBe("partial")
  expect(JSON.stringify(result).toLowerCase()).not.toContain(canary.toLowerCase())
})
