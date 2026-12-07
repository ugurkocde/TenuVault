import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CONFLICT_FOLDERS, assignmentRisk, compareTenantSettings, conflictAssignments, conflictPolicyKey, isTenantConflictScan, nativeConflictSettings, type ConflictScanInput, type TenantConflictScan } from "../src/shared/oib/tenant-conflicts"
import { INTUNE_TYPES, type Item, type Json } from "../src/shared/intune/registry"
import type { OibComparison, OibRun } from "../src/shared/oib/types"
import { scanTenantConflicts } from "../src/main/oib/tenant-conflicts"
import { handleOib, setOibStore } from "../src/main/oib/service"
import { TenantRecords } from "../src/main/features/records"
import { DOMAINS } from "../src/main/features/domains"
import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import { memoryStore } from "./helpers"
import { catalogNames } from "../src/main/settings-catalog/catalog"

vi.mock("../src/main/settings-catalog/catalog", () => ({
  catalogNames: vi.fn(async () => null),
  // Reports the configured IDs it was given, so tests can see what the saved scan passed on.
  searchSettingsCatalog: vi.fn(async (_query: string, _category: string, _page: number, filter?: { ids?: ReadonlySet<string> }) =>
    ({ available: true, entries: [], total: filter?.ids?.size ?? 0, page: 0, ids: [...filter?.ids ?? []] })),
}))

const tenantId = "11111111-1111-1111-1111-111111111111"
const appId = "22222222-2222-2222-2222-222222222222"
const marker = "OIBID:92CE33B8-FF64-4604-A18D-35555F26C4BE"
const folder = "ConfigurationPolicies"
const path = "deviceManagement/configurationPolicies"
const baseUrl = "https://graph.microsoft.com/beta/"
const simple = (id: string, value: Json, type = "Integer"): Item => ({ settingInstance: {
  "@odata.type": "#microsoft.graph.deviceManagementConfigurationSimpleSettingInstance", settingDefinitionId: id,
  simpleSettingValue: { "@odata.type": `#microsoft.graph.deviceManagementConfiguration${type}SettingValue`, value },
} })
const choice = (id: string, value: string, children: Item[] = []): Item => ({ settingInstance: {
  settingDefinitionId: id, choiceSettingValue: { value, children },
} })
const profile = (id: string, value = 1, description = ""): Item => ({ id, name: id, description, platforms: "windows10", settings: [simple("setting", value)] })
const assigned = (group = "group", extra: Item = {}): Item => ({ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: group, ...extra } })
const all = (kind: "Users" | "LicensedUsers" | "Devices"): Item => ({ target: { "@odata.type": `#microsoft.graph.all${kind}AssignmentTarget` } })
const input = (id: string, origin: "oib" | "other", snapshot: Item, type = folder): ConflictScanInput => ({
  policy: { key: conflictPolicyKey(type, id), id, name: id, folder: type, origin, identity: "test", assignments: conflictAssignments([]) },
  native: nativeConflictSettings(type, snapshot),
})

