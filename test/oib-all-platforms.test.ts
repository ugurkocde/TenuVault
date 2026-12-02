import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { handleOib, setOibStore } from "../src/main/oib/service"
import { packFolder, packItems, resetOibSource } from "../src/main/oib/source"
import { planGuard } from "../src/main/api/plan-gates"
import type { Item } from "../src/shared/intune/registry"
import type { OibCatalog, OibComparison, OibRun } from "../src/shared/oib/types"
import { memoryStore } from "./helpers"

const TENANT = "11111111-1111-1111-1111-111111111111"
const SECOND = "33333333-3333-3333-3333-333333333333"
const APP = "22222222-2222-2222-2222-222222222222"
const COMMIT = "b".repeat(40)
const GROUP = "44444444-4444-4444-4444-444444444444"
const POLICY = "66666666-6666-6666-6666-666666666666"

const macPolicy = {
  "@odata.type": "#microsoft.graph.deviceManagementConfigurationPolicy", name: "MacOS - OIB - FileVault", platforms: "macOS", technologies: "mdm,appleRemoteManagement", roleScopeTagIds: ["7"],
  settings: [{ settingInstance: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationSimpleSettingInstance", settingDefinitionId: "com.apple.mcx.filevault2_enable" } }],
}
const iosProtection = { "@odata.type": "#microsoft.graph.iosManagedAppProtection", displayName: "BYOD - OIB - iOS App Protection", roleScopeTagIds: ["3"] }
const androidProtection = { "@odata.type": "#microsoft.graph.androidManagedAppProtection", displayName: "BYOD - OIB - Android App Protection" }

/** GitHub with a macOS pack and files that are not deployed, the token endpoint, backups and Graph. */
function macFetch(graph: string[], backups: string[], deniedTenant?: string) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/commits/main")) return Response.json({ sha: COMMIT })
    if (url.includes("/git/trees/")) return Response.json({ truncated: false, tree: [
      { type: "blob", path: "MACOS/README.md" },
      { type: "blob", path: "MACOS/IntuneManagement/SettingsCatalog/MacOS - OIB - FileVault.json" },
      { type: "blob", path: "MACOS/Scripts/Set-Defaults.sh" },
      { type: "blob", path: "MACOS/IntuneManagement/CustomAttributes/Attribute.json" },
    ] })
    if (url.startsWith("https://raw.githubusercontent.com/")) return new Response(JSON.stringify(macPolicy))
    if (url.includes("oauth2")) {
      // The fetch bridge answers the token request with 403 when the license does not cover the tenant.
      return deniedTenant && url.includes(deniedTenant)
        ? Response.json({ error: "unauthorized_client", error_description: "Community covers one tenant" }, { status: 403 })
        : Response.json({ access_token: "test" })
    }
    if (url.endsWith("/api/backup/start")) { backups.push(url); return Response.json({ jobId: "job-1" }) }
    if (url.endsWith("/api/backup/status")) return Response.json({ isComplete: true, isSuccessful: true, backupFolder: "backup-2026-09-30" })
    if (url.endsWith("/api/list-backup-contents")) return Response.json({ content: { groups: [], metadata: { Status: "Success", Failures: 0, Scope: { Excluded: [] }, SkippedTypes: [], FailedTypes: [] } } })
    if ((init?.method ?? "GET") === "GET" && url.includes("$select=")) return Response.json({ value: [] })
    graph.push(`${init?.method} ${url}${init?.body ? ` ${String(init.body)}` : ""}`)
    return url.endsWith("/deviceManagement/configurationPolicies") ? Response.json({ id: "66666666-6666-6666-6666-666666666666", name: macPolicy.name }) : new Response(null, { status: 204 })
  })
}

let store: ReturnType<typeof memoryStore>
beforeEach(() => { store = memoryStore(); setOibStore(store); resetOibSource() })
afterEach(() => { vi.unstubAllGlobals(); setOibStore(null) })

