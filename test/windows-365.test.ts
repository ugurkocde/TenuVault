import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { copyableHalf } from "../src/shared/backup-companion"
import { managedResult } from "../src/main/managed-backup/worker"
import { manifestCoverage } from "../src/shared/backup-outcomes"
import { INTUNE_TYPES, typeForFolder } from "../src/shared/intune/registry"
import { comparisonCoverage } from "../src/shared/intune/backup-read-coverage"
import { categoryBaselineSearch } from "../src/shared/intune/category-baselines"
import { listSnapshot } from "../src/shared/intune/read"
import { unresolvedDependencies } from "../src/shared/intune/dependencies"
import { buildRestorePlan, buildUpdatePlan, restoreBlocker, writeBlocker } from "../src/shared/intune/restore-plan"
import { DEFAULT_SELECTION, type ServiceSelection } from "../src/shared/services/modules"
import { fixture, jwt, refusal, scriptedGraph, type GraphRoute } from "./helpers/backup-fixture"

const pwsh = ["/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh", "/usr/bin/pwsh", ...(process.env.HOME ? [`${process.env.HOME}/.local/bin/pwsh`] : [])].find((candidate) => existsSync(candidate))
const enabled: ServiceSelection = { services: ["intune"], areas: { intune: ["windows365"] } }
const types = ["CloudPcProvisioningPolicies", "CloudPcUserSettings", "CloudPcAlertRules", "CloudPcNetworkConnections"].map(folder => typeForFolder(folder)!)
const paths = types.map(type => `/beta/${type.path}`)
const scope = { excluded: INTUNE_TYPES.map(type => type.folder).filter(folder => !types.some(type => type.folder === folder) && folder !== "DeviceConfigurations") }
const accessDenied = refusal(403, "accessDenied", "Access is denied to the requested resource.")

function backup(selection: ServiceSelection, routes: Record<string, GraphRoute> = {}, cloudScope = "") {
  return fixture(scriptedGraph(routes), {
    services: () => selection,
    getToken: async () => jwt({ scp: `DeviceManagementConfiguration.Read.All ${cloudScope}`.trim() }),
  })
}