describe("native tenant setting comparisons", () => {
  it("separates differing live values from duplicates and retains friendly names and option labels", () => {
    const items = [
      input("stock", "oib", { ...profile("stock"), settings: [choice("setting", "setting_2")] }),
      input("custom", "other", { ...profile("custom"), settings: [choice("setting", "setting_4")] }),
      input("duplicate", "other", { ...profile("duplicate"), settings: [choice("setting", "setting_2")] }),
    ]
    const result = compareTenantSettings(items, { settings: { setting: "Cloud Block Level" }, options: { setting_2: "High", setting_4: "High Plus" }, categories: { setting: "Defender" } })
    expect(result.findings).toMatchObject([
      { kind: "conflict", label: "Cloud Block Level", category: "Defender", oibValue: "High", otherValue: "High Plus" },
      { kind: "duplicate", oibValue: "High", otherValue: "High" },
    ])
    expect(compareTenantSettings(items, undefined, 1)).toMatchObject({ findings: [expect.anything()], omittedFindings: 1 })
  })

  it("matches BitLocker across Settings Catalog and modern Endpoint Security", () => {
    const id = "device_vendor_msft_bitlocker_requiredeviceencryption"
    const stock = { ...profile("stock"), settings: [choice(id, `${id}_1`)] }
    const endpoint = { ...profile("endpoint"), templateReference: { templateId: "disk-encryption" }, settings: [choice(id, `${id}_0`)] }
    const intents = { ...endpoint, settings: [{ definitionId: id, valueJson: "false" }] }
    const result = compareTenantSettings([
      input("stock", "oib", stock),
      input("endpoint", "other", endpoint),
      input("duplicate", "other", { ...endpoint, settings: stock.settings }),
      input("intent", "other", intents, "EndpointSecurityIntents"),
    ])
    expect(result.findings).toMatchObject([
      { settingId: id, kind: "conflict", otherKey: "ConfigurationPolicies:endpoint" },
      { settingId: id, kind: "duplicate", otherKey: "ConfigurationPolicies:duplicate" },
    ])
    expect(CONFLICT_FOLDERS).not.toContain("EndpointSecurityIntents")
  })

  it("requires compatible formats and platforms, and never matches unrelated legacy profile subtypes", () => {
    expect(compareTenantSettings([
      input("oib", "oib", profile("oib")),
      input("mac", "other", { ...profile("mac"), platforms: "macOS" }),
      input("legacy", "other", { "@odata.type": "#microsoft.graph.windows10GeneralConfiguration", setting: 2 }, "DeviceConfigurations"),
    ]).findings).toEqual([])
    expect(compareTenantSettings([
      input("oib", "oib", { "@odata.type": "windows10GeneralConfiguration", enabled: true }, "DeviceConfigurations"),
      input("other", "other", { "@odata.type": "iosGeneralConfiguration", enabled: false }, "DeviceConfigurations"),
    ]).findings).toEqual([])
  })

  it("retains at most 10,000 pairs but compares full values before shortening their display", () => {
    const stock = input("stock", "oib", { ...profile("stock"), settings: [simple("text", `${"x".repeat(500)}a`, "String")] })
    const other = input("other", "other", { ...profile("other"), settings: [simple("text", `${"x".repeat(500)}b`, "String")] })
    const result = compareTenantSettings([stock, ...Array.from({ length: 10_001 }, (_, index) => ({ ...other, policy: { ...other.policy, key: `other-${index}` } }))])
    expect(result.findings).toHaveLength(10_000)
    expect(result.omittedFindings).toBe(1)
    expect(result.findings[0]).toMatchObject({ kind: "conflict", oibValue: `${"x".repeat(500)}...`, otherValue: `${"x".repeat(500)}...` })
  })

  it("compares unique child settings only when their parent choice context matches", () => {
    const nested = (parent: string, value: number) => ({ ...profile("nested"), settings: [choice("parent", parent, [simple("child", value).settingInstance as Item])] })
    expect(compareTenantSettings([input("oib", "oib", nested("parent_1", 1)), input("other", "other", nested("parent_1", 2))]).findings.map(finding => [finding.settingId, finding.kind])).toEqual([["parent", "duplicate"], ["child", "conflict"]])
    expect(compareTenantSettings([input("oib", "oib", nested("parent_1", 1)), input("other", "other", nested("parent_2", 2))]).findings.map(finding => finding.settingId)).toEqual(["parent"])
  })

  it("omits repeated definitions, grouped collections, masked values, references and secret setting values", () => {
    const extracted = nativeConflictSettings(folder, { ...profile("test"), settings: [
      simple("repeat", 1), simple("repeat", 2),
      simple("secret", "do-not-retain", "Secret"), simple("masked", "****", "String"),
      { settingInstance: { settingDefinitionId: "collection", groupSettingCollectionValue: [{ children: [simple("grouped", 2).settingInstance!] }] } },
      { settingInstance: { settingDefinitionId: "reference", "@odata.type": "#microsoft.graph.deviceManagementConfigurationReferenceSettingInstance", simpleSettingValue: { value: "reference" } } },
      simple("safe", false),
    ] })
    expect([...extracted.settings.keys()]).toEqual(["safe"])
    expect(extracted.skipped).toBe(6)
    expect(nativeConflictSettings(folder, { settings: [simple("missing-platform", 1)] }).skipped).toBe(1)
  })

  it("compares only scalar native flat properties and OMA-URIs, excluding defaults and protected payloads", () => {
    const snapshot: Item = {
      "@odata.type": "#microsoft.graph.windows10CustomConfiguration", id: "policy", displayName: "Policy",
      lastModifiedDateTime: "now", passwordRequired: true, password: "do-not-retain", defaultAction: "notConfigured",
      customConfigurationXml: "do-not-retain", nested: { value: 1 },
      omaSettings: [
        { omaUri: "./Device/Test", displayName: "Test URI", value: 2 },
        { omaUri: "./Device/Secret", value: "do-not-retain", isEncrypted: true },
      ],
    }
    const result = nativeConflictSettings("DeviceConfigurations", snapshot)
    expect([...result.settings.keys()]).toEqual(["oma:./Device/Test", "passwordRequired"])
    expect(result.skipped).toBe(4)
    expect(JSON.stringify([...result.settings.values()])).not.toContain("do-not-retain")
  })

  it("compares ADMX definition identities without treating lists or missing state as configured", () => {
    const definition = { definition: { id: "guid", displayName: "Admin setting" }, enabled: true, presentationValues: [{ presentation: { id: "value" }, value: 5 }] }
    expect([...nativeConflictSettings("GroupPolicyConfigurations", { definitionValues: [definition] }).settings.keys()]).toEqual(["guid"])
    expect(nativeConflictSettings("GroupPolicyConfigurations", { definitionValues: [
      { ...definition, enabled: null }, { ...definition, presentationValues: [{ values: ["one", "two"] }] },
    ] }).settings.size).toBe(0)

  })
})

