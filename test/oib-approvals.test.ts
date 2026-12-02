import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fixtures from "./fixtures/maa/errors.json"
import { handleOib, setOibStore } from "../src/main/oib/service"
import { resetOibSource } from "../src/main/oib/source"
import { requiredFeatures } from "../src/main/api/plan-gates"
import { graphCaller, Restorer } from "../src/portal/lib/policies/graph-restore"
import { approvalCompletionWarning, restoreApprovals, setRestoreApprovalStore, type RestoreApproval } from "../src/main/storage/restore-approvals"
import { setRestoreJournalStore } from "../src/main/storage/restore-journal"
import type { OibRun, UndoResult } from "../src/shared/oib/types"
import { memoryStore } from "./helpers"

/**
 * OpenIntuneBaseline deployments, assignment changes and undo in a tenant where Intune Multi Admin
 * Approval protects the policies (issue 318): the change is sent for approval with the admin's
 * justification, waits in the run, and is recorded in the run (so undo covers it) once completed.
 */

const tenantId = "11111111-1111-4111-8111-111111111111"
const appId = "22222222-2222-4222-8222-222222222222"
const requesterId = "33333333-3333-4333-8333-333333333333"
const commit = "a".repeat(40)
const OIB_A = "92CE33B8-FF64-4604-A18D-35555F26C4BE"
const EXISTING = "55555555-5555-4555-8555-555555555555"
const CREATED = "66666666-6666-4666-8666-666666666666"
const GROUP = "d0d0d0d0-0000-4000-8000-000000000001"
const SC = "WINDOWS/IntuneManagement/SettingsCatalog/Win - OIB - SC - Test - v3.8.json"
const NAME = "Win - OIB - SC - Test - v3.8"

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
/** A delegated token of the signed-in admin; appOnly leaves out the user, like a client secret sign-in. */
const token = (appOnly = false) => `${b64({ alg: "none" })}.${b64(appOnly ? { tid: tenantId, roles: ["x"] } : { tid: tenantId, oid: requesterId, scp: "DeviceManagementConfiguration.ReadWrite.All", name: "Test Admin" })}.sig`

const setting = (value: number) => ({ id: "0", settingInstance: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationSimpleSettingInstance", settingDefinitionId: "device_vendor_msft_test", simpleSettingValue: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationIntegerSettingValue", value } } })
const manifest = { oibVersion: "3.8", policies: [{ oibId: OIB_A, name: NAME, policyType: "SettingsCatalog", scope: "Device" }] }

interface Lab {
  policies: Array<{ id: string; name: string; value: number; assignments: unknown[] }>
  /** Approval requests Intune holds, by code. */
  requests: Map<string, { body: string; method: string; path: string; status: string; justification: string }>
  appOnly?: boolean
  /** Writes Graph carried out (after approval). */
  applied: string[]
}