describe("Windows 365 backups", () => {
  it("keeps all four types out of a default backup even when the token can read them", async () => {
    const run = backup(DEFAULT_SELECTION, {}, "CloudPC.Read.All")
    const job = await run.run({ scope })
    expect(run.requests.map(request => request.path)).toEqual(["/beta/deviceManagement/deviceConfigurations"])
    expect(job.outcomes?.types.map(type => type.folder)).toEqual(["DeviceConfigurations"])
    expect(await run.manifest(job)).toMatchObject({ Status: "Success", Coverage: "Complete", Failures: 0 })
  })

  it("leaves out all four types before requesting them when consent is missing", async () => {
    const run = backup(enabled)
    const job = await run.run({ scope })
    expect(run.requests.map(request => request.path)).toEqual(["/beta/deviceManagement/deviceConfigurations"])
    const manifest = await run.manifest(job)
    expect(manifest).toMatchObject({ Status: "Success", Failures: 0, Coverage: "Incomplete", SkippedTypes: types.map(type => type.folder) })
    const details = manifestCoverage(manifest)
    expect(details.notReadCauses).toEqual(Object.fromEntries(types.map(type => [type.folder, "permission"])))
    expect(new Set(Object.values(details.notReadReasons ?? {}))).toEqual(new Set(["Windows 365 was not read. Add CloudPC.Read.All under Services and permissions in Settings."]))
    expect(job.results?.notices.filter(notice => notice.message.includes("CloudPC.Read.All"))).toHaveLength(1)
  })

  it("records one availability notice when all attempted app-only lists are refused", async () => {
    const reader = jwt({ roles: ["CloudPC.Read.All", "DeviceManagementConfiguration.Read.All"] })
    const attempted = types.filter(type => type.folder !== "CloudPcAlertRules")
    const attemptedPaths = attempted.map(type => `/beta/${type.path}`)
    const run = fixture(scriptedGraph(Object.fromEntries(attemptedPaths.map(path => [path, accessDenied]))), {
      services: () => enabled,
      unattendedTokens: () => ({ mode: "app-only", graph: async () => reader, storage: async () => reader }),
    })
    const job = await run.run({ scope, trigger: "scheduled" })
    expect(run.requests.map(request => request.path).sort()).toEqual([...attemptedPaths, "/beta/deviceManagement/deviceConfigurations"].sort())
    const manifest = await run.manifest(job)
    expect(manifest).toMatchObject({ Status: "Success", Failures: 0, Coverage: "Complete", SkippedTypes: expect.arrayContaining(attempted.map(type => type.folder)) })
    const details = manifestCoverage(manifest)
    expect(details.notReadCauses).toMatchObject(Object.fromEntries(attempted.map(type => [type.folder, "license"])))
    expect(job.results?.notices.filter(notice => notice.message.includes("Windows 365 is not available"))).toHaveLength(1)
  })

  it("completes a scheduled Windows 365 backup in a tenant without a license", async () => {
    const reader = jwt({ roles: ["CloudPC.Read.All", "DeviceManagementConfiguration.Read.All"] })
    const run = fixture(scriptedGraph(Object.fromEntries(paths.map(path => [path, accessDenied]))), {
      services: () => enabled,
      unattendedTokens: () => ({ mode: "app-only", graph: async () => reader, storage: async () => reader }),
    })
    const job = await run.run({ scope: { excluded: [...scope.excluded, "DeviceConfigurations"] }, trigger: "scheduled" })
    expect(await run.manifest(job)).toMatchObject({ Status: "Success", Failures: 0, Coverage: "Complete" })
  })

  it.each([
    ["licensed", ["CloudPC.Read.All"], {}],
    ["without a license", ["CloudPC.Read.All"], Object.fromEntries(paths.map(path => [path, accessDenied]))],
    ["without the permission", [], {}],
  ] as Array<[string, string[], Record<string, GraphRoute>]>)("keeps secondary copies of a default Backup Reader with Windows 365 on, %s", async (_name, roles, routes) => {
    const reader = jwt({ roles: [...roles, "DeviceManagementConfiguration.Read.All"] })
    const prepareCopy = vi.fn()
    const run = fixture(scriptedGraph(routes), {
      services: () => enabled, prepareCopy,
      unattendedTokens: () => ({ mode: "app-only", graph: async () => reader, storage: async () => reader, excludedTypes: async () => ["DeviceCategories"] }),
    })
    const job = await run.run({ scope: { excluded: scope.excluded.filter(folder => folder !== "DeviceCategories") }, trigger: "scheduled" })
    const manifest = await run.manifest(job)
    expect(manifest).toMatchObject({ Status: "Success", Coverage: "Incomplete" })
    expect(copyableHalf(manifest)).toBe(true)
    expect(managedResult(job)).toBe("Completed")
    expect(prepareCopy).toHaveBeenCalledOnce()
    // A refusal of one list only is still a gap.
    const refused = { Folder: types[0]!.folder, Outcome: "skipped", Cause: "permission", Reason: "Refused.", Status: 403 }
    expect(copyableHalf({ ...manifest, SkippedTypes: [types[0]!.folder], Outcomes: [...manifest.Outcomes.filter((entry: { Folder: string }) => entry.Folder !== types[0]!.folder), refused] })).toBe(false)
  })

  it("reports a role skip when another Windows 365 list was read, even if it was empty", async () => {
    const run = backup(enabled, { [paths[0]!]: accessDenied }, "CloudPC.Read.All")
    const job = await run.run({ scope })
    const manifest = await run.manifest(job)
    expect(manifest).toMatchObject({ Status: "Success", Failures: 0, Coverage: "Incomplete", SkippedTypes: [types[0]!.folder] })
    expect(manifestCoverage(manifest)).toMatchObject({
      notReadCauses: { [types[0]!.folder]: "role" },
      notReadReasons: { [types[0]!.folder]: expect.stringContaining("Your account may not have a role") },
    })
  })

  it("records Windows 365 as not available when all lists are refused to a signed-in admin", async () => {
    const run = backup(enabled, Object.fromEntries(paths.map(path => [path, accessDenied])), "CloudPC.Read.All")
    const job = await run.run({ scope })
    const manifest = await run.manifest(job)
    expect(manifest).toMatchObject({ Status: "Success", Failures: 0, Coverage: "Complete", SkippedTypes: types.map(type => type.folder) })
    expect(manifestCoverage(manifest).notReadCauses).toEqual(Object.fromEntries(types.map(type => [type.folder, "license"])))
    expect(job.results?.notices.filter(notice => notice.message.includes("Windows 365 is not available"))).toHaveLength(1)
  })

  it.each([{ excludedTypes: undefined }, { excludedTypes: ["CloudPcAlertRules"] }])("skips alert rules for the Backup Reader (%j)", async ({ excludedTypes }) => {
    const reader = jwt({ roles: ["CloudPC.Read.All", "DeviceManagementConfiguration.Read.All"] })
    const run = fixture(scriptedGraph({ [paths[2]!]: accessDenied }), {
      services: () => enabled,
      unattendedTokens: () => ({
        mode: "app-only", graph: async () => reader, storage: async () => reader,
        ...(excludedTypes ? { excludedTypes: async () => excludedTypes } : {}),
      }),
    })
    const job = await run.run({ scope, trigger: "scheduled" })
    expect(run.requests.some(request => request.path === paths[2])).toBe(false)
    expect(job.outcomes?.types.find(type => type.folder === "CloudPcAlertRules")).toMatchObject({
      outcome: "skipped", cause: "signedIn", reason: expect.stringContaining("only a signed-in admin"),
    })
    expect((await run.manifest(job)).Scope.Included).not.toContain("CloudPcAlertRules")
  })

  it("counts a denied continuation as a failed read", async () => {
    const path = paths[0]!
    const run = backup(enabled, {
      [path]: { value: [], "@odata.nextLink": `https://graph.microsoft.com${path}?page=2` },
      [`${path}?page=2`]: accessDenied,
    }, "CloudPC.Read.All")
    const job = await run.run({ scope })
    expect(await run.manifest(job)).toMatchObject({ Failures: 1, Coverage: "Incomplete", FailedTypes: [types[0]!.folder] })
  })

  it("saves all four licensed collections and strips the network connection password", async () => {
    const responses = Object.fromEntries(types.flatMap((type, index) => {
      const path = paths[index]!
      const item = { id: "sample", displayName: "Example" }
      const detail = type.expand ? { ...item, assignments: [{ id: "assignment", target: { groupId: "group" } }] }
        : type.inventory ? { ...item, adDomainPassword: "write-only", domainJoinCredential: { domainUserPrincipalName: "join@contoso.example", password: "write-only", keyVaultSecretUri: "secret" }, subscriptionId: "subscription" } : { ...item, enabled: true }
      return [[path, { value: [item] }], [`${path}/sample${type.expand ? "?$expand=assignments" : ""}`, detail]]
    }))
    const run = backup(enabled, responses, "CloudPC.Read.All")
    const job = await run.run({ scope })
    expect(await run.manifest(job)).toMatchObject({ Status: "Success", Failures: 0, Coverage: "Complete", ItemCounts: Object.fromEntries(types.map(type => [type.folder, 1])) })
    for (const type of types.slice(0, 2)) {
      expect(await run.file(job, `${type.folder}/Example.json`)).toMatchObject({ assignments: [{ target: { groupId: "group" } }] })
    }
    expect(await run.file(job, "CloudPcAlertRules/Example.json")).toMatchObject({ enabled: true })
    const connection = await run.file(job, "CloudPcNetworkConnections/Example.json")
    expect(connection).toMatchObject({ id: "sample", displayName: "Example", subscriptionId: "subscription" })
    expect(Object.keys(connection!).sort()).toEqual(["id", ...types[3]!.keep!.map(key => key.split(".")[0])].sort())
    expect(connection).not.toHaveProperty("adDomainPassword")
    expect(connection!.domainJoinCredential).toEqual({ domainUserPrincipalName: "join@contoso.example" })
    // Newer values, such as the license types of Frontline, only come by name when they are asked for.
    for (const request of run.requests.filter(request => request.path !== "/beta/deviceManagement/deviceConfigurations")) expect(request.headers.get("prefer"), request.path).toBe("include-unknown-enum-members")
  })
})

