import { describe, expect, it } from "vitest"
import { routes as promotionRoutes } from "../src/main/features/promotion"
import { routes as syncRoutes } from "../src/main/features/sync"
import { diffConfigurations } from "../src/main/features/change-sets/model"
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
  return { source, target, policy, copies, plan, apply, rollback, promote, sync }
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

  it.each(FOLDERS)("offers and plans %s in Dev to Prod", async (folder) => {
    const context = setup(folder)
    expect((await context.promote({ action: "policies", folder })).body.source).toEqual([expect.objectContaining({ id: context.policy.id, folder })])
    const planned = await context.promote({ action: "plan", title: "Promote", items: [{ sourceId: context.policy.id, folder }] })
    expect(planned.body.promotion.status).toBe("in-review")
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
    expect(blocked(await setup("PowerShellScripts", { scriptContent: "" }).plan())).toEqual(["Intune did not return the script."])
    expect(blocked(await setup("Remediations", { detectionScriptContent: null }).plan())).toEqual(["Intune did not return the detection script."])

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

  it("shows a changed script as text from its first different line", () => {
    const type = typeForFolder("PowerShellScripts")!
    const script = (last: string) => ({ displayName: "A", scriptContent: base64(`$name = 'x'\nWrite-Output $name\n${last}`) }) as Item
    expect(diffConfigurations(type, script("exit 0"), script("exit 1")).entries).toEqual([{ path: "scriptContent", change: "changed", before: "(line 3) exit 0", after: "(line 3) exit 1" }])
    // Something that is no base64 text is shown as it is.
    expect(diffConfigurations(type, { displayName: "A", scriptContent: "%%%" } as Item, { displayName: "A", scriptContent: "&&&" } as Item).entries).toEqual([{ path: "scriptContent", change: "changed", before: "%%%", after: "&&&" }])
  })
})
