import { describe, expect, it } from "vitest"
import { ApiHost } from "../src/main/api/host"
import { AccessGate } from "../src/main/managed-backup/gate"
import type { ManagedStatus } from "../src/shared/managed-backup"
import { effectiveRights, WORKLOADS, type Assignment } from "../src/shared/managed-access"
import { routes } from "../src/main/features/drills"
import { DOMAINS } from "../src/main/features/domains"
import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import type { DrillRecord } from "../src/shared/intune/drill"
import type { Item } from "../src/shared/intune/registry"
import { requiredFeatures } from "../src/main/api/plan-gates"
import { tenantWriteTargets } from "../src/shared/tenant-writes"
import { allows } from "../src/shared/plans"
import { call, fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"
import { pdfText } from "./pdf-text"

const BACKUP = "backup-2026-11-28-080000"
const PATH_A = `${BACKUP}/DeviceConfigurations/Wifi.json`
const PATH_B = `${BACKUP}/CompliancePolicies/Windows.json`
const COPY_A = "aaaaaaaa-0000-4000-8000-000000000001"
const COPY_B = "aaaaaaaa-0000-4000-8000-000000000002"

const snapshotA = { id: "src-a", displayName: "Wifi", "@odata.type": "#microsoft.graph.windowsWifiConfiguration", ssid: "corp", roleScopeTagIds: ["5"], assignments: [{ id: "x", target: {} }], createdDateTime: "2025-01-01T00:00:00Z" }
const snapshotB = { id: "src-b", displayName: "Windows", "@odata.type": "#microsoft.graph.windows10CompliancePolicy", passwordRequired: true, password: "should-not-leak", roleScopeTagIds: ["0"] }

/** A Graph fake holding live objects by collection path and ID; records every request. */
function fakeGraph(objects: Record<string, Item>, options: { deleteStatus?: number } = {}) {
  const requests: Array<{ method: string; path: string }> = []
  const graph: GraphCall = async (method, path): Promise<{ status: number; body: Item }> => {
    requests.push({ method, path })
    const bare = path.split("?")[0]!
    const key = Object.keys(objects).find((entry) => bare === entry || bare.startsWith(`${entry}/`))
    if (method === "DELETE") {
      if (!key || bare !== key) return { status: 404, body: { error: { message: "Not found" } } }
      delete objects[key]
      return { status: options.deleteStatus ?? 204, body: {} }
    }
    if (!key) return { status: 404, body: { error: { code: "ResourceNotFound", message: "Not found" } } }
    if (bare !== key) return { status: 200, body: { value: [] } }
    return { status: 200, body: structuredClone(objects[key]!) }
  }
  return { graph, requests, objects }
}

function setup(options: { plans?: Record<string, "community" | "pro" | "msp">; live?: Record<string, Item>; restore?: (body: Record<string, unknown>) => Response; backupStatus?: string } = {}) {
  const live = fakeGraph(options.live ?? {
    [`deviceManagement/deviceConfigurations/${COPY_A}`]: { ...snapshotA, id: COPY_A, displayName: "[Drill] Wifi", roleScopeTagIds: ["5"], assignments: [], createdDateTime: "2026-11-29T10:00:00Z" },
    [`deviceManagement/deviceCompliancePolicies/${COPY_B}`]: { ...snapshotB, id: COPY_B, displayName: "[Drill] Windows", passwordRequired: false, password: "other-secret" },
  })
  const apiCalls: Array<{ path: string; tenant: string; body: Record<string, unknown> }> = []
  let clock = Date.parse("2026-11-29T10:00:00Z")
  const deps = fakeDeps({
    plans: options.plans ?? { [TENANT_A]: "pro" },
    now: () => new Date((clock += 1000)),
    graph: () => live.graph,
    appVersion: () => "0.6.0",
    api: async (path, tenant, body = {}) => {
      apiCalls.push({ path, tenant, body })
      if (path === "/api/list-backups") return Response.json({ backups: [{ id: BACKUP, timestamp: "2026-11-28T08:00:00Z", status: options.backupStatus ?? "Success" }] })
      if (path === "/api/restore-preview") return Response.json({ items: [
        { path: PATH_A, folder: "DeviceConfigurations", name: "Wifi", snapshot: snapshotA },
        { path: PATH_B, folder: "CompliancePolicies", name: "Windows", snapshot: snapshotB },
      ] })
      if (path === "/api/restore-backup") return options.restore?.(body) ?? Response.json({ success: true, details: { duration: 4, results: [
        { success: true, path: PATH_A, action: "created", policyId: COPY_A, policyName: "[Drill] Wifi" },
        { success: true, path: PATH_B, action: "created", policyId: COPY_B, policyName: "[Drill] Windows" },
      ] } })
      if (path === "/api/audit/log") return Response.json({ success: true })
      return Response.json({ error: "not faked" }, { status: 501 })
    },
  })
  return { deps, api: routes(deps), apiCalls, live }
}

const run = (api: ReturnType<typeof routes>, body: Record<string, unknown> = {}) =>
  call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "run", backupId: BACKUP, paths: [PATH_A, PATH_B], ...body })