describe("Windows 365 in the cloud backup", () => {
  it.runIf(Boolean(pwsh))("keeps the lists of a network connection as the desktop does", () => {
    const type = typeForFolder("CloudPcNetworkConnections")!
    const connections = [[], ["0"], ["0", "1"]].map(scopeIds => ({ id: "connection", displayName: "Example", scopeIds, domainJoinCredential: { domainUserPrincipalName: "join@contoso.com", other: "x" } }))
    const script = fileURLToPath(new URL("../resources/runbooks/Invoke-TenuVaultBackup.ps1", import.meta.url))
    const cloud = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-Command", [
      `. '${script.replace(/'/g, "''")}' -LibraryOnly`,
      "$type = Get-TvTypes | Where-Object { $_.Folder -eq 'CloudPcNetworkConnections' }",
      "$kept = foreach ($item in (ConvertFrom-TvJson ([Console]::In.ReadToEnd()))) { Get-TvKeptSnapshot $type $item }",
      "[Console]::Out.Write((ConvertTo-Json -InputObject @($kept) -Depth 10 -Compress))",
    ].join("\n")], { input: JSON.stringify(connections), encoding: "utf8", timeout: 60_000 }))
    expect(cloud).toEqual(connections.map(connection => listSnapshot(type, connection)))
    expect(cloud.map((entry: { scopeIds: unknown }) => entry.scopeIds)).toEqual([[], ["0"], ["0", "1"]])
  })
})

