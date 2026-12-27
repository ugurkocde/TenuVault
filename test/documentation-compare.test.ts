import { expect, it } from "vitest"
import { compareDocuments } from "../src/main/documentation/compare"
import { projectSections } from "../src/main/documentation/projection"
import type { Item } from "../src/shared/intune/registry"

const simple = (settingDefinitionId: string, value: number) => ({ settingDefinitionId, simpleSettingValue: { value } })
const groups = (...rows: Item[][]) => ({
  settingDefinitionId: "rows", groupSettingCollectionValue: rows.map(children => ({ children })),
})

async function changes(before: Item[], after: Item[]) {
  async function capture(settings: Item[], day: string) {
    const { sections } = await projectSections({
      snapshots: new Map([["ConfigurationPolicies", [{ id: "p", name: "Policy", assignments: [], settings }]]]),
      groupNames: new Map(), signal: new AbortController().signal,
    })
    return {
      tenantId: "t", tenantName: "Tenant", version: "1", generatedAt: "", warnings: [],
      backupId: day, capturedAt: "2026-01-" + day, sections,
    }
  }
  return compareDocuments(await capture(before, "01"), await capture(after, "02")).sections[1]!.items
}

it("ignores positions and shows only the inserted or removed definition", async () => {
  const a = simple("alpha", 1), b = simple("beta", 2), c = simple("gamma", 3)
  expect(await changes([a, b], [b, a])).toEqual([])
  expect((await changes([], [a]))[0]?.fields.map(f => f.value)).toEqual(["Not present", "1"])
  expect((await changes([a, b], [c, a, b]))[0]?.fields).toEqual([
    { label: "Setting · 1 gamma · Before", value: "Not present" },
    { label: "Setting · 1 gamma · After", value: "3" },
  ])
  expect((await changes([c, a, b], [a, b]))[0]?.fields.map(f => f.value)).toEqual(["3", "Not present"])
})

it("matches reordered nested groups and repeated instances without dropping duplicates", async () => {
  const a = simple("key", 1), b = simple("key", 2), x = simple("data", 10), y = simple("data", 20)
  const before = [groups([a, groups([x, y])], [b, x], [b, x])]
  expect(await changes(before, [groups([x, b], [groups([y, x]), a], [b, x])])).toEqual([])
  const edited = await changes(before, [groups([x, b], [groups([y, x]), a], [b, y])])
  expect(edited[0]?.fields.map(f => f.value)).toEqual(["10", "20"])
  const removed = await changes(before, [groups([a, groups([x, y])], [b, x])])
  expect(removed[0]?.fields.map(f => f.value)).toEqual(["Group", "Not present", "2", "Not present", "10", "Not present"])
})

it("detects swapped associations even when the flattened child multisets are identical", async () => {
  const a = simple("key", 1), b = simple("key", 2), x = simple("data", 10), y = simple("data", 20)
  const items = await changes([groups([a, x], [b, y])], [groups([a, y], [b, x])])
  expect(items[0]?.fields.map(f => f.value)).toEqual(["10", "20", "20", "10"])
})

it("keeps a repeated child definition under its own parent even across reorders", async () => {
  const parent = (settingDefinitionId: string, value: number) => ({
    settingDefinitionId, groupSettingValue: { children: [simple("child", value)] },
  })
  const items = await changes([parent("left", 1), parent("right", 2)], [parent("right", 1), parent("left", 2)])
  expect(items[0]?.fields.map(f => f.value)).toEqual(["1", "2", "2", "1"])
})

it("cancels repeated scalar values before comparing the remaining occurrences", async () => {
  const setting = (values: number[]) => ({
    settingDefinitionId: "numbers", simpleSettingCollectionValue: values.map(value => ({ value })),
  })
  const items = await changes([setting([1, 2, 1])], [setting([2, 3, 1])])
  expect(items[0]?.fields.map(f => f.value)).toEqual(["1", "3"])
})

it("removes one group without attributing another group's edit to it", async () => {
  const a = simple("key", 1), b = simple("key", 2)
  const items = await changes([groups([a, simple("data", 10)], [b, simple("data", 20)])], [groups([b, simple("data", 30)])])
  expect(items[0]?.fields.map(f => f.value)).toEqual(["Group", "Not present", "1", "Not present", "10", "Not present", "20", "30"])
})

async function snapshot(day: "01" | "02", items: Record<string, Item[]>, groupNames = new Map<string, string>()) {
  const { sections } = await projectSections({
    snapshots: new Map(Object.entries(items)), groupNames, signal: new AbortController().signal,
  })
  return { tenantId: "t", tenantName: "Tenant", version: "1", generatedAt: "", warnings: [],
    backupId: day, capturedAt: "2026-01-" + day, sections }
}

