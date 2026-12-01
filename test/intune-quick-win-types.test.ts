import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { readObject } from "../src/shared/intune/read"
import { typeForFolder, type Item } from "../src/shared/intune/registry"
import { buildRestorePlan, buildUpdatePlan, NotRestorableError, restoreCapabilities } from "../src/shared/intune/restore-plan"
import { moduleForFolder } from "../src/shared/services/modules"

/**
 * The three Intune types added after 0.6 that restore like any other policy. Response shapes are the
 * ones the lab tenant returned for fictional TV07-TEST- objects on 2026-11-30, where each type was
 * also restored as a copy and replaced in place with these plans.
 */

const GROUP = "53a4647c-8524-4a67-b945-de3fb87c8686"
const assignment = (id: string): Item => ({
  id,
  source: "direct",
  sourceId: "policy",
  target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", deviceAndAppManagementAssignmentFilterId: null, deviceAndAppManagementAssignmentFilterType: "none", groupId: GROUP },
})

/** Reads one object the way a backup does, answering from a map of paths. */
async function backupRead(folder: string, id: string, answers: Record<string, Item>) {
  const requested: string[] = []
  const snapshot = await readObject(typeForFolder(folder)!, id, {
    get: async (path) => {
      requested.push(path)
      const answer = answers[path]
      if (!answer) throw new Error(`unexpected GET ${path}`)
      return structuredClone(answer)
    },
    list: async (path) => {
      requested.push(path)
      throw new Error(`unexpected list ${path}`)
    },
  })
  return { snapshot, requested }
}