/** GitHub, sign-in and a Graph tenant where every write to a Settings Catalog policy needs approval. */
function lab(state: Lab) {
  let next = 0
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    const headers = new Headers(init?.headers)
    if (url.endsWith("/commits/main")) return Response.json({ sha: commit, commit: { committer: { date: "2026-09-01T00:00:00Z" } } })
    if (url.includes("/git/trees/")) return Response.json({ truncated: false, tree: [{ type: "blob", path: "WINDOWS/PolicyManifest.json" }, { type: "blob", path: SC }] })
    if (url.startsWith("https://raw.githubusercontent.com/")) {
      if (url.endsWith("PolicyManifest.json")) return Response.json(manifest)
      return Response.json({ "@odata.type": "#microsoft.graph.deviceManagementConfigurationPolicy", id: "author", name: NAME, description: `OIBID:${OIB_A}`, platforms: "windows10", technologies: "mdm", settings: [setting(1)] })
    }
    if (url.includes("oauth2")) return Response.json({ access_token: token(state.appOnly) })
    const path = url.replace("https://graph.microsoft.com/beta/", "")
    const request = /^deviceManagement\/operationApprovalRequests\/([^/?]+)$/.exec(path)
    if (request) {
      const held = state.requests.get(decodeURIComponent(request[1]!))
      return held ? Response.json({ status: held.status, expirationDateTime: "2026-12-30T00:00:00Z" }) : Response.json({}, { status: 404 })
    }
    if (method === "GET" && path.startsWith("groups?")) return Response.json({ value: [{ id: GROUP, displayName: "Pilot devices", securityEnabled: true, groupTypes: [] }] })
    if (method === "GET" && path.startsWith("deviceManagement/configurationPolicies?")) return Response.json({ value: state.policies.map(p => ({ id: p.id, name: p.name, description: `OIBID:${OIB_A}` })) })
    const detail = /^deviceManagement\/configurationPolicies\/([^?/]+)(\/assignments|\/settings)?(\?|$)/.exec(path)
    if (method === "GET" && detail) {
      const found = state.policies.find(p => p.id === decodeURIComponent(detail[1]!))
      if (!found) return Response.json({ error: { code: "ResourceNotFound", message: "Not found" } }, { status: 404 })
      if (detail[2] === "/assignments") return Response.json({ value: found.assignments })
      if (detail[2] === "/settings") return Response.json({ value: [setting(found.value)] })
      return Response.json({ id: found.id, name: found.name, description: `OIBID:${OIB_A}`, platforms: "windows10", technologies: "mdm", settings: [setting(found.value)] })
    }
    if (method === "GET") return Response.json({ value: [] })
    // Multi Admin Approval: a write without a header asks for a justification, one with a
    // justification gets a request code, and one with an approved code is carried out.
    const body = init?.body === undefined ? "" : String(init.body)
    const code = headers.get("x-msft-approval-code")
    if (!code) {
      if (!headers.has("x-msft-approval-justification")) return Response.json(fixtures.required, { status: 400 })
      const issued = `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`
      state.requests.set(issued, { body, method, path, status: "needsApproval", justification: Buffer.from(headers.get("x-msft-approval-justification")!, "base64").toString("utf8") })
      return Response.json({ error: { message: `x-msft-approval-code: ${issued}` } }, { status: 412 })
    }
    const held = state.requests.get(code)
    if (!held || held.status !== "approved" || held.body !== body || held.method !== method || held.path !== path) return Response.json(fixtures.refused, { status: 403 })
    held.status = "completed"
    state.applied.push(`${method} ${path}`)
    if (method === "POST" && path === "deviceManagement/configurationPolicies") {
      state.policies.push({ id: CREATED, name: NAME, value: 1, assignments: [] })
      return Response.json({ id: CREATED, name: NAME }, { status: 201 })
    }
    const target = /^deviceManagement\/configurationPolicies\/([^/]+)(\/assign)?$/.exec(path)
    const policy = state.policies.find(p => p.id === target?.[1])
    if (method === "DELETE" && policy) state.policies = state.policies.filter(p => p !== policy)
    else if (target?.[2] && policy) policy.assignments = (JSON.parse(body) as { assignments: unknown[] }).assignments
    else if (method === "PUT" && policy) {
      const sent = JSON.parse(body) as { name: string; settings: Array<{ settingInstance: { simpleSettingValue: { value: number } } }> }
      policy.name = sent.name
      policy.value = sent.settings[0]!.settingInstance.simpleSettingValue.value
    }
    return Response.json({}, { status: 200 })
  })
}

let store: ReturnType<typeof memoryStore>
let state: Lab
beforeEach(() => {
  store = memoryStore()
  setOibStore(store)
  setRestoreApprovalStore(store)
  setRestoreJournalStore(store)
  resetOibSource()
  state = { policies: [], requests: new Map(), applied: [] }
  vi.stubGlobal("fetch", lab(state))
})
afterEach(() => { vi.unstubAllGlobals(); setOibStore(null) })

