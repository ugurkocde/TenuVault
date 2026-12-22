import { describe, expect, it } from "vitest"
import { classifyAnswer } from "../src/shared/backup-outcomes"
import { detectHygiene, type InventoryItem } from "../src/main/features/hygiene/rules"
import { expiryState, provisioningProfileWarning } from "../src/shared/intune/apple-expiry"
import { builtInRoleChanges, builtInRoleUpdate } from "../src/shared/intune/builtin-roles"
import { corporateIdentifierCreated, corporateIdentifierId, CreateRefusedError } from "../src/shared/intune/corporate-identifiers"
import { listSnapshot, readEntries, readObject, type GraphReader } from "../src/shared/intune/read"
import { appRestoreBlocker, INTUNE_TYPES, typeForFolder, type Item } from "../src/shared/intune/registry"
import { fixture, jwt, scriptedGraph } from "./helpers/backup-fixture"
import { buildRestorePlan, buildUpdatePlan, restoreBlocker, writeBlocker } from "../src/shared/intune/restore-plan"
import { moduleForFolder } from "../src/shared/services/modules"

const type = (folder: string) => typeForFolder(folder)!
const NOW = new Date("2026-11-29T12:00:00Z")

describe("app restore messages", () => {
  it("recreates legacy Microsoft Store apps, which need no installer", () => {
    expect(appRestoreBlocker({ "@odata.type": "#microsoft.graph.windowsStoreApp" })).toBeUndefined()
    expect(restoreBlocker(type("Apps"), { "@odata.type": "#microsoft.graph.windowsStoreApp", displayName: "Store app" })).toBeUndefined()
  })

  it("says what Managed Google Play and Apple volume purchase apps need instead of an installer", () => {
    for (const odata of ["androidManagedStoreApp", "androidManagedStoreWebApp"]) {
      const message = appRestoreBlocker({ "@odata.type": `#microsoft.graph.${odata}` })
      expect(message).toContain("Managed Google Play")
      expect(message).not.toContain("installer")
    }
    const vpp = appRestoreBlocker({ "@odata.type": "#microsoft.graph.macOsVppApp" })
    expect(vpp).toContain("VPP token")
    expect(vpp).not.toContain("installer")
  })

  it("keeps the installer message for apps that need one", () => {
    expect(appRestoreBlocker({ "@odata.type": "#microsoft.graph.win32LobApp" })).toContain("installer")
    expect(appRestoreBlocker({ "@odata.type": "#microsoft.graph.iosLobApp" })).toContain("installer")
  })

  it("still replaces such an app in place", () => {
    const app: Item = { id: "app-1", "@odata.type": "#microsoft.graph.androidManagedStoreApp", displayName: "Teams" }
    expect(() => buildUpdatePlan(type("Apps"), app, "app-1", { current: app })).not.toThrow()
  })
})

