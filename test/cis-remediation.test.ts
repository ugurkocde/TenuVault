import { recheck, startRechecks } from "../src/main/features/cis-remediation/recheck"
import { getChangeSet, reviseChangeSet } from "../src/main/features/change-sets/engine"
import { workspaceView, loadWorkspace, pruneHistory, saveWorkspace } from "../src/main/frameworks/workspaces"
import { parsePolicies } from "../src/shared/frameworks/policies"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { applyCisRemediation, approveCisRemediation, createCisRollback, listCisRemediations, OFFLINE_PREVIEW_NOTICE, planCisRemediation, previewCisRemediation, previewCisRollback, RECOMPARE_NOTICE } from "../src/main/features/cis-remediation/engine"
import { applyChangeSet, approveChangeSet, previewChangeSet } from "../src/main/features/change-sets/engine"
import { handleFramework, setCisRemediationProvider, setCisBenchmarksPlanProvider, setInternalCisBenchmarksEnabled } from "../src/main/frameworks/service"
import { upgradeMessage, type Plan } from "../src/shared/plans"
import type { Finding } from "../src/shared/frameworks/policies"
import { DOMAINS } from "../src/main/features/domains"
import { withTenantWrite } from "../src/main/features/write-lock"
import type { ChangeSetRecord } from "../src/main/features/change-sets/model"
import type { CisRemediationRecord } from "../src/main/features/cis-remediation/engine"
import { call, fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"
import { routes as cisRoutes } from "../src/main/features/cis-remediation/index"
import { FakeTenant, setting, wire } from "./feature-change-sets-fakes"
import type { Item } from "../src/shared/intune/registry"
import { rootMatches, type Json } from "../src/shared/frameworks/policies"

const DEF_A = "fakebook_setting_alpha"
const DEF_B = "fakebook_setting_beta"
const choice = "#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance"
const policyJson = (name: string, def: string, value: string) => ({ name, platforms: "windows10", technologies: "mdm", description: "synthetic", settings: [{ settingInstance: { "@odata.type": choice, settingDefinitionId: def, choiceSettingValue: { value } } }] })
const policies = [policyJson("Fakebook Alpha", DEF_A, "fake-on"), policyJson("Fakebook Beta", DEF_B, "fake-on")]

function setup(options: { backup?: "ok" | "fail" | "no-start" } = {}) {
  const deps = fakeDeps({ plans: { [TENANT_A]: "pro" } })
  const tenant = new FakeTenant(TENANT_A)
  const wired = wire(deps, [tenant], options)
  const audits: unknown[] = []
  const api = deps.api
  deps.api = async (path, tenantId, body) => { if (path === "/api/audit/log") audits.push(body); return api(path, tenantId, body) }
  return { deps, tenant, audits, ...wired }
}

function finding(partial: Partial<Finding> & Pick<Finding, "key" | "policyIndex" | "settingIndex" | "status">): Finding {
  return { policyName: "Fakebook Alpha", settingId: DEF_A, recommended: null, observed: [], ...partial }
}

async function approveFlow(context: ReturnType<typeof setup>, id: string) {
  const preview = await previewCisRemediation(context.deps, TENANT_A, id)
  const approved = await approveCisRemediation(context.deps, TENANT_A, id, { contentHash: preview.changeSet.contentHash, targetFingerprint: preview.changeSet.targetFingerprint, reviewer: "Reviewer" }, "Admin")
  return { preview, approved }
}

// The tenant's plan as the license service reports it; a test downgrades it mid-flow to stop CIS work.
let cisPlan: Plan | null = "pro"
// The synthetic packs here are not delivered by the service, so these tests hold the internal
// claim; cis-delivered.test.ts covers the delivered-pack check without it.
beforeEach(() => { cisPlan = "pro"; setCisBenchmarksPlanProvider(() => cisPlan); setInternalCisBenchmarksEnabled(true) })
afterEach(() => { setCisBenchmarksPlanProvider(null); setInternalCisBenchmarksEnabled(null) })
const PLAN_ENDED = { feature: "cisRemediation", message: upgradeMessage("cisRemediation") }

describe("CIS remediation deploy", () => {
  it.each(["assignment", "dialog", "non-dialog"])("keeps only non-dialog plan evidence when the %s freeze fails", async mode => {
    const { deps, tenant } = setup()
    const policy = tenant.addPolicy({ name: "Synthetic policy", settings: [setting(DEF_A, "fake-off")], assignments: [] })
    const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: String(policy.id), policyName: "Synthetic policy", value: null }] })]
    const assessment = { tenantId: TENANT_A, frameworkId: "cis-benchmarks", reference: "synthetic", runId: "test-run", assessedAt: new Date().toISOString(), policyCount: 1, findings }
    saveWorkspace({ ...loadWorkspace(TENANT_A, "cis-benchmarks"), history: [{ assessment, policies: parsePolicies(policies) }] })
    const post = (body: Record<string, unknown>) => call(cisRoutes(deps), "/api/cis-remediation", { tenantId: TENANT_A, policyId: policy.id, runId: assessment.runId, findingKey: "0:0", ...body })
    const input = mode === "assignment"
      ? { action: "assignment-plan", base: (await post({ action: "assignment-scope" })).body.base, assignment: { allUsers: true }, confirmBroad: true, assignmentTitle: "Scope" }
      : { action: "plan", dialog: mode === "dialog", title: "Test", reference: assessment.reference, policies, findings, selectedFindingKeys: ["0:0"] }
    const graph = tenant.graph(false)
    let reads = 0
    deps.graph = async () => async (method, path, body, options) => {
      if (method === "GET" && path.split("?")[0] === `deviceManagement/configurationPolicies/${policy.id}` && ++reads === 2) throw new Error("Freeze read failed")
      return graph(method, path, body, options)
    }
    const response = await post(input)
    expect(response.status).toBe(502)
    expect(response.body.error).toContain("Freeze read failed")
    const list = await post({ action: "list" })
    expect(list.body.deployments).toMatchObject(mode === "non-dialog"
      ? [{ status: "blocked", changeSetId: null, summary: expect.stringContaining("Freeze read failed") }]
      : [])
  })

  it("merges live scope, refuses a stale merge, and only writes the reviewed assignments", async () => {
    const context = setup()
    const retained = { target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }
    const existing = context.tenant.addPolicy({ name: "Synthetic policy", settings: [setting(DEF_A, "fake-on")], assignments: [retained] })
    const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Present", observed: [{ policyId: existing.id as string, policyName: "Synthetic policy", value: null }] })]
    const assessment = { tenantId: TENANT_A, frameworkId: "cis-benchmarks", reference: "synthetic", runId: "test-run", assessedAt: new Date().toISOString(), policyCount: 1, findings }
    saveWorkspace({ ...loadWorkspace(TENANT_A, "cis-benchmarks"), history: [{ assessment, policies: parsePolicies(policies) }] })
    const route = cisRoutes(context.deps)
    const post = (body: Record<string, unknown>) => call(route, "/api/cis-remediation", { tenantId: TENANT_A, policyId: existing.id, runId: assessment.runId, findingKey: "0:0", ...body })
    const scope = await post({ action: "assignment-scope" })
    expect(scope.body.current).toHaveLength(1)
    const input = { action: "assignment-plan", base: scope.body.base, assignment: { allUsers: true }, confirmBroad: true, assignmentTitle: "Scope" }
    expect((await post({ ...input, policyId: TENANT_A })).status).toBe(409)
    const planned = await post(input)
    const id = (planned.body.deployment as { id: string }).id
    const { changeSet } = await previewCisRemediation(context.deps, TENANT_A, id)
    expect(changeSet.operations[0]?.assignments?.proposed).toHaveLength(2)
    const policy = context.tenant.policies.get(existing.id as string)!
    policy.assignments = []
    expect((await post(input)).status).toBe(409)
    const confirm = { id, action: "fix", contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint, confirm: true }
    expect((await post(confirm)).status).toBe(409)
    expect(context.tenant.writeCount()).toBe(0)
    policy.assignments = [retained]
    expect((await post(confirm)).body.changeSet).toMatchObject({ status: "applied" })
    expect(policy.assignments).toHaveLength(2)
    expect(context.tenant.writeCount()).toBe(1)
  })

  it.each(["allDevices", "allUsers"] as const)("requires acknowledgement for %s and journals assignment and rollback without updating configuration", async target => {
    const context = setup()
    const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Missing" })]
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Test", reference: "synthetic", policies, findings, selectedFindingKeys: ["0:0"] }, "Admin")
    const { changeSet } = await previewCisRemediation(context.deps, TENANT_A, deployment.id)
    const route = cisRoutes(context.deps)
    const post = (body: Record<string, unknown>) => call(route, "/api/cis-remediation", { tenantId: TENANT_A, ...body })
    const fix = { id: deployment.id, action: "fix", contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint, confirm: true, assignment: { [target]: true }, assignmentTitle: "Scope" }
    expect((await post(fix)).status).toBe(400)
    expect(context.tenant.writeCount()).toBe(0)
    const result = await post({ ...fix, confirmBroad: true })
    expect(result.body.assignmentError).toBeUndefined()
    expect(result.body.assignment).toMatchObject({ changeSet: { status: "applied" } })
    const id = (result.body.assignment as { deployment: { id: string } }).deployment.id
    expect([...context.tenant.policies.values()][0]?.assignments).toHaveLength(1)
    expect(context.backups).toHaveLength(2)
    cisPlan = "community"
    context.deps.plan = async () => "community"
    expect((await post({ action: "rollback-create", id })).status).toBe(200)
    const review = await post({ action: "rollback-review", id })
    expect((await post({ action: "rollback-approve", id, contentHash: review.body.contentHash, targetFingerprint: review.body.targetFingerprint })).status).toBe(200)
    const rolled = await post({ action: "rollback-apply", id, contentHash: review.body.contentHash, confirm: true })
    expect(rolled.body.changeSet).toMatchObject({ status: "applied" })
    expect([...context.tenant.policies.values()][0]?.assignments).toEqual([])
    expect(context.tenant.calls.filter(item => item.method === "PUT" || item.method === "PATCH")).toEqual([])
  })

  it("keeps a verified new policy unassigned when group access is denied", async () => {
    const context = setup()
    context.tenant.groupsForbidden = true
    const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Missing" })]
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Test", reference: "synthetic", policies, findings, selectedFindingKeys: ["0:0"] }, "Admin")
    const { changeSet } = await previewCisRemediation(context.deps, TENANT_A, deployment.id)
    const result = await call(cisRoutes(context.deps), "/api/cis-remediation", { tenantId: TENANT_A, id: deployment.id, action: "fix", contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint, confirm: true, assignment: { deviceGroups: [TENANT_A] }, assignmentTitle: "Scope" })
    expect(result.body.assignmentError).toContain("GroupMember.Read.All")
    expect(result.body.changeSet).toMatchObject({ status: "applied" })
    expect([...context.tenant.policies.values()][0]?.assignments).toEqual([])
  })

  it("binds the single confirmation to saved evidence, preserves conflicting policies on create and refuses replay", async () => {
    const context = setup()
    const existing = context.tenant.addPolicy({ name: "Tenant Alpha", settings: [setting(DEF_A, "fake-off")] })
    const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: existing.id as string, policyName: "Tenant Alpha", value: null }] })]
    const reference = "synthetic 1.0"
    const assessment = { tenantId: TENANT_A, frameworkId: "cis-benchmarks", reference, runId: "test-run", assessedAt: new Date().toISOString(), policyCount: 1, findings }
    saveWorkspace({ ...loadWorkspace(TENANT_A, "cis-benchmarks"), history: [{ assessment, policies: parsePolicies(policies) }] })
    const route = cisRoutes(context.deps)
    const post = (body: Record<string, unknown>) => call(route, "/api/cis-remediation", { tenantId: TENANT_A, ...body })
    const input = { action: "plan", runId: assessment.runId, title: "Test", reference, policies, findings, selectedFindingKeys: ["0:0"], createFindingKeys: ["0:0"] }
    expect((await post({ ...input, findings: [] })).status).toBe(409)
    expect((await post({ ...input, policies: policies.slice(1) })).status).toBe(409)
    expect((await post({ ...input, runId: "absent" })).status).toBe(409)
    const planned = await post(input)
    expect(planned.status).toBe(200)
    const id = (planned.body.deployment as { id: string }).id
    const { changeSet } = await previewCisRemediation(context.deps, TENANT_A, id)
    expect(changeSet.operations.map(op => op.action)).toEqual(["create"])
    const confirm = { id, action: "fix", contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint, confirm: true }
    expect((await post({ ...confirm, confirm: false })).status).toBe(400)
    expect((await post({ ...confirm, targetFingerprint: "0".repeat(64) })).status).toBe(409)
    expect(context.tenant.writeCount()).toBe(0)
    const attempts = await Promise.all([post(confirm), post(confirm)])
    expect(attempts.map(r => r.status).sort()).toEqual([200, 409])
    expect((await post(confirm)).status).toBe(409)
    expect(context.backups).toEqual([TENANT_A])
    expect(context.tenant.policies.size).toBe(2)
    expect(context.tenant.policies.get(existing.id as string)?.settings).toEqual(existing.settings)
  })

  it("stops a fix when the scope changed after review", async () => {
    const context = setup()
    const existing = context.tenant.addPolicy({ name: "Tenant Alpha", settings: [setting(DEF_A, "fake-off")], assignments: [] })
    const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: existing.id as string, policyName: "Tenant Alpha", value: null }] })]
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Test", reference: "synthetic", policies, findings, selectedFindingKeys: ["0:0"] }, "Admin")
    const { changeSet } = await previewCisRemediation(context.deps, TENANT_A, deployment.id)
    expect(changeSet.operations[0]?.retainedAssignments).toEqual([])
    context.tenant.policies.get(existing.id as string)!.assignments = [{ target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }]
    const result = await call(cisRoutes(context.deps), "/api/cis-remediation", { action: "fix", tenantId: TENANT_A, id: deployment.id, contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint, confirm: true })
    expect(result.status).toBe(409)
    expect(context.tenant.writeCount()).toBe(0)
  })

  it("protects accepted settings in single, whole-policy, cached and previously approved plans", async () => {
    const context = setup()
    const old = loadWorkspace(TENANT_A, "cis-benchmarks")
    const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Missing" })]
    const pack = policies.map(policy => ({ ...policy, provenance: { benchmark: "synthetic", version: "1.0", level: "Level 1" } }))
    const exception = { id: "exc-1", benchmark: "synthetic", version: "1.0", level: 1 as const, policyName: "Fakebook Alpha", settingId: DEF_A, owner: "Owner", reason: "Accepted", expiresOn: "2099-01-01", createdAt: "2026-01-01T00:00:00.000Z" }
    const plan = (whole = false) => planCisRemediation(context.deps, TENANT_A, {
      title: "Deploy", reference: "synthetic 1.0", policies: pack, findings,
      ...(whole ? { selectedPolicyIndexes: [0] } : { selectedFindingKeys: ["0:0"] }),
    }, "Admin")
    try {
      saveWorkspace({ ...old, exceptions: [{ ...exception, version: "2.0" }] })
      const deployment = await plan()
      const { preview } = await approveFlow(context, deployment.id)
      const cached = await plan(true)
      const { changeSet } = await previewCisRemediation(context.deps, TENANT_A, cached.id)
      saveWorkspace({ ...old, exceptions: [exception] })
      await expect(plan()).rejects.toThrow("active CIS exception")
      await expect(plan(true)).rejects.toThrow("active CIS exception")
      await expect(approveChangeSet(context.deps, TENANT_A, cached.changeSetId!, { oneClick: true, contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint }, "Admin")).rejects.toThrow("active CIS exception")
      expect((await previewChangeSet(context.deps, TENANT_A, deployment.changeSetId!)).blockers).toContainEqual(expect.stringContaining("active CIS exception"))
      await expect(applyChangeSet(context.deps, TENANT_A, deployment.changeSetId!, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")).rejects.toThrow("active CIS exception")
      expect(context.tenant.writeCount()).toBe(0)
      expect(context.backups).toEqual([])
      await withTenantWrite(TENANT_A, "Applying", async () => {
        await expect(handleFramework({ action: "workspace-cis-exception-remove", frameworkId: "cis-benchmarks", tenantId: TENANT_A, exceptionId: exception.id })).rejects.toThrow("Wait for the tenant change")
      })
      saveWorkspace({ ...old, exceptions: [{ ...exception, expiresOn: "2026-01-02" }] })
      expect((await plan()).status).toBe("in-review")
    } finally { saveWorkspace(old) }
  })

  it("allows rollback when a new exception blocks retry of an interrupted write", async () => {
    const context = setup()
    const { deps, tenant } = context
    const old = loadWorkspace(TENANT_A, "cis-benchmarks")
    const policy = tenant.addPolicy({ name: "One", settings: [setting(DEF_A, "off")] })
    const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: String(policy.id), policyName: "One", value: null }] })]
    const pack = policies.map(p => ({ ...p, provenance: { benchmark: "synthetic", version: "1.0", level: "Level 1" } }))
    const deployment = await planCisRemediation(deps, TENANT_A, { title: "Test", reference: "synthetic 1.0", policies: pack, findings, selectedFindingKeys: ["0:0"] }, "Admin")
    const { approved } = await approveFlow(context, deployment.id)
    const post = (action: string) => call(cisRoutes(deps), "/api/cis-remediation", { tenantId: TENANT_A, id: deployment.id, action, contentHash: approved.contentHash, confirm: true })
    // Restore the journal as it stood when the PUT was sent, before its response was recorded.
    let interrupted = approved
    tenant.failWrite = () => { interrupted = getChangeSet(deps, TENANT_A, approved.id); return "lost" }
    expect((await post("apply")).body.changeSet.status).toBe("uncertain")
    deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, TENANT_A, approved.id, () => interrupted, { actor: null, reason: "Interrupted during PUT" })
    expect(interrupted).toMatchObject({ status: "applying", preChange: expect.anything(), results: { "op-1": { status: "writing" } } })
    try {
      saveWorkspace({ ...old, exceptions: [{ id: "exc-1", benchmark: "synthetic", version: "1.0", level: 1, policyName: "Fakebook Alpha", settingId: DEF_A, owner: "Owner", reason: "Accepted", expiresOn: "2099-01-01", createdAt: "2026-01-01T00:00:00.000Z" }] })
      const blocked = { status: 409, body: { error: expect.stringContaining("active CIS exception") } }
      expect(await post("retry")).toMatchObject(blocked)
      expect(getChangeSet(deps, TENANT_A, approved.id)).toMatchObject({ status: "uncertain", attempts: 1, preChange: interrupted.preChange, results: interrupted.results, review: approved.review })
      expect(await post("retry")).toMatchObject(blocked)
      expect(await post("rollback-create")).toMatchObject({ status: 200, body: { changeSet: { status: "in-review", rollbackOf: approved.id } } })
      expect(tenant.writeCount()).toBe(1)
    } finally { saveWorkspace(old) }
  })

  it("checks a legacy plan against its saved assessment and refuses an unverifiable source", async () => {
    const { deps, tenant } = setup()
    const old = loadWorkspace(TENANT_A, "cis-benchmarks")
    const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Missing" })]
    const pack = parsePolicies(policies.map(policy => ({ ...policy, provenance: { benchmark: "synthetic", version: "1.0", level: "Level 1" } })))
    const assessment = { tenantId: TENANT_A, frameworkId: "cis-benchmarks", reference: "synthetic 1.0", runId: "legacy", assessedAt: new Date().toISOString(), policyCount: 2, findings }
    const exception = { id: "exc-1", benchmark: "synthetic", version: "1.0", level: 1 as const, policyName: "Fakebook Alpha", settingId: DEF_A, owner: "Owner", reason: "Accepted", expiresOn: "2099-01-01", createdAt: "2026-01-01T00:00:00.000Z" }
    try {
      const saved = { ...old, history: [{ assessment, policies: pack }] }
      saveWorkspace(saved)
      const deployment = await planCisRemediation(deps, TENANT_A, { title: "Test", ...assessment, policies: pack, selectedPolicyIndexes: [0] }, "Admin")
      deps.records.update<CisRemediationRecord>(DOMAINS.cisRemediations, TENANT_A, deployment.id, row => {
        const { exceptionKeys: _legacy, ...record } = row
        return record
      }, { actor: "Admin", reason: "Simulate legacy review" })
      const blockers = async () => (await previewChangeSet(deps, TENANT_A, deployment.changeSetId!)).blockers
      saveWorkspace({ ...saved, exceptions: [{ ...exception, version: "2.0" }] })
      expect(await blockers()).toEqual([])
      saveWorkspace({ ...saved, exceptions: [exception] })
      expect(await blockers()).toContainEqual(expect.stringContaining("active CIS exception"))
      saveWorkspace({ ...saved, exceptions: [exception], history: [] })
      expect(await blockers()).toContainEqual(expect.stringContaining("saved assessment"))
      expect(tenant.writeCount()).toBe(0)
    } finally { saveWorkspace(old) }
  })

  it("blocks a restricted Pro tenant on the direct and generic routes after approval", async () => {
    const context = setup()
    const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Missing" })]
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings, selectedFindingKeys: ["0:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    setCisRemediationProvider(() => false)
    const route = cisRoutes(context.deps)
    for (const action of ["plan", "preview", "approve", "reject", "apply", "retry", "fix"]) {
      const result = await call(route, "/api/cis-remediation", { action, tenantId: TENANT_A, id: deployment.id })
      expect(result.status).toBe(402)
    }
    await expect(applyChangeSet(context.deps, TENANT_A, deployment.changeSetId!, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")).rejects.toMatchObject(PLAN_ENDED)
    expect(context.tenant.writeCount()).toBe(0)
  })

  it("refuses a tenant whose plan does not include CIS Benchmarks, before any write", async () => {
    cisPlan = "community"
    const context = setup()
    await expect(planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Missing" })], selectedFindingKeys: ["0:0"] }, "Admin")).rejects.toMatchObject(PLAN_ENDED)
    expect(context.tenant.writeCount()).toBe(0)
  })

  it("previews with no write calls, live planning notice and per policy in-place exposure", async () => {
    const context = setup()
    const existing = context.tenant.addPolicy({ name: "Tenant Alpha", settings: [setting(DEF_A, "fake-off")], assignments: [{ id: "a1", source: "direct", target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }] })
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: existing.id as string, policyName: "Tenant Alpha", value: null }] })], selectedFindingKeys: ["0:0"] }, "Admin")
    const writesBefore = context.tenant.writeCount()
    const preview = await previewCisRemediation(context.deps, TENANT_A, deployment.id)
    expect(context.tenant.writeCount()).toBe(writesBefore)
    expect(context.tenant.calls.filter((call) => call.method !== "GET")).toEqual([])
    expect(preview.offlineNotice).toBe(OFFLINE_PREVIEW_NOTICE)
    expect(preview.changeSet.notice).toContain("reads current tenant policies")
    expect(preview.policies[0]).toMatchObject({ inPlace: true, assignedExposure: true, assignmentCount: 1 })
    expect(preview.policies[0]!.note).toContain("keeps that broad exposure")
    expect(preview.unassignedNotice).toContain("no assignments")
  })

  it("applies only selected findings, creates unassigned and never copies assignments, with backup and audit", async () => {
    const context = setup()
    const existing = context.tenant.addPolicy({ name: "Tenant Alpha", settings: [setting(DEF_A, "fake-off")], assignments: [{ id: "a1", source: "direct", target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }] })
    const findings = [
      finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: existing.id as string, policyName: "Tenant Alpha", value: null }] }),
      finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Missing", policyName: "Fakebook Beta", settingId: DEF_B }),
    ]
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings, selectedFindingKeys: ["0:0", "1:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    expect(preview.changeSet.operations.every((operation) => operation.action === "create" || operation.action === "update")).toBe(true)
    const result = await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    expect(result.changeSet.status).toBe("applied")
    expect(result.changeSet.operations.every((operation) => !operation.setsAssignments)).toBe(true)
    expect(context.backups).toEqual([TENANT_A])
    expect(context.audits.length).toBeGreaterThanOrEqual(1)
    const created = [...context.tenant.policies.values()].find((policy) => policy.name === "[Baseline] Fakebook Beta")!
    expect(created.assignments).toEqual([])
    expect(context.tenant.policies.get(existing.id as string)?.assignments).toHaveLength(1)
    // Re-running the comparison inputs: the updated setting now matches the benchmark value.
    const updated = context.tenant.policies.get(existing.id as string)!
    expect(JSON.stringify(updated.settings)).toContain(DEF_A)
    expect(JSON.stringify(updated.settings)).toContain("fake-on")
  })

  it("keeps the benchmark display name beside the unchanged reference", async () => {
    const context = setup()
    const named = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", benchmarkName: " Synthetic Benchmark ", policies, findings: [], selectedPolicyIndexes: [0] }, "Admin")
    expect(named).toMatchObject({ reference: "synthetic 1.0", benchmarkName: "Synthetic Benchmark" })
    const unnamed = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [], selectedPolicyIndexes: [0] }, "Admin")
    expect(unnamed).toMatchObject({ reference: "synthetic 1.0", benchmarkName: null })
  })

  it("handles a name collision exactly as change sets do: warns, creates another, never overwrites", async () => {
    const context = setup()
    const collision = context.tenant.addPolicy({ name: "[Baseline] Fakebook Alpha", description: "keep me" })
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [], selectedPolicyIndexes: [0] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    expect(preview.changeSet.operations[0]!.warnings.join(" ")).toContain("already exist")
    const result = await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    expect(result.changeSet.status).toBe("applied")
    expect(context.tenant.policies.get(collision.id as string)?.description).toBe("keep me")
    expect([...context.tenant.policies.values()].filter((policy) => policy.name === "[Baseline] Fakebook Alpha")).toHaveLength(2)
    const created = [...context.tenant.policies.values()].find((policy) => policy.name === "[Baseline] Fakebook Alpha" && policy.id !== collision.id)!
    expect(created.assignments).toEqual([])
  })

  it("aborts before any write when the pre-change backup fails", async () => {
    const context = setup({ backup: "fail" })
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Missing", policyName: "Fakebook Beta", settingId: DEF_B })], selectedFindingKeys: ["1:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    await expect(applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")).rejects.toThrow()
    expect(context.tenant.writeCount()).toBe(0)
  })

  it("does not start the pre-change backup when the plan ends during the final observation", async () => {
    const context = setup()
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Missing", policyName: "Fakebook Beta", settingId: DEF_B })], selectedFindingKeys: ["1:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    const graphFor = context.deps.graph
    let reads = 0
    context.deps.graph = async (...args) => {
      const graph = await graphFor(...args)
      return async (method, path, body, options) => {
        const response = await graph(method, path, body, options)
        if (method === "GET") {
          reads += 1
          if (reads === 1) cisPlan = "community"
        }
        return response
      }
    }
    await expect(applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin"))
      .rejects.toMatchObject(PLAN_ENDED)
    expect(context.backups).toEqual([])
    expect(context.tenant.writeCount()).toBe(0)
  })

  it("does not make nested planning reads after access is revoked during the policy detail read", async () => {
    const context = setup()
    const existing = context.tenant.addPolicy({ name: "Tenant Alpha", settings: [setting(DEF_A, "fake-off")] })
    const graphFor = context.deps.graph
    const readPaths: string[] = []
    context.deps.graph = async (...args) => {
      const graph = await graphFor(...args)
      return async (method, path, body, options) => {
        if (method === "GET") {
          readPaths.push(path)
          if (readPaths.length === 1) cisPlan = "community"
        }
        return graph(method, path, body, options)
      }
    }
    await expect(planCisRemediation(context.deps, TENANT_A, {
      title: "Deploy", reference: "synthetic 1.0", policies,
      findings: [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: existing.id as string, policyName: "Tenant Alpha", value: null }] })],
      selectedFindingKeys: ["0:0"],
    }, "Admin")).rejects.toMatchObject(PLAN_ENDED)
    expect(readPaths).toHaveLength(1)
  })

  it("writes nothing when the plan ends during the pre-change backup", async () => {
    const context = setup()
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Missing", policyName: "Fakebook Beta", settingId: DEF_B })], selectedFindingKeys: ["1:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    const api = context.deps.api
    context.deps.api = async (path, tenantId, body) => {
      const response = await api(path, tenantId, body)
      if (path === "/api/backup/status") cisPlan = "community"
      return response
    }
    await expect(applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin"))
      .rejects.toMatchObject(PLAN_ENDED)
    expect(context.backups).toEqual([TENANT_A])
    expect(context.tenant.writeCount()).toBe(0)
  })

  it("stops before later writes and read-back when the plan ends during the write phase", async () => {
    const context = setup()
    const existing = context.tenant.addPolicy({ name: "Tenant Alpha", settings: [setting(DEF_A, "fake-off")] })
    const findings = [
      finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: existing.id as string, policyName: "Tenant Alpha", value: null }] }),
      finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Missing", policyName: "Fakebook Beta", settingId: DEF_B }),
    ]
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings, selectedFindingKeys: ["0:0", "1:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    const graphFor = context.deps.graph
    let revoked = false
    let readsAfterRevocation = 0
    context.deps.graph = async (...args) => {
      const graph = await graphFor(...args)
      return async (method, path, body, options) => {
        if (method === "GET" && revoked) readsAfterRevocation += 1
        return graph(method, path, body, options)
      }
    }
    context.tenant.failWrite = (_method, _path, count) => {
      if (count === 1) {
        revoked = true
        cisPlan = "community"
      }
      return undefined
    }
    const result = await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    expect(result.changeSet.status).toBe("uncertain")
    expect(Object.values(result.changeSet.results).map((operation) => operation.status)).toContain("uncertain")
    expect(Object.values(result.changeSet.results).map((operation) => operation.status)).not.toContain("verified")
    expect(readsAfterRevocation).toBe(0)
    expect(Object.values(result.changeSet.results).some((operation) => operation.message?.includes("no longer includes CIS Benchmarks"))).toBe(true)
    expect([...context.tenant.policies.values()].some((policy) => policy.name === "[Baseline] Fakebook Beta")).toBe(false)
    expect(JSON.stringify(context.tenant.policies.get(existing.id as string)?.settings)).toContain("fake-on")
  })

  it("does not persist approval when the plan ends during the approval preview", async () => {
    const context = setup()
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Missing", policyName: "Fakebook Beta", settingId: DEF_B })], selectedFindingKeys: ["1:0"] }, "Admin")
    const preview = await previewCisRemediation(context.deps, TENANT_A, deployment.id)
    const graphFor = context.deps.graph
    let reads = 0
    context.deps.graph = async (...args) => {
      const graph = await graphFor(...args)
      return async (method, path, body) => {
        if (method === "GET") {
          reads += 1
          if (reads === 1) cisPlan = "community"
        }
        return graph(method, path, body)
      }
    }
    await expect(approveCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, targetFingerprint: preview.changeSet.targetFingerprint, reviewer: "Reviewer" }, "Admin"))
      .rejects.toMatchObject(PLAN_ENDED)
    cisPlan = "pro"
    const after = await previewCisRemediation(context.deps, TENANT_A, deployment.id)
    expect(after.changeSet.status).toBe("in-review")
    expect(after.changeSet.approval.valid).toBe(false)
  })

  it("does not write on retry when the plan ends during target observation", async () => {
    const context = setup()
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Missing", policyName: "Fakebook Beta", settingId: DEF_B })], selectedFindingKeys: ["1:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    context.tenant.failWrite = (_method, _path, count) => count === 1 ? 400 : undefined
    const first = await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    expect(first.changeSet.status).toBe("failed")
    expect([...context.tenant.policies.values()].some((policy) => policy.name === "[Baseline] Fakebook Beta")).toBe(false)

    const graphFor = context.deps.graph
    let reads = 0
    context.deps.graph = async (...args) => {
      const graph = await graphFor(...args)
      return async (method, path, body) => {
        if (method === "GET") {
          reads += 1
          if (reads === 1) cisPlan = "community"
        }
        return graph(method, path, body)
      }
    }
    const retry = await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    expect(retry.changeSet.status).toBe("failed")
    expect(Object.values(retry.changeSet.results).some((operation) => operation.message?.includes("no longer includes CIS Benchmarks"))).toBe(true)
    expect([...context.tenant.policies.values()].some((policy) => policy.name === "[Baseline] Fakebook Beta")).toBe(false)
    expect(context.tenant.writeCount()).toBe(1)
  })

  it("aborts as stale when the tenant changed after approval", async () => {
    const context = setup()
    const existing = context.tenant.addPolicy({ name: "Tenant Alpha", settings: [setting(DEF_A, "fake-off")] })
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: existing.id as string, policyName: "Tenant Alpha", value: null }] })], selectedFindingKeys: ["0:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    context.tenant.policies.get(existing.id as string)!.description = "edited elsewhere"
    await expect(applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")).rejects.toMatchObject({ status: 409 })
    expect(context.tenant.writeCount()).toBe(0)
  })

  it("keeps rollback of applied changes available after the plan ends, while new deployments stay refused", async () => {
    const context = setup()
    const existing = context.tenant.addPolicy({ name: "Tenant Alpha", settings: [setting(DEF_A, "fake-off")], description: "before" })
    const findings = [
      finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: existing.id as string, policyName: "Tenant Alpha", value: null }] }),
      finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Missing", policyName: "Fakebook Beta", settingId: DEF_B }),
    ]
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings, selectedFindingKeys: ["0:0", "1:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    const second = await planCisRemediation(context.deps, TENANT_A, { title: "Second", reference: "synthetic 1.0", policies, findings, selectedFindingKeys: ["1:0"] }, "Admin")

    // The plan ends after the apply: recovery still works end to end, with review and approval.
    cisPlan = "community"
    const createdId = [...context.tenant.policies.values()].find((policy) => policy.name === "[Baseline] Fakebook Beta")!.id as string
    const rollbackPreview = await previewCisRollback(context.deps, TENANT_A, deployment.id)
    expect(rollbackPreview.operations.map((operation) => operation.action).sort()).toEqual(["delete", "update"])
    const rollback = await createCisRollback(context.deps, TENANT_A, deployment.id, {}, "Admin")
    const review = await previewChangeSet(context.deps, TENANT_A, rollback.id)
    await expect(applyChangeSet(context.deps, TENANT_A, rollback.id, { contentHash: review.contentHash, confirmed: true }, "Admin")).rejects.toThrow(/approval/)
    await expect(approveChangeSet(context.deps, TENANT_A, rollback.id, { contentHash: "0".repeat(64), targetFingerprint: review.targetFingerprint, reviewer: "Reviewer" }, "Admin")).rejects.toThrow(/differs from what you reviewed/)
    await approveChangeSet(context.deps, TENANT_A, rollback.id, { contentHash: review.contentHash, targetFingerprint: review.targetFingerprint, reviewer: "Reviewer" }, "Admin")
    const applied = await applyChangeSet(context.deps, TENANT_A, rollback.id, { contentHash: review.contentHash, confirmed: true }, "Admin")
    expect(applied.status).toBe("applied")
    expect(context.tenant.policies.has(createdId)).toBe(false)
    expect(context.tenant.policies.get(existing.id as string)?.description).toBe("before")

    // A new deployment, or the approval and apply of one planned before, still needs the plan.
    const writes = context.tenant.writeCount()
    await expect(planCisRemediation(context.deps, TENANT_A, { title: "Again", reference: "synthetic 1.0", policies, findings, selectedFindingKeys: ["1:0"] }, "Admin")).rejects.toMatchObject(PLAN_ENDED)
    await expect(previewCisRemediation(context.deps, TENANT_A, second.id)).rejects.toMatchObject(PLAN_ENDED)
    await expect(previewChangeSet(context.deps, TENANT_A, second.changeSetId!)).rejects.toMatchObject(PLAN_ENDED)
    await expect(applyChangeSet(context.deps, TENANT_A, second.changeSetId!, { contentHash: "0".repeat(64), confirmed: true }, "Admin")).rejects.toMatchObject(PLAN_ENDED)
    expect(context.tenant.writeCount()).toBe(writes)
  })

  it("serves the rollback route actions to a Community tenant and refuses deployment actions with 402", async () => {
    const context = setup()
    const findings = [finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Missing", policyName: "Fakebook Beta", settingId: DEF_B })]
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings, selectedFindingKeys: ["1:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    expect([...context.tenant.policies.values()].some((policy) => policy.name === "[Baseline] Fakebook Beta")).toBe(true)

    cisPlan = "community"
    context.deps.plan = async () => "community"
    const route = cisRoutes(context.deps)
    const post = (body: Record<string, unknown>) => call(route, "/api/cis-remediation", { tenantId: TENANT_A, id: deployment.id, ...body })
    expect((await post({ action: "plan", title: "Again", reference: "synthetic 1.0", policies, findings, selectedFindingKeys: ["1:0"] })).status).toBe(402)
    expect((await post({ action: "preview" })).status).toBe(402)
    expect((await post({ action: "list" })).status).toBe(200)
    expect((await post({ action: "rollback-preview" })).status).toBe(200)
    expect((await post({ action: "rollback-create" })).status).toBe(200)
    const review = await post({ action: "rollback-review" })
    expect(review.status).toBe(200)
    expect((await post({ action: "rollback-approve", contentHash: review.body.contentHash, targetFingerprint: review.body.targetFingerprint, reviewer: "Reviewer" })).status).toBe(200)
    const applied = await post({ action: "rollback-apply", contentHash: review.body.contentHash, confirm: true })
    expect(applied.status).toBe(200)
    expect(applied.body.changeSet.status).toBe("applied")
    expect([...context.tenant.policies.values()].some((policy) => policy.name === "[Baseline] Fakebook Beta")).toBe(false)
  })

  it("rolls back exactly the recorded creates and setting changes, then offers re-comparison", async () => {
    const context = setup()
    const existing = context.tenant.addPolicy({ name: "Tenant Alpha", settings: [setting(DEF_A, "fake-off")], description: "before" })
    const findings = [
      finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: existing.id as string, policyName: "Tenant Alpha", value: null }] }),
      finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Missing", policyName: "Fakebook Beta", settingId: DEF_B }),
    ]
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings, selectedFindingKeys: ["0:0", "1:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    expect([...context.tenant.policies.values()].some((policy) => policy.name === "[Baseline] Fakebook Beta")).toBe(true)
    const rollbackPreview = await previewCisRollback(context.deps, TENANT_A, deployment.id)
    expect(rollbackPreview.recompareNotice).toBe(RECOMPARE_NOTICE)
    const rollback = await createCisRollback(context.deps, TENANT_A, deployment.id, {}, "Admin")
    expect(listCisRemediations(context.deps, TENANT_A)[0]).toMatchObject({ id: deployment.id, status: "applied", rollbackChangeSetId: rollback.id, rollbackStatus: "in-review" })
    expect(listCisRemediations(context.deps, TENANT_A)[0]).not.toHaveProperty("history")
    const rollbackPreview2 = await previewChangeSet(context.deps, TENANT_A, rollback.id)
    await approveChangeSet(context.deps, TENANT_A, rollback.id, { contentHash: rollbackPreview2.contentHash, targetFingerprint: rollbackPreview2.targetFingerprint, reviewer: "Reviewer" }, "Admin")
    const applied = await applyChangeSet(context.deps, TENANT_A, rollback.id, { contentHash: rollbackPreview2.contentHash, confirmed: true }, "Admin")
    expect(applied.status).toBe("applied")
    expect(listCisRemediations(context.deps, TENANT_A)[0]).toMatchObject({ id: deployment.id, rollbackStatus: "applied" })
    expect([...context.tenant.policies.values()].some((policy) => policy.name === "[Baseline] Fakebook Beta")).toBe(false)
    expect(context.tenant.policies.get(existing.id as string)?.description).toBe("before")
    expect(context.audits.length).toBeGreaterThanOrEqual(2)
  })

  it("updates only explicitly chosen differing policies and leaves a matching policy alone", async () => {
    const context = setup()
    const matching = context.tenant.addPolicy({ name: "Tenant Matching", settings: [{ id: "0", ...policies[0]!.settings[0]! }] })
    const first = context.tenant.addPolicy({ name: "Tenant Conflict One", settings: [setting(DEF_A, "fake-off")] })
    const second = context.tenant.addPolicy({ name: "Tenant Conflict Two", settings: [setting(DEF_A, "fake-other")] })
    const observed = [matching, first, second].map((policy) => ({ policyId: policy.id as string, policyName: policy.name as string, value: (policy.settings as Item[])[0]!.settingInstance! }))
    const input = { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed, recommended: policies[0]!.settings[0]!.settingInstance })], selectedFindingKeys: ["0:0"] }
    for (const replaceTargets of [undefined, { "0:0": [] }, { "0:0": [matching.id as string] }, { "0:0": [first.id as string, first.id as string] }, { "0:0": [TENANT_B] }]) {
      await expect(planCisRemediation(context.deps, TENANT_A, { ...input, replaceTargets }, "Admin")).rejects.toThrow("Select the differing policies")
    }
    const deployment = await planCisRemediation(context.deps, TENANT_A, { ...input, replaceTargets: { "0:0": [first.id as string, second.id as string] } }, "Admin")
    expect(deployment.items.map((item) => [item.action, item.targetId])).toEqual([["update", first.id], ["update", second.id]])
    const { preview } = await approveFlow(context, deployment.id)
    await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    const puts = context.tenant.calls.filter((call) => call.method === "PUT")
    expect(puts.some((call) => call.path.includes(matching.id as string))).toBe(false)
    for (const policy of [first, second]) expect(JSON.stringify(context.tenant.policies.get(policy.id as string)?.settings)).toContain("fake-on")
  })

  it("refuses to plan when every observed tenant policy already holds the recommended value", async () => {
    const context = setup()
    const matching = context.tenant.addPolicy({ name: "Tenant Matching", settings: [{ id: "0", ...policies[0]!.settings[0]! }] })
    await expect(planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: matching.id as string, policyName: "Tenant Matching", value: null }] })], selectedFindingKeys: ["0:0"] }, "Admin"))
      .rejects.toMatchObject({ status: 409 })
  })

  it("merges every selected setting a tenant policy holds into one update and puts Missing settings into the new policy", async () => {
    const context = setup()
    const pack = [{ ...policyJson("Fakebook Combined", DEF_A, "fake-on"), settings: [policyJson("x", DEF_A, "fake-on").settings[0]!, policyJson("x", DEF_B, "fake-on").settings[0]!] }, policyJson("Fakebook Gamma", "fakebook_setting_gamma", "fake-on")]
    const existing = context.tenant.addPolicy({ name: "Tenant Alpha", settings: [setting(DEF_A, "fake-off"), setting("fakebook_setting_gamma", "fake-off")] })
    const observed = [{ policyId: existing.id as string, policyName: "Tenant Alpha", value: null }]
    const findings = [
      finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", policyName: "Fakebook Combined", observed }),
      finding({ key: "0:1", policyIndex: 0, settingIndex: 1, status: "Missing", policyName: "Fakebook Combined", settingId: DEF_B }),
      finding({ key: "1:0", policyIndex: 1, settingIndex: 0, status: "Different", policyName: "Fakebook Gamma", settingId: "fakebook_setting_gamma", observed }),
    ]
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies: pack, findings, selectedFindingKeys: ["0:0", "0:1", "1:0"] }, "Admin")
    expect(deployment.items).toHaveLength(2)
    expect(deployment.items.find((item) => item.action === "update")).toMatchObject({ targetId: existing.id, findingKeys: ["0:0", "1:0"] })
    expect(deployment.items.find((item) => item.action === "create")).toMatchObject({ policyIndex: 0, findingKeys: ["0:1"] })
    const { preview } = await approveFlow(context, deployment.id)
    await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    const updated = JSON.stringify(context.tenant.policies.get(existing.id as string)?.settings)
    expect(updated).not.toContain(DEF_B)
    expect(updated).not.toContain("fake-off")
    const created = [...context.tenant.policies.values()].find((policy) => policy.name === "[Baseline] Fakebook Combined")!
    expect(JSON.stringify(created.settings)).toContain(DEF_B)
    expect(JSON.stringify(created.settings)).not.toContain(DEF_A)
  })

  it("keeps the template reference and setting template references of a template-based target", async () => {
    const context = setup()
    const templated: Item = { settingInstance: { "@odata.type": choice, settingDefinitionId: DEF_A, settingInstanceTemplateReference: { settingInstanceTemplateId: "synthetic-instance-template" }, choiceSettingValue: { value: "fake-off", children: [], settingValueTemplateReference: { settingValueTemplateId: "synthetic-value-template", useTemplateDefault: false } } } }
    const existing = context.tenant.addPolicy({ name: "Tenant Endpoint Security", templateReference: { templateId: "synthetic-template_1", templateFamily: "endpointSecurityAntivirus", templateDisplayName: "Synthetic", templateDisplayVersion: "1" }, settings: [templated] })
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies, findings: [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: existing.id as string, policyName: "Tenant Endpoint Security", value: null }] })], selectedFindingKeys: ["0:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    const put = context.tenant.calls.find((call) => call.method === "PUT" && call.path.includes(existing.id as string))!
    expect((put.body!.templateReference as Item).templateId).toBe("synthetic-template_1")
    const instance = ((put.body!.settings as Item[])[0]!.settingInstance as Item)
    expect(instance.settingInstanceTemplateReference).toEqual({ settingInstanceTemplateId: "synthetic-instance-template" })
    expect(instance.choiceSettingValue).toMatchObject({ value: "fake-on", settingValueTemplateReference: { settingValueTemplateId: "synthetic-value-template", useTemplateDefault: false } })
  })

  it("keeps extra tenant children when it remediates a grouped root and changes only the recommended leaves", async () => {
    const context = setup()
    const group = "#microsoft.graph.deviceManagementConfigurationGroupSettingCollectionInstance"
    const child = (id: string, value: string): Item => ({ "@odata.type": choice, settingDefinitionId: id, choiceSettingValue: { value, children: [] } })
    const root = (children: Item[]): Item => ({ "@odata.type": group, settingDefinitionId: "fakebook_payload", groupSettingCollectionValue: [{ children }] })
    const pack = [{ name: "Fakebook Payload", platforms: "windows10", technologies: "mdm", description: "synthetic", settings: [{ settingInstance: root([child("fakebook_payload_one", "fake-on"), child("fakebook_payload_two", "fake-on")]) }] }]
    const existing = context.tenant.addPolicy({ name: "Tenant Payload", settings: [{ settingInstance: root([child("fakebook_payload_one", "fake-on"), child("fakebook_payload_two", "fake-off"), child("fakebook_payload_extra", "fake-extra")]) }] })
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies: pack, findings: [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", policyName: "Fakebook Payload", settingId: "fakebook_payload", observed: [{ policyId: existing.id as string, policyName: "Tenant Payload", value: null }] })], selectedFindingKeys: ["0:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    const children = (((context.tenant.policies.get(existing.id as string)!.settings as Item[])[0]!.settingInstance as Item).groupSettingCollectionValue as Item[])[0]!.children as Item[]
    expect(children.map((entry) => [entry.settingDefinitionId, (entry.choiceSettingValue as Item).value])).toEqual([["fakebook_payload_one", "fake-on"], ["fakebook_payload_two", "fake-on"], ["fakebook_payload_extra", "fake-extra"]])
  })

  it("keeps tenant group collection entries beyond the pack entries, in order, and merges the matched entry", async () => {
    const context = setup()
    const group = "#microsoft.graph.deviceManagementConfigurationGroupSettingCollectionInstance"
    const child = (id: string, value: string): Item => ({ "@odata.type": choice, settingDefinitionId: id, choiceSettingValue: { value, children: [] } })
    const root = (entries: Item[][]): Item => ({ "@odata.type": group, settingDefinitionId: "fakebook_payload", groupSettingCollectionValue: entries.map((children) => ({ children })) })
    const pack = [{ name: "Fakebook Payload", platforms: "windows10", technologies: "mdm", description: "synthetic", settings: [{ settingInstance: root([[child("fakebook_payload_one", "fake-on")]]) }] }]
    const existing = context.tenant.addPolicy({ name: "Tenant Payload", settings: [{ settingInstance: root([[child("fakebook_payload_one", "fake-off"), child("fakebook_payload_extra", "fake-extra")], [child("fakebook_payload_other", "fake-second")], [child("fakebook_payload_other", "fake-third")]]) }] })
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies: pack, findings: [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", policyName: "Fakebook Payload", settingId: "fakebook_payload", observed: [{ policyId: existing.id as string, policyName: "Tenant Payload", value: null }] })], selectedFindingKeys: ["0:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    const entries = (((context.tenant.policies.get(existing.id as string)!.settings as Item[])[0]!.settingInstance as Item).groupSettingCollectionValue as Item[])
    expect(entries.map((entry) => (entry.children as Item[]).map((item) => `${String(item.settingDefinitionId)}=${String((item.choiceSettingValue as Item).value)}`))).toEqual([
      ["fakebook_payload_one=fake-on", "fakebook_payload_extra=fake-extra"],
      ["fakebook_payload_other=fake-second"],
      ["fakebook_payload_other=fake-third"],
    ])
  })

  it.each([
    ["clears a nested simple collection to the empty recommended list", [], ["fake-a", "fake-b"]],
    ["replaces a nested simple collection with the recommended values exactly", ["fake-c"], ["fake-a", "fake-b"]],
  ])("%s, and the comparison then reads the root as matching", async (_name, recommended, tenantValues) => {
    const context = setup()
    const group = "#microsoft.graph.deviceManagementConfigurationGroupSettingCollectionInstance"
    const list = (values: string[]): Item => ({ "@odata.type": "#microsoft.graph.deviceManagementConfigurationSimpleSettingCollectionInstance", settingDefinitionId: "fakebook_payload_list",
      simpleSettingCollectionValue: values.map((value) => ({ "@odata.type": "#microsoft.graph.deviceManagementConfigurationStringSettingValue", value })) })
    const flag = (value: string): Item => ({ "@odata.type": choice, settingDefinitionId: "fakebook_payload_flag", choiceSettingValue: { value, children: [] } })
    const root = (children: Item[]): Item => ({ "@odata.type": group, settingDefinitionId: "fakebook_payload", groupSettingCollectionValue: [{ children }] })
    const packRoot = root([list(recommended), flag("fake-on")])
    const pack = [{ name: "Fakebook Payload", platforms: "windows10", technologies: "mdm", description: "synthetic", settings: [{ settingInstance: packRoot }] }]
    const existing = context.tenant.addPolicy({ name: "Tenant Payload", settings: [{ settingInstance: root([list(tenantValues), flag("fake-on"), flag("fake-extra-is-ignored")].map((entry, index) => index === 2 ? { ...entry, settingDefinitionId: "fakebook_payload_extra" } : entry)) }] })
    expect(rootMatches(packRoot as Json, (context.tenant.policies.get(existing.id as string)!.settings as Item[])[0]!.settingInstance as Json)).toBe(false)
    const deployment = await planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies: pack, findings: [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", policyName: "Fakebook Payload", settingId: "fakebook_payload", observed: [{ policyId: existing.id as string, policyName: "Tenant Payload", value: null }] })], selectedFindingKeys: ["0:0"] }, "Admin")
    const { preview } = await approveFlow(context, deployment.id)
    await applyCisRemediation(context.deps, TENANT_A, deployment.id, { contentHash: preview.changeSet.contentHash, confirmed: true }, "Admin")
    const instance = (context.tenant.policies.get(existing.id as string)!.settings as Item[])[0]!.settingInstance as Item
    const children = ((instance.groupSettingCollectionValue as Item[])[0]!.children as Item[])
    expect(((children.find((entry) => entry.settingDefinitionId === "fakebook_payload_list")!.simpleSettingCollectionValue as Item[]).map((entry) => entry.value))).toEqual(recommended)
    expect(children.some((entry) => entry.settingDefinitionId === "fakebook_payload_extra")).toBe(true)
    expect(rootMatches(packRoot as Json, instance as Json)).toBe(true)
  })

  it("counts operations against the change-set limit", async () => {
    const context = setup()
    const pack = Array.from({ length: 26 }, (_, index) => policyJson(`Fakebook ${index}`, `fakebook_setting_${index}`, "fake-on"))
    const findings = pack.map((_, index) => finding({ key: `${index}:0`, policyIndex: index, settingIndex: 0, status: "Missing", settingId: `fakebook_setting_${index}` }))
    await expect(planCisRemediation(context.deps, TENANT_A, { title: "Deploy", reference: "synthetic 1.0", policies: pack, findings, selectedFindingKeys: findings.map((entry) => entry.key) }, "Admin"))
      .rejects.toThrow("at most 25")
    expect(context.tenant.calls).toEqual([])
  })
})

it("applies at the history cap and saves the same check only after explicit pruning", async () => {
  const { deps, tenant } = setup()
  const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Missing" })]
  const pack = parsePolicies(policies)
  const history = Array.from({ length: 50 }, (_, index) => ({
    policies: pack,
    assessment: { tenantId: TENANT_A, frameworkId: "cis-benchmarks", reference: "synthetic", runId: "source-" + index,
      assessedAt: new Date(Date.UTC(2026, 0, 50 - index)).toISOString(), policyCount: 0, findings },
  }))
  const workspace = () => loadWorkspace(TENANT_A, "cis-benchmarks")
  saveWorkspace({ ...workspace(), history })
  const deployment = await planCisRemediation(deps, TENANT_A, { title: "Test", runId: "source-49", reference: "synthetic", policies, findings, selectedFindingKeys: ["0:0"] }, "Admin")
  const { changeSet } = await previewCisRemediation(deps, TENANT_A, deployment.id)
  const post = (body: Record<string, unknown>) => call(cisRoutes(deps), "/api/cis-remediation", { tenantId: TENANT_A, id: deployment.id, ...body })
  const applied = (await post({ action: "fix", contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint, confirm: true })).body.changeSet
  expect(applied.status).toBe("applied")
  const read = vi.fn(async () => [])
  const check = () => getChangeSet(deps, TENANT_A, applied.id).cisCheck
  const stop = startRechecks(deps)
  try {
    expect(workspaceView(workspace()).waitingChecks).toEqual([{ runId: "source-49", id: applied.id, title: "Test" }])
    await recheck(deps, TENANT_A, applied.id, read)
    expect(check()).toMatchObject({ state: "unavailable", reason: "history", historyLimit: "count", historyUpdatedAt: workspace().updatedAt })
    expect(read).not.toHaveBeenCalled()
    await expect(handleFramework({ action: "workspace-delete-assessment", tenantId: TENANT_A, frameworkId: "cis-benchmarks", runId: "source-49" })).rejects.toThrow("waiting re-check")
    expect(workspace().history).toEqual(history)
    expect(pruneHistory(workspace(), 10)).toHaveLength(39)
    deps.recheckCis = vi.fn(async () => {})
    // The actual result can be larger than the estimate based on the newest run.
    const storage = await import("../src/main/frameworks/workspaces")
    const { HISTORY_FULL_MESSAGE } = await import("../src/shared/frameworks/workspace-history")
    const save = vi.spyOn(storage, "saveWorkspace").mockImplementationOnce(() => { throw new Error(HISTORY_FULL_MESSAGE) })
    try {
      expect((await post({ action: "check-again" })).status).toBe(200)
      await recheck(deps, TENANT_A, applied.id, read)
      expect(check()).toMatchObject({ state: "unavailable", reason: "history", historyLimit: "size", historyUpdatedAt: workspace().updatedAt })
      expect(workspace().history).toEqual([...history.slice(0, 10), history[49]])
    } finally { save.mockRestore() }
    expect((await post({ action: "check-again" })).status).toBe(200)
    await recheck(deps, TENANT_A, applied.id, read)
    expect(check()).toMatchObject({ state: "checked", runId: applied.cisCheck.runId })
    expect(workspace().history.slice(1)).toEqual([...history.slice(0, 10), history[49]])
    expect(workspace().history[0]?.policies).toEqual(pack)
    expect(tenant.writeCount()).toBe(1)
    expect(pruneHistory(workspace(), 10)).toContain("source-49")
  } finally { stop() }
})

it("resumes a pending check once with the original pack and keeps a newer draft", async () => {
  const context = setup()
  const { deps } = context
  const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Missing" })]
  const assessment = { tenantId: TENANT_A, frameworkId: "cis-benchmarks", reference: "synthetic", runId: "origin", assessedAt: new Date().toISOString(), policyCount: 0, findings }
  const pack = parsePolicies(policies)
  saveWorkspace({ ...loadWorkspace(TENANT_A, "cis-benchmarks"), reference: "new draft", policies: pack.slice(1), history: [{ assessment, policies: pack }] })
  const deployment = await planCisRemediation(deps, TENANT_A, { title: "Test", runId: assessment.runId, reference: assessment.reference, policies, findings, selectedFindingKeys: ["0:0"] }, "Admin")
  const { approved } = await approveFlow(context, deployment.id)
  const applied = await applyChangeSet(deps, TENANT_A, approved.id, { confirmed: true, contentHash: approved.contentHash }, "Admin")
  expect(applied.cisCheck?.state).toBe("pending")
  let reads = 0
  const read = async () => {
    reads++
    return [{ ...pack[0]!, id: TENANT_A, targeting: { state: "unassigned" as const, targets: [], limitations: [] } }]
  }
  const { withTenantWrite } = await import("../src/main/features/write-lock")
  const { DOMAINS } = await import("../src/main/features/domains")
  const setStatus = (status: "applying" | "applied") => deps.records.update<import("../src/main/features/change-sets/model").ChangeSetRecord>(
    DOMAINS.changeSets, TENANT_A, approved.id, row => ({ ...row, status }), { actor: null, reason: "Retry" })
  setStatus("applying")
  await recheck(deps, TENANT_A, approved.id, read)
  expect(reads).toBe(0)
  setStatus("applied")
  await withTenantWrite(TENANT_A, "busy", () => recheck(deps, TENANT_A, approved.id, read))
  expect(reads).toBe(0)
  await recheck(deps, TENANT_A, approved.id, async () => { throw new Error("offline") })
  expect(getChangeSet(deps, TENANT_A, approved.id).cisCheck).toMatchObject({ state: "pending", failures: 1 })
  for (const status of [401, 403, 503, 503]) {
    await recheck(deps, TENANT_A, approved.id, async () => { throw Object.assign(new Error("offline"), { status }) })
    expect(getChangeSet(deps, TENANT_A, approved.id).cisCheck).toMatchObject({ state: "pending", reason: status === 503 ? "read" : "access", retryAt: expect.any(Number) })
  }
  deps.recheckCis = vi.fn(async () => {})
  cisPlan = "community"
  await recheck(deps, TENANT_A, approved.id, read)
  expect(getChangeSet(deps, TENANT_A, approved.id).cisCheck).toMatchObject({ state: "unavailable", reason: "plan" })
  cisPlan = "pro"
  const retryCheck = () => call(cisRoutes(deps), "/api/cis-remediation", { tenantId: TENANT_A, id: deployment.id, action: "check-again" })
  expect((await retryCheck()).status).toBe(200)
  expect(deps.recheckCis).toHaveBeenCalledWith(TENANT_A, approved.id)
  expect(getChangeSet(deps, TENANT_A, approved.id).cisCheck).toEqual({ runId: applied.cisCheck!.runId, state: "pending" })
  await recheck(deps, TENANT_A, approved.id, async () => withTenantWrite(TENANT_A, "retry", async () => []))
  expect(loadWorkspace(TENANT_A, "cis-benchmarks").history).toHaveLength(1)
  await recheck(deps, TENANT_A, approved.id, read)
  await recheck(deps, TENANT_A, approved.id, read)
  expect(reads).toBe(1)
  await retryCheck()
  expect(deps.recheckCis).toHaveBeenCalledTimes(1)
  expect(getChangeSet(deps, TENANT_A, approved.id).cisCheck).toMatchObject({ state: "checked", findings: [{ status: "Present", scope: [{ targeting: { state: "unassigned" } }] }] })
  const saved = loadWorkspace(TENANT_A, "cis-benchmarks")
  expect(saved.history).toHaveLength(2)
  expect(saved.history[0]?.policies).toEqual(pack)
  expect(saved.reference).toBe("new draft")
  expect(saved.policies).toEqual(pack.slice(1))
})

async function createReview(context: ReturnType<typeof setup>, count = 1, dialog = false) {
  const findings = policies.slice(0, count).map((_, i) => finding({ key: i + ":0", policyIndex: i, settingIndex: 0, status: "Missing" }))
  const deployment = await planCisRemediation(context.deps, TENANT_A, { dialog, title: "Test", reference: "synthetic", policies, findings, selectedFindingKeys: findings.map(f => f.key) }, "Admin")
  const { changeSet } = await previewCisRemediation(context.deps, TENANT_A, deployment.id)
  const post = (body: Record<string, unknown>) => call(cisRoutes(context.deps), "/api/cis-remediation", { tenantId: TENANT_A, id: deployment.id, ...body })
  const fix = { action: "fix", contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint, confirm: true }
  return { deployment, post, fix, assigned: { ...fix, assignment: { allUsers: true }, assignmentTitle: "Scope", confirmBroad: true } }
}

it("blocks a refreshed preview that would overwrite an unrelated setting", async () => {
  const c = setup()
  const live = c.tenant.addPolicy({ name: "Other", settings: [setting(DEF_A, "off"), setting(DEF_B, "off")] })
  const f = finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Different", observed: [{ policyId: String(live.id), policyName: "Other", value: null }] })
  const d = await planCisRemediation(c.deps, TENANT_A, { title: "Test", reference: "test", policies, findings: [f], selectedFindingKeys: [f.key] }, "Admin")
  c.tenant.policies.get(String(live.id))!.settings = [setting(DEF_A, "off"), setting(DEF_B, "new")]
  const preview = await previewChangeSet(c.deps, TENANT_A, d.changeSetId!)
  expect(preview.blockers.length).toBeGreaterThan(0)
  await expect(approveChangeSet(c.deps, TENANT_A, d.changeSetId!, preview, "Admin")).rejects.toThrow()
})

it("names live conflicts and refuses a create if a differently named policy changed", async () => {
  const c = setup()
  const { post, fix } = await createReview(c)
  c.tenant.addPolicy({ name: "Other", settings: [setting(DEF_A, "off")] })
  expect(JSON.stringify((await post({ action: "preview" })).body)).toContain("Other")
  expect((await post(fix)).status).toBe(409)
  expect(c.tenant.writeCount()).toBe(0)
})

it("retains requested scope after partial creation and requires fresh review after retry", async () => {
  const c = setup()
  const { post, assigned } = await createReview(c, 2)
  c.tenant.failWrite = (_m, _p, n) => n === 2 ? 403 : undefined
  const result = await post(assigned)
  expect(result.body.changeSet).toMatchObject({ status: "partial" })
  expect(result.body.assignmentError).toMatch(/not applied/i)
  expect((await post({ action: "get" })).body.deployment).toMatchObject({ pendingAssignment: { allUsers: true } })
  expect((await post({ ...assigned, action: "retry" })).body.changeSet).toMatchObject({ status: "applied" })
  expect(c.tenant.writeCount()).toBe(3)
  const continuation = await post({ action: "assignment-continue", assignmentTitle: "Scope" })
  expect(continuation.body.deployment).toMatchObject({ status: "in-review" })
  const policy = [...c.tenant.policies.values()][0]!
  policy.name = "Renamed"
  const revised = await post({ action: "assignment-continue", assignmentTitle: "Scope" })
  expect(revised.body.deployment).toMatchObject({ status: "in-review", id: expect.not.stringMatching((continuation.body.deployment as { id: string }).id) })
  expect(c.tenant.writeCount()).toBe(3)
})

it("rolls back only scope after settings change and blocks changed assignments", async () => {
  const c = setup()
  const { post, assigned } = await createReview(c)
  const id = ((await post(assigned)).body.assignment as { deployment: { id: string } }).deployment.id
  const live = [...c.tenant.policies.values()][0]!
  live.settings = [setting(DEF_A, "changed")]
  const scope = live.assignments
  live.assignments = []
  expect((await previewCisRollback(c.deps, TENANT_A, id)).operations[0]?.blocked).toBeTruthy()
  live.assignments = scope!
  expect((await previewCisRollback(c.deps, TENANT_A, id)).operations[0]).toMatchObject({ blocked: null, diff: [] })
  expect((await post({ action: "rollback-create", id })).status).toBe(200)
  const review = await post({ action: "rollback-review", id })
  await post({ action: "rollback-approve", id, contentHash: review.body.contentHash, targetFingerprint: review.body.targetFingerprint })
  expect((await post({ action: "rollback-apply", id, contentHash: review.body.contentHash, confirm: true })).body.changeSet).toMatchObject({ status: "applied" })
  expect(live.settings).toEqual([setting(DEF_A, "changed")])
  expect(live.assignments).toEqual([])
})

it("reports an assignment-only 403 as refused", async () => {
  const c = setup()
  const { post, assigned } = await createReview(c)
  c.tenant.failWrite = (_m, path) => path.endsWith("/assign") ? 403 : undefined
  expect((await post(assigned)).body.assignment).toMatchObject({ changeSet: { status: "failed" } })
})

it("returns the persisted pending attempt before the background read finishes", async () => {
  const c = setup()
  const { post, fix } = await createReview(c)
  let release!: () => void
  c.deps.recheckCis = () => new Promise(resolve => { release = resolve })
  try {
    expect(await Promise.race([post(fix).then(r => r.status), new Promise(resolve => setTimeout(resolve, 300))])).toBe(200)
  } finally { release?.() }
})

it.each(["duplicate", "empty", "inherited", "exclusion", "platform"])("explains assignment scope issue %s", async mode => {
  const c = setup()
  const target: Item = mode === "exclusion" ? { "@odata.type": "#microsoft.graph.exclusionGroupAssignmentTarget", groupId: TENANT_A } : { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" }
  const live = c.tenant.addPolicy({ name: "Synthetic policy", settings: [setting(DEF_A, "fake-on")], assignments: [{ target, source: mode === "inherited" ? "policySets" : "direct" }] })
  const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Present", observed: [{ policyId: String(live.id), policyName: "Synthetic policy", value: null }] })]
  const assessment = { tenantId: TENANT_A, frameworkId: "cis-benchmarks", reference: "synthetic", runId: "test-run", assessedAt: new Date().toISOString(), policyCount: 1, findings }
  saveWorkspace({ ...loadWorkspace(TENANT_A, "cis-benchmarks"), history: [{ assessment, policies: parsePolicies(policies) }] })
  const post = (body: Record<string, unknown>) => call(cisRoutes(c.deps), "/api/cis-remediation", { tenantId: TENANT_A, policyId: live.id, runId: assessment.runId, findingKey: "0:0", ...body })
  const scope = await post({ action: "assignment-scope" })
  if (mode === "inherited") return expect(scope.body.error).toMatch(/policy set/i)
  const assignment = mode === "duplicate" ? { allDevices: true } : mode === "platform" ? { allUsers: true, filters: { macOS: { id: TENANT_A, mode: "include" } } } : {}
  const response = await post({ action: "assignment-plan", base: scope.body.base, assignment, confirmBroad: mode !== "exclusion", removeTargets: mode === "exclusion" ? [TENANT_A] : [], assignmentTitle: "Scope" })
  expect(response.body.error).toMatch(mode === "duplicate" ? /already targeted/i : mode === "platform" ? /platform/i : mode === "exclusion" ? /exclusion/i : /no assignment changes/i)
})

it("resumes a pending check when the tenant signs in and records why a missing pack cannot be checked", async () => {
  const c = setup()
  const { post, fix } = await createReview(c)
  const { id } = (await post(fix)).body.changeSet as { id: string }
  const actor = c.deps.actor
  c.deps.actor = () => null
  c.deps.reads = () => false
  vi.useFakeTimers()
  const stop = startRechecks(c.deps)
  try {
    await vi.advanceTimersByTimeAsync(15000)
    expect(getChangeSet(c.deps, TENANT_A, id).cisCheck?.state).toBe("pending")
    c.deps.actor = actor
    await vi.advanceTimersByTimeAsync(15000)
    expect(getChangeSet(c.deps, TENANT_A, id).cisCheck).toMatchObject({ state: "unavailable", reason: "pack" })
  } finally {
    stop()
    vi.useRealTimers()
  }
})

it("classifies every CIS route action for disclaimer, connection and sign-in checks", async () => {
  const { tenantWriteTargets } = await import("../src/shared/tenant-writes")
  const route = await import("../src/main/features/route")
  const spy = vi.spyOn(route, "featureRoute")
  try {
    cisRoutes(setup().deps)
    const [path, , handlers] = spy.mock.calls[0]!
    const local = new Set(["list", "get", "plan", "preview", "assignment-scope", "assignment-plan", "assignment-continue",
      "approve", "reject", "rollback-preview", "rollback-create", "rollback-review", "rollback-approve", "rollback-reject", "check-again", "retain", "discard"])
    for (const action of Object.keys(handlers)) {
      expect(tenantWriteTargets(path, { action, tenantId: TENANT_A }), action).toEqual(local.has(action) ? [] : [TENANT_A])
    }
  } finally { spy.mockRestore() }
})

async function mixedReview(c: ReturnType<typeof setup>, second: "create" | "replace" | "none") {
  const first = c.tenant.addPolicy({ name: "One", settings: [setting(DEF_A, "off"), setting("other", "old")] })
  const next = second === "replace" ? c.tenant.addPolicy({ name: "Two", settings: [setting(DEF_B, "off"), setting("other", "old")] }) : null
  const findings = [first, next].slice(0, second === "none" ? 1 : 2).map((p, i) => finding({
    key: i + ":0", policyIndex: i, settingIndex: 0, settingId: i ? DEF_B : DEF_A, status: p ? "Different" : "Missing",
    observed: p ? [{ policyId: String(p.id), policyName: String(p.name), value: null }] : [],
  }))
  const deployment = await planCisRemediation(c.deps, TENANT_A, { title: "Test", reference: "synthetic", policies, findings, selectedFindingKeys: findings.map(f => f.key) }, "Admin")
  const { changeSet } = await previewCisRemediation(c.deps, TENANT_A, deployment.id)
  const post = (body: Record<string, unknown>) => call(cisRoutes(c.deps), "/api/cis-remediation", { tenantId: TENANT_A, id: deployment.id, ...body })
  const fix = () => post({ action: "fix", contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint, confirm: true })
  return { post, fix, live: () => c.tenant.policies.get(String((next ?? first).id))! }
}

it.each(["replace", "create"] as const)("rechecks the policy at its PUT during a mixed %s batch", async second => {
  const c = setup()
  const { fix, live } = await mixedReview(c, second)
  const edit = () => { live().settings = [setting(second === "replace" ? DEF_B : DEF_A, "off"), setting("other", "later")] }
  if (second === "replace") c.tenant.failWrite = (_m, _p, n) => { if (n === 1) edit(); return undefined }
  else {
    let scans = 0
    const graph = c.deps.graph
    c.deps.graph = async (...args) => {
      const send = await graph(...args)
      return async (m, path, ...other) => {
        if (m === "GET" && path.includes("select=id,name") && !path.includes("$filter") && ++scans === 1) edit()
        return send(m, path, ...other)
      }
    }
  }
  expect((await fix()).body.changeSet).toMatchObject({ status: "partial" })
  expect(c.tenant.writeCount()).toBe(1)
  expect(live().settings).toContainEqual(setting("other", "later"))
})

it("undo restores the selected definition only and preserves other edits", async () => {
  const c = setup()
  const { post, fix, live } = await mixedReview(c, "none")
  await fix()
  live().settings = [setting(DEF_A, "fake-on"), setting("other", "later")]
  const preview = (await post({ action: "rollback-preview" })).body.operations as { warnings: string[]; diff: unknown[] }[]
  expect(preview[0]!.warnings).toEqual([])
  expect(JSON.stringify(preview[0]!.diff)).not.toContain("later")
  await post({ action: "rollback-create" })
  const review = await post({ action: "rollback-review" })
  await post({ action: "rollback-approve", contentHash: review.body.contentHash, targetFingerprint: review.body.targetFingerprint })
  expect((await post({ action: "rollback-apply", contentHash: review.body.contentHash, confirm: true })).body.changeSet).toMatchObject({ status: "applied" })
  expect((live().settings as Item[]).map(s => s.settingInstance)).toEqual([setting(DEF_A, "off"), setting("other", "later")].map(s => s.settingInstance))
})

it("shares one settings scan on retry and refreshes names and IDs before each remaining create", async () => {
  const c = setup()
  const pack = ["First", "Second", "Third"].map(name => policyJson(name, DEF_A, "fake-on"))
  const findings = pack.map((_, i) => finding({ key: i + ":0", policyIndex: i, settingIndex: 0, status: "Missing" }))
  const d = await planCisRemediation(c.deps, TENANT_A, { title: "Test", reference: "synthetic", policies: pack, findings, selectedFindingKeys: findings.map(f => f.key) }, "Admin")
  const { approved } = await approveFlow(c, d.id)
  const run = () => applyChangeSet(c.deps, TENANT_A, approved.id, { confirmed: true, contentHash: approved.contentHash }, "Admin")
  c.tenant.failWrite = (_m, _p, n) => n > 1 ? 403 : undefined
  expect((await run()).status).toBe("partial")
  c.tenant.failWrite = undefined
  c.tenant.calls = []
  expect((await run()).status).toBe("applied")
  // One shared scan and one fresh list per remaining create.
  expect(c.tenant.calls.filter(item => item.path.includes("select=id,name"))).toHaveLength(3)
})

it("does not allocate a check when backup fails or the write is refused", async () => {
  for (const backup of ["fail", "ok"] as const) {
    const c = setup({ backup })
    const { post, fix, deployment } = await createReview(c)
    c.tenant.failWrite = () => 403
    const schedule = vi.fn(async () => undefined)
    c.deps.recheckCis = schedule
    await post(fix)
    expect(getChangeSet(c.deps, TENANT_A, deployment.changeSetId!).cisCheck).toBeUndefined()
    expect(schedule).not.toHaveBeenCalled()
  }
})

describe("CIS dialog cleanup", () => {
  const meta = { actor: null, reason: "Test" }

  it("discards only the dialog and its frozen proposals in one batch, even after downgrade during another write", async () => {
    const c = setup()
    await createReview(c)
    const { records, store } = c.deps
    const before = new Map(store.values)
    const { deployment, post } = await createReview(c, 2, true)
    const set = getChangeSet(c.deps, TENANT_A, deployment.changeSetId!)
    await reviseChangeSet(c.deps, TENANT_A, set.id, [set.operations[0]!.key], "Admin")
    cisPlan = "community"
    c.deps.plan = async () => "community"
    const flush = vi.spyOn(store, "setMany")
    const result = await withTenantWrite(TENANT_A, "Another deployment", () => post({ action: "discard" }))
    expect(result.status).toBe(200)
    expect(flush).toHaveBeenCalledOnce()
    expect(store.values).toEqual(before)
    expect(records.get(DOMAINS.changeSets, TENANT_A, set.id)).toBeNull()
    expect(c.audits).toEqual([])
  })

  it.each([
    "retained", "approved", "revised after approval", "applied", "rejected", "attempted", "preChange", "rollback",
    "wrong origin", "wrong workflow", "linked rollback", "pending assignment", "linked assignment", "other tenant",
  ])("preserves all records for %s", async state => {
    const c = setup()
    const { deployment, post, fix } = await createReview(c, 2, true)
    const { records, store } = c.deps
    const change = (patch: Partial<ChangeSetRecord>) => records.update<ChangeSetRecord>(DOMAINS.changeSets, TENANT_A, deployment.changeSetId!, row => ({ ...row, ...patch }), meta)
    if (state === "retained") expect((await post({ action: "retain" })).status).toBe(200)
    if (state === "approved" || state === "revised after approval") {
      const approved = await post({ ...fix, action: "approve" })
      expect(approved.status).toBe(200)
      const set = approved.body.changeSet
      if (state === "revised after approval") await reviseChangeSet(c.deps, TENANT_A, set.id, [set.operations[0].key], "Admin")
    }
    if (state === "applied") expect((await post(fix)).body.changeSet.status).toBe("applied")
    if (state === "rejected") expect((await post({ action: "reject" })).status).toBe(200)
    if (state === "attempted") change({ attempts: 1 })
    if (state === "preChange") change({ preChange: { backupFolder: "backup", capturedAt: "now", captureId: "capture", objects: [] } })
    if (state === "rollback") change({ kind: "rollback" })
    if (state === "wrong origin") change({ origin: { workflow: "cis-remediation", recordId: TENANT_B } })
    if (state === "wrong workflow") change({ origin: { workflow: "sync", recordId: deployment.id } })
    if (state === "linked rollback") records.update<CisRemediationRecord>(DOMAINS.cisRemediations, TENANT_A, deployment.id, row => ({ ...row, rollbackChangeSetId: TENANT_B }), meta)
    if (state === "pending assignment") records.update(DOMAINS.cisRemediations, TENANT_A, deployment.id, row => ({ ...row, pendingAssignment: { allUsers: true } }), meta)
    if (state === "linked assignment") records.create(DOMAINS.cisRemediations, TENANT_A, { assignmentOf: deployment.id }, meta)
    const before = new Map(store.values)
    const auditCount = c.audits.length
    expect((await post({ action: "discard", tenantId: state === "other tenant" ? TENANT_B : TENANT_A })).status).toBe(409)
    expect(store.values).toEqual(before)
    expect(c.audits).toHaveLength(auditCount)
  })

  it("refuses an approval that finishes previewing after discard without auditing a decision", async () => {
    const c = setup()
    const { post, fix } = await createReview(c, 1, true)
    let resume!: () => void
    const paused = new Promise<void>(resolve => { resume = resolve })
    const graph = c.deps.graph
    c.deps.graph = vi.fn(async tenant => { await paused; return graph(tenant) })
    const approval = post({ ...fix, action: "approve" })
    await vi.waitFor(() => expect(c.deps.graph).toHaveBeenCalled())
    const discarded = await post({ action: "discard" })
    resume()
    expect(discarded.status).toBe(200)
    expect((await approval).status).toBe(409)
    expect(c.audits).toEqual([])
    expect(c.tenant.writeCount()).toBe(0)
  })

  it("retries a failed restart cleanup and leaves the current dialog alone", async () => {
    const c = setup()
    const current = await createReview(c, 1, true)
    const { deployment, post, fix } = await createReview(c, 1, true)
    c.deps.records.update<ChangeSetRecord>(DOMAINS.changeSets, TENANT_A, deployment.changeSetId!,
      row => ({ ...row, dialogSession: "previous" }), meta)
    expect((await post(fix)).status).toBe(409)
    vi.spyOn(c.deps.store, "setMany").mockImplementationOnce(() => { throw new Error("Store unavailable") })
    vi.useFakeTimers()
    const stop = startRechecks(c.deps)
    try {
      expect(listCisRemediations(c.deps, TENANT_A)).toHaveLength(2)
      vi.advanceTimersByTime(15000)
      expect(listCisRemediations(c.deps, TENANT_A).map(row => row.id)).toEqual([current.deployment.id])
      expect(c.deps.records.list(DOMAINS.changeSets, TENANT_A)).toHaveLength(1)
      expect(c.deps.records.list(DOMAINS.changeSetContent, TENANT_A)).toHaveLength(1)
      expect(c.audits).toEqual([])
      expect(c.tenant.writeCount()).toBe(0)
    } finally { stop(); vi.useRealTimers() }
  })
})

describe("CIS last read before each write", () => {
  // A forward create has no object ID. Its reviewed targets are the existing
  // policies that share its name or setting. Undo of that create is a delete.
  const cases = (["create", "update", "assign"] as const).flatMap(kind =>
    [false, true].flatMap(undo => ["changed", "assigned", "renamed", "deleted", "unreadable"].map(edit => ({ kind, undo, edit }))))
  it.each(cases)("$kind undo=$undo refuses $edit between writes", async ({ kind, undo, edit }) => {
    const c = setup()
    const { createChangeSet, createRollbackChangeSet } = await import("../src/main/features/change-sets/engine")
    const { snapshotHash } = await import("../src/main/features/change-sets/model")
    const { typeForFolder } = await import("../src/shared/intune/registry")
    const folder = "ConfigurationPolicies"
    const rows = [DEF_A, DEF_B].map((id, i) => c.tenant.addPolicy({ name: "Original " + i, settings: [setting(id, "old")] }))
    const operations = rows.map((row, i) => {
      const base = snapshotHash(typeForFolder(folder)!, row)
      const id = i ? DEF_B : DEF_A
      if (kind === "create") return { folder, action: "create" as const, proposed: policyJson("New " + i, id, "new") }
      return { folder, action: "update" as const, targetId: String(row.id), ...(kind === "assign"
        ? { proposed: row, assignmentBase: base, assignments: [{ target: { "@odata.type": "#microsoft.graph.allUsersAssignmentTarget" } }] }
        : { proposed: { ...row, settings: [setting(id, "new")] }, cisRoots: [id], cisBase: base }) }
    })
    let set = await createChangeSet(c.deps, TENANT_A, { title: "Test", origin: { workflow: "cis-remediation" }, operations }, "Admin")
    const apply = async () => {
      const preview = await previewChangeSet(c.deps, TENANT_A, set.id)
      await approveChangeSet(c.deps, TENANT_A, set.id, preview, "Admin")
      return applyChangeSet(c.deps, TENANT_A, set.id, { confirmed: true, contentHash: preview.contentHash }, "Admin")
    }
    let id = String(rows[1]!.id)
    if (undo) {
      const applied = await apply()
      expect(applied.status).toBe("applied")
      id = applied.results["op-2"]!.objectId!
      set = await createRollbackChangeSet(c.deps, TENANT_A, set.id, {}, "Admin")
    }
    const writes = c.tenant.writeCount()
    let started = false
    const graph = c.deps.graph
    c.deps.graph = async (...args) => {
      const send = await graph(...args)
      return async (method, path, ...other) => {
        if (started && edit === "unreadable" && method === "GET" && path.includes(id)) return { status: 403, body: {} }
        return send(method, path, ...other)
      }
    }
    c.tenant.failWrite = () => {
      started = true
      const live = c.tenant.policies.get(id)!
      if (edit === "changed") live.settings = [setting(DEF_B, "third")]
      if (edit === "assigned") live.assignments = [{ target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }]
      if (edit === "renamed") live.name = "Renamed"
      if (edit === "deleted") c.tenant.policies.delete(id)
      return undefined
    }
    expect((await apply()).status).toBe("partial")
    expect(c.tenant.writeCount()).toBe(writes + 1)
  })
})

it("keeps Undo and reconciles when a delayed PUT lands between retry reads", async () => {
  const c = setup()
  const { post, fix, live } = await mixedReview(c, "none")
  c.tenant.failWrite = () => "throw"
  const first = (await fix()).body.changeSet
  expect(first.status).toBe("uncertain")
  c.tenant.failWrite = undefined
  const graph = c.deps.graph
  let reads = 0
  c.deps.graph = async (...args) => {
    const send = await graph(...args)
    return async (method, path, ...args) => {
      if (method === "GET" && path.includes(String(live().id)) && !path.includes("/assignments") && ++reads === 2) live().settings = [setting(DEF_A, "fake-on"), setting("other", "old")]
      return send(method, path, ...args)
    }
  }
  const retry = () => post({ action: "retry", contentHash: first.contentHash, confirm: true })
  expect((await retry()).body.changeSet.status).toBe("uncertain")
  expect((await post({ action: "rollback-preview" })).body.operations).toHaveLength(1)
  expect((await retry()).body.changeSet.status).toBe("applied")
  expect(c.tenant.writeCount()).toBe(1)
})

it("requires a fresh acknowledgement to delete a policy edited since creation", async () => {
  const c = setup()
  const { post, fix } = await createReview(c)
  await post(fix)
  const policy = [...c.tenant.policies.values()][0]!
  policy.settings = [setting(DEF_A, "later")]
  const preview = (await post({ action: "rollback-preview" })).body
  expect(JSON.stringify(preview.operations)).toContain("later")
  expect((await post({ action: "rollback-create" })).status).toBe(409)
  policy.name = "Another edit"
  expect((await post({ action: "rollback-create", acknowledged: preview.acknowledgement })).status).toBe(409)
  const fresh = (await post({ action: "rollback-preview" })).body
  expect((await post({ action: "rollback-create", acknowledged: fresh.acknowledgement })).status).toBe(200)
})

it("shares one post-backup conflict scan per confirm and normalizes only its verified updates on retry", async () => {
  const c = setup()
  const row = c.tenant.addPolicy({ name: "Original", settings: [setting(DEF_A, "off")] })
  const fs = [0, 1].map(i => finding({ key: i + ":0", policyIndex: i, settingIndex: 0, status: "Different", observed: [{ policyName: "Original", policyId: String(row.id), value: null }] }))
  const deployment = await planCisRemediation(c.deps, TENANT_A, { title: "Test", reference: "test", policies: [policies[0], policyJson("New", DEF_A, "fake-on")], findings: fs, selectedFindingKeys: ["0:0", "1:0"], createFindingKeys: ["1:0"] }, "Admin")
  const { changeSet } = await previewCisRemediation(c.deps, TENANT_A, deployment.id)
  c.tenant.calls = []
  const post = (action: string) => call(cisRoutes(c.deps), "/api/cis-remediation", { tenantId: TENANT_A, id: deployment.id, action, confirm: true, contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint })
  c.tenant.failWrite = (_m, _p, n) => n === 2 ? 403 : undefined
  expect((await post("fix")).body.changeSet.status).toBe("partial")
  expect(c.tenant.calls.filter(item => item.path.includes("select=id,name"))).toHaveLength(2)
  expect((await post("retry")).body.changeSet.status).toBe("applied")
})

it.each(["gone", "blocked", "partial"] as const)("plans only remaining safe Undo operations after %s", async mode => {
  const c = setup()
  const { post, fix, live } = await mixedReview(c, "create")
  expect((await fix()).body.changeSet.status).toBe("applied")
  const created = [...c.tenant.policies.keys()].find(id => id !== live().id)!
  if (mode === "gone") c.tenant.policies.delete(created)
  if (mode === "blocked") live().settings = [setting("other", "later")]
  if (mode === "partial") {
    await post({ action: "rollback-create" })
    const review = (await post({ action: "rollback-review" })).body
    await post({ action: "rollback-approve", contentHash: review.contentHash, targetFingerprint: review.targetFingerprint })
    c.tenant.failWrite = m => m === "PUT" ? 400 : undefined
    expect((await post({ action: "rollback-apply", contentHash: review.contentHash, confirm: true })).body.changeSet.status).toBe("partial")
    c.tenant.failWrite = undefined
    live().settings = [setting(DEF_A, "fake-on"), setting("other", "later")]
  }
  const preview = (await post({ action: "rollback-preview" })).body
  expect(preview.operations.filter((o: { blocked: string | null }) => !o.blocked)).toHaveLength(1)
  if (mode === "blocked") expect(JSON.stringify(preview.operations)).toMatch(/manually/)
  const response = await post({ action: "rollback-create" })
  expect(response.status).toBe(200)
  const review = (await post({ action: "rollback-review" })).body
  await post({ action: "rollback-approve", contentHash: review.contentHash, targetFingerprint: review.targetFingerprint })
  const applied = (await post({ action: "rollback-apply", contentHash: review.contentHash, confirm: true })).body.changeSet
  expect(applied.status).toBe("applied")
  expect(applied.operations).toHaveLength(1)
  if (mode === "blocked") expect(listCisRemediations(c.deps, TENANT_A)[0]!.rollbackStatus).toBe("partial")
  expect(c.tenant.policies.has(created)).toBe(false)
  expect((await post({ action: "rollback-preview" })).body.operations.filter((o: { blocked: string | null }) => !o.blocked)).toHaveLength(0)
})

it("checks for newly added differently named conflicts at the create", async () => {
  const c = setup()
  const { fix } = await mixedReview(c, "create")
  c.tenant.failWrite = (_m, _p, n) => {
    if (n === 1) c.tenant.addPolicy({ name: "Unexpected", settings: [setting(DEF_B, "other")] })
    return undefined
  }
  expect((await fix()).body.changeSet.status).toBe("partial")
})

it("follows empty filtered pages to the matching name", async () => {
  const { listAll } = await import("../src/main/features/change-sets/graph")
  const { typeForFolder } = await import("../src/shared/intune/registry")
  const c = setup()
  const policy = c.tenant.addPolicy({ name: "Named", settings: [] })
  const path = typeForFolder("ConfigurationPolicies")!.path + "?$filter=name%20eq%20'Named'&$select=id,name"
  expect(await listAll(c.tenant.graph(false), path)).toMatchObject([{ id: policy.id }])
  expect(c.tenant.calls.some(call => call.path.includes("$skiptoken"))).toBe(true)
})

it("asks to plan again when an older update lacks a policy fingerprint", async () => {
  const c = setup()
  await mixedReview(c, "none")
  const { DOMAINS } = await import("../src/main/features/domains")
  const id = listCisRemediations(c.deps, TENANT_A)[0]!.changeSetId!
  c.deps.records.update<import("../src/main/features/change-sets/model").ChangeSetRecord>(DOMAINS.changeSets, TENANT_A, id,
    row => ({ ...row, operations: row.operations.map(({ cisBase: _base, ...op }) => op) }), { actor: null, reason: "Older version" })
  expect((await previewChangeSet(c.deps, TENANT_A, id)).blockers.join(" ")).toMatch(/plan again/i)
})

it.each(["writing", "uncertain"] as const)("blocks the original retry after two lost responses while Undo is %s", async status => {
  const c = setup()
  const { post, fix } = await mixedReview(c, "none")
  c.tenant.failWrite = () => "lost"
  const first = (await fix()).body.changeSet
  expect(first.status).toBe("uncertain")
  await post({ action: "rollback-create" })
  const review = (await post({ action: "rollback-review" })).body
  await post({ action: "rollback-approve", contentHash: review.contentHash, targetFingerprint: review.targetFingerprint })
  const apply = { action: "rollback-apply", contentHash: review.contentHash, confirm: true }
  const undo = (await post(apply)).body.changeSet
  expect(undo.status).toBe("uncertain")
  c.tenant.failWrite = undefined
  if (status === "writing") {
    const { DOMAINS } = await import("../src/main/features/domains")
    c.deps.records.update<import("../src/main/features/change-sets/model").ChangeSetRecord>(DOMAINS.changeSets, TENANT_A, undo.id,
      row => ({ ...row, status: "applying", results: { ...row.results, "op-1": { ...row.results["op-1"]!, status } } }), { actor: null, reason: "Interrupted before recording response" })
  }
  const writes = c.tenant.writeCount()
  const retry = await post({ action: "retry", contentHash: first.contentHash, confirm: true })
  expect(retry.status).toBe(409)
  expect(retry.body.error).toMatch(/Reconcile the undo first/)
  await expect(applyChangeSet(c.deps, TENANT_A, first.id, { confirmed: true, contentHash: first.contentHash }, "Admin")).rejects.toThrow(/Reconcile the undo first/)
  expect(c.tenant.writeCount()).toBe(writes)
  expect((await post(apply)).body.changeSet.status).toBe("applied")
  expect(c.tenant.writeCount()).toBe(writes)
})

it("prefers a later verified Undo for the same target over an earlier uncertain one", async () => {
  const c = setup()
  const { post, fix } = await mixedReview(c, "none")
  c.tenant.failWrite = () => "lost"
  const first = (await fix()).body.changeSet
  expect(first.status).toBe("uncertain")
  const undo = async () => {
    expect((await post({ action: "rollback-create" })).status).toBe(200)
    const review = (await post({ action: "rollback-review" })).body
    await post({ action: "rollback-approve", contentHash: review.contentHash, targetFingerprint: review.targetFingerprint })
    return (await post({ action: "rollback-apply", contentHash: review.contentHash, confirm: true })).body.changeSet
  }
  c.tenant.failWrite = () => 503
  const earlier = await undo()
  expect(earlier.status).toBe("uncertain")
  c.deps.now = () => new Date("2027-01-01T00:00:00Z")
  c.tenant.failWrite = undefined
  const later = await undo()
  expect(later.id).not.toBe(earlier.id)
  expect(later.status).toBe("applied")
  const writes = c.tenant.writeCount()
  const retry = await post({ action: "retry", contentHash: first.contentHash, confirm: true })
  expect(retry.status).toBe(409)
  expect(retry.body.error).toBe("This change was undone. Plan again before applying it.")
  expect(c.tenant.writeCount()).toBe(writes)
})

it("refuses a lost-response retry after verified Undo and allows Undo for a newer write", async () => {
  const c = setup()
  const { post, fix, live } = await mixedReview(c, "none")
  const original = structuredClone(live())
  c.tenant.failWrite = () => "lost"
  const first = (await fix()).body.changeSet
  expect(first.status).toBe("uncertain")
  c.tenant.failWrite = undefined
  c.deps.now = () => new Date("2026-10-01T00:00:00Z")
  await post({ action: "rollback-create" })
  const review = (await post({ action: "rollback-review" })).body
  await post({ action: "rollback-approve", contentHash: review.contentHash, targetFingerprint: review.targetFingerprint })
  expect((await post({ action: "rollback-apply", contentHash: review.contentHash, confirm: true })).body.changeSet.status).toBe("applied")
  c.tenant.policies.set(String(original.id), original)
  const writes = c.tenant.writeCount()
  const retry = await post({ action: "retry", contentHash: first.contentHash, confirm: true })
  expect(retry.status).toBe(409)
  expect(retry.body.error).toMatch(/plan again/i)
  await expect(applyChangeSet(c.deps, TENANT_A, first.id, { confirmed: true, contentHash: first.contentHash }, "Admin")).rejects.toThrow(/plan again/i)
  expect(c.tenant.writeCount()).toBe(writes)
  live().settings = [setting(DEF_A, "fake-on"), setting("other", "old")]
  expect((await post({ action: "rollback-preview" })).body.operations).toEqual([])
  const { DOMAINS } = await import("../src/main/features/domains")
  c.deps.records.update<import("../src/main/features/change-sets/model").ChangeSetRecord>(DOMAINS.changeSets, TENANT_A, first.id,
    row => ({ ...row, results: { ...row.results, "op-1": { ...row.results["op-1"]!, at: "2026-10-02T00:00:00.000Z" } } }), { actor: null, reason: "Later write from an older build" })
  expect((await post({ action: "rollback-preview" })).body.operations).toMatchObject([{ action: "update", blocked: null }])
})

it.each([true, false])("distinguishes a missing policy after verified=%s creation", async verified => {
  const c = setup()
  const { post, fix } = await createReview(c)
  let hidden = !verified
  const graph = c.deps.graph
  c.deps.graph = async (...args) => {
    const send = await graph(...args)
    return async (method, path, ...other) => {
      const id = [...c.tenant.policies.keys()][0]
      if (hidden && id && method === "GET" && path.includes(id)) return { status: 404, body: {} }
      return send(method, path, ...other)
    }
  }
  const set = (await post(fix)).body.changeSet
  expect(set.status).toBe(verified ? "applied" : "uncertain")
  hidden = true
  const preview = (await post({ action: "rollback-preview" })).body
  if (verified) {
    expect(preview.operations).toEqual([])
    expect(preview.completed.join(" ")).toMatch(/already deleted/i)
  } else {
    expect(preview.operations[0]?.blocked).toContain(set.results["op-1"].objectId)
    expect(preview.operations[0]?.blocked).toMatch(/check Intune/i)
  }
  expect((await post({ action: "rollback-create" })).status).toBe(409)
  hidden = false
  expect((await post({ action: "rollback-preview" })).body.operations).toMatchObject([{ action: "delete", blocked: null }])
})

it("counts a setting already at the original value as done", async () => {
  const c = setup()
  const { post, fix, live } = await mixedReview(c, "none")
  await fix()
  live().settings = [setting(DEF_A, "off"), setting("other", "later")]
  const preview = (await post({ action: "rollback-preview" })).body
  expect(preview.operations).toEqual([])
  expect(preview.completed.join(" ")).toMatch(/already at the original value/i)
  expect((await post({ action: "rollback-create" })).status).toBe(409)
})

it("avoids paged name filters and shares the final ID and name check for a create", async () => {
  const c = setup()
  const { fix, post } = await createReview(c)
  c.tenant.calls = []
  expect((await post(fix)).body.changeSet.status).toBe("applied")
  const lists = c.tenant.calls.filter(item => item.path.startsWith("deviceManagement/configurationPolicies?"))
  expect(lists.map(item => item.path)).toEqual([
    "deviceManagement/configurationPolicies?$select=id&$top=1",
    "deviceManagement/configurationPolicies?$select=id,name",
    "deviceManagement/configurationPolicies?$select=id,name",
  ])
})

it("finds a same-name policy on a later page of the final create check", async () => {
  const c = setup()
  const { fix, post } = await createReview(c)
  let listings = 0
  const graph = c.deps.graph
  c.deps.graph = async (...args) => {
    const send = await graph(...args)
    return async (method, path, ...other) => {
      if (path.endsWith("?$select=id,name") && ++listings === 2) {
        c.tenant.addPolicy({ name: "[Baseline] Fakebook Alpha", settings: [setting("different", "off")] })
        return { status: 200, body: { value: [], "@odata.nextLink": "https://graph.microsoft.com/beta/" + path + "&$skiptoken=last" } }
      }
      return send(method, path, ...other)
    }
  }
  expect((await post(fix)).body.changeSet.status).toBe("failed")
  expect(c.tenant.writeCount()).toBe(0)
  expect(c.tenant.calls.some(call => call.path.includes("$skiptoken=last"))).toBe(true)
})

it("stops before backup on a denied create access probe", async () => {
  const c = setup()
  const { fix, post } = await createReview(c)
  const graph = c.deps.graph
  c.deps.graph = async (...args) => {
    const send = await graph(...args)
    return async (method, path, ...other) => path.includes("$top=1") ? { status: 403, body: {} } : send(method, path, ...other)
  }
  expect((await post(fix)).status).toBe(403)
  expect(c.backups).toEqual([])
  expect(c.tenant.writeCount()).toBe(0)
})

it("protects the source while applying before a check exists and requires acknowledgment to delete the workspace", async () => {
  const context = setup()
  const { deps } = context
  const findings = [finding({ key: "0:0", policyIndex: 0, settingIndex: 0, status: "Missing" })]
  const history = Array.from({ length: 11 }, (_, i) => ({ policies: parsePolicies(policies), assessment: { tenantId: TENANT_A, frameworkId: "cis-benchmarks", reference: "synthetic",
    runId: "source-" + i, assessedAt: new Date(Date.UTC(2026, 0, 20 - i)).toISOString(), policyCount: 0, findings } }))
  const workspace = () => loadWorkspace(TENANT_A, "cis-benchmarks")
  saveWorkspace({ ...workspace(), history })
  const deployment = await planCisRemediation(deps, TENANT_A, { title: "Applying", runId: "source-10", reference: "synthetic", policies, findings, selectedFindingKeys: ["0:0"] }, "Admin")
  const { approved } = await approveFlow(context, deployment.id)
  const { DOMAINS } = await import("../src/main/features/domains")
  deps.records.update<import("../src/main/features/change-sets/model").ChangeSetRecord>(DOMAINS.changeSets, TENANT_A, approved.id,
    row => ({ ...row, status: "applying" }), { actor: null, reason: "Applying" })
  const stop = startRechecks(deps)
  try {
    expect(pruneHistory(workspace(), 10)).toEqual([])
    const request = { action: "workspace-delete", tenantId: TENANT_A, frameworkId: "cis-benchmarks" }
    await expect(handleFramework(request)).rejects.toMatchObject({ status: 409 })
    expect(workspace().history).toHaveLength(11)
    await handleFramework({ ...request, checkIds: [approved.id] })
    expect(workspace().history).toHaveLength(0)
  } finally { stop() }
})