const base = { tenantId, appId, platform: "windows", commit, backup: { mode: "none" } }
const runs = async () => (await handleOib({ action: "oib-runs", tenantId }) as { runs: OibRun[] }).runs
const approveAll = () => { for (const held of state.requests.values()) if (held.status === "needsApproval") held.status = "approved" }
/** Completes a request from the approval list, as the restore approval route does. */
async function complete(record: RestoreApproval) {
  const graph = graphCaller(token(), fetch, { tenant: tenantId })
  return new Restorer(graph, { mode: "copy", assignments: false, approvalContext: { tenantId, requesterId } }).completeApproval(record)
}
const only = () => {
  const open = restoreApprovals(tenantId).filter(record => record.status !== "completed")
  expect(open).toHaveLength(1)
  return open[0]!
}

describe("OIB deployment with Multi Admin Approval", () => {
  beforeEach(async () => { await handleOib({ action: "oib-source" }) })

  it("sends a new policy for approval with the justification and records it in the run once completed", async () => {
    const run = await handleOib({ ...base, action: "oib-deploy", justification: "Baseline rollout CHG-1", items: [{ source: SC, mode: "create" }] }) as OibRun
    expect(run).toMatchObject({ created: [], failed: [], approvals: [{ name: NAME, action: "create", state: "submitted" }] })
    expect([...state.requests.values()]).toMatchObject([{ method: "POST", path: "deviceManagement/configurationPolicies", justification: "Baseline rollout CHG-1" }])
    const record = only()
    expect(record).toMatchObject({ origin: "oib", status: "needsApproval", operation: "create", oib: { runId: run.runId, action: "create" } })
    // Kept although nothing was written yet: completing the request records the policy here.
    expect(await runs()).toMatchObject([{ runId: run.runId, approvals: [{ state: "submitted" }] }])

    approveAll()
    expect(await complete(record)).toMatchObject({ success: true, policyId: CREATED })
    expect(state.applied).toEqual(["POST deviceManagement/configurationPolicies"])
    const [saved] = await runs()
    expect(saved).toMatchObject({ runId: run.runId, created: [{ id: CREATED, name: NAME }], failed: [] })
    expect(saved!.approvals ?? []).toEqual([])
  })

  it("keeps a policy without a justification as not submitted, and submits it later from the list", async () => {
    const run = await handleOib({ ...base, action: "oib-deploy", items: [{ source: SC, mode: "create" }] }) as OibRun
    expect(run).toMatchObject({ failed: [], approvals: [{ state: "required" }] })
    expect(state.requests.size).toBe(0)
    const draft = only()
    expect(draft.status).toBe("justification-required")
    const graph = graphCaller(token(), fetch, { tenant: tenantId })
    const outcome = await new Restorer(graph, { mode: "copy", assignments: false, approvalContext: { tenantId, requesterId } }).submitApproval(draft, "Submitted later")
    expect(outcome).toMatchObject({ approvalState: "submitted" })
    expect([...state.requests.values()][0]?.justification).toBe("Submitted later")
    approveAll()
    await complete(only())
    expect(await runs()).toMatchObject([{ created: [{ id: CREATED }] }])
  })

  it("continues an approved creation with the selected assignments", async () => {
    await handleOib({ ...base, action: "oib-deploy", justification: "Pilot", items: [{ source: SC, mode: "create" }], assignments: { deviceGroups: [GROUP] } })
    const creation = only()
    expect(creation.remaining).toMatchObject([{ kind: "assignments" }])

    approveAll()
    expect(await complete(creation)).toMatchObject({ success: false, policyId: CREATED, approvalState: "submitted" })
    expect(state.policies[0]?.assignments).toEqual([])

    const assignment = only()
    expect(assignment.step).toMatchObject({ kind: "assignments", path: `deviceManagement/configurationPolicies/${CREATED}/assign` })
    approveAll()
    expect(await complete(assignment)).toMatchObject({ success: true, policyId: CREATED })
    expect(state.policies[0]?.assignments).toMatchObject([{ target: { groupId: GROUP } }])
    expect(await runs()).toMatchObject([{ failed: [], created: [{ id: CREATED, assignment: { include: 1, exclude: 0 } }] }])
  })

  it("updates in place after approval, keeping the previous version for undo", async () => {
    state.policies.push({ id: EXISTING, name: "Win - OIB - SC - Test - v3.1", value: 7, assignments: [] })
    const run = await handleOib({ ...base, action: "oib-deploy", justification: "Update to 3.8", items: [{ source: SC, mode: "update", targetId: EXISTING }] }) as OibRun
    expect(run).toMatchObject({ updated: [], failed: [], approvals: [{ action: "update", state: "submitted" }] })
    approveAll()
    expect(await complete(only())).toMatchObject({ success: true })
    expect(state.policies[0]).toMatchObject({ name: NAME, value: 1 })
    const stored = (JSON.parse(store.get(`oib:runs:${tenantId}`)!) as OibRun[])[0]!
    expect(stored.updated).toMatchObject([{ id: EXISTING, previousName: "Win - OIB - SC - Test - v3.1", before: { name: "Win - OIB - SC - Test - v3.1" } }])
  })

  it("drops the waiting change from the run when the approver rejects it", async () => {
    const run = await handleOib({ ...base, action: "oib-deploy", justification: "Rollout", items: [{ source: SC, mode: "create" }] }) as OibRun
    for (const held of state.requests.values()) held.status = "rejected"
    const graph = graphCaller(token(), fetch, { tenant: tenantId })
    await new Restorer(graph, { mode: "copy", assignments: false, approvalContext: { tenantId, requesterId } }).refreshApproval(only())
    expect(restoreApprovals(tenantId)[0]?.status).toBe("rejected")
    // Nothing was written and nothing waits any more, so the run has nothing left to keep.
    expect((await runs()).find(entry => entry.runId === run.runId)).toBeUndefined()
  })

  it("clears an externally completed deployment without recording undo or sending assignments", async () => {
    const run = await handleOib({ ...base, action: "oib-deploy", justification: "Rollout", items: [{ source: SC, mode: "create" }],
      assignments: { deviceGroups: [{ id: GROUP }] } }) as OibRun
    expect(run.approvals).toHaveLength(1)
    const record = only()
    expect(record.remaining).toMatchObject([{ kind: "assignments" }])

    state.requests.get(record.id)!.status = "completed"
    state.policies.push({ id: CREATED, name: NAME, value: 1, assignments: [] })
    const graph = graphCaller(token(), fetch, { tenant: tenantId })
    const restorer = new Restorer(graph, { mode: "copy", assignments: false, approvalContext: { tenantId, requesterId } })
    await expect(restorer.refreshApproval(record)).resolves.toMatchObject({ status: "completed", completedOutside: true })

    const [saved] = restoreApprovals(tenantId)
    expect(saved).toMatchObject({ status: "completed", completedOutside: true, remaining: [] })
    expect(approvalCompletionWarning(saved!)).toContain("TenuVault did not run the remaining steps.")
    expect(state.requests.size).toBe(1)
    expect(state.applied).toEqual([])
    expect(await runs()).toEqual([])
  })

  it("reports the approval message without a signed-in admin, as before", async () => {
    state.appOnly = true
    const run = await handleOib({ ...base, action: "oib-deploy", justification: "Rollout", items: [{ source: SC, mode: "create" }] }) as OibRun
    expect(run.approvals).toBeUndefined()
    expect(run.failed).toMatchObject([{ name: NAME, error: expect.stringContaining("Multi Admin Approval protects") }])
    expect(restoreApprovals(tenantId)).toEqual([])
  })

  it("refuses a justification longer than Intune accepts before anything runs", async () => {
    await expect(handleOib({ ...base, action: "oib-deploy", justification: "x".repeat(701), items: [{ source: SC, mode: "create" }] })).rejects.toThrow("1 to 700 characters")
  })
})