describe("built-in Intune role assignments", () => {
  const assignment = (id: string, name: string, members: string[], extra: Item = {}): Item => ({
    "@odata.type": "#microsoft.graph.deviceAndAppManagementRoleAssignment",
    id, displayName: name, description: "", members, scopeMembers: ["s1"], resourceScopes: ["s1"], scopeType: "resourceScope", roleScopeTagIds: ["0"], ...extra,
  })

  it("is read from the built-in roles only and keeps just the name with the assignments", async () => {
    const roles = type("BuiltInRoleAssignments")
    expect(roles.listQuery).toBe("$filter=isBuiltIn%20eq%20true")
    expect(moduleForFolder("BuiltInRoleAssignments")?.area.id).toBe("roles")
    const requested: string[] = []
    const graph: GraphReader = {
      get: async (path): Promise<Item> => {
        requested.push(path)
        if (path.startsWith("deviceManagement/roleAssignments/")) return { ...assignment("a1", "Helpdesk Berlin", ["g1"]), "@odata.context": "x" }
        return { id: "r1", displayName: "Help Desk Operator", isBuiltIn: true, rolePermissions: [{ resourceActions: [] }], description: "Microsoft text" }
      },
      list: async (path) => {
        requested.push(path)
        if (path.endsWith("/roleAssignments")) return [{ id: "a1", displayName: "Helpdesk Berlin" }]
        return [{ id: "r1", displayName: "Help Desk Operator", isBuiltIn: true }, { id: "c1", displayName: "Custom", isBuiltIn: false }]
      },
    }
    const entries = await readEntries(roles, graph)
    expect(entries.filter((entry) => !roles.skip?.(entry)).map((entry) => entry.id)).toEqual(["r1"])
    const snapshot = await readObject(roles, "r1", graph)
    expect(Object.keys(snapshot).sort()).toEqual(["displayName", "id", "roleAssignments"])
    expect((snapshot.roleAssignments as Item[])[0]).toMatchObject({ id: "a1", members: ["g1"] })
    expect(requested).toContain("deviceManagement/roleDefinitions?$filter=isBuiltIn%20eq%20true")
  })

  it("is never created, only replaced in place", () => {
    const roles = type("BuiltInRoleAssignments")
    expect(restoreBlocker(roles, { id: "r1", displayName: "Help Desk Operator", roleAssignments: [] })).toContain("always exist")
    expect(writeBlocker(roles, "update")).toBeUndefined()
    expect(roles.previewWarning?.({})).toContain("kept")
  })

  it("creates a missing assignment on the role and updates a changed one, and keeps assignments added since", () => {
    const snapshot: Item = { id: "r1", displayName: "Help Desk Operator", roleAssignments: [assignment("a1", "Berlin", ["g1", "g2"]), assignment("a2", "Munich", ["g3"])] }
    const current: Item = { id: "r1", displayName: "Help Desk Operator", roleAssignments: [assignment("a1", "Berlin", ["g2"]), assignment("a9", "Added later", ["g9"])] }
    const steps = buildUpdatePlan(type("BuiltInRoleAssignments"), snapshot, "r1", { current })
    expect(steps).toEqual([
      { method: "PATCH", path: "deviceManagement/roleAssignments/a1", kind: "content", body: expect.objectContaining({ members: ["g1", "g2"], "@odata.type": "#microsoft.graph.deviceAndAppManagementRoleAssignment" }) },
      { method: "POST", path: "deviceManagement/roleAssignments", kind: "content", body: expect.objectContaining({ displayName: "Munich", members: ["g3"], "roleDefinition@odata.bind": "https://graph.microsoft.com/beta/deviceManagement/roleDefinitions('r1')" }) },
    ])
    expect(steps.some((step) => step.method === "DELETE" || step.path.endsWith("/a9"))).toBe(false)
    expect(builtInRoleChanges(snapshot, current).map((change) => change.label)).toEqual(["Assignment Berlin", "Assignment Munich"])
  })

  it("reserves an ID match even when an earlier backup assignment has the same name", () => {
    const snapshot: Item = { roleAssignments: [assignment("a1", "Berlin", ["g1"]), assignment("a2", "Berlin", ["g2"])] }
    const current: Item = { roleAssignments: [assignment("a2", "Berlin", ["g1"])] }
    expect(builtInRoleUpdate(snapshot, current)).toEqual([
      { method: "POST", path: "deviceManagement/roleAssignments", kind: "content", body: expect.objectContaining({ displayName: "Berlin", members: ["g1"] }) },
      { method: "PATCH", path: "deviceManagement/roleAssignments/a2", kind: "content", body: expect.objectContaining({ displayName: "Berlin", members: ["g2"] }) },
    ])
  })

  it("uses a live assignment for at most one name match", () => {
    const snapshot: Item = { roleAssignments: [assignment("a1", "Berlin", ["g1"]), assignment("a2", "Berlin", ["g2"])] }
    const current: Item = { roleAssignments: [assignment("new", "Berlin", ["g1"])] }
    expect(builtInRoleUpdate(snapshot, current)).toEqual([
      { method: "POST", path: "deviceManagement/roleAssignments", kind: "content", body: expect.objectContaining({ displayName: "Berlin", members: ["g2"] }) },
    ])
  })

  it("matches an assignment recreated under a new ID by its name, and ignores member order", () => {
    const snapshot: Item = { roleAssignments: [assignment("old", "Berlin", ["g1", "g2"])] }
    const current: Item = { roleAssignments: [assignment("new", "Berlin", ["g2", "g1"])] }
    expect(builtInRoleUpdate(snapshot, current)).toEqual([])
  })

  it("leaves a same-name assignment with different content untouched", () => {
    const snapshot: Item = { roleAssignments: [assignment("old", "Berlin", ["g1", "g2"])] }
    const current: Item = { roleAssignments: [assignment("new", "Berlin", ["g3"])] }
    expect(builtInRoleUpdate(snapshot, current)).toEqual([])
    expect(builtInRoleChanges(snapshot, current)).toEqual([{
      label: "Assignment Berlin",
      from: "1 member group, 1 scope group",
      to: "2 member groups, 1 scope group",
      restored: false,
      warning: "An assignment with this name was created since the backup. TenuVault leaves it as it is; review it in Intune.",
    }])
  })

  it("refuses to replace assignments it could not read", () => {
    expect(() => builtInRoleUpdate({ roleAssignments: [] }, {})).toThrow("could not be read")
  })

  it("is not reported as a duplicate when two built-in roles have no assignments", () => {
    const items: InventoryItem[] = ["r1", "r2"].map((id) => ({ folder: "BuiltInRoleAssignments", id, name: id, snapshot: { id, displayName: id, roleAssignments: [] } }))
    const result = detectHygiene({ items, covered: new Set(["BuiltInRoleAssignments"]), groups: new Map() })
    expect(result.findings.filter((finding) => finding.ruleId === "duplicate-profile")).toEqual([])
  })
})