describe("assignment categories", () => {
  it.each<{ provenance: Item; inherited: boolean }>([
    { provenance: { source: "direct", sourceId: "stock" }, inherited: false },
    { provenance: { sourceId: "stock" }, inherited: false },
    { provenance: { source: "policySets", sourceId: "set" }, inherited: true },
    { provenance: { source: "POLICYSETS" }, inherited: true },
  ])("classifies group assignment inheritance from the source: %j", ({ inherited, provenance }) => {
    expect(conflictAssignments([{ ...provenance, ...assigned() }])).toEqual({
      state: "assigned",
      targets: [{ kind: "group", id: "group", inherited }],
    })
  })

  it("recognises case-insensitive shared groups, All users variants and inherited assignments", () => {
    const result = assignmentRisk(conflictAssignments([{ ...assigned("GROUP"), source: "policySets", sourceId: "set" }]), conflictAssignments([assigned("group")]))
    expect(result).toMatchObject({ risk: "overlapping", evidence: ["Shared group: group", "Includes assignments reported as inherited from a policy set."] })
    expect(assignmentRisk(conflictAssignments([all("Users")]), conflictAssignments([all("LicensedUsers")])).risk).toBe("overlapping")
    expect(assignmentRisk(conflictAssignments([all("Devices")]), conflictAssignments([all("Devices")])).risk).toBe("overlapping")
  })

  it("keeps filter and exclusion uncertainty visible, and does not invent overlap between distinct groups", () => {
    const filtered = conflictAssignments([assigned("group", { deviceAndAppManagementAssignmentFilterId: "filter", deviceAndAppManagementAssignmentFilterType: "include" })])
    expect(assignmentRisk(filtered, conflictAssignments([assigned()]))).toMatchObject({ risk: "overlapping", evidence: expect.arrayContaining([expect.stringContaining("Filters or exclusions")]) })
    const excluded = conflictAssignments([assigned(), { target: { "@odata.type": "#microsoft.graph.exclusionGroupAssignmentTarget", groupId: "group" } }])
    expect(assignmentRisk(excluded, conflictAssignments([assigned()])).risk).toBe("unconfirmed")
    expect(assignmentRisk(conflictAssignments([assigned("one")]), conflictAssignments([assigned("two")])).risk).toBe("unconfirmed")
    expect(assignmentRisk(conflictAssignments([all("Devices")]), conflictAssignments([all("Users")])).risk).toBe("unconfirmed")
  })

  it("distinguishes unassigned from unreadable or unsupported assignments", () => {
    expect(assignmentRisk(conflictAssignments([]), conflictAssignments([assigned()])).risk).toBe("inactive")
    expect(assignmentRisk(conflictAssignments(undefined, "Denied"), conflictAssignments([])).risk).toBe("unknown")
    expect(assignmentRisk(conflictAssignments([{ target: { "@odata.type": "futureTarget" } }]), conflictAssignments([assigned()])).risk).toBe("unknown")
  })
})