describe("OIB approval requests after review", () => {
  beforeEach(async () => { await handleOib({ action: "oib-source" }) })
  const restorer = () => new Restorer(graphCaller(token(), fetch, { tenant: tenantId }), { mode: "copy", assignments: false, approvalContext: { tenantId, requesterId } })

  it("marks the run entry submitted once the held change is sent from the list", async () => {
    await handleOib({ ...base, action: "oib-deploy", items: [{ source: SC, mode: "create" }] })
    await restorer().submitApproval(only(), "Sent later")
    expect(await runs()).toMatchObject([{ approvals: [{ state: "submitted" }] }])
  })

  it("moves a held update to the later run that holds the same request, so the first run is not kept forever", async () => {
    state.policies.push({ id: EXISTING, name: "Win - OIB - SC - Test - v3.1", value: 7, assignments: [] })
    const first = await handleOib({ ...base, action: "oib-deploy", items: [{ source: SC, mode: "update", targetId: EXISTING }] }) as OibRun
    const second = await handleOib({ ...base, action: "oib-deploy", items: [{ source: SC, mode: "update", targetId: EXISTING }] }) as OibRun
    expect(second.approvals).toMatchObject([{ state: "required" }])
    expect(only().oib?.runId).toBe(second.runId)
    expect((await runs()).map(run => run.runId)).toEqual([second.runId])
    expect(first.approvals).toHaveLength(1)
  })

  it("refuses to send a held assignment change once the policy changed in Intune", async () => {
    state.policies.push({ id: EXISTING, name: NAME, value: 1, assignments: [] })
    const after = [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: GROUP } }]
    await handleOib({ ...base, action: "oib-assign", mode: "add", assignments: { deviceGroups: [{ id: GROUP }], userGroups: [], excludeGroups: [], filters: {} },
      items: [{ source: SC, targetId: EXISTING, expected: [], after }] })
    state.policies[0]!.assignments = [{ target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }]
    await expect(restorer().submitApproval(only(), "Pilot")).rejects.toThrow("changed after submission")
    expect(state.requests.size).toBe(0)
    expect(restoreApprovals(tenantId)[0]?.status).toBe("stale")
  })

  it("keeps the run in the undo result while only a change of it still waits for approval", async () => {
    // The update was already put back by hand, so undo has nothing left to write; a create of the run still waits.
    state.policies.push({ id: EXISTING, name: NAME, value: 1, assignments: [] })
    const before = { id: EXISTING, name: NAME, description: `OIBID:${OIB_A}`, platforms: "windows10", technologies: "mdm", settings: [setting(1)] }
    store.set(`oib:runs:${tenantId}`, JSON.stringify([{ runId: "run-1", tenantId, createdAt: "2026-11-01T00:00:00Z", kind: "deploy", platform: "windows", reference: "r", failed: [], created: [],
      updated: [{ folder: "ConfigurationPolicies", id: EXISTING, name: NAME, previousName: NAME, before }], approvals: [{ key: "k", name: "Waiting policy", action: "create", state: "submitted" }] }]))
    const result = await handleOib({ action: "oib-undo", tenantId, appId, runId: "run-1", justification: "Roll back" }) as UndoResult
    expect(result.results).toMatchObject([{ action: "restored", done: true }])
    expect(result.run).toMatchObject({ created: [], updated: [], approvals: [{ key: "k" }] })
  })
})