it("ignores absent versus null inventory properties while reporting actual values set or cleared", async () => {
  const capture = (day: "01" | "02", cameraBlocked?: boolean | null) => snapshot(day, {
    DeviceConfigurations: [{ id: "p", assignments: [], ...(cameraBlocked !== undefined && { cameraBlocked }) }],
  })
  const delta = async (before?: boolean | null, after?: boolean | null) =>
    compareDocuments(await capture("01", before), await capture("02", after)).sections[1]!.items
  expect(await delta(undefined, null)).toEqual([])
  expect(await delta(null, undefined)).toEqual([])
  expect((await delta(null, false))[0]?.fields.map(f => f.value)).toEqual(["Unset", "false"])
  expect((await delta(true, null))[0]?.fields.map(f => f.value)).toEqual(["true", "Unset"])
  expect((await delta(undefined, true))[0]?.fields.map(f => f.value)).toEqual(["Not captured", "true"])
})

it("shows cleared versions as unset and keeps unsupported nonempty values withheld", async () => {
  const capture = (day: "01" | "02", osMinimumVersion: string | null) => snapshot(day, {
    DeviceConfigurations: [{ id: "p", assignments: [], osMinimumVersion }],
  })
  const delta = async (before: string | null, after: string | null) =>
    compareDocuments(await capture("01", before), await capture("02", after)).sections[1]!.items
  for (const blank of ["", "  "]) {
    expect(await delta(null, blank)).toEqual([])
    expect(await delta(blank, null)).toEqual([])
    expect((await delta("10.0", blank))[0]?.fields.map(f => f.value)).toEqual(["10.0", "Unset"])
    expect((await delta(blank, "10.0"))[0]?.fields.map(f => f.value)).toEqual(["Unset", "10.0"])
  }
  expect((await delta("10.0", "not-a-version"))[0]?.fields.map(f => f.value)).toEqual(["10.0", "Value withheld"])
})

it.each([
  ["CompliancePolicies", "scheduledActionsForRule"],
  ["DeviceConfigurations", "omaSettings"],
  ["Apps", "categories"],
])("compares optional %s.%s counts without treating an empty collection as a change", async (folder, property) => {
  type Collection = Item[] | null | undefined
  const capture = (day: "01" | "02", value: Collection) => snapshot(day, {
    [folder]: [{ id: "p", assignments: [], ...(value !== undefined && { [property]: value }) }],
  })
  const delta = async (before: Collection, after: Collection) =>
    compareDocuments(await capture("01", before), await capture("02", after)).sections[1]!.items
  for (const empty of [null, undefined]) {
    expect(await delta(empty, [])).toEqual([])
    expect(await delta([], empty)).toEqual([])
  }
  const two = [{ id: "a" }, { id: "b" }]
  const added = (await delta(null, two))[0]!.fields
  expect(added.map(f => f.value)).toEqual(["Unset", "2"])
  expect(added.every(f => f.label.includes("(count)"))).toBe(true)
  expect((await delta(two, null))[0]?.fields.map(f => f.value)).toEqual(["2", "Unset"])
  expect((await delta([], two))[0]?.fields.map(f => f.value)).toEqual(["0", "2"])
  expect((await delta(two, undefined))[0]?.fields.map(f => f.value)).toEqual(["2", "Not captured"])
})

it("ignores ADMX disclosure changes but compares the definition's enabled state", async () => {
  const capture = (day: "01" | "02", enabled: boolean, values: number[]) => snapshot(day, {
    GroupPolicyConfigurations: [{ id: "admx", assignments: [], definitionValues: [
      { definition: { id: "d" }, enabled, presentationValues: values.map(value => ({ value })) },
    ] }],
  })
  const before = await capture("01", true, [1])
  for (const values of [[], [2]]) {
    expect(compareDocuments(before, await capture("02", true, values)).sections[1]?.items).toEqual([])
  }
  const changed = compareDocuments(before, await capture("02", false, []))
  expect(changed.sections[1]?.items[0]?.fields.map(f => f.value)).toEqual(["true", "false"])
})

const assignment = (groupId = "g", kind = "group", filter = "f", mode = "include", intent = "required") => ({
  intent, target: { "@odata.type": "#microsoft.graph." + kind + "AssignmentTarget", groupId,
    deviceAndAppManagementAssignmentFilterId: filter, deviceAndAppManagementAssignmentFilterType: mode },
})