describe("OIB assignment requests", () => {
  const cases: Array<[string, OibCatalog["platform"], string, string, string, Item, string?]> = [
    ["Settings Catalog", "macos", "MACOS/IntuneManagement/SettingsCatalog", "ConfigurationPolicies", "deviceManagement/configurationPolicies", macPolicy],
    ["endpoint security", "windows", "WINDOWS/IntuneManagement/SettingsCatalog", "ConfigurationPolicies", "deviceManagement/configurationPolicies", { ...macPolicy, platforms: "windows10", technologies: "mdm", templateReference: { templateId: "endpoint-security_1" } }],
    ["device configuration", "windows", "WINDOWS/IntuneManagement/DeviceConfiguration", "DeviceConfigurations", "deviceManagement/deviceConfigurations", { "@odata.type": "#microsoft.graph.windows10GeneralConfiguration" }],
    ["compliance", "windows", "WINDOWS/IntuneManagement/CompliancePolicies", "CompliancePolicies", "deviceManagement/deviceCompliancePolicies", { "@odata.type": "#microsoft.graph.windows10CompliancePolicy", scheduledActionsForRule: [{ scheduledActionConfigurations: [{ actionType: "block", gracePeriodHours: 0 }] }] }],
    ["administrative templates", "windows", "WINDOWS/IntuneManagement/AdministrativeTemplates", "GroupPolicyConfigurations", "deviceManagement/groupPolicyConfigurations", { definitionValues: [{ definition: { id: GROUP }, enabled: true }] }, "updateDefinitionValues"],
    ["update ring", "windows", "WINDOWS/IntuneManagement/UpdatePolicies", "DeviceConfigurations", "deviceManagement/deviceConfigurations", { "@odata.type": "#microsoft.graph.windowsUpdateForBusinessConfiguration" }],
    ["driver update profile", "windows", "WINDOWS/IntuneManagement/DriverUpdateProfiles", "DriverUpdateProfiles", "deviceManagement/windowsDriverUpdateProfiles", { "@odata.type": "#microsoft.graph.windowsDriverUpdateProfile" }],
    ["iOS app protection", "byod", "BYOD/IntuneManagement/AppProtection", "AppProtectionIOS", "deviceAppManagement/iosManagedAppProtections", { ...iosProtection, apps: [{ mobileAppIdentifier: { bundleId: "example.app" } }] }, "targetApps"],
    ["Android app protection", "byod", "BYOD/IntuneManagement/AppProtection", "AppProtectionAndroid", "deviceAppManagement/androidManagedAppProtections", androidProtection],
  ]

  it.each(cases)("creates and then assigns %s policies", async (label, platform, directory, folder, collection, snapshot, contentAction) => {
    const name = `OIB test ${label}`
    const source = `${directory}/${name}.json`
    const manifest = `${directory.split("/")[0]}/PolicyManifest.json`
    const user = platform === "byod"
    const writes: Array<{ path: string; body: Item }> = []
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = decodeURIComponent(String(input))
      if (url.endsWith("/commits/main")) return Response.json({ sha: COMMIT })
      if (url.includes("/git/trees/")) return Response.json({ truncated: false, tree: [source, manifest].map(path => ({ type: "blob", path })) })
      if (url.endsWith(manifest)) return Response.json({ policies: [{ oibId: POLICY, name, scope: user ? "User" : "Device" }] })
      if (url.endsWith(source)) return Response.json({ ...snapshot, name, displayName: name })
      if (url.includes("oauth2")) return Response.json({ access_token: "test" })
      const path = url.replace("https://graph.microsoft.com/beta/", "")
      if (path.startsWith("groups?")) return Response.json({ value: [{ id: GROUP, displayName: "Pilot", securityEnabled: true }] })
      if (path === `groups/${GROUP}`) return Response.json({ id: GROUP })
      if (path.startsWith(`${collection}?`)) return Response.json({ value: [] })
      if (init?.method !== "POST") return Response.json({ error: { message: `Unexpected ${init?.method} ${url}` } }, { status: 400 })
      writes.push({ path, body: JSON.parse(String(init.body)) as Item })
      return path === collection ? Response.json({ id: POLICY }) : new Response(null, { status: 204 })
    }))
    await handleOib({ action: "oib-source" })
    const run = await handleOib({ action: "oib-deploy", tenantId: TENANT, appId: APP, platform, commit: COMMIT, backup: false,
      items: [{ source, mode: "create" }], assignments: user ? { userGroups: [GROUP] } : { deviceGroups: [GROUP] } }) as OibRun
    expect(run).toMatchObject({ failed: [], created: [{ folder, id: POLICY, assignment: { include: 1, exclude: 0 } }] })
    expect(writes.map(write => write.path)).toEqual([collection, ...(contentAction ? [`${collection}/${POLICY}/${contentAction}`] : []), `${collection}/${POLICY}/assign`])
    expect(writes[0]!.body).not.toHaveProperty("assignments")
    expect(writes.at(-1)!.body).toEqual({ assignments: [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: GROUP } }] })
  })
})