describe("corporate device identifiers", () => {
  const identifiers = type("CorporateDeviceIdentifiers")
  const listed: Item = { id: "AlRWMDZHQVBTRVJJQUwwMDE%3d", importedDeviceIdentifier: "TV06GAPSERIAL001", importedDeviceIdentityType: "serialNumber", platform: "unknown", description: "Lab", enrollmentState: "notContacted", lastContactedDateTime: "0001-01-01T00:00:00Z", lastModifiedDateTime: "2026-11-29T12:59:26Z" }

  it("stores the ID as single reads return it and leaves out what changes on its own", async () => {
    expect(corporateIdentifierId("AlRWMDZHQVBTRVJJQUwwMDE%3d")).toBe("AlRWMDZHQVBTRVJJQUwwMDE=")
    const [entry] = await readEntries(identifiers, { get: async () => ({}), list: async () => [listed] })
    expect(entry!.id).toBe("AlRWMDZHQVBTRVJJQUwwMDE=")
    expect(listSnapshot(identifiers, entry!)).toEqual({ id: "AlRWMDZHQVBTRVJJQUwwMDE=", importedDeviceIdentifier: "TV06GAPSERIAL001", importedDeviceIdentityType: "serialNumber", description: "Lab" })
    expect(identifiers).toMatchObject({ inventory: true, listOnly: true })
  })

  it("is imported again through the import action, keeping the identifier even for a copy", () => {
    const snapshot = listSnapshot(identifiers, { ...listed, id: "AlRWMDZHQVBTRVJJQUwwMDE=" })
    const plan = buildRestorePlan(identifiers, snapshot, { prefix: "[Restored]" })
    expect(plan.create).toEqual({
      method: "POST",
      path: "deviceManagement/importedDeviceIdentities/importDeviceIdentityList",
      body: {
        importedDeviceIdentities: [{ "@odata.type": "#microsoft.graph.importedDeviceIdentity", importedDeviceIdentifier: "TV06GAPSERIAL001", importedDeviceIdentityType: "serialNumber", platform: "unknown", description: "Lab" }],
        overwriteImportedDeviceIdentities: false,
      },
    })
  })

  it("reads the created identifier from the import result, and fails when Intune did not import it", () => {
    expect(corporateIdentifierCreated({ value: [{ id: "AlRW%3d", importedDeviceIdentifier: "X", status: true }] })).toMatchObject({ id: "AlRW=" })
    expect(() => corporateIdentifierCreated({ value: [{ id: "AlRW%3d", status: false }] })).toThrow(CreateRefusedError)
    expect(() => corporateIdentifierCreated({})).toThrow("did not return a valid result")
    // A journal replay of a reconciled import answers with the recorded object.
    expect(corporateIdentifierCreated({ id: "AlRW%3d" })).toMatchObject({ id: "AlRW=" })
  })

  it("replaces a changed description by importing over the live identifier, and writes nothing when it matches", () => {
    const snapshot: Item = { id: "A=", importedDeviceIdentifier: "SN1", importedDeviceIdentityType: "serialNumber", platform: "", description: "Backed up" }
    const steps = buildUpdatePlan(identifiers, snapshot, "A=", { current: { ...snapshot, description: "Changed" } })
    expect(steps).toEqual([{
      method: "POST", path: "deviceManagement/importedDeviceIdentities/importDeviceIdentityList", kind: "content",
      body: { importedDeviceIdentities: [expect.objectContaining({ importedDeviceIdentifier: "SN1", description: "Backed up", platform: "unknown" })], overwriteImportedDeviceIdentities: true },
    }])
    expect(buildUpdatePlan(identifiers, snapshot, "A=", { current: snapshot })).toEqual([])
  })

  it("refuses an identifier without a value or a type Intune accepts", () => {
    expect(() => buildRestorePlan(identifiers, { id: "x", importedDeviceIdentifier: "", importedDeviceIdentityType: "serialNumber" })).toThrow("no identifier value")
    expect(() => buildRestorePlan(identifiers, { id: "x", importedDeviceIdentifier: "SN", importedDeviceIdentityType: "unknown" })).toThrow("no identifier type")
  })
})

