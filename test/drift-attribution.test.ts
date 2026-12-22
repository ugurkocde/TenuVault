import { describe, expect, it, vi } from "vitest"
import { driftAttributionRoutes } from "../src/main/drift/attribution"
import type { SavedDriftResult } from "../src/main/drift/jobs"
import { TenantRecords } from "../src/main/features/records"
import { call, fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"

const path = "/api/drift-attribution"
const jobId = "scan-1"
const latest = "2026-11-05T11:00:00.000Z"
const baseline = { id: "backup-2026-11-05-020000", timestamp: "2026-11-05T02:00:00.000Z", trigger: "scheduled", status: "Success" }
const comparison = { ...baseline, id: "backup-2026-11-06-020000", timestamp: "2026-11-06T02:00:00.000Z" }

function rawEvent(id: string, activityDateTime: string, actor: { userPrincipalName?: string; applicationDisplayName?: string }, resourceId = "policy-1") {
  return {
    id, activityDateTime, actor,
    activity: "Patch DeviceManagementConfigurationPolicy", activityOperationType: "Patch", activityResult: "Success",
    category: "DeviceConfiguration", resources: [{ displayName: "Defender", resourceId }],
  }
}

function setup() {
  const graph = vi.fn(async () => ({
    status: 200,
    body: { value: [
      rawEvent("newest", latest, { applicationDisplayName: "Policy Automation" }),
      rawEvent("older", "2026-11-05T08:00:00.000Z", { userPrincipalName: "admin@contoso.test" }),
      rawEvent("other", "2026-11-05T12:00:00.000Z", { userPrincipalName: "other@contoso.test" }, "policy-2"),
    ] },
  }))
  const deps = fakeDeps({ plans: { [TENANT_A]: "community", [TENANT_B]: "pro" }, graph: () => graph })
  const jobs = { result: (tenantId: string): SavedDriftResult => ({
    schemaVersion: 1, tenantId, jobId: tenantId === TENANT_A ? jobId : "scan-2", storageAccountName: "local",
    baseline, comparison, backupsAnalyzed: 2, lastScan: comparison.timestamp, stats: { compared: 1, unchanged: 0 }, warnings: [],
    drifts: [{
      id: "drift-1", configId: "policy-1", configName: "Defender", type: "Settings Catalog policy", changeType: "modified",
      severity: "info", detectedAt: comparison.timestamp, tenant: "Example", tenantId, description: "", impact: "",
      affectedPolicies: 1, affectedDevices: 0, fromBackup: baseline.id, toBackup: comparison.id, backupFile: "ConfigurationPolicies/Defender.json",
    }],
    summary: { total: 1, critical: 0, warning: 0, info: 1, added: 0, modified: 1, deleted: 0, affectedTenants: 1 },
  }) }
  const route = () => driftAttributionRoutes(jobs, deps)
  const post = (body: Record<string, unknown>, tenantId = TENANT_A) => call(route(), path, { tenantId, ...body })
  return { deps, graph, post }
}

describe("drift attribution", () => {
  it("defaults to off and does not send actors or read audit data with the toggle off", async () => {
    const { graph, post } = setup()
    expect(await post({ action: "settings" })).toEqual({ status: 200, body: { includeActors: false } })
    expect(await post({ action: "lookup", jobId, includeActors: true })).toEqual({ status: 200, body: { items: [], note: null } })
    expect(graph).not.toHaveBeenCalled()
  })

  it("persists separately per tenant and returns the latest matching event on Community", async () => {
    const { deps, graph, post } = setup()
    await post({ action: "settings", includeActors: true })
    deps.records = new TenantRecords(deps.store)
    expect((await post({ action: "settings" })).body).toEqual({ includeActors: true })
    expect((await post({ action: "settings" }, TENANT_B)).body).toEqual({ includeActors: false })
    expect((await post({ action: "lookup", jobId: "scan-2" }, TENANT_B)).body.items).toEqual([])
    expect((await post({ action: "lookup", jobId: "scan-2" })).body.items).toEqual([])
    expect(graph).not.toHaveBeenCalled()
    expect(await post({ action: "lookup", jobId })).toEqual({
      status: 200, body: { items: [{ id: "drift-1", at: latest, who: "Policy Automation" }], note: null },
    })
    await post({ action: "settings", includeActors: false })
    expect((await post({ action: "lookup", jobId })).body).toEqual({ items: [], note: null })
    expect(graph).toHaveBeenCalledTimes(1)
  })

  it("returns a single muted note for audit permission errors", async () => {
    const { graph, post } = setup()
    graph.mockResolvedValueOnce({ status: 403, body: { value: [] } })
    await post({ action: "settings", includeActors: true })
    expect(await post({ action: "lookup", jobId })).toEqual({
      status: 200, body: { items: [], note: expect.stringContaining("role that can read audit logs") },
    })
  })

  it("drops names if a pending lookup finishes after the tenant opts out", async () => {
    const { graph, post } = setup()
    await post({ action: "settings", includeActors: true })
    const events = await graph()
    graph.mockImplementationOnce(async () => {
      await post({ action: "settings", includeActors: false })
      return events
    })
    expect((await post({ action: "lookup", jobId })).body).toEqual({ items: [], note: null })
  })
})