let store: ReturnType<typeof memoryStore>
let records: TenantRecords
let snapshots: Record<string, Item[]>
let assignmentLists: Record<string, Item[]>
let responses: Map<string, { status: number; body: Item }>
let graph: GraphCall
let paths: string[]
beforeEach(() => {
  store = memoryStore()
  records = new TenantRecords(memoryStore())
  setOibStore(store, records)
  snapshots = { [folder]: [profile("stock", 7, marker), profile("external", 2)] }
  assignmentLists = { stock: [assigned()], external: [assigned()] }
  responses = new Map()
  paths = []
  graph = async (method, request) => {
    expect(method).toBe("GET")
    paths.push(request)
    const override = responses.get(request)
    if (override) return structuredClone(override)
    for (const type of INTUNE_TYPES.filter(type => (CONFLICT_FOLDERS as readonly string[]).includes(type.folder))) {
      const policies = snapshots[type.folder] ?? []
      if (request === `${type.path}?$select=id,${type.nameKey}`) return { status: 200, body: { value: policies.map(policy => ({ id: policy.id!, [type.nameKey]: policy[type.nameKey]! })) } }
      for (const policy of policies) {
        if (request === `${type.path}/${policy.id}/assignments`) return { status: 200, body: { value: assignmentLists[String(policy.id)] ?? [] } }
        if (request === `${type.path}/${policy.id}?$select=id,${type.nameKey}` || request === `${type.path}/${policy.id}?$select=id,${type.nameKey}&$expand=assignments`) return { status: 200, body: { id: policy.id!, [type.nameKey]: policy[type.nameKey]!, assignments: assignmentLists[String(policy.id)] ?? [] } }
        if (request === `${type.path}/${policy.id}${type.folder === folder ? "?$expand=settings" : ""}`) return { status: 200, body: structuredClone(policy) }
      }
    }
    throw new Error(`Unexpected Graph read: ${request}`)
  }
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("oauth2")) return Response.json({ access_token: "test" })
    if (!url.startsWith(baseUrl)) throw new Error(`Unexpected fetch: ${url}`)
    expect(init?.method ?? "GET").toBe("GET")
    const result = await graph("GET", url.slice(baseUrl.length))
    return Response.json(result.body, { status: result.status })
  }))
})
afterEach(() => { setOibStore(null); vi.unstubAllGlobals() })

const scan = () => scanTenantConflicts(graph, tenantId, records, [], [])
const run = (at: string): OibRun => ({
  runId: "run", tenantId, createdAt: at, kind: "deploy", platform: "windows", reference: "Stock",
  created: [{ folder, id: "external", name: "external" }], updated: [], failed: [],
})
function customWrite(status = "verified", at = "2026-12-02T10:00:00Z") {
  records.create(DOMAINS.changeSets, tenantId, {
    origin: { workflow: "custom-baseline" }, operations: [{ key: "op", action: "update", folder, targetId: "external" }],
    results: { op: { status, objectId: "external", at } },
  }, { actor: null, reason: "Fixture" })
}