describe("Windows Information Protection policies for enrolled devices", () => {
  const type = typeForFolder("WindowsInformationProtectionMdm")!
  const ID = "M_8bcc6676-4dd0-4cdb-8111-eec56ff59d4d"
  const live: Item = {
    "@odata.context": "ctx",
    id: ID,
    displayName: "TV07-TEST-wip-mdm",
    description: "Fictional",
    createdDateTime: "2026-11-30T19:36:48Z",
    lastModifiedDateTime: "2026-11-30T19:36:48Z",
    roleScopeTagIds: ["0"],
    version: "1",
    isAssigned: true,
    enforcementLevel: "encryptAuditAndPrompt",
    enterpriseDomain: "contoso.example",
    enterpriseProtectedDomainNames: [{ displayName: "Default", resources: ["contoso.example"] }],
    protectedApps: [{ "@odata.type": "#microsoft.graph.windowsInformationProtectionDesktopApp", displayName: "Notepad", binaryName: "notepad.exe" }],
    "assignments@odata.context": "ctx",
    assignments: [assignment(`${GROUP}_incl`)],
    "protectedAppLockerFiles@odata.context": "ctx",
    protectedAppLockerFiles: [],
    "exemptAppLockerFiles@odata.context": "ctx",
    exemptAppLockerFiles: [],
  }
  const detail = `deviceAppManagement/mdmWindowsInformationProtectionPolicies/${ID}?$expand=assignments,protectedAppLockerFiles,exemptAppLockerFiles`

  it("is read with its assignments and AppLocker file lists, with the permissions of the other app protection policies", async () => {
    const { snapshot, requested } = await backupRead(type.folder, ID, { [detail]: live })
    expect(requested).toEqual([detail])
    expect(snapshot).toMatchObject({ id: ID, assignments: [assignment(`${GROUP}_incl`)], protectedAppLockerFiles: [], exemptAppLockerFiles: [] })
    expect(moduleForFolder(type.folder)?.part.backup.delegated).toEqual(moduleForFolder("AppProtectionWindows")?.part.backup.delegated)
    expect(type.area).toBe("App protection and configuration")
  })

  it("is created without the read-only lists and assigned with /assign", () => {
    const plan = buildRestorePlan(type, live, { includeAssignments: true })
    expect(plan.create.path).toBe("deviceAppManagement/mdmWindowsInformationProtectionPolicies")
    for (const key of ["id", "isAssigned", "assignments", "protectedAppLockerFiles", "exemptAppLockerFiles", "version", "createdDateTime"]) expect(plan.create.body).not.toHaveProperty(key)
    expect(plan.create.body).toMatchObject({ displayName: "TV07-TEST-wip-mdm", enforcementLevel: "encryptAuditAndPrompt", protectedApps: live.protectedApps })
    expect(plan.steps).toEqual([])
    expect(plan.assignments).toEqual([{
      method: "POST",
      path: "deviceAppManagement/mdmWindowsInformationProtectionPolicies/{id}/assign",
      body: { assignments: [{ target: (live.assignments as Item[])[0]!.target }] },
      kind: "assignments",
    }])
  })

  it("is replaced in place with a PATCH", () => {
    expect(buildUpdatePlan(type, live, ID, { current: live })).toEqual([
      expect.objectContaining({ method: "PATCH", path: `deviceAppManagement/mdmWindowsInformationProtectionPolicies/${ID}` }),
    ])
  })

  it("is backed up even when it uses AppLocker files, whose entries Graph returns with an empty ID", async () => {
    const withFiles = { ...live, protectedAppLockerFiles: [{ displayName: "tv07-protected.xml", fileHash: "FsiI1pu7", file: null, id: "", version: null }] }
    // Like the backup engine's reader: every collection it completes must have an ID on each entry, as GraphSession checks.
    const completed: string[] = []
    const snapshot = await readObject(type, ID, {
      detailVersion: "beta",
      get: async () => structuredClone(withFiles),
      list: async (path) => { throw new Error(`unexpected list ${path}`) },
      completeList: async (path, page) => {
        completed.push(path)
        const entries = ((page as { value?: Item[] })?.value ?? []) as Item[]
        if (entries.some((entry) => typeof entry.id !== "string" || !entry.id)) throw new Error("Microsoft Graph returned a collection entry without id")
        return entries
      },
    })
    expect(completed).toEqual([`deviceAppManagement/mdmWindowsInformationProtectionPolicies/${ID}/assignments`])
    expect(snapshot.protectedAppLockerFiles).toEqual(withFiles.protectedAppLockerFiles)
    // The cloud runbook completes only the assignments too.
    const runbook = readFileSync(new URL("../resources/runbooks/Invoke-TenuVaultBackup.ps1", import.meta.url), "utf8")
    expect(runbook.split("\n").find((line) => line.includes("Folder = 'WindowsInformationProtectionMdm'"))).toContain("ExpandedCollections = @('assignments')")
  })

  it("is not restored from a snapshot that does not record its AppLocker file lists", () => {
    const { protectedAppLockerFiles: _protected, ...withoutLists } = live
    expect(() => buildRestorePlan(type, withoutLists)).toThrow(/does not record whether it does/)
    expect(() => buildUpdatePlan(type, live, ID, { current: withoutLists })).toThrow(/AppLocker files/)
  })

  it("is never restored when it uses AppLocker files, whose content Graph does not return", () => {
    // What the lab returned after an AppLocker file was added: a name and a hash, the file null and the ID empty.
    const withAppLocker = { ...live, protectedAppLockerFiles: [{ displayName: "tv07-protected.xml", fileHash: "FsiI1pu7", file: null, id: "", version: null }] }
    expect(() => buildRestorePlan(type, withAppLocker)).toThrow(NotRestorableError)
    expect(restoreCapabilities(type, withAppLocker)).toEqual({ blocker: expect.stringMatching(/AppLocker files/), replaceBlocker: expect.stringMatching(/AppLocker files/) })
    // Nor is a policy without them written over a live one that has them: that would drop its AppLocker rules.
    expect(() => buildUpdatePlan(type, live, ID, { current: withAppLocker })).toThrow(/AppLocker files/)
  })
})