describe("iOS app provisioning profiles", () => {
  it("tells expired, expiring and valid dates apart", () => {
    expect(expiryState("2026-03-15T13:22:33Z", NOW)).toMatchObject({ state: "expired" })
    expect(expiryState("2026-12-10T00:00:00Z", NOW)).toMatchObject({ state: "expiring", days: 10 })
    expect(expiryState("2027-06-01T00:00:00Z", NOW)).toMatchObject({ state: "valid" })
    expect(expiryState("0001-01-01T00:00:00Z", NOW)).toEqual({ state: "unknown" })
    expect(expiryState(null, NOW)).toEqual({ state: "unknown" })
  })

  it("warns before restoring an expired provisioning profile", () => {
    expect(provisioningProfileWarning({ expirationDateTime: "2026-01-01T00:00:00Z" }, NOW)).toContain("expired on 2026-01-01")
    expect(provisioningProfileWarning({ expirationDateTime: "2028-01-01T00:00:00Z" }, NOW)).toBeUndefined()
    expect(type("IosProvisioningProfiles").previewWarning).toBe(provisioningProfileWarning)
  })

})

describe("imported ADMX files and S mode supplemental policies", () => {
  it("lists imported ADMX files for reference and warns before restoring a template that uses them", () => {
    const files = type("ImportedAdmxFiles")
    expect(files).toMatchObject({ listOnly: true, restore: "metadata", nameKey: "fileName" })
    expect(files.keep).not.toContain("content")
    const templates = type("GroupPolicyConfigurations")
    expect(templates.previewWarning?.({ policyConfigurationIngestionType: "custom" })).toContain("imported ADMX files")
    expect(templates.previewWarning?.({ policyConfigurationIngestionType: "mixed" })).toContain("imported ADMX files")
    expect(templates.previewWarning?.({ policyConfigurationIngestionType: "unknown" })).toContain("imported ADMX files")
    expect(templates.previewWarning?.({})).toBeUndefined()
    expect(templates.previewWarning?.({ policyConfigurationIngestionType: "builtIn" })).toBeUndefined()
  })

  it("records S mode supplemental policies as not set up when Intune refuses them although the token holds the permission", () => {
    const policies = type("SModeSupplementalPolicies")
    const refused = { status: 401, code: "UnknownError", message: '{"ErrorCode":"Forbidden","Message":"{\\r\\n  \\"_version\\": 3"}' }
    expect(classifyAnswer(refused, { notConfigured: policies.notConfigured, mode: "app-only" })).toEqual({ outcome: "notConfigured" })
    // A sign-in Microsoft no longer accepts is never read as not set up.
    expect(classifyAnswer({ status: 401, code: "InvalidAuthenticationToken", message: "Access token has expired" }, { notConfigured: policies.notConfigured, mode: "delegated" })).not.toEqual({ outcome: "notConfigured" })
    expect(writeBlocker(policies, "create")).toContain("Restore is not available yet")
  })
})

describe("Windows Autopilot device preparation", () => {
  it("warns before a restore that the device group is not carried over", () => {
    const policies = type("ConfigurationPolicies")
    const preparation: Item = { platforms: "windows10", technologies: "enrollment", templateReference: { templateId: "80d33118-b7b4-40d8-b15f-81be745e053f_1", templateFamily: "enrollmentConfiguration" } }
    expect(policies.previewWarning?.(preparation)).toContain("device group")
    expect(policies.previewWarning?.({ platforms: "iOS", templateReference: { templateFamily: "enrollmentConfiguration" } })).toBeUndefined()
    expect(policies.previewWarning?.({ platforms: "windows10", templateReference: { templateFamily: "endpointSecurityAntivirus" } })).toBeUndefined()
  })
})

describe("S mode supplemental policies in a backup", () => {
  const forbidden = () => Response.json({ error: { code: "UnknownError", message: '{"ErrorCode":"Forbidden","Message":"An error has occurred"}' } }, { status: 401 })
  const run = async (scp: string) => {
    const setup = fixture(scriptedGraph({ "/beta/deviceAppManagement/wdacSupplementalPolicies": forbidden }), { getToken: async () => jwt({ scp }), services: () => ({ services: ["intune"] }) })
    return setup.run({ scope: { excluded: INTUNE_TYPES.filter((entry) => entry.folder !== "SModeSupplementalPolicies").map((entry) => entry.folder) } })
  }

  it("records the Forbidden answer as not set up when the token holds the permission", async () => {
    const job = await run("DeviceManagementApps.Read.All")
    expect(job.outcomes?.types).toEqual([expect.objectContaining({ folder: "SModeSupplementalPolicies", outcome: "notConfigured" })])
  })

  it("never calls it not set up when the token lacks the permission", async () => {
    const job = await run("DeviceManagementConfiguration.Read.All")
    expect(job.outcomes?.types?.find((entry) => entry.folder === "SModeSupplementalPolicies")?.outcome).not.toBe("notConfigured")
  })
})