describe("basic public OIB on every platform", () => {
  it("maps Windows 365 and BYOD app protection files, and resets the author's scope tags", () => {
    expect(packFolder("win365", "WINDOWS365/IntuneManagement/SettingsCatalog/W365.json")).toBe("ConfigurationPolicies")
    expect(packFolder("win365", "WINDOWS365/IntuneManagement/CompliancePolicies/W365.json")).toBe("CompliancePolicies")
    expect(packFolder("byod", "BYOD/IntuneManagement/AppProtection/iOS.json")).toBe("AppProtection")
    expect(packFolder("byod", "BYOD/AppProtection/iOS.json", iosProtection)).toBe("AppProtectionIOS")
    expect(packFolder("byod", "BYOD/IntuneManagement/AppProtection/iOS.json", iosProtection)).toBe("AppProtectionIOS")
    expect(packFolder("byod", "BYOD/IntuneManagement/AppProtection/Android.json", androidProtection)).toBe("AppProtectionAndroid")
    expect(packFolder("byod", "BYOD/IntuneManagement/AppProtection/Other.json", { "@odata.type": "#microsoft.graph.windowsManagedAppProtection" })).toBeUndefined()
    const items = packItems("byod", [{ path: "BYOD/IntuneManagement/AppProtection/iOS.json", json: iosProtection }, { path: "BYOD/IntuneManagement/AppProtection/Android.json", json: androidProtection }])
    expect(items.map(i => [i.folder, i.name])).toEqual([["AppProtectionAndroid", androidProtection.displayName], ["AppProtectionIOS", iosProtection.displayName]])
    expect(items.find(i => i.folder === "AppProtectionIOS")!.snapshot.roleScopeTagIds).toEqual(["0"])
    expect(() => packItems("byod", [{ path: "BYOD/IntuneManagement/AppProtection/Other.json", json: { "@odata.type": "#microsoft.graph.windowsManagedAppProtection", displayName: "x" } }])).toThrow("not a policy type")
  })

  it("lets Community load, compare and deploy the macOS pack in its tenant, backup first", async () => {
    const graph: string[] = [], backups: string[] = []
    vi.stubGlobal("fetch", macFetch(graph, backups))
    const community = planGuard(async () => "community")
    const request = (body: object) => new Request("http://tenuvault.internal/api/oib", { method: "POST", body: JSON.stringify(body) })
    const { commit } = await handleOib({ action: "oib-source" }) as { commit: string }
    const load = { action: "oib-load", tenantId: TENANT, platform: "macos", commit }
    const compare = { ...load, action: "oib-compare", appId: APP }
    const catalog = await handleOib(load) as OibCatalog
    expect(catalog).toMatchObject({ reference: `OpenIntuneBaseline macOS · main @ ${COMMIT.slice(0, 7)}`, license: expect.stringContaining("GPL-3.0"), manifest: false })
    expect(catalog.source).toContain(COMMIT)
    expect(catalog.policies.map(p => p.source)).toEqual(["MACOS/IntuneManagement/SettingsCatalog/MacOS - OIB - FileVault.json"])
    expect((await handleOib(compare) as OibComparison).matches).toMatchObject([{ status: "missing" }])
    const deploy = { action: "oib-deploy", tenantId: TENANT, appId: APP, storageAccountName: `tvlocal-${TENANT}`, platform: "macos", commit, items: [{ source: catalog.policies[0]!.source, mode: "create" }] }
    for (const body of [load, compare, deploy]) expect(await community(request(body))).toBeNull()
    const run = await handleOib(deploy) as OibRun
    expect(backups).toHaveLength(1)
    expect(run).toMatchObject({ tenantId: TENANT, platform: "macos", commit: COMMIT, backupFolder: "backup-2026-09-30", created: [{ name: macPolicy.name }], failed: [] })
    expect(graph).toHaveLength(1)
    expect(graph[0]).toMatch(/^POST https:\/\/graph\.microsoft\.com\/beta\/deviceManagement\/configurationPolicies /)
    expect(graph[0]).toContain('"roleScopeTagIds":["0"]')
  })

  it("refuses a second tenant the license does not cover before any backup or write", async () => {
    const graph: string[] = [], backups: string[] = []
    vi.stubGlobal("fetch", macFetch(graph, backups, SECOND))
    const { commit } = await handleOib({ action: "oib-source" }) as { commit: string }
    await expect(handleOib({ action: "oib-deploy", tenantId: SECOND, appId: APP, storageAccountName: `tvlocal-${SECOND}`, platform: "macos", commit,
      items: [{ source: "MACOS/IntuneManagement/SettingsCatalog/MacOS - OIB - FileVault.json", mode: "create" }] })).rejects.toThrow()
    expect(backups).toEqual([])
    expect(graph).toEqual([])
    expect(store.values.size).toBe(0)
  })

  it("keeps deploying to further tenants MSP only", async () => {
    const request = new Request("http://tenuvault.internal/api/oib", { method: "POST", body: JSON.stringify({ action: "oib-deploy", tenantId: SECOND, platform: "macos", bulk: true, items: [{ source: "a", mode: "create" }] }) })
    expect((await planGuard(async () => "pro")(request.clone()))?.status).toBe(402)
    expect(await planGuard(async () => "msp")(request.clone())).toBeNull()
  })
})