describe("Windows 365 in comparisons", () => {
  const manifest = (...outcomes: Array<Record<string, unknown>>) => ({ Status: "Success", Scope: { Included: ["DeviceConfigurations", "CloudPcUserSettings"], Excluded: [] }, Outcomes: [{ Folder: "DeviceConfigurations", Outcome: "saved", Saved: 1 }, ...outcomes], SkippedTypes: outcomes.map(outcome => outcome.Folder) })
  const skipped = (Folder: string, Cause: string) => ({ Folder, Outcome: "skipped", Cause })

  it.each([
    ["a tenant without a license and the part only an admin can read", manifest(skipped("CloudPcUserSettings", "license"), skipped("CloudPcAlertRules", "signedIn")), []],
    ["a missing permission", manifest(skipped("CloudPcUserSettings", "permission")), ["CloudPcUserSettings"]],
  ])("names only what could have been compared: %s", (_name, metadata, unknown) => {
    expect(comparisonCoverage(metadata, metadata).unknown).toEqual(unknown)
    const search = categoryBaselineSearch(metadata)
    search.add({ id: "earlier", metadata })
    expect(search.unknownTypes).toEqual(unknown)
    if (!pwsh) return
    const script = fileURLToPath(new URL("../resources/runbooks/Invoke-TenuVaultBackup.ps1", import.meta.url))
    const cloud = JSON.parse(execFileSync(pwsh, ["-NoProfile", "-Command", [
      `. '${script.replace(/'/g, "''")}' -LibraryOnly`,
      "$coverage = Get-TvBackupReadCoverage (ConvertFrom-TvJson ([Console]::In.ReadToEnd())) @(Get-TvTypes | ForEach-Object { $_.Folder })",
      "[Console]::Out.Write((ConvertTo-Json -InputObject @($coverage.Selected | Where-Object { $coverage.Readable -cnotcontains $_ }) -Compress))",
    ].join("\n")], { input: JSON.stringify(metadata), encoding: "utf8", timeout: 60_000 }))
    expect(cloud).toEqual(unknown)
  })
})