describe("recovery drill plan gate", () => {
  it("is a Pro feature, and a drill into another tenant also needs MSP", () => {
    expect(allows("community", "recoveryDrill")).toBe(false)
    expect(allows("pro", "recoveryDrill")).toBe(true)
    expect(requiredFeatures("/api/recovery-drill", { action: "run" })).toEqual(["recoveryDrill"])
    expect(requiredFeatures("/api/recovery-drill", { action: "run", targetTenants: [{ tenantId: TENANT_B }] })).toEqual(["recoveryDrill", "bulkActions"])
    // Deleting a drill's own copies stays possible after a downgrade, also for another tenant.
    expect(requiredFeatures("/api/recovery-drill", { action: "delete-copies" })).toEqual([])
    expect(requiredFeatures("/api/recovery-drill", { action: "delete-copies", targetTenants: [{ tenantId: TENANT_B }] })).toEqual([])
    // The prefix of drill copies belongs to the feature. Every plan may name its own copies.
    expect(requiredFeatures("/api/restore-backup", { restoreType: "selective", selectedPolicies: [{}], prefix: "[Drill]" })).toEqual(["recoveryDrill"])
    for (const prefix of ["[Restored]", "[Restore 2026-12]"]) {
      expect(requiredFeatures("/api/restore-backup", { restoreType: "selective", selectedPolicies: [{}], mode: "copy", prefix })).toEqual([])
    }
    // Stored evidence stays readable after a downgrade.
    expect(requiredFeatures("/api/recovery-drill", { action: "get-pdf" })).toEqual([])
  })

  it("asks for the disclaimer of the tenant a drill writes to", () => {
    expect(tenantWriteTargets("/api/recovery-drill", { tenantId: TENANT_A, action: "run" })).toEqual([TENANT_A])
    expect(tenantWriteTargets("/api/recovery-drill", { tenantId: TENANT_A, action: "run", targetTenants: [{ tenantId: TENANT_B }] })).toEqual([TENANT_B])
    expect(tenantWriteTargets("/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies" })).toEqual([TENANT_A])
    expect(tenantWriteTargets("/api/recovery-drill", { tenantId: TENANT_A, action: "get-pdf" })).toEqual([])
    // An empty or malformed target list still asks for the disclaimer of the tenant itself.
    expect(tenantWriteTargets("/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", targetTenants: [] })).toEqual([TENANT_A])
    expect(tenantWriteTargets("/api/recovery-drill", { tenantId: TENANT_A, action: "run", targetTenants: "x" })).toEqual([TENANT_A])
  })

  it("refuses Community and keeps another tenant for MSP", async () => {
    const community = setup({ plans: { [TENANT_A]: "community" } })
    expect((await run(community.api)).status).toBe(402)
    expect(community.apiCalls).toHaveLength(0)
    const pro = setup({ plans: { [TENANT_A]: "pro", [TENANT_B]: "pro" } })
    // The route checks the target's plan for the drill; planGuard adds bulkActions in the app.
    const answer = await run(pro.api, { targetTenants: [{ tenantId: TENANT_B }] })
    expect(answer.status).toBe(200)
    expect(pro.apiCalls.find((entry) => entry.path === "/api/restore-backup")!.body.targetTenants).toEqual([{ tenantId: TENANT_B, appId: "99999999-9999-9999-9999-999999999999" }])
  })
})