describe("OIB assignments and undo with Multi Admin Approval", () => {
  beforeEach(async () => { await handleOib({ action: "oib-source" }) })

  it("sends an assignment change for approval and records it for undo once completed", async () => {
    state.policies.push({ id: EXISTING, name: NAME, value: 1, assignments: [] })
    const after = [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: GROUP } }]
    const run = await handleOib({ ...base, action: "oib-assign", mode: "add", justification: "Pilot", assignments: { deviceGroups: [{ id: GROUP }], userGroups: [], excludeGroups: [], filters: {} },
      items: [{ source: SC, targetId: EXISTING, expected: [], after }] }) as OibRun
    expect(run).toMatchObject({ reassigned: [], failed: [], approvals: [{ action: "assign", state: "submitted" }] })
    approveAll()
    expect(await complete(only())).toMatchObject({ success: true })
    expect(state.applied).toEqual([`POST deviceManagement/configurationPolicies/${EXISTING}/assign`])
    expect(state.policies[0]!.assignments).toMatchObject(after)
    const stored = (JSON.parse(store.get(`oib:runs:${tenantId}`)!) as OibRun[]).find(entry => entry.runId === run.runId)!
    expect(stored.reassigned).toMatchObject([{ id: EXISTING, previous: [], applied: after }])
  })

  it("sends a removal for approval during undo and drops the policy from the run once completed", async () => {
    state.policies.push({ id: CREATED, name: NAME, value: 1, assignments: [] })
    const run: OibRun = { runId: "run-1", tenantId, createdAt: "2026-11-01T00:00:00Z", kind: "deploy", platform: "windows", reference: "r", failed: [], updated: [],
      created: [{ folder: "ConfigurationPolicies", id: CREATED, name: NAME }] }
    store.set(`oib:runs:${tenantId}`, JSON.stringify([run]))
    const result = await handleOib({ action: "oib-undo", tenantId, appId, runId: "run-1", justification: "Roll back" }) as UndoResult
    expect(result.results).toMatchObject([{ name: NAME, action: "removed", done: false, approval: "submitted" }])
    expect(result.run).toMatchObject({ created: [{ id: CREATED }], approvals: [{ action: "undo-remove" }] })
    const record = only()
    expect(record).toMatchObject({ operation: "delete", step: { method: "DELETE" } })
    expect(record.step.body).toBeUndefined()
    approveAll()
    expect(await complete(record)).toMatchObject({ success: true })
    expect(state.applied).toEqual([`DELETE deviceManagement/configurationPolicies/${CREATED}`])
    expect(await runs()).toEqual([])
  })

  it("records one warning when an undo request is completed in Intune", async () => {
    const deployment = await handleOib({ ...base, action: "oib-deploy", justification: "Rollout", items: [{ source: SC, mode: "create" }] }) as OibRun
    approveAll()
    await complete(only())
    await handleOib({ action: "oib-undo", tenantId, appId, runId: deployment.runId, justification: "Roll back" })
    const record = only()
    expect(record.oib?.action).toBe("undo-remove")
    state.requests.get(record.id)!.status = "completed"
    state.policies = []

    const graph = graphCaller(token(), fetch, { tenant: tenantId })
    const restorer = new Restorer(graph, { mode: "copy", assignments: false, approvalContext: { tenantId, requesterId } })
    await Promise.all([restorer.refreshApproval(record), restorer.refreshApproval(record)])

    expect(await runs()).toMatchObject([{ runId: deployment.runId, approvals: [], created: [{ id: CREATED }], failed: [
      { name: NAME, error: "This change was completed in the Intune admin center. TenuVault did not record this step for Undo. Check the policy in Intune." },
    ] }])
    expect(state.applied).toEqual(["POST deviceManagement/configurationPolicies"])
  })
})

