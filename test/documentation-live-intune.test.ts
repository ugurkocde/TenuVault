import { resolve } from "node:path"
import { afterEach, expect, it } from "vitest"
import { collectIntune } from "../src/main/documentation/live-intune"
import type { LiveReader } from "../src/main/documentation/live-reader"
import { resetSettingsCatalog, setSettingsCatalogSource } from "../src/main/settings-catalog/catalog"
import type { Item } from "../src/shared/intune/registry"

const groupId = "00000000-0000-0000-0000-000000000001"
const secret = "NEVER_PRINT_X92"
const target = (kind: string, fields: Item = {}) => ({ target: { "@odata.type": "#microsoft.graph." + kind + "AssignmentTarget", ...fields } })
function fixture(data: Record<string, Item[]>, controller = new AbortController()) {
  const calls: string[] = []
  const progress: string[] = []
  const reader: LiveReader = {
    tenantId: "tenant", signal: controller.signal, progress: label => progress.push(label),
    list: async path => {
      calls.push(path)
      return data[path.split("?")[0]!] ?? []
    },
    get: async (path): Promise<Item> => {
      calls.push(path)
      return path.startsWith("groups/") ? { id: groupId, displayName: "Engineering" } : { secureByDefault: true }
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
  expect(sections.filter(s => s.status !== "complete")).toEqual([])
  expect(progress).toEqual(sections.map(s => s.label))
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