describe("live tenant conflict scan and cache", () => {
  it("reads deployed values and assignment evidence, persists a tenant-isolated result and keeps cache reads offline", async () => {
    assignmentLists.stock = [{ ...assigned(), source: "direct", sourceId: "stock" }]
    assignmentLists.external = [{ ...assigned(), source: "direct", sourceId: "external" }]
    const { saved, ...result } = await handleOib({ action: "oib-conflict-scan", tenantId, appId }) as TenantConflictScan & { saved: boolean }
    expect(saved).toBe(true)
    expect(result.findings).toMatchObject([{ oibValue: "7", otherValue: "2", risk: "overlapping", kind: "conflict", evidence: ["Shared group: group"] }])
    expect(result.coverage.find(entry => entry.folder === folder)).toMatchObject({ listed: 2, read: 2, settings: 2, status: "read" })
    expect(result.coverage.find(entry => entry.folder === "AppConfigurationPolicies")?.status).toBe("unsupported")
    expect(isTenantConflictScan(result)).toBe(true)
    const fetch = vi.mocked(globalThis.fetch)
    fetch.mockClear()
    expect(await handleOib({ action: "oib-conflict-scan-saved", tenantId })).toEqual({ scan: result })
    expect(await handleOib({ action: "oib-conflict-scan-saved", tenantId: appId })).toEqual({ scan: null })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("looks up settings that have no OIB overlap from the encrypted tenant scan cache", async () => {
    const external = snapshots[folder]![1]!
    external.settings = [
      simple("only-external", true),
      { settingInstance: {
        settingDefinitionId: "hidden", simpleSettingValue: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationSecretSettingValue", value: "fixture secret" },
      } },
    ]
    const usage = (id: string, selectedTenant = tenantId) => handleOib({ action: "settings-explorer-usage", tenantId: selectedTenant, id })
    expect(await usage("only-external")).toEqual({ policies: [], scannedAt: null, partial: false })
    expect(await handleOib({ action: "settings-explorer-search", configured: true, tenantId })).toMatchObject({ scanned: false, total: 0 })
    const result = await handleOib({ action: "oib-conflict-scan", tenantId, appId }) as TenantConflictScan
    expect(result.findings).toEqual([])
    expect(result).not.toHaveProperty("settings")
    const fetch = vi.mocked(globalThis.fetch)
    fetch.mockClear()
    const raw = store.get(`oib:tenant-conflicts:${tenantId}`)
    const parse = vi.spyOn(JSON, "parse")
    try {
      const cached = await usage("only-external")
      expect(await handleOib({ action: "settings-explorer-search", configured: true, tenantId })).toMatchObject({ scanned: true, ids: expect.arrayContaining(["only-external", "hidden"]) })
      expect(cached).toMatchObject({ policies: [{ name: "external", assignment: "assigned", values: ["Enabled"], id: external.id, folder, oib: false }] })
      expect(await usage("hidden")).toMatchObject({ policies: [{ values: ["Value hidden"] }] })
      expect(await usage("only-external")).toEqual(cached)
      expect(parse.mock.calls.filter(([value]) => value === raw)).toHaveLength(1)
      expect(raw).not.toContain("fixture secret")
      expect(await usage("only-external", appId)).toEqual({ policies: [], scannedAt: null, partial: false })
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
    external.settings[0] = simple("only-external", false)
    await handleOib({ action: "oib-conflict-scan", tenantId, appId })
    expect(await usage("only-external")).toMatchObject({ policies: [{ values: ["Disabled"] }] })
  })

  it("uses verified custom deployments ahead of markers and older stock records, but not unexecuted proposals", async () => {
    snapshots[folder]![1]!.description = marker
    customWrite("pending")
    expect((await scan()).findings).toEqual([])
    customWrite()
    const custom = await scanTenantConflicts(graph, tenantId, records, [], [run("2026-12-01T10:00:00Z")])
    expect(custom.policies.find(policy => policy.id === "external")).toMatchObject({ origin: "other", identity: expect.stringContaining("Custom-baseline") })
    expect(custom.findings).toHaveLength(1)
    const stock = await scanTenantConflicts(graph, tenantId, records, [], [run("2026-12-03T10:00:00Z")])
    expect(stock.policies.find(policy => policy.id === "external")?.origin).toBe("oib")
    expect(stock.findings).toEqual([])
  })

  it("recognises recorded stock identities without markers and never lets a newer comparison undo custom provenance", async () => {
    snapshots[folder]![0]!.description = ""
    const comparison: OibComparison = {
      tenantId, platform: "windows", reference: "Stock", commit: "a".repeat(40), comparedAt: "2026-12-04T10:00:00Z", tenantPolicyCount: 2,
      matches: ["stock", "external"].map(id => ({ source: `${id}.json`, status: "current", method: "name", tenant: { id, name: id, folder }, legacy: [] })),
      deprecated: [],
    }
    customWrite()
    const result = await scanTenantConflicts(graph, tenantId, records, [comparison], [])
    expect(result.policies.find(policy => policy.id === "stock")).toMatchObject({ origin: "oib", identity: expect.stringContaining("saved comparison") })
    expect(result.policies.find(policy => policy.id === "external")?.origin).toBe("other")
    expect(result.findings).toHaveLength(1)
  })

  it("follows policy, expanded-setting and assignment pages before comparing", async () => {
    responses.set(`${path}?$select=id,name`, { status: 200, body: { value: [{ id: "stock", name: "stock" }], "@odata.nextLink": `${baseUrl}${path}?page=2` } })
    responses.set(`${path}?page=2`, { status: 200, body: { value: [{ id: "external", name: "external" }] } })
    responses.set(`${path}/stock?$expand=settings`, { status: 200, body: { ...profile("stock", 7, marker), settings: [], "settings@odata.nextLink": `${baseUrl}${path}/stock/settings?page=2` } })
    responses.set(`${path}/stock/settings?page=2`, { status: 200, body: { value: [simple("setting", 7)] } })
    responses.set(`${path}/external/assignments`, { status: 200, body: { value: [], "@odata.nextLink": `${baseUrl}${path}/external/assignments?page=2` } })
    responses.set(`${path}/external/assignments?page=2`, { status: 200, body: { value: [assigned()] } })
    expect((await scan()).findings).toMatchObject([{ oibValue: "7", risk: "overlapping" }])
    expect(paths).toContain(`${path}?page=2`)
  })

  it("excludes explicitly unconfigured catalog options without guessing that every zero option is unconfigured", async () => {
    snapshots[folder]![0]!.settings = [choice("setting", "setting_0", [simple("ignored-child", 1).settingInstance as Item]), choice("another", "another_0")]
    snapshots[folder]![1]!.settings = [choice("setting", "setting_0", [simple("ignored-child", 2).settingInstance as Item]), choice("another", "another_1")]
    vi.mocked(catalogNames).mockResolvedValueOnce({ names: { settings: {}, options: { setting_0: "Not configured", another_0: "Disabled" } }, missing: [], generatedAt: "2026-12-04T10:00:00Z" })
    const result = await scan()
    expect(result.findings.map(finding => finding.settingId)).toEqual(["another"])
    expect(result.coverage.find(entry => entry.folder === folder)?.notes).toContainEqual(expect.stringContaining("explicitly marked Not configured"))
  })

  it("reports malformed expanded paging and repeated or over-limit policy identities instead of treating them as complete", async () => {
    responses.set(`${path}/stock?$expand=settings`, { status: 200, body: { ...profile("stock", 7, marker), "settings@odata.nextLink": 7 } })
    const malformed = await scan()
    expect(malformed.findings).toEqual([])
    expect(malformed.coverage.find(entry => entry.folder === folder)).toMatchObject({ status: "partial", notes: [expect.stringContaining("unsupported continuation link")] })
    responses.set(`${path}?$select=id,name`, { status: 200, body: { value: [{ id: "stock", name: "stock" }, { id: "stock", name: "stock" }] } })
    expect((await scan()).coverage.find(entry => entry.folder === folder)?.notes).toContainEqual(expect.stringContaining("repeated policy identity"))
    responses.set(`${path}?$select=id,name`, { status: 200, body: { value: Array.from({ length: 5001 }, (_, index) => ({ id: `policy-${index}`, name: `Policy ${index}` })) } })
    expect((await scan()).coverage.find(entry => entry.folder === folder)?.notes).toContainEqual(expect.stringContaining("scan limit of 5000 policies"))
  })

  it("retains comparisons with unknown assignments and reports malformed lists and missing settings as incomplete", async () => {
    responses.set(`${path}/external/assignments`, { status: 403, body: { error: { message: "Denied" } } })
    responses.set("deviceManagement/deviceConfigurations?$select=id,displayName", { status: 200, body: {} })
    const result = await scan()
    expect(result.findings).toMatchObject([{ risk: "unknown" }])
    expect(result.coverage.find(entry => entry.folder === folder)).toMatchObject({ status: "partial", notes: [expect.stringContaining("403")] })
    expect(result.coverage.find(entry => entry.folder === "DeviceConfigurations")).toMatchObject({ status: "unreadable", notes: ["Graph did not return a policy collection."] })
    responses.set(`${path}/external?$expand=settings`, { status: 200, body: { id: "external", name: "external", platforms: "windows10" } })
    const missing = await scan()
    expect(missing.findings).toEqual([])
    expect(missing.coverage.find(entry => entry.folder === folder)?.notes).toContainEqual(expect.stringContaining("not comparable"))
  })

  it("refuses foreign or looping policy pages and does not fetch plaintext secrets", async () => {
    responses.set(`${path}?$select=id,name`, { status: 200, body: { value: [], "@odata.nextLink": "https://example.invalid/policies" } })
    snapshots.DeviceConfigurations = [{ id: "custom", displayName: "Custom", "@odata.type": "#microsoft.graph.windows10CustomConfiguration", omaSettings: [{ omaUri: "secret", isEncrypted: true, secretReferenceValueId: "reference", value: "****" }] }]
    const result = await scan()
    expect(result.coverage.find(entry => entry.folder === folder)?.status).toBe("unreadable")
    expect(paths.some(request => request.includes("getOmaSettingPlainTextValue") || request.includes("example.invalid"))).toBe(false)
    expect(JSON.stringify(result)).not.toContain("****")
    responses.set(`${path}?$select=id,name`, { status: 200, body: { value: [], "@odata.nextLink": `${baseUrl}${path}?$select=id,name` } })
    expect((await scan()).coverage.find(entry => entry.folder === folder)?.notes).toContainEqual(expect.stringContaining("did not finish"))
  })

  it("refreshes the token and retries a scan read after a 401", async () => {
    const fetch = vi.mocked(globalThis.fetch)
    const original = fetch.getMockImplementation()!
    fetch.mockImplementation(async (url, init) => {
      if (String(url).includes("oauth2") && String(init?.body).includes("force_refresh=true")) return Response.json({ access_token: "renewed" })
      if (url === `${baseUrl}${path}?$select=id,name` && new Headers(init?.headers).get("Authorization") !== "Bearer renewed") {
        return Response.json({ error: "Expired" }, { status: 401 })
      }
      return original(url, init)
    })
    expect(await handleOib({ action: "oib-conflict-scan", tenantId, appId })).toMatchObject({
      saved: true, coverage: expect.arrayContaining([expect.objectContaining({ folder, status: "read", read: 2 })]),
    })
  })

  it.each(["unreadable", "fewer policies"])("keeps the saved scan when a type is %s", async regression => {
    snapshots[folder]!.push(profile("third", 3))
    const request = { action: "oib-conflict-scan", tenantId, appId }
    const savedRequest = { action: "oib-conflict-scan-saved", tenantId }
    await handleOib(request)
    const previous = await handleOib(savedRequest)
    if (regression === "unreadable") responses.set(`${path}?$select=id,name`, { status: 403, body: {} })
    else snapshots[folder] = snapshots[folder]!.slice(0, 1)
    expect(await handleOib(request)).toMatchObject({
      saved: false, warning: "This scan could not read everything, so the previous complete scan was kept.",
      coverage: expect.arrayContaining([expect.objectContaining({ folder, read: regression === "unreadable" ? 0 : 1 })]),
    })
    expect(await handleOib(savedRequest)).toEqual(previous)
  })

  it("keeps the previous saved scan after fatal failure and reports corrupt cache without overwriting it", async () => {
    await handleOib({ action: "oib-conflict-scan", tenantId, appId })
    const previous = (await handleOib({ action: "oib-conflict-scan-saved", tenantId }) as { scan: TenantConflictScan }).scan
    for (const type of INTUNE_TYPES.filter(type => (CONFLICT_FOLDERS as readonly string[]).includes(type.folder))) responses.set(`${type.path}?$select=id,${type.nameKey}`, { status: 403, body: {} })
    await expect(handleOib({ action: "oib-conflict-scan", tenantId, appId })).rejects.toThrow("previous conflict scan was kept")
    expect(await handleOib({ action: "oib-conflict-scan-saved", tenantId })).toEqual({ scan: previous })
    const key = `oib:tenant-conflicts:${tenantId}`
    for (const raw of ["invalid", JSON.stringify({ ...previous, limitations: null }), JSON.stringify({ ...previous, findings: [{}] })]) {
      store.set(key, raw)
      await expect(handleOib({ action: "oib-conflict-scan-saved", tenantId })).rejects.toThrow("saved conflict scan could not be read")
      expect(store.get(key)).toBe(raw)
    }
  })

  it("joins simultaneous scans for the same tenant and starts a fresh scan after completion", async () => {
    const request = { action: "oib-conflict-scan", tenantId, appId }
    const fetch = vi.mocked(globalThis.fetch)
    const original = fetch.getMockImplementation()!
    let release!: (response: Response) => void
    const token = new Promise<Response>(resolve => { release = resolve })
    fetch.mockImplementation((...args) => String(args[0]).includes("oauth2") ? token : original(...args))
    const first = handleOib(request)
    const second = handleOib(request)
    await expect(handleOib({ ...request, appId: "invalid" })).rejects.toMatchObject({
      status: 400, message: "Select a signed-in tenant first.",
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    release(Response.json({ access_token: "test" }))
    const [one, two] = await Promise.all([first, second])
    expect(one).toMatchObject({ saved: true })
    expect(two).toEqual(one)

    fetch.mockClear().mockImplementation(original)
    await expect(handleOib(request)).resolves.toMatchObject({ saved: true })
    expect(fetch.mock.calls.filter(([url]) => String(url).includes("oauth2"))).toHaveLength(1)
  })

  it("releases the running scan after failure", async () => {
    let release!: (response: Response) => void
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { release = resolve })))
    const first = handleOib({ action: "oib-conflict-scan", tenantId, appId })
    const second = handleOib({ action: "oib-conflict-scan", tenantId, appId })
    release(Response.json({ error: "Denied" }, { status: 403 }))
    const failures = await Promise.allSettled([first, second])
    expect(failures[0]?.status).toBe("rejected")
    expect(failures[1]).toEqual(failures[0])
    const fetch = vi.mocked(globalThis.fetch)
    fetch.mockResolvedValue(Response.json({ error: "Denied" }, { status: 403 }))
    await expect(handleOib({ action: "oib-conflict-scan", tenantId, appId })).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
