import { describe, expect, it } from "vitest"
import { routes as promotionRoutes } from "../src/main/features/promotion"
import { routes as syncRoutes } from "../src/main/features/sync"
import { readBack } from "../src/main/features/change-sets/graph"
import { diffConfigurations, matchesProposed } from "../src/main/features/change-sets/model"
import { Restorer, type GraphCall } from "../src/portal/lib/policies/graph-restore"
import { featureAccess } from "../src/main/features/recovery"
import { buildUpdatePlan } from "../src/shared/intune/restore-plan"
import { typeForFolder, type Item } from "../src/shared/intune/registry"
import { call, fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"
import { FakeTenant, wire } from "./feature-change-sets-fakes"

/** Scripts, remediations and feature updates, with the bodies checked in a lab tenant on 2026-12-23. */
const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64")
const DEV_GROUP = "aaaaaaaa-0000-0000-0000-00000000000c"
const PROD_GROUP = "bbbbbbbb-0000-0000-0000-00000000000c"

const TYPES = {
  PowerShellScripts: { collection: "deviceManagementScripts", object: { scriptContent: base64("Write-Output 'hello'"), runAsAccount: "system", enforceSignatureCheck: false, fileName: "a.ps1", runAs32Bit: true }, change: { scriptContent: base64("Write-Output 'bye'") } },
  ShellScripts: { collection: "deviceShellScripts", object: { scriptContent: base64("#!/bin/sh\necho hello"), runAsAccount: "system", fileName: "a.sh", executionFrequency: "PT0S", retryCount: 3, blockExecutionNotifications: true }, change: { retryCount: 1 } },
  Remediations: { collection: "deviceHealthScripts", object: { publisher: "Contoso", version: "1", deviceHealthScriptType: "deviceHealthScript", isGlobalScript: false, highestAvailableVersion: null, detectionScriptContent: base64("exit 0"), remediationScriptContent: null, runAsAccount: "system", enforceSignatureCheck: false, runAs32Bit: false, detectionScriptParameters: [], remediationScriptParameters: [] }, change: { detectionScriptContent: base64("exit 1") } },
  FeatureUpdateProfiles: { collection: "windowsFeatureUpdateProfiles", object: { featureUpdateVersion: "Windows 11, version 24H2", endOfSupportDate: "2027-10-12T00:00:00Z", deployableContentDisplayName: null, installLatestWindows10OnWindows11IneligibleDevice: false, installFeatureUpdatesOptional: false, rolloutSettings: { offerStartDateTimeInUTC: null, offerEndDateTimeInUTC: null, offerIntervalInDays: null } }, change: { featureUpdateVersion: "Windows 11, version 25H2" } },
} as const
type Folder = keyof typeof TYPES
const FOLDERS = Object.keys(TYPES) as Folder[]

function setup(folder: Folder, extra: Partial<Item> = {}) {
  const deps = fakeDeps({ plans: { [TENANT_A]: "pro", [TENANT_B]: "pro" }, proPair: () => true })
  const source = new FakeTenant(TENANT_A)
  const target = new FakeTenant(TENANT_B)
  wire(deps, [source, target])
  source.groups.set(DEV_GROUP, { id: DEV_GROUP, displayName: "Pilot", securityEnabled: true, groupTypes: [] })
  target.groups.set(PROD_GROUP, { id: PROD_GROUP, displayName: "Pilot", securityEnabled: true, groupTypes: [] })
  const { collection, object } = TYPES[folder]
  const policy = source.addOther(collection, { displayName: `Example ${folder}`, description: "From the source", ...structuredClone(object) as unknown as Partial<Item>, assignments: [{ id: "a1", target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: DEV_GROUP, deviceAndAppManagementAssignmentFilterId: null, deviceAndAppManagementAssignmentFilterType: "none" } }], ...extra } as Partial<Item> & { displayName: string })
  const copies = () => [...target.others.get(collection)!.values()]
  const sync = (body: Record<string, unknown>) => call(syncRoutes(deps), "/api/sync", body)
  const promote = (body: Record<string, unknown>) => call(promotionRoutes(deps), "/api/promotion", { tenantId: TENANT_B, targetTenants: [{ tenantId: TENANT_A }], sourceTenantId: TENANT_A, ...body })
  const plan = async (body: Record<string, unknown> = {}) => (await sync({ tenantId: TENANT_A, action: "plan", targetTenants: [{ tenantId: TENANT_B }], title: "Copy", items: [{ sourceId: policy.id, folder }], ...body })).body.targets[0]
  const apply = async (body: Record<string, unknown> = {}) => {
    const { promotion } = await plan(body)
    expect(promotion.status, JSON.stringify(promotion.items[0].findings)).toBe("in-review")
    const preview = (await sync({ tenantId: TENANT_B, action: "preview", id: promotion.id })).body.changeSet
    const { contentHash, targetFingerprint } = preview
    expect((await sync({ tenantId: TENANT_B, action: "approve", id: promotion.id, contentHash, targetFingerprint, backup: "new" })).status).toBe(200)
    const applied = await sync({ tenantId: TENANT_B, action: "apply", id: promotion.id, contentHash, confirm: true })
    expect(applied.body.changeSet.results["op-1"], JSON.stringify(applied.body)).toMatchObject({ status: "verified", readBack: "match" })
    return { id: promotion.id as string, preview }
  }
  const rollback = async (id: string) => {
    expect((await sync({ tenantId: TENANT_B, action: "rollback-create", id })).status).toBe(200)
    const review = (await sync({ tenantId: TENANT_B, action: "rollback-review", id })).body
    expect((await sync({ tenantId: TENANT_B, action: "rollback-approve", id, contentHash: review.contentHash, targetFingerprint: review.targetFingerprint })).status).toBe(200)
    expect((await sync({ tenantId: TENANT_B, action: "rollback-apply", id, contentHash: review.contentHash, confirm: true })).body.changeSet.status).toBe("applied")
  }
  return { deps, source, target, policy, copies, plan, apply, rollback, promote, sync }
}

