import { describe, expect, it } from "vitest"
import { manifestCoverage } from "../src/shared/backup-outcomes"
import { INTUNE_TYPES, typeForFolder } from "../src/shared/intune/registry"
import { buildRestorePlan, buildUpdatePlan, writeBlocker } from "../src/shared/intune/restore-plan"
import { DEFAULT_SELECTION, type ServiceSelection } from "../src/shared/services/modules"
import { fixture, jwt, refusal, scriptedGraph, type GraphRoute } from "./helpers/backup-fixture"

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
    const job = await run.run({ scope: { excluded: [...scope.excluded, "CloudPcAlertRules"] }, trigger: "scheduled" })
    expect(run.requests.map(request => request.path).sort()).toEqual([...attemptedPaths, "/beta/deviceManagement/deviceConfigurations"].sort())
    const manifest = await run.manifest(job)
    expect(manifest).toMatchObject({ Status: "Success", Failures: 0, Coverage: "Complete", SkippedTypes: attempted.map(type => type.folder) })
    const details = manifestCoverage(manifest)
    expect(details.notReadCauses).toEqual(Object.fromEntries(attempted.map(type => [type.folder, "license"])))
    expect(job.results?.notices.filter(notice => notice.message.includes("Windows 365 is not available"))).toHaveLength(1)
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

  it("keeps a delegated role refusal visible when all Windows 365 lists are refused", async () => {
    const run = backup(enabled, Object.fromEntries(paths.map(path => [path, accessDenied])), "CloudPC.Read.All")
    const job = await run.run({ scope })
    const manifest = await run.manifest(job)
    expect(manifest).toMatchObject({ Status: "Success", Failures: 0, Coverage: "Incomplete", SkippedTypes: types.map(type => type.folder) })
    expect(manifestCoverage(manifest).notReadCauses).toEqual(Object.fromEntries(types.map(type => [type.folder, "role"])))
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
        : type.inventory ? { ...item, adDomainPassword: "write-only", subscriptionId: "subscription" } : { ...item, enabled: true }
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
    expect(Object.keys(connection!).sort()).toEqual(["id", ...types[3]!.keep!.filter(key => key !== "id")].sort())
    expect(connection).not.toHaveProperty("adDomainPassword")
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