describe("plan limits of OIB approval requests", () => {
  const gate = (oib: Partial<NonNullable<RestoreApproval["oib"]>>, assignments = true) => {
    const record = { id: "r1", tenantId, requesterId, origin: "oib", mode: "copy", assignments, status: "approved", submittedAt: new Date().toISOString(), step: { method: "POST", path: "x", kind: "content" }, remaining: [], source: {},
      oib: { runId: "run", key: "k", action: "create", kind: "deploy", name: "n", folder: "ConfigurationPolicies", ...oib } } as unknown as RestoreApproval
    store.set("restore.approvals", JSON.stringify([record]))
    return requiredFeatures("/api/restore-backup", { tenantId, approvalAction: "complete", approvalId: "r1" })
  }
  it("follows the OIB action instead of the restore options", () => {
    // A new policy with assignments is open to every plan in OIB, unlike a restore with assignments.
    expect(gate({ action: "create" })).toEqual([])
    expect(gate({ action: "update" })).toEqual(["replaceRestore"])
    expect(gate({ action: "update", kind: "fix" })).toEqual(["driftRevert"])
    expect(gate({ action: "assign", kind: "assign" })).toEqual(["replaceRestore"])
    expect(gate({ action: "undo-remove", kind: "undo" })).toEqual([])
  })
})