describe("copying scripts, remediations and feature updates", () => {
  it.each(FOLDERS)("creates, updates and rolls back %s", async (folder) => {
    const context = setup(folder)
    const created = await context.apply()
    expect(context.copies()).toHaveLength(1)
    const copy = context.copies()[0]!
    expect(copy).toMatchObject({ displayName: `Example ${folder}`, assignments: [] })
    if (folder === "Remediations") expect(copy.remediationScriptContent).toBe("")

    // The next copy changes the linked object and nothing else.
    Object.assign(context.policy, structuredClone(TYPES[folder].change))
    const updated = await context.apply()
    expect(updated.preview.operations[0]).toMatchObject({ action: "update", targetId: copy.id })
    expect(context.copies()).toHaveLength(1)
    expect(context.copies()[0]).toMatchObject({ id: copy.id, ...TYPES[folder].change })

    await context.rollback(updated.id)
    const original = structuredClone(TYPES[folder].object) as unknown as Item
    for (const key of Object.keys(TYPES[folder].change)) expect(context.copies()[0]![key]).toEqual(original[key])
    await context.rollback(created.id)
    expect(context.copies()).toHaveLength(0)
    expect(context.source.writeCount()).toBe(0)
  })

  it.each(FOLDERS)("maps the assignments of %s", async (folder) => {
    const context = setup(folder)
    await context.apply({ includeAssignments: true, mappings: { [TENANT_B]: [{ kind: "group", sourceId: DEV_GROUP, targetId: PROD_GROUP, confirmed: true }] } })
    expect(context.copies()[0]!.assignments).toMatchObject([{ target: { groupId: PROD_GROUP } }])
  })

  it("replaces assignments only when it can read them, and never takes a missing list for an empty one", async () => {
    const context = setup("ShellScripts")
    const mapped = { includeAssignments: true, mappings: { [TENANT_B]: [{ kind: "group", sourceId: DEV_GROUP, targetId: PROD_GROUP, confirmed: true }] } }
    await context.apply(mapped)
    Object.assign(context.policy, structuredClone(TYPES.ShellScripts.change))
    const { promotion } = await context.plan(mapped)
    const copy = context.copies()[0]!
    const before = copy.assignments
    const graph = context.deps.graph
    let hidden = true
    context.deps.graph = async (tenantId, options) => {
      const run = await graph(tenantId, options)
      return async (method, path, body, extra) => {
        const response = await run(method, path, body, extra)
        if (!hidden || method !== "GET" || !path.includes(String(copy.id))) return response
        const { assignments: _left, ...rest } = response.body
        return { ...response, body: rest }
      }
    }
    const step = async (action: string, body: Record<string, unknown> = {}) => context.sync({ tenantId: TENANT_B, action, id: promotion.id, ...body })
    const preview = (await step("preview")).body.changeSet
    expect(preview.blockers).toEqual([expect.stringContaining("could not be read, so they are not replaced")])
    expect((await step("approve", { contentHash: preview.contentHash, targetFingerprint: preview.targetFingerprint, backup: "new" })).status).toBe(409)
    expect(copy.assignments).toEqual(before)
    // A list that is missing after the write proves nothing either.
    const type = typeForFolder("ShellScripts")!
    const live = structuredClone(copy)
    expect(await readBack(await context.deps.graph(TENANT_B), type, { action: "update", objectId: String(copy.id), proposed: live, assignments: [] })).toMatchObject({ state: "differs" })
    hidden = false
    copy.assignments = []
    expect(await readBack(await context.deps.graph(TENANT_B), type, { action: "update", objectId: String(copy.id), proposed: live, assignments: [] })).toMatchObject({ state: "match" })
  })

  it.each(FOLDERS)("never takes a value Graph left out of %s for a removed one", async (folder) => {
    const left = { PowerShellScripts: "runAsAccount", ShellScripts: "retryCount", Remediations: "remediationScriptContent", FeatureUpdateProfiles: "rolloutSettings" }[folder]
    const reason = expect.stringContaining(`did not return every value of "Example ${folder}" (${left})`)
    // In the source.
    expect((await setup(folder, { [left]: undefined }).plan()).promotion.items[0].findings).toContainEqual({ code: "unsupported-type", severity: "blocking", message: reason })
    // In the target, at the plan and in the review.
    const context = setup(folder, folder === "Remediations" ? { remediationScriptContent: base64("repair") } : {})
    await context.apply()
    Object.assign(context.policy, structuredClone(TYPES[folder].change))
    const { promotion } = await context.plan()
    const copy = context.copies()[0]!
    const value = copy[left]
    delete copy[left]
    expect((await context.plan()).promotion.status).toBe("blocked")
    const review = (await context.sync({ tenantId: TENANT_B, action: "preview", id: promotion.id })).body.changeSet
    expect(review.blockers).toEqual([reason])
    // An answer after the write that lacks it proves nothing.
    const type = typeForFolder(folder)!
    const live = structuredClone(copy)
    const read = async () => (await readBack(await context.deps.graph(TENANT_B), type, { action: "update", objectId: String(copy.id), proposed: { ...live, [left]: null }, assignments: null })).state
    expect(await read()).toBe("differs")
    copy[left] = value ?? null
    if (folder === "FeatureUpdateProfiles") return
    // An empty script in the review is an incomplete answer as well, so nothing is replaced that could not be put back.
    const script = folder === "Remediations" ? "detectionScriptContent" : "scriptContent"
    copy[script] = ""
    const empty = (await context.sync({ tenantId: TENANT_B, action: "preview", id: promotion.id })).body.changeSet
    expect(empty.blockers).toEqual([expect.stringContaining(`(${script})`)])
  })

  it("does not take an incomplete answer for a finished write when a copy is retried", async () => {
    const context = setup("ShellScripts")
    await context.apply()
    Object.assign(context.policy, structuredClone(TYPES.ShellScripts.change))
    const copy = context.copies()[0]!
    const proposed = { ...structuredClone(copy), executionFrequency: null }
    const { executionFrequency: _left, ...live } = proposed
    expect(matchesProposed(typeForFolder("ShellScripts")!, proposed, live)).toBe(false)
    expect(matchesProposed(typeForFolder("ShellScripts")!, proposed, proposed)).toBe(true)
  })

  it.each(FOLDERS)("blocks a source of %s that came back without its description", async (folder) => {
    const { promotion } = await setup(folder, { description: undefined }).plan()
    expect(promotion.status).toBe("blocked")
    expect(promotion.items[0].findings).toContainEqual(expect.objectContaining({ severity: "blocking", message: expect.stringContaining("(description)") }))
  })

  it.each(FOLDERS)("offers and plans %s in Dev to Prod", async (folder) => {
    const context = setup(folder)
    expect((await context.promote({ action: "policies", folder })).body.source).toEqual([expect.objectContaining({ id: context.policy.id, folder })])
    const planned = await context.promote({ action: "plan", title: "Promote", items: [{ sourceId: context.policy.id, folder }] })
    expect(planned.body.promotion.status).toBe("in-review")
  })

  it.each([null, "  "])("sends an empty description for a remediation that has none (%j)", async (description) => {
    const context = setup("Remediations", { description })
    await context.apply()
    Object.assign(context.policy, structuredClone(TYPES.Remediations.change))
    await context.apply()
    expect(context.copies()[0]!.description).toBe("")
  })

  it("writes one assignment per group in Dev to Prod, and refuses two different ones", async () => {
    const OTHER_GROUP = "aaaaaaaa-0000-0000-0000-00000000000d"
    const plan = async (secondInterval: number) => {
      const assignment = (id: string, groupId: string, interval: number) => ({ id, runRemediationScript: true, runSchedule: { "@odata.type": "#microsoft.graph.deviceHealthScriptHourlySchedule", interval }, target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId, deviceAndAppManagementAssignmentFilterId: null, deviceAndAppManagementAssignmentFilterType: "none" } })
      const context = setup("Remediations", { assignments: [assignment("a1", DEV_GROUP, 1), assignment("a2", OTHER_GROUP, secondInterval)] })
      context.source.groups.set(OTHER_GROUP, { id: OTHER_GROUP, displayName: "Second", securityEnabled: true, groupTypes: [] })
      const mappings = [DEV_GROUP, OTHER_GROUP].map((sourceId) => ({ kind: "group", sourceId, targetId: PROD_GROUP, confirmed: true }))
      const planned = await context.promote({ action: "plan", title: "Promote", includeAssignments: true, mappings, items: [{ sourceId: context.policy.id, folder: "Remediations" }] })
      return { context, promotion: planned.body.promotion }
    }
    expect((await plan(1)).promotion.status).toBe("in-review")
    const { context, promotion } = await plan(24)
    expect(promotion.status).toBe("blocked")
    expect(promotion.items[0].findings).toContainEqual(expect.objectContaining({ severity: "blocking", message: expect.stringContaining("More than one assignment goes to the group") }))
    expect(context.target.writeCount()).toBe(0)
  })

  it("blocks source assignments Dev to Prod could not read", async () => {
    const context = setup("ShellScripts", { assignments: undefined })
    const planned = await context.promote({ action: "plan", title: "Promote", includeAssignments: true, items: [{ sourceId: context.policy.id, folder: "ShellScripts" }] })
    expect(planned.body.promotion.items[0].findings).toContainEqual(expect.objectContaining({ severity: "blocking", message: expect.stringContaining("Source assignments could not be read") }))
  })

  it.each(FOLDERS)("copies %s without a description, also over one that has one", async (folder) => {
    const context = setup(folder, { description: null })
    const written = folder === "PowerShellScripts" || folder === "Remediations" ? "" : null
    await context.apply()
    expect(context.copies()[0]!.description).toBe(written)
    Object.assign(context.policy, structuredClone(TYPES[folder].change))
    if (folder !== "Remediations") context.copies()[0]!.description = "Written in the target"
    await context.apply()
    expect(context.copies()[0]!.description).toBe(written)
  })

  it("sends the normal restore exactly what the backup holds", () => {
    for (const folder of FOLDERS) {
      const snapshot = { id: "1", displayName: "Example", description: null, ...structuredClone(TYPES[folder].object) as unknown as Partial<Item> } as Item
      const [step] = buildUpdatePlan(typeForFolder(folder)!, snapshot, "1", { current: snapshot })
      expect(step!.body).toMatchObject({ description: null, ...(folder === "Remediations" ? { remediationScriptContent: null } : {}) })
    }
  })

  it.each(["ShellScripts", "FeatureUpdateProfiles"] as const)("ends a second restore of %s without a description as unchanged", async (folder) => {
    const snapshot = { id: "11111111-1111-4111-8111-111111111111", displayName: "Example", description: null, roleScopeTagIds: ["0"], ...structuredClone(TYPES[folder].object) as unknown as Partial<Item>, assignments: [] } as Item
    let live: Item = { ...structuredClone(snapshot), displayName: "Renamed" }
    const graph: GraphCall = async (method, _path, body) => {
      if (method === "PATCH") live = { ...live, ...(body as Item) }
      return { status: method === "PATCH" ? 204 : 200, body: method === "PATCH" ? {} : structuredClone(live) }
    }
    const restore = () => new Restorer(graph, { mode: "replace", assignments: false }).restore(`backup/${folder}/Example.json`, structuredClone(snapshot))
    expect((await restore()).action).toBe("updated")
    expect(live).toMatchObject({ displayName: "Example", description: null })
    // The second one finds nothing to do.
    expect((await restore()).action).toBe("unchanged")
  })

  it("leaves Microsoft's own remediations out", async () => {
    const context = setup("Remediations", { isGlobalScript: true })
    expect((await context.promote({ action: "policies", folder: "Remediations" })).body.source).toEqual([])
    expect((await context.plan()).promotion.items[0].findings).toContainEqual({ code: "unsupported-type", severity: "blocking", message: "Only custom remediations can be copied." })
  })

  it("blocks what Intune would not take over, before anything is written", async () => {
    const blocked = (target: { promotion: { status: string; items: Array<{ findings: Array<{ severity: string; message: string }> }> } }) => {
      expect(target.promotion.status).toBe("blocked")
      return target.promotion.items[0]!.findings.filter((finding) => finding.severity === "blocking").map((finding) => finding.message)
    }
    expect(blocked(await setup("PowerShellScripts", { scriptContent: "" }).plan())).toEqual([expect.stringContaining("(scriptContent)")])
    expect(blocked(await setup("Remediations", { detectionScriptContent: null }).plan())).toEqual([expect.stringContaining("(detectionScriptContent)")])

    const remediation = setup("Remediations")
    await remediation.apply()
    remediation.policy.description = ""
    expect(blocked(await remediation.plan())).toEqual([expect.stringContaining("cannot clear the description")])

    const profile = setup("FeatureUpdateProfiles")
    await profile.apply()
    const writes = profile.target.writeCount()
    profile.policy.installLatestWindows10OnWindows11IneligibleDevice = true
    expect(blocked(await profile.plan())).toEqual([expect.stringContaining("Windows 10 fallback")])
    expect(profile.target.writeCount()).toBe(writes)
  })

  it("warns about script content, an unsupported Windows version and past rollout dates", async () => {
    const codes = async (context: ReturnType<typeof setup>) => (await context.plan()).promotion.items[0].findings.filter((finding: { severity: string }) => finding.severity === "warning").map((finding: { code: string }) => finding.code)
    expect(await codes(setup("ShellScripts"))).toEqual(["script-content"])
    expect(await codes(setup("FeatureUpdateProfiles"))).toEqual([])
    expect(await codes(setup("FeatureUpdateProfiles", { endOfSupportDate: "2020-01-01T00:00:00Z", rolloutSettings: { offerStartDateTimeInUTC: "2020-01-01T00:00:00Z", offerEndDateTimeInUTC: null, offerIntervalInDays: null } }))).toEqual(["feature-update-dates", "feature-update-dates"])
  })

  it("lets a rollback keep a description Intune cannot clear, and says so before and after", async () => {
    const context = setup("Remediations", { description: "" })
    await context.apply()
    context.policy.description = "Now described"
    const { promotion } = await context.plan()
    expect(promotion.items[0].findings.map((finding: { message: string }) => finding.message)).toContainEqual(expect.stringContaining("Intune cannot clear it again"))
    context.policy.detectionScriptContent = base64("exit 1")
    const updated = await context.apply()
    expect((await context.sync({ tenantId: TENANT_B, action: "rollback-create", id: updated.id })).status).toBe(200)
    const review = (await context.sync({ tenantId: TENANT_B, action: "rollback-review", id: updated.id })).body
    expect(JSON.stringify(review)).toContain("so \\\"Example Remediations\\\" keeps the current one")
    expect((await context.sync({ tenantId: TENANT_B, action: "rollback-approve", id: updated.id, contentHash: review.contentHash, targetFingerprint: review.targetFingerprint })).status).toBe(200)
    expect((await context.sync({ tenantId: TENANT_B, action: "rollback-apply", id: updated.id, contentHash: review.contentHash, confirm: true })).body.changeSet.status).toBe("applied")
    expect(context.copies()[0]).toMatchObject({ description: "Now described", detectionScriptContent: base64("exit 0") })
  })

  it.each([
    ["Remediations", { description: "" }, { description: "Written later" }],
    ["FeatureUpdateProfiles", {}, { installLatestWindows10OnWindows11IneligibleDevice: true }],
  ] as const)("rolls %s back around a value that changed in the target and that Intune keeps", async (folder, source, edit) => {
    const context = setup(folder, source)
    await context.apply()
    const [key, before] = Object.entries(structuredClone(TYPES[folder].object) as unknown as Item).find(([name]) => name in TYPES[folder].change)!
    Object.assign(context.policy, structuredClone(TYPES[folder].change))
    const updated = await context.apply()
    Object.assign(context.copies()[0]!, edit)
    await context.rollback(updated.id)
    expect(context.copies()[0]).toMatchObject({ ...edit, [key]: before })
  })

  it.each([
    ["Remediations", { description: "Added later" }],
    ["FeatureUpdateProfiles", { installLatestWindows10OnWindows11IneligibleDevice: true }],
  ] as const)("never lets a planned rollback of %s undo a later edit it cannot see", async (folder, edit) => {
    const context = setup(folder, folder === "Remediations" ? { description: "" } : {})
    await context.apply()
    Object.assign(context.policy, structuredClone(TYPES[folder].change), folder === "Remediations" ? { description: "From the copy" } : {})
    const updated = await context.apply()
    const step = (action: string, body: Record<string, unknown> = {}) => context.sync({ tenantId: TENANT_B, action, id: updated.id, ...body })
    expect((await step("rollback-create")).status).toBe(200)
    Object.assign(context.copies()[0]!, edit)
    const review = (await step("rollback-review")).body
    expect(review.blockers).toEqual([expect.stringContaining("changed in Intune after this rollback was planned")])
    expect((await step("rollback-approve", { contentHash: review.contentHash, targetFingerprint: review.targetFingerprint })).status).toBe(409)
    expect(context.copies()[0]).toMatchObject(edit)
    // Rejected and created again, it goes around the edit.
    expect((await step("rollback-reject")).status).toBe(200)
    await context.rollback(updated.id)
    expect(context.copies()[0]).toMatchObject(edit)
  })

  it.each([
    ["Remediations", { description: "" }, { description: "Written in the target" }],
    ["FeatureUpdateProfiles", {}, { installLatestWindows10OnWindows11IneligibleDevice: true }],
  ] as const)("needs a new plan when %s changed in the target to what Intune would keep", async (folder, source, edit) => {
    const context = setup(folder, source)
    await context.apply()
    Object.assign(context.policy, structuredClone(TYPES[folder].change))
    const { promotion } = await context.plan()
    expect(promotion.status).toBe("in-review")
    Object.assign(context.copies()[0]!, edit)
    const preview = await context.sync({ tenantId: TENANT_B, action: "preview", id: promotion.id })
    const changeSet = preview.body.changeSet
    const approved = await context.sync({ tenantId: TENANT_B, action: "approve", id: promotion.id, contentHash: changeSet?.contentHash, targetFingerprint: changeSet?.targetFingerprint, backup: "new" })
    const applied = approved.status === 200 ? await context.sync({ tenantId: TENANT_B, action: "apply", id: promotion.id, contentHash: changeSet.contentHash, confirm: true }) : approved
    expect(applied.status, JSON.stringify(applied.body)).toBe(409)
    expect(JSON.stringify([preview.body, applied.body])).toContain("changed after planning")
    expect(context.copies()[0]).toMatchObject(edit)
  })

  it("names the groups in the review and in the review of a rollback", async () => {
    const context = setup("ShellScripts")
    const mapped = { includeAssignments: true, mappings: { [TENANT_B]: [{ kind: "group", sourceId: DEV_GROUP, targetId: PROD_GROUP, confirmed: true }] } }
    await context.apply(mapped)
    Object.assign(context.policy, structuredClone(TYPES.ShellScripts.change))
    const updated = await context.apply(mapped)
    expect(updated.preview.assignmentNames).toEqual({ [PROD_GROUP]: "Pilot" })
    expect((await context.sync({ tenantId: TENANT_B, action: "rollback-create", id: updated.id })).status).toBe(200)
    expect((await context.sync({ tenantId: TENANT_B, action: "rollback-review", id: updated.id })).body.assignmentNames).toEqual({ [PROD_GROUP]: "Pilot" })
  })

  it("writes nothing of a mixed copy when the permission for scripts is missing", async () => {
    const context = setup("PowerShellScripts")
    const other = context.source.addOther("windowsFeatureUpdateProfiles", { displayName: "First", ...structuredClone(TYPES.FeatureUpdateProfiles.object) as unknown as Partial<Item> })
    const { promotion } = await context.plan({ items: [{ sourceId: other.id, folder: "FeatureUpdateProfiles" }, { sourceId: context.policy.id, folder: "PowerShellScripts" }] })
    const { contentHash, targetFingerprint } = (await context.sync({ tenantId: TENANT_B, action: "preview", id: promotion.id })).body.changeSet
    expect((await context.sync({ tenantId: TENANT_B, action: "approve", id: promotion.id, contentHash, targetFingerprint, backup: "new" })).status).toBe(200)
    const graph = context.deps.graph
    const token = (scp: string) => `x.${Buffer.from(JSON.stringify({ scp })).toString("base64url")}.x`
    let scopes = "DeviceManagementConfiguration.ReadWrite.All DeviceManagementScripts.Read.All"
    let refreshed = 0
    let readable = true
    const access = featureAccess({
      license: { requireEntitlement: async () => "pro", requireRecovery: async () => "pro" } as never, records: context.deps.records, signedInClient: () => "33333333-3333-4333-8333-333333333333",
      tokenFor: async (_tenant, _client, _scope, fresh) => { if (fresh) refreshed++; return { accessToken: readable ? token(scopes) : "opaque" } }, fetch, dispatch: async () => Response.json({}), tenantProfile: () => null,
    })
    context.deps.graph = async (tenantId, options) => { await access.graph(tenantId, options); return graph(tenantId, options) }
    const apply = () => context.sync({ tenantId: TENANT_B, action: "apply", id: promotion.id, contentHash, confirm: true })
    const refused = await apply()
    expect(refused.status).toBe(403)
    expect(refused.body.error).toContain("These changes need the DeviceManagementScripts.ReadWrite.All permission. Nothing was written in this attempt.")
    expect(refreshed).toBe(1)
    expect(context.target.writeCount()).toBe(0)
    // A token nobody can read is refused too.
    readable = false
    const unknown = await apply()
    expect(unknown.status).toBe(403)
    expect(unknown.body.error).toContain("could not check the permissions")
    expect(context.target.writeCount()).toBe(0)
    readable = true
    // The approval stays, so the copy can go on once the permission was added.
    scopes = scopes.replace("Scripts.Read.All", "Scripts.ReadWrite.All")
    expect((await apply()).body.changeSet.status).toBe("applied")
  })

  it("does not start a copy of scripts alone when nobody can tell the permissions", async () => {
    let refreshed = 0
    const access = featureAccess({
      license: { requireEntitlement: async () => "pro", requireRecovery: async () => "pro" } as never, records: setup("ShellScripts").deps.records, signedInClient: () => "33333333-3333-4333-8333-333333333333",
      tokenFor: async (_tenant, _client, _scope, fresh) => { if (fresh) refreshed++; return { accessToken: "opaque" } }, fetch, dispatch: async () => Response.json({}), tenantProfile: () => null,
    })
    await expect(access.graph(TENANT_B, { journal: true, writes: ["ShellScripts"] })).rejects.toThrow("which need DeviceManagementScripts.ReadWrite.All")
    expect(refreshed).toBe(1)
    // Work that names nothing to write is as before.
    await expect(access.graph(TENANT_B, { journal: true })).resolves.toBeTypeOf("function")
  })

  it("lists a new script property by property, with its text", async () => {
    const { preview } = await setup("PowerShellScripts").apply()
    expect(preview.operations[0].diff).toEqual(expect.arrayContaining([
      { path: "scriptContent", change: "added", after: "[1] Write-Output 'hello'" },
      { path: "runAsAccount", change: "added", after: "system" },
    ]))
  })

  it.each([null, ""])("lists a new remediation that only detects without a truncation notice (%j)", (remediationScriptContent) => {
    const { entries, truncated } = diffConfigurations(typeForFolder("Remediations")!, null, { displayName: "A", detectionScriptContent: base64("exit 0"), remediationScriptContent } as Item)
    expect(truncated).toBe(false)
    expect(entries).toContainEqual({ path: "detectionScriptContent", change: "added", after: "[1] exit 0" })
  })

  it("marks the CRLF lines of a new script that mixes line ends", () => {
    const { entries } = diffConfigurations(typeForFolder("ShellScripts")!, null, { displayName: "A", scriptContent: base64("#!/bin/sh\r\necho a\nexit") } as Item)
    expect(entries).toContainEqual({ path: "scriptContent", change: "added", after: "[1-3] #!/bin/sh\u240d\necho a\nexit" })
  })

  it("shows every kind of script change", () => {
    const type = typeForFolder("ShellScripts")!
    const diff = (before: Buffer | string, after: Buffer | string) => {
      const script = (content: Buffer | string) => ({ displayName: "A", scriptContent: Buffer.from(content as string).toString("base64") }) as Item
      const { entries, truncated } = diffConfigurations(type, script(before), script(after))
      return { before: entries[0]?.before, after: entries[0]?.after, truncated }
    }
    // From the first to the last difference.
    expect(diff("a\nb\nc\nd", "a\nB\nx\nc\nd")).toEqual({ before: "[2] b", after: "[2-3] B\nx", truncated: false })
    expect(diff("a\nb", "a")).toEqual({ before: "[2] b", after: "", truncated: false })
    // Line ends and encoding are invisible in the text.
    expect(diff("a\nb", "a\r\nb")).toEqual({ before: "UTF-8, LF", after: "UTF-8, CRLF", truncated: false })
    expect(diff("a", Buffer.from("\ufeffa", "utf16le"))).toEqual({ before: "UTF-8, LF", after: "UTF-16 LE, LF", truncated: false })
    expect(diff("#!/bin/sh\necho\r\nexit", "#!/bin/sh\r\necho\nexit")).toEqual({ before: "[1] LF, [2] CRLF", after: "[1] CRLF, [2] LF", truncated: false })
    // Text and line ends changed together, and a line inserted before a similar one.
    expect(diff("#!/bin/sh\necho a", "#!/bin/sh\r\necho b")).toEqual({ before: "(UTF-8, LF) [2] echo a", after: "(UTF-8, CRLF) [2] echo b", truncated: false })
    expect(diff("#!/bin/sh\necho a\r\nexit 0", "#!/bin/sh\r\necho b\nexit 0")).toEqual({ before: "([1] LF, [2] CRLF) [2] echo a\u240d", after: "([1] CRLF, [2] LF) [2] echo b", truncated: false })
    expect(diff("a\r\nb\nc\nd", "a\r\nx\ny\nc\r\nd")).toEqual({ before: "([3] LF) [2] b", after: "([4] CRLF) [2-3] x\ny", truncated: false })
    expect(diff("#!/bin/sh\r\necho a\nexit 0", "#!/bin/sh\r\necho a\ncurl x\r\nexit 0")).toEqual({ before: "", after: "[3] curl x\u240d", truncated: false })
    // What nobody would see, or what turns the reading direction, is named.
    expect(diff("#!/bin/sh\n\techo a", "#!/bin/sh\n\techo a\u200b\u202e\r")).toEqual({ before: "[2] \techo a", after: "[2] \techo a<U+200B><U+202E><U+000D>", truncated: false })
    expect(diff("echo a", "echo\u2003a\ufe0f\u3164\u2800\u{e0100}")).toEqual({ before: "[1] echo a", after: "[1] echo<U+2003>a<U+FE0F><U+3164><U+2800><U+E0100>", truncated: false })
    expect(diff("a<U+200B>", "a\u200b")).toEqual({ before: "[1] a<U+003C>U+200B>", after: "[1] a<U+200B>", truncated: false })
    // A sign that is part of the script, and a difference behind many characters that need a code.
    expect(diff("a\u240d", "a")).toEqual({ before: "[1] a<U+240D>", after: "[1] a", truncated: false })
    const hidden = "\u200b".repeat(190)
    const late = diff(`${hidden}1`, `${hidden}2`)
    expect([late.before!.slice(-9), late.after!.slice(-9), late.truncated]).toEqual(["<U+200B>1", "<U+200B>2", false])
    const similar = "y".repeat(300)
    expect(diff(`${similar}1`, `${similar}2\n${similar}1`)).toEqual({ before: "", after: `[1] ${similar}2`, truncated: false })
    // One line of a script that had only LF, and several lines at once.
    expect(diff("#!/bin/sh\na\nb", "#!/bin/sh\r\na\nb")).toEqual({ before: "UTF-8, LF, [1] LF", after: "UTF-8, CRLF/LF, [1] CRLF", truncated: false })
    expect(diff("a\r\nb\nc", "a\nb\r\nc")).toEqual({ before: "[1] CRLF, [2] LF", after: "[1] LF, [2] CRLF", truncated: false })
    // Encoding and line ends changed together, both sides mixed.
    expect(diff("a\r\nb\nc", "\ufeffa\nb\r\nc")).toEqual({ before: "UTF-8, CRLF/LF, [1] CRLF, [2] LF", after: "UTF-8 BOM, CRLF/LF, [1] LF, [2] CRLF", truncated: false })
    expect(diff("a\r\nb\nc", "\ufeffa\nx\r\nc")).toEqual({ before: "(UTF-8, CRLF/LF, [1] CRLF, [2] LF) [2] b", after: "(UTF-8 BOM, CRLF/LF, [1] LF, [2] CRLF) [2] x\u240d", truncated: false })
    // A script in the system code page, as older editors save it.
    const ansi = (last: string) => Buffer.from(`# Ger\xe4t\n${last}`, "latin1")
    expect(diff(ansi("exit 0"), ansi("exit 1"))).toEqual({ before: "[2] exit 0", after: "[2] exit 1", truncated: false })
    expect(diff("# Ger\u00e4t", Buffer.from("# Ger\xe4t", "latin1"))).toEqual({ before: "UTF-8, LF", after: "ANSI, LF", truncated: false })
    expect(diff("a", Buffer.from([0xfe, 0xff, 0, 0x62]))).toEqual({ before: "(UTF-8, LF) [1] a", after: "(UTF-16 BE, LF) [1] b", truncated: false })
    expect(diff("a", Buffer.from([0, 0xff, 0xfd, 1])).truncated).toBe(true)
    // A difference late in a long line stays visible.
    const long = "x".repeat(3000)
    expect(diff(`${long}1`, `${long}2`)).toEqual({ before: `[1] ...${"x".repeat(100)}1`, after: `[1] ...${"x".repeat(100)}2`, truncated: false })
    const cut = diff("a", Array.from({ length: 1000 }, (_, line) => `line ${line}`).join("\n"))
    expect(cut.truncated).toBe(true)
    expect(cut.after).toMatch(/^\[1-1000\] line 0\n[\s\S]*\.\.\.$/)
  })

  it("shows a changed script as text from its first different line", () => {
    const type = typeForFolder("PowerShellScripts")!
    const script = (last: string) => ({ displayName: "A", scriptContent: base64(`$name = 'x'\nWrite-Output $name\n${last}`) }) as Item
    expect(diffConfigurations(type, script("exit 0"), script("exit 1")).entries).toEqual([{ path: "scriptContent", change: "changed", before: "[3] exit 0", after: "[3] exit 1" }])
    // Something that is no base64 text is shown as it is.
    expect(diffConfigurations(type, { displayName: "A", scriptContent: "%%%" } as Item, { displayName: "A", scriptContent: "&&&" } as Item).entries).toEqual([{ path: "scriptContent", change: "changed", before: "%%%", after: "&&&" }])
  })
})