describe("iOS app provisioning profiles", () => {
  const type = typeForFolder("IosProvisioningProfiles")!
  const ID = "c502d2d6-1fb0-4a87-a491-eabb37a0bdfe"
  const live: Item = {
    "@odata.context": "ctx",
    id: ID,
    displayName: "TV07-TEST-ios-provisioning",
    description: "Fictional",
    expirationDateTime: "2027-11-30T00:00:00Z",
    payloadFileName: "tv07.mobileprovision",
    payload: Buffer.from("<plist/>").toString("base64"),
    roleScopeTagIds: ["0"],
    createdDateTime: "2026-11-30T19:36:58Z",
    lastModifiedDateTime: "2026-11-30T19:36:58Z",
    version: 1,
    "assignments@odata.context": "ctx",
    assignments: [{ id: `${ID}_${GROUP}`, target: assignment("x").target! }],
  }
  const detail = `deviceAppManagement/iosLobAppProvisioningConfigurations/${ID}?$expand=assignments`

  it("keeps the uploaded profile file and its assignments", async () => {
    const { snapshot } = await backupRead(type.folder, ID, { [detail]: live })
    expect(snapshot).toMatchObject({ payload: live.payload, payloadFileName: "tv07.mobileprovision", expirationDateTime: "2027-11-30T00:00:00Z" })
    expect(moduleForFolder(type.folder)?.part.backup.delegated).toEqual(moduleForFolder("Apps")?.part.backup.delegated)
  })

  it("is created with the profile file and assigned under the key Graph names for this type", () => {
    const plan = buildRestorePlan(type, live, { includeAssignments: true })
    expect(plan.create.body).toMatchObject({ payload: live.payload, payloadFileName: "tv07.mobileprovision", expirationDateTime: "2027-11-30T00:00:00Z" })
    expect(plan.create.body).not.toHaveProperty("version")
    expect(plan.assignments).toEqual([{
      method: "POST",
      path: "deviceAppManagement/iosLobAppProvisioningConfigurations/{id}/assign",
      body: { iOSLobAppProvisioningConfigAssignments: [{ target: (live.assignments as Item[])[0]!.target }] },
      kind: "assignments",
    }])
    expect(restoreCapabilities(type, live)).toEqual({ blocker: undefined, replaceBlocker: undefined })
  })
})

describe("Derived credential settings", () => {
  const type = typeForFolder("DerivedCredentials")!
  const ID = "28fc1b61-2f90-4fac-81d0-dfc227df2c47"
  const live: Item = { "@odata.context": "ctx", id: ID, helpUrl: "https://contoso.example/help", displayName: "TV07-TEST-derived-credential", issuer: "purebred", notificationType: "email" }

  it("is read as Graph returns it, without a type, and needs the service configuration permission Microsoft documents", async () => {
    const { snapshot } = await backupRead(type.folder, ID, { [`deviceManagement/derivedCredentials/${ID}`]: live })
    expect(snapshot).toEqual({ id: ID, helpUrl: "https://contoso.example/help", displayName: "TV07-TEST-derived-credential", issuer: "purebred", notificationType: "email" })
    expect(moduleForFolder(type.folder)?.part.backup.delegated).toEqual([["DeviceManagementServiceConfig.Read.All", "DeviceManagementServiceConfig.ReadWrite.All"]])
    expect(type.area).toBe("Tenant administration")
  })

  it("is created with the type Graph requires, and says what profiles that use it need", () => {
    const plan = buildRestorePlan(type, live)
    expect(plan.create).toEqual({
      method: "POST",
      path: "deviceManagement/derivedCredentials",
      body: { "@odata.type": "#microsoft.graph.deviceManagementDerivedCredentialSettings", helpUrl: "https://contoso.example/help", displayName: "TV07-TEST-derived-credential", issuer: "purebred", notificationType: "email" },
    })
    expect(type.warnings?.(live, plan.create.body)).toEqual([expect.stringMatching(/refer to this setting by its ID/)])
  })

  it("is never replaced in place, because Intune refuses any change to it", () => {
    expect(restoreCapabilities(type, live)).toEqual({ blocker: undefined, replaceBlocker: expect.stringMatching(/one derived credential setting per tenant/) })
    expect(() => buildUpdatePlan(type, live, ID, { current: live })).toThrow(/delete the current setting in Intune first/)
  })
})