describe("running a drill", () => {
  it("restores unassigned [Drill] copies, times them and compares each copy with its backup", async () => {
    const { api, apiCalls, deps } = setup()
    const answer = await run(api)
    expect(answer.status).toBe(200)
    const restore = apiCalls.find((entry) => entry.path === "/api/restore-backup")!.body
    expect(restore).toMatchObject({ backupId: BACKUP, restoreType: "selective", mode: "copy", assignments: false, prefix: "[Drill]", selectedPolicies: [{ path: PATH_A }, { path: PATH_B }] })
    const drill = answer.body.drill as DrillRecord & { id: string; summary: Record<string, unknown> }
    expect(drill.status).toBe("completed")
    expect(drill.appVersion).toBe("0.6.0")
    expect(drill.operator).toBe("Admin")
    expect(drill.restoreReportedSeconds).toBe(4)
    expect(drill.restoreSeconds).toBeGreaterThan(0)
    expect(drill.totalSeconds).toBeGreaterThanOrEqual(drill.restoreSeconds!)
    const [a, b] = drill.items
    expect(a).toMatchObject({ newId: COPY_A, sourceId: "src-a", restoreOutcome: "created", verifyOutcome: "match", differences: [] })
    expect(b).toMatchObject({ newId: COPY_B, restoreOutcome: "created", verifyOutcome: "differs" })
    expect(b!.differences.map((entry) => entry.field)).toContain("passwordRequired")
    // Secrets never reach the record.
    expect(JSON.stringify(drill)).not.toContain("should-not-leak")
    expect(JSON.stringify(drill)).not.toContain("other-secret")
    expect(drill.summary).toMatchObject({ items: 2, created: 2, matched: 1, differs: 1, pendingCopies: 2, backupAgeHours: 26 })
    expect(deps.records.list(DOMAINS.recoveryDrills, TENANT_A)).toHaveLength(1)
  })

  it("reads scope tags as Default for a copy in another tenant", async () => {
    const { api } = setup({
      plans: { [TENANT_A]: "msp", [TENANT_B]: "msp" },
      live: { [`deviceManagement/deviceConfigurations/${COPY_A}`]: { ...snapshotA, id: COPY_A, displayName: "[Drill] Wifi", roleScopeTagIds: ["0"] } },
      restore: () => Response.json({ details: { duration: 1, results: [{ success: true, path: PATH_A, action: "created", policyId: COPY_A, targetTenantId: TENANT_B }] } }),
    })
    const answer = await run(api, { paths: [PATH_A], targetTenants: [{ tenantId: TENANT_B }] })
    expect(answer.body.drill.targetTenantId).toBe(TENANT_B)
    expect(answer.body.drill.items[0].verifyOutcome).toBe("match")
  })

  it("records failed restores and copies that cannot be found", async () => {
    const { api } = setup({
      live: {},
      restore: () => Response.json({ details: { duration: 2, results: [
        { success: true, path: PATH_A, action: "created", policyId: COPY_A },
        { success: false, path: PATH_B, error: "Graph refused the copy" },
      ] } }),
    })
    const drill = (await run(api)).body.drill
    expect(drill.items[0]).toMatchObject({ restoreOutcome: "created", verifyOutcome: "missing" })
    expect(drill.items[1]).toMatchObject({ restoreOutcome: "failed", restoreError: "Graph refused the copy", verifyOutcome: "notRestored", newId: null })
  })

  it("keeps a failed run as evidence and shows it", async () => {
    const { api, deps } = setup({ restore: () => Response.json({ error: "Storage unavailable" }, { status: 500 }) })
    const answer = await run(api)
    expect(answer.status).toBe(200)
    expect(answer.body.drill).toMatchObject({ status: "failed" })
    const [stored] = deps.records.list<DrillRecord>(DOMAINS.recoveryDrills, TENANT_A)
    expect(stored).toMatchObject({ status: "failed" })
    expect(stored!.error).toMatch(/Storage unavailable/)
  })

  it("records a drill whose backup cannot be read", async () => {
    const context = setup()
    const api = context.deps.api
    context.deps.api = async (path, tenant, body) => (path === "/api/list-backups" ? Response.json({ backups: [] }) : api(path, tenant, body))
    const answer = await run(context.api)
    expect(answer.body.drill).toMatchObject({ status: "failed", error: expect.stringMatching(/not found/) })
    expect(context.apiCalls.filter((entry) => entry.path === "/api/restore-backup")).toHaveLength(0)
  })

  it("accepts a backup that completed with warnings and records that it had warnings", async () => {
    const { api, apiCalls } = setup({ backupStatus: "CompletedWithWarnings" })
    const answer = await run(api)
    expect(answer.body.drill).toMatchObject({ status: "completed", backupHadWarnings: true })
    expect(apiCalls.filter((entry) => entry.path === "/api/restore-backup")).toHaveLength(1)
    expect(((await run(setup().api)).body.drill as DrillRecord).backupHadWarnings).toBe(false)
  })

  it.each(["Cancelled", "Failed", "Running", "incomplete", "unknown", ""])("refuses a %j backup before anything is restored", async (backupStatus) => {
    const { api, apiCalls } = setup({ backupStatus })
    const answer = await run(api)
    expect(answer.body.drill).toMatchObject({ status: "failed", error: expect.stringMatching(/needs a backup that finished/) })
    expect(apiCalls.filter((entry) => entry.path === "/api/restore-backup")).toHaveLength(0)
  })

  it("keeps the copy of a partial restore and of an approval after the create, so both can be deleted", async () => {
    const { api } = setup({
      restore: () => Response.json({ details: { duration: 2, results: [
        { success: false, partial: true, path: PATH_A, policyId: COPY_A, error: "The settings step failed" },
        { success: false, path: PATH_B, policyId: COPY_B, approval: { kind: "pending", code: "x" }, error: "Approval required" },
      ] } }),
    })
    const drill = (await run(api)).body.drill
    expect(drill.items[0]).toMatchObject({ newId: COPY_A, restoreOutcome: "partial", verifyOutcome: "match" })
    expect(drill.items[1]).toMatchObject({ newId: COPY_B, restoreOutcome: "approval" })
    expect(drill.summary.pendingCopies).toBe(2)
  })

  it("warns that an approval at the create can add a copy outside the drill", async () => {
    const { api } = setup({ restore: () => Response.json({ details: { results: [{ success: false, path: PATH_A, approval: { kind: "pending", code: "x" }, error: "Approval required" }] } }) })
    const drill = (await run(api, { paths: [PATH_A] })).body.drill
    expect(drill.items[0]).toMatchObject({ newId: null, restoreOutcome: "approval" })
    expect(drill.items[0].restoreError).toMatch(/outside this drill/)
  })

  it("stores each copy ID while the restore runs and closes an interrupted drill", async () => {
    const { startProgress } = await import("../src/portal/lib/policies/restore-progress")
    const { recoverInterrupted } = await import("../src/main/features/drills")
    let release!: () => void
    const context = setup({ restore: () => Response.json({ details: { results: [] } }) })
    const api = context.deps.api
    context.deps.api = async (path, tenant, body) => {
      if (path !== "/api/restore-backup") return api(path, tenant, body)
      const progress = startProgress(String(body!.progressId), 2)
      progress.results.push({ success: true, path: PATH_A, action: "created", policyId: COPY_A })
      await new Promise<void>((resolve) => { release = resolve })
      return Response.json({ details: { results: [] } })
    }
    const pending = run(context.api, { progressId: "drill-progress-0001" })
    await new Promise((resolve) => setTimeout(resolve, 600))
    const [during] = context.deps.records.list<DrillRecord>(DOMAINS.recoveryDrills, TENANT_A)
    expect(during).toMatchObject({ status: "running" })
    expect(during!.items[0]!.newId).toBe(COPY_A)
    // A drill running in this process is never closed as interrupted.
    expect(recoverInterrupted(context.deps)).toBe(0)
    release()
    await pending
    // A record left "running" by a closed app is closed on the next start, keeping its copy deletable.
    context.deps.records.update<DrillRecord>(DOMAINS.recoveryDrills, TENANT_A, during!.id, (current) => ({ ...current, status: "running" }), { actor: null, reason: "Simulated crash" })
    expect(recoverInterrupted(context.deps)).toBe(1)
    const [closed] = context.deps.records.list<DrillRecord>(DOMAINS.recoveryDrills, TENANT_A)
    expect(closed).toMatchObject({ status: "failed" })
    expect(closed!.error).toMatch(/app closed/)
    expect(closed!.items[0]!.newId).toBe(COPY_A)
  })

  it("stores a copy ID as soon as Graph returns it, before the item's later steps finish", async () => {
    const { startProgress } = await import("../src/portal/lib/policies/restore-progress")
    let release!: () => void
    const context = setup()
    const api = context.deps.api
    context.deps.api = async (path, tenant, body) => {
      if (path !== "/api/restore-backup") return api(path, tenant, body)
      // The copy of B exists, but its settings step is still running when the app would close.
      const progress = startProgress(String(body!.progressId), 2)
      progress.created.push({ path: PATH_B, policyId: COPY_B, policyName: "[Drill] Windows" })
      await new Promise<void>((resolve) => { release = resolve })
      return api(path, tenant, body)
    }
    const pending = run(context.api, { progressId: "drill-progress-0002" })
    await new Promise((resolve) => setTimeout(resolve, 600))
    const [during] = context.deps.records.list<DrillRecord>(DOMAINS.recoveryDrills, TENANT_A)
    expect(during!.items[1]).toMatchObject({ newId: COPY_B, copyName: "[Drill] Windows", restoreOutcome: "partial" })
    expect(during!.items[0]!.newId).toBeNull()
    release()
    const drill = (await pending).body.drill
    // The finished result replaces the early entry.
    expect(drill.items[1]).toMatchObject({ newId: COPY_B, restoreOutcome: "created", restoreError: null })
  })

  it("refuses items outside Intune configuration, too many items and foreign paths", async () => {
    const { api, apiCalls } = setup()
    expect((await run(api, { paths: [`${BACKUP}/ConditionalAccessPolicies/Block.json`] })).body.error).toMatch(/Intune configuration only/)
    expect((await run(api, { paths: [`${BACKUP}/MultiAdminApprovalPolicies/Approvals.json`] })).body.error).toMatch(/acts on the tenant/)
    expect((await run(api, { paths: [`${BACKUP}/CompliancePolicySettings/Settings.json`] })).status).toBe(400)
    expect((await run(api, { paths: Array.from({ length: 51 }, (_, index) => `${BACKUP}/DeviceConfigurations/P${index}.json`) })).body.error).toMatch(/at most 50/)
    expect((await run(api, { paths: ["other-backup/DeviceConfigurations/Wifi.json"] })).status).toBe(400)
    expect((await run(api, { paths: [PATH_A, PATH_A] })).status).toBe(400)
    expect((await run(api, { backupId: "../x" })).status).toBe(400)
    expect(apiCalls.filter((entry) => entry.path === "/api/restore-backup")).toHaveLength(0)
  })
})