describe("Windows 365 restore plans", () => {
  const snapshot = {
    id: "old",
    displayName: "Example",
    assignments: [{ id: "old-assignment", target: { "@odata.type": "#microsoft.graph.cloudPcManagementGroupAssignmentTarget", groupId: "group" } }],
  }

  it("creates provisioning policies with current properties and applies assignments separately", () => {
    const type = types[0]!
    const desired = {
      displayName: "Example",
      domainJoinConfigurations: [{ onPremisesConnectionId: "connection" }],
      windowsSetting: { locale: "en-US" },
      imageType: "custom",
      imageId: "image",
      autopatch: { autopatchGroupId: "autopatch-group" },
      autopilotConfiguration: { devicePreparationProfileId: "preparation-profile" },
    }
    const source = { ...snapshot, ...desired, createdDateTime: "timestamp", scopeIds: ["scope"], domainJoinConfiguration: {}, onPremisesConnectionId: "deprecated", windowsSettings: {} }
    expect(buildRestorePlan(type, source, { includeAssignments: true })).toEqual({
      create: { method: "POST", path: type.path, body: desired },
      steps: [],
      assignments: [{ method: "POST", path: `${type.path}/{id}/assign`, body: { assignments: [{ target: snapshot.assignments[0]!.target }] }, kind: "assignments" }],
    })
    expect(type.warnings?.(source, {})).toEqual([expect.stringMatching(/Azure network connections \(connection\).*custom image image.*Autopatch group.*Autopilot device preparation policy.*same ID/)])
    expect(type.warnings?.(snapshot, {})).toEqual([])
  })

  it("changes only what Microsoft lets change on an existing provisioning policy", () => {
    const type = types[0]!
    const changeable = { displayName: "Example", description: null, imageType: "gallery", imageId: "image", enableSingleSignOn: true, snapshotResetMode: "enabled" }
    const source = { ...snapshot, ...changeable, provisioningType: "sharedByEntraGroup", userExperienceType: "cloudPc", managedBy: "windows365", localAdminEnabled: true, cloudPcNamingTemplate: "CPC-%RAND:5%" }
    expect(buildUpdatePlan(type, source, "current")).toEqual([{ method: "PATCH", path: `${type.path}/current`, body: changeable, kind: "content" }])
    expect(buildRestorePlan(type, source).create.body).toMatchObject({ provisioningType: "sharedByEntraGroup", userExperienceType: "cloudPc" })
    // A placeholder of Graph is never written.
    expect(restoreBlocker(type, { ...source, provisioningType: "unknownFutureValue" })).toContain("does not hold every value")
    expect(buildUpdatePlan(type, { ...source, provisioningType: "unknownFutureValue", snapshotResetMode: "unknownFutureValue" }, "current")[0]!.body).not.toHaveProperty("snapshotResetMode")
  })

  it("names what an in-place restore leaves as it is", async () => {
    const type = types[0]!
    const source = { ...snapshot, localAdminEnabled: false, provisioningType: "dedicated", cloudPcNamingTemplate: "CPC-%RAND:5%" }
    const live = { ...source, id: "current", displayName: "Renamed", localAdminEnabled: true }
    expect(type.review!(source, live)).toEqual([expect.objectContaining({ label: "Local admin", from: "true", to: "false", restored: false })])
    expect(type.warnings!(source, {}, live)).toEqual([expect.stringContaining("local admin setting of this policy differs from the backup")])
    expect(type.warnings!(source, {}, { ...live, localAdminEnabled: false })).toEqual([])
    // A new policy gets every value.
    expect(type.warnings!(source, {})).toEqual([])
    expect(types[1]!.warnings!({ ...snapshot, provisioningSourceType: "unknownFutureValue" }, {}, {})).toEqual([expect.stringContaining("What is missing was left as it is")])
  })

  it("never writes what Graph derives or did not name", () => {
    const join = { domainJoinType: "azureADJoin", regionName: "westeurope" }
    const policy = { ...snapshot, domainJoinConfigurations: [{ ...join, regionGroup: "europeUnion", geographicLocationType: "europe" }] }
    expect(buildRestorePlan(types[0]!, policy).create.body).toMatchObject({ domainJoinConfigurations: [join] })
    expect(buildUpdatePlan(types[0]!, policy, "current")[0]!.body).toEqual({ displayName: "Example", domainJoinConfigurations: [join] })
    // With an automatic region both are the admin's choice, such as for data residency.
    const residency = { domainJoinType: "azureADJoin", regionName: "automatic", geographicLocationType: "asia", regionGroup: "japan" }
    const limited = { ...snapshot, domainJoinConfigurations: [residency] }
    expect(buildRestorePlan(types[0]!, limited).create.body).toMatchObject({ domainJoinConfigurations: [residency] })
    expect(buildUpdatePlan(types[0]!, limited, "current")[0]!.body).toMatchObject({ domainJoinConfigurations: [residency] })
    const hybrid = { ...snapshot, domainJoinConfigurations: [{ domainJoinType: "hybridAzureADJoin", onPremisesConnectionId: "connection", regionName: null, regionGroup: "default", geographicLocationType: null }] }
    expect(buildRestorePlan(types[0]!, hybrid).create.body.domainJoinConfigurations).toEqual([{ domainJoinType: "hybridAzureADJoin", onPremisesConnectionId: "connection", regionName: null }])
    // Autopatch and Autopilot settings need a further role, so they are sent only when they change.
    const autopatch = { ...snapshot, autopatch: { autopatchGroupId: null } }
    expect(buildUpdatePlan(types[0]!, autopatch, "current", { current: autopatch })[0]!.body).toEqual({ displayName: "Example" })
    expect(buildUpdatePlan(types[0]!, autopatch, "current", { current: { ...autopatch, autopatch: { autopatchGroupId: "group" } } })[0]!.body).toEqual({ displayName: "Example", autopatch: { autopatchGroupId: null } })
    const settings = { devicePreparationProfileId: "profile", applicationTimeoutInMinutes: 30, onFailureDeviceAccessDenied: false }
    const reordered = { onFailureDeviceAccessDenied: false, devicePreparationProfileId: "profile", applicationTimeoutInMinutes: 30 }
    expect(buildUpdatePlan(types[0]!, { ...snapshot, autopilotConfiguration: settings }, "current", { current: { ...snapshot, autopilotConfiguration: reordered } })[0]!.body).toEqual({ displayName: "Example" })
    expect(types[2]!.warnings!({ conditions: [{ conditionCategory: "unknownFutureValue" }] }, {}, {})).toHaveLength(1)
    const setting = { ...snapshot, resetEnabled: true, provisioningSourceType: "unknownFutureValue", crossRegionDisasterRecoverySetting: { crossRegionDisasterRecoveryEnabled: true, disasterRecoveryType: "unknownFutureValue" } }
    expect(restoreBlocker(types[1]!, setting)).toContain("does not hold every value")
    expect(buildUpdatePlan(types[1]!, setting, "current")[0]!.body).toEqual({ displayName: "Example", resetEnabled: true })
  })

  it("takes a gallery image as known in every tenant, and a custom one as a reference", () => {
    expect(unresolvedDependencies({ imageType: "gallery", imageId: "microsoftwindowsdesktop_windows-ent-cpc" }, new Set())).toEqual([])
    expect(unresolvedDependencies({ imageType: "custom", imageId: "image" }, new Set())).toEqual(["snapshot.imageId"])
  })

  it("restores user settings and warns about the disaster recovery connection", () => {
    const type = types[1]!
    const setting = { disasterRecoveryNetworkSetting: { onPremisesConnectionId: "recovery-connection" } }
    const source = { ...snapshot, localAdminEnabled: true, selfServiceEnabled: true, notificationSetting: {}, crossRegionDisasterRecoverySetting: setting }
    const plan = buildRestorePlan(type, source, { includeAssignments: true })
    expect(plan.create.body).toEqual({ displayName: "Example", localAdminEnabled: true, crossRegionDisasterRecoverySetting: setting })
    expect(plan.assignments).toEqual([{ method: "POST", path: `${type.path}/{id}/assign`, body: { assignments: [{ target: snapshot.assignments[0]!.target }] }, kind: "assignments" }])
    expect(type.warnings?.(source, {})).toEqual([expect.stringContaining("recovery-connection")])
  })

  it("patches the five supported alert rule properties, and refuses a copy", () => {
    const type = types[2]!
    const body = { enabled: false, notificationChannels: [], severity: "warning", threshold: { target: 5 }, conditions: [] }
    const source = { ...snapshot, ...body, isSystemRule: false, alertRuleTemplate: "cloudPcProvisionScenario" }
    expect(buildUpdatePlan(type, source, "current", { includeAssignments: true })).toEqual([
      { method: "PATCH", path: `${type.path}/current`, body, kind: "content" },
    ])
    expect(() => buildRestorePlan(type, source)).toThrow(/in place/)
  })

  it("never writes a network connection", () => {
    const type = types[3]!
    for (const operation of ["create", "update", "delete", "assign"] as const) {
      expect(writeBlocker(type, operation)).toContain("password")
    }
  })
})