it("compares assignment identities independently of group and filter names, retaining duplicate counts", async () => {
  const capture = (day: "01" | "02", assignments: Item[], name?: string) => snapshot(day, {
    Apps: [{ id: "p", assignments }], AssignmentFilters: [{ id: "f", displayName: "Filter " + day }],
  }, name ? new Map([["g", name]]) : undefined)
  const before = await capture("01", [assignment(), assignment()], "Old")
  const delta = async (rows: Item[], name?: string) => compareDocuments(before, await capture("02", rows, name))
    .sections.find(s => s.folder === "Apps")!.items
  expect(await delta([assignment(), assignment()])).toEqual([])
  expect(await delta([assignment(), assignment()], "New")).toEqual([])
  expect((await delta([assignment()], "New"))[0]?.assignments).toEqual([
    "Removed · Include group · Old (g) · Filter include · Filter 01 (f) · required",
  ])
  for (const edit of [assignment("other"), assignment("g", "exclusionGroup"), assignment("g", "group", "other"),
    assignment("g", "group", "f", "exclude"), assignment("g", "group", "f", "include", "available")]) {
    const [item] = await delta([edit, assignment()], "New")
    expect(item?.assignments).toHaveLength(2)
    expect(item?.assignments).toContainEqual(expect.stringContaining("Added · "))
    expect(item?.assignments).toContainEqual(expect.stringContaining("Removed · Include group · Old (g)"))
  }
})

it("keeps enrollment group assignments with their profile when Graph reorders profiles", async () => {
  const capture = (day: "01" | "02", profiles: [string, string][]) => snapshot(day, {
    AppleAutomatedEnrollment: [{ id: "token", enrollmentProfiles: profiles.map(([id, group]) => ({ id, enrollmentTimeAzureAdGroupIds: [group] })) }],
  })
  const before = await capture("01", [["ios", "a"], ["mac", "b"]])
  const reordered = await capture("02", [["mac", "b"], ["ios", "a"]])
  const swapped = await capture("02", [["mac", "a"], ["ios", "b"]])
  expect(compareDocuments(before, reordered).sections[1]?.items).toEqual([])
  expect(compareDocuments(before, swapped).sections[1]?.items[0]?.assignments).toHaveLength(4)
})

it("compares authentication strength controls even when Graph annotates expanded restrictions", async () => {
  const capture = (day: "01" | "02", combination: string) => snapshot(day, {
    ConditionalAccessPolicies: [{ id: "ca", state: "enabled", conditions: {
      users: { includeUsers: ["All"] }, applications: { includeApplications: ["All"] },
    }, grantControls: { operator: "OR", "authenticationStrength@odata.context": "metadata", authenticationStrength: {
      id: "strength", allowedCombinations: [combination], "combinationConfigurations@odata.context": day, combinationConfigurations: [],
    } } }],
  })
  const before = await capture("01", "password,sms")
  const compare = async (value: string) => compareDocuments(before, await capture("02", value)).sections[1]!
  expect(await compare("sms,password")).toMatchObject({ status: "complete", items: [] })
  const changed = await compare("fido2")
  expect(changed.status).toBe("complete")
  expect(changed.items[0]?.fields.map(f => f.value)).toContain("FIDO2")
})

it("compares CA targets, strength and app relationships by ID and repeated controls as multisets", async () => {
  const capture = (day: "01" | "02", target = "g", controls = ["mfa", "block", "mfa"]) => snapshot(day, {
    Groups: [{ id: "g", displayName: "Group " + day }],
    AuthenticationStrengths: [{ id: "g", displayName: "Strength " + day }],
    Apps: [{ id: "p", assignments: [], relationships: [{ "@odata.type": "mobileAppDependency", targetId: target }] },
      { id: "g", assignments: [], displayName: "Dependency " + day }],
    ConditionalAccessPolicies: [{ id: "ca", state: "enabled", conditions: {
      users: { includeGroups: [target] }, applications: { includeApplications: ["All"] },
      clientAppTypes: day === "01" ? ["browser", "other"] : ["other", "browser"],
    }, grantControls: { operator: "OR", builtInControls: day === "01" ? controls : [...controls].sort(), authenticationStrength: { id: target } } }],
  })
  const before = await capture("01")
  const delta = async (target?: string, controls?: string[]) => compareDocuments(before, await capture("02", target, controls))
    .sections.filter(s => ["Apps", "ConditionalAccessPolicies"].includes(s.folder))
  const renamed = await delta()
  expect(renamed.map(s => s.status)).toEqual(["complete", "complete"])
  expect(renamed.flatMap(s => s.items.map(i => i.id))).toEqual(["g"])
  const changed = (await delta("other")).flatMap(s => s.items)
  expect(changed.find(i => i.id === "p")?.fields.map(f => f.value)).toEqual(["Dependency 01 (g)", "other (name not captured)"])
  const policy = changed.find(i => i.id === "ca")!
  expect(policy.fields.map(f => f.value)).toEqual(["Strength 01 (g)", "other (name not captured)"])
  expect(policy.assignments).toContain("Removed · Include groups · Group 01 (g)")
  expect(policy.assignments).toContain("Added · Include groups · other (name not captured)")
  const fewer = (await delta("g", ["mfa", "block"])).flatMap(s => s.items).find(i => i.id === "ca")
  expect(fewer?.fields.map(f => f.value)).toEqual(["mfa", "block", "mfa", "block", "mfa"])
})