describe("deleting drill copies", () => {
  async function ran(options: Parameters<typeof setup>[0] = {}) {
    const context = setup(options)
    const drill = (await run(context.api)).body.drill as DrillRecord & { id: string }
    return { ...context, drill }
  }

  it("admits legacy evidence only under a full view and still requires restore to delete copies", async () => {
    const { api, drill, live } = await ran()
    function caller(role: Assignment["role"], workloads: Assignment["workloads"], raw?: Assignment["workloads"]) {
      const grants: Assignment[] = [{ sid: TENANT_A, role, workloads }]
      if (raw) grants.push({ sid: TENANT_A, role: "viewer", workloads: raw, sensitive: ["raw.export"] })
      const rights = effectiveRights(grants, [TENANT_A])
      const gate = new AccessGate({ enabled: true, mode: async () => "roles", tenants: () => [TENANT_A],
        selection: () => ({ services: ["intune"] }), jobTenant: () => undefined,
        read: async () => ({ mode: "roles", protocolVersion: 2, schemaVersion: 3, serviceVersion: "1.0", account: "shared", rights } as ManagedStatus) })
      const host = new ApiHost({ routes: api, guard: (req, meta) => gate.guard(req, meta.trigger, meta) })
      return (action: string, drillId = drill.id) => host.dispatch(new Request("https://desktop/api/recovery-drill", {
        method: "POST", body: JSON.stringify({ action, tenantId: TENANT_A, drillId, confirm: drillId, backupId: BACKUP, paths: [PATH_A] }),
      }))
    }
    const partial = caller("restoreOperator", ["intune"])
    for (const read of [partial, caller("viewer", WORKLOADS), caller("viewer", WORKLOADS, ["intune"]), caller("restoreOperator", ["entra"])]) {
      expect((await (await read("get-status")).json()).drills).toEqual([])
      for (const action of ["get-drill", "get-pdf"]) expect((await read(action)).ok).toBe(false)
    }
    expect((await partial("delete-copies")).status).toBe(404)
    const viewer = caller("viewer", WORKLOADS, WORKLOADS)
    expect((await (await viewer("get-status")).json()).drills).toMatchObject([{ id: drill.id, summary: { pendingCopies: 2 } }])
    expect((await viewer("get-drill")).status).toBe(200)
    expect((await viewer("get-pdf")).status).toBe(200)
    expect((await viewer("delete-copies")).status).toBe(403)
    expect(live.requests.some(entry => entry.method === "DELETE")).toBe(false)
    const full = caller("restoreOperator", WORKLOADS)
    expect((await (await full("delete-copies")).json()).drill.summary.pendingCopies).toBe(0)
    const scoped = (await (await partial("run")).json()).drill
    expect((await partial("get-drill", scoped.id)).status).toBe(200)
    expect((await full("get-drill", scoped.id)).status).toBe(404)
  })

  it("refuses without a confirmation that names the drill and deletes nothing", async () => {
    const { api, drill, live } = await ran()
    for (const confirm of [undefined, "yes", "00000000-0000-4000-8000-000000000000"]) {
      const answer = await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm })
      expect(answer.status).toBe(400)
    }
    expect(live.requests.filter((entry) => entry.method === "DELETE")).toHaveLength(0)
  })

  it("deletes exactly the recorded copies and ignores IDs sent by the client", async () => {
    const { api, drill, live } = await ran()
    const unrelated = "deviceManagement/deviceConfigurations/bbbbbbbb-0000-4000-8000-000000000009"
    live.objects[unrelated] = { id: "bbbbbbbb-0000-4000-8000-000000000009", displayName: "[Drill] Someone else's copy" }
    const answer = await call(api, "/api/recovery-drill", {
      tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id,
      ids: ["bbbbbbbb-0000-4000-8000-000000000009"], items: [{ newId: "bbbbbbbb-0000-4000-8000-000000000009" }],
    })
    expect(answer.status).toBe(200)
    const deletes = live.requests.filter((entry) => entry.method === "DELETE").map((entry) => entry.path)
    expect(deletes).toEqual([`deviceManagement/deviceConfigurations/${COPY_A}`, `deviceManagement/deviceCompliancePolicies/${COPY_B}`])
    expect(live.objects[unrelated]).toBeDefined()
    expect(answer.body.drill.items.map((item: { deleteOutcome: string }) => item.deleteOutcome)).toEqual(["deleted", "deleted"])
    expect(answer.body.drill.summary.pendingCopies).toBe(0)
    // A second run has nothing left to delete.
    await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id })
    expect(live.requests.filter((entry) => entry.method === "DELETE")).toHaveLength(2)
  })

  it("records one audit entry with each copy's outcome, and none when nothing was deleted", async () => {
    const { api, drill, live, apiCalls } = await ran()
    live.objects[`deviceManagement/deviceConfigurations/${COPY_A}`]!.displayName = "Wifi (adopted)"
    await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id })
    const audits = apiCalls.filter((entry) => entry.path === "/api/audit/log")
    expect(audits).toHaveLength(1)
    expect(audits[0]!.tenant).toBe(TENANT_A)
    const entry = audits[0]!.body.logEntry as { eventType: string; result: string; resource: { id: string }; details: Record<string, unknown> }
    expect(entry.eventType).toBe("DRILL_COPIES_DELETED")
    expect(entry.result).toBe("PARTIAL")
    expect(entry.resource.id).toBe(drill.id)
    expect(entry.details).toMatchObject({ deleted: 1, kept: 1, copies: `${COPY_A}:skipped, ${COPY_B}:deleted` })
    expect((audits[0]!.body.user as { name: string }).name).toBe("Admin")
    // The kept copy is tried again: one more entry. A drill with nothing left records none.
    live.objects[`deviceManagement/deviceConfigurations/${COPY_A}`]!.displayName = "[Drill] Wifi"
    await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id })
    await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id })
    const later = apiCalls.filter((call) => call.path === "/api/audit/log")
    expect(later).toHaveLength(2)
    expect((later[1]!.body.logEntry as { result: string }).result).toBe("SUCCESS")
  })

  it("writes the audit entry in the tenant the copies were deleted from", async () => {
    const { api, apiCalls } = setup({ plans: { [TENANT_A]: "msp", [TENANT_B]: "msp" } })
    const drill = (await run(api, { targetTenants: [{ tenantId: TENANT_B }] })).body.drill
    expect(drill.targetTenantId).toBe(TENANT_B)
    await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id, targetTenants: [{ tenantId: TENANT_B }] })
    const audits = apiCalls.filter((entry) => entry.path === "/api/audit/log")
    expect(audits.map((entry) => entry.tenant)).toEqual([TENANT_B])
    expect((audits[0]!.body.logEntry as { details: { sourceTenantId: string } }).details.sourceTenantId).toBe(TENANT_A)
  })

  it("keeps a copy that was renamed and reports one that is already gone", async () => {
    const { api, drill, live } = await ran()
    live.objects[`deviceManagement/deviceConfigurations/${COPY_A}`]!.displayName = "Wifi (adopted)"
    delete live.objects[`deviceManagement/deviceCompliancePolicies/${COPY_B}`]
    const answer = await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id })
    expect(answer.body.drill.items.map((item: { deleteOutcome: string }) => item.deleteOutcome)).toEqual(["skipped", "gone"])
    expect(answer.body.drill.items[0].deleteMessage).toMatch(/renamed/)
    expect(live.requests.filter((entry) => entry.method === "DELETE")).toHaveLength(0)
    expect(answer.body.drill.summary.pendingCopies).toBe(1)
  })

  it("never deletes in a tenant other than the one the drill restored into", async () => {
    const { api, drill, live } = await ran({ plans: { [TENANT_A]: "msp", [TENANT_B]: "msp" } })
    const answer = await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id, targetTenants: [{ tenantId: TENANT_B }] })
    expect(answer.status).toBe(400)
    expect(live.requests.filter((entry) => entry.method === "DELETE")).toHaveLength(0)
  })

  it("lets a tenant on Community delete the copies of an earlier drill", async () => {
    const { api, drill, deps, live } = await ran()
    deps.plan = async () => "community"
    const answer = await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id })
    expect(answer.status).toBe(200)
    expect(live.requests.filter((entry) => entry.method === "DELETE")).toHaveLength(2)
    // A new drill stays a Pro feature.
    expect((await run(api)).status).toBe(402)
  })

  it("deletes nothing and explains why when the tenant can no longer be used", async () => {
    const { api, drill, deps, live } = await ran()
    deps.graph = async () => { throw new Error("This tenant is not licensed.") }
    const answer = await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id })
    expect(answer.status).toBe(403)
    expect(answer.body.error).toMatch(/nothing was deleted/)
    expect(live.requests.filter((entry) => entry.method === "DELETE")).toHaveLength(0)
  })

  it("does not find another tenant's drill", async () => {
    const { api, drill } = await ran({ plans: { [TENANT_A]: "pro", [TENANT_B]: "pro" } })
    const answer = await call(api, "/api/recovery-drill", { tenantId: TENANT_B, action: "delete-copies", drillId: drill.id, confirm: drill.id })
    expect(answer.status).toBe(404)
  })

  it("reports copies Multi Admin Approval protects", async () => {
    const context = setup()
    const drill = (await run(context.api)).body.drill
    const original = context.live.graph
    context.deps.graph = async () => (async (method, path, body, options) => method === "DELETE" ? { status: 403, body: {}, approval: { kind: "justification-required" as const } } : original(method, path, body, options)) as GraphCall
    const answer = await call(context.api, "/api/recovery-drill", { tenantId: TENANT_A, action: "delete-copies", drillId: drill.id, confirm: drill.id })
    expect(answer.body.drill.items[0].deleteOutcome).toBe("approval")
    expect(answer.body.drill.summary.pendingCopies).toBe(2)
  })
})

describe("drill evidence", () => {
  it("lists drills and regenerates the PDF log from the record on any plan", async () => {
    const { api, deps } = setup()
    const drill = (await run(api)).body.drill
    const status = await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.drills).toHaveLength(1)
    expect(status.body.drills[0].summary.matched).toBe(1)
    // A downgrade keeps the evidence readable.
    deps.plan = async () => "community"
    const pdf = await call(api, "/api/recovery-drill", { tenantId: TENANT_A, action: "get-pdf", drillId: drill.id })
    expect(pdf.status).toBe(200)
    expect(pdf.body.fileName).toMatch(/^recovery-drill-2026-11-29-.*\.pdf$/)
    const text = pdfText(Buffer.from(pdf.body.data, "base64"))
    for (const expected of [COPY_A, COPY_B, "src-a", BACKUP, "Restore time", "What this drill does not prove", "Matches backup", "Differs"]) expect(text).toContain(expected)
    expect(text).not.toContain("should-not-leak")
    expect(text).not.toContain("other-secret")
  })
})
