import { beforeEach, expect, it, vi } from "vitest"
import { memoryStore } from "./helpers"
import { Restorer, graphCaller, type GraphCall } from "../src/portal/lib/policies/graph-restore"
import { POST as updateHistory } from "../src/portal/app/api/restore-journal/route"
import {
  setRestoreJournalAuthorization,
  setRestoreJournalStore,
  saveWrite,
  writeKey,
  writeRecords,
} from "../src/main/storage/restore-journal"

beforeEach(() => setRestoreJournalStore(memoryStore()))

it("remaps a scope tag without changing an unrelated string setting", async () => {
  const graph = vi.fn<GraphCall>(async (_method, path) => ({
    status: 201,
    body: { id: path.endsWith("roleScopeTags") ? "15" : "policy" },
  }))
  const restorer = new Restorer(graph, { mode: "copy", assignments: false })
  expect(await restorer.restore("b/ScopeTags/t.json", { id: "10", displayName: "Finance" })).toMatchObject({
    success: true,
  })
  const result = await restorer.restore("b/DeviceConfigurations/d.json", {
    id: "original",
    displayName: "Test",
    "@odata.type": "#microsoft.graph.windows10CustomConfiguration",
    roleScopeTagIds: ["10"],
    omaSettings: [
      {
        "@odata.type": "#microsoft.graph.omaSettingString",
        displayName: "Value",
        omaUri: "./Vendor/MSFT/Example",
        value: "10",
      },
    ],
  })
  expect(result.success).toBe(true)
  expect(graph.mock.calls.at(-1)?.[2]).toMatchObject({
    roleScopeTagIds: ["15"],
    omaSettings: [{ value: "10" }],
  })
})

it("stops a replacement when its parent exists but the assignments endpoint returns 404", async () => {
  const snapshot = { id: "existing", name: "Settings", settings: [], assignments: [] }
  const graph = vi.fn<GraphCall>(async (method, path): ReturnType<GraphCall> => {
    if (method !== "GET") return { status: 201, body: { id: "duplicate" } }
    if (path.includes("/assignments")) return { status: 404, body: { error: { code: "ResourceNotFound" } } }
    return { status: 200, body: { id: "existing", name: "Settings", settings: [] } }
  })
  const result = await new Restorer(graph, { mode: "replace", assignments: true }).restore(
    "b/ConfigurationPolicies/p.json",
    snapshot,
  )
  expect(graph.mock.calls.some(([, path]) => path.includes("/assignments"))).toBe(true)
  expect(graph.mock.calls.filter(([method]) => method !== "GET")).toEqual([])
  expect(result.success).toBe(false)
})

it("retains two distinct recreations whose policy content is identical", async () => {
  const objects = new Map<string, Record<string, unknown>>()
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const id = url.pathname.split("/").at(-1)!
    if (init?.method === "POST") {
      const created = "new-" + (objects.size + 1)
      const row = { ...JSON.parse(String(init.body)), id: created }
      objects.set(created, row)
      return Response.json(row, { status: 201 })
    }
    return objects.has(id)
      ? Response.json(objects.get(id))
      : Response.json({ error: { code: "ResourceNotFound" } }, { status: 404 })
  }
  const run = async () => {
    const restorer = new Restorer(graphCaller("mock", transport, { tenant: "tenant" }), {
      mode: "replace",
      assignments: false,
    })
    for (const id of ["original-a", "original-b"]) {
      const result = await restorer.restore("b/DeviceConfigurations/" + id + ".json", {
        id,
        displayName: "Work profile",
        omaSettings: [],
        assignments: [],
      })
      expect(result.success).toBe(true)
    }
  }
  await run()
  expect(objects.size).toBe(2)
  // The externally observable invariant is exactly one target per source on a second run.
  await run()
  expect(objects.size).toBe(2)
})

it("does not claim to update a drifted object by replaying the previous confirmation", async () => {
  const tenant = "11111111-1111-4111-8111-111111111111"
  setRestoreJournalAuthorization(async (id) => {
    expect(id).toBe(tenant)
  })
  let live = "Live"
  let writes = 0
  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "PATCH") {
      writes++
      live = JSON.parse(String(init.body)).displayName
      throw new Error("lost response")
    }
    return Response.json({ id: "one", displayName: live })
  }
  const restore = () =>
    new Restorer(graphCaller("mock", transport, { tenant }), { mode: "replace", assignments: false }).restore(
      "b/DeviceCategories/c.json",
      { id: "one", displayName: "Wanted" },
    )
  await restore()
  expect(writes).toBe(1)
  expect(live).toBe("Wanted")
  const record = writeRecords()[0]!
  expect(record.state).toBe("uncertain")
  const confirm = await updateHistory(
    new Request("http://tenuvault.internal/api/restore-journal", {
      method: "POST",
      body: JSON.stringify({
        tenantId: tenant,
        action: "applied",
        confirmed: true,
        key: record.key,
        objectId: "one",
      }),
    }),
  )
  expect(confirm.status).toBe(200)
  expect(writeRecords()[0]?.state).toBe("reconciled")
  expect(await restore()).toMatchObject({ success: true, action: "unchanged" })
  live = "Drift since confirmation"
  const result = await restore()
  expect(result).toMatchObject({ success: false, partial: false, auditUncertain: false, retryable: false, error: expect.stringContaining("Allow a new operation") })
  expect(writes).toBe(1)
  expect(live).toBe("Drift since confirmation")
})

it.each(["bare", "wrapped", "unreadable", "wrong id"])(
  "checks live detail before replace when the response is %s",
  async (kind) => {
    const snapshot = { id: "one", displayName: "Finance" }
    const writes: string[] = []
    const graph = graphCaller(
      "mock",
      async (_input, init) => {
        if (init?.method !== "GET") {
          writes.push(String(init?.method))
          return new Response(null, { status: 204 })
        }
        if (kind === "unreadable") return new Response("truncated", { status: 200 })
        if (kind === "wrong id") return Response.json({ id: "two", displayName: "Unrelated" })
        return Response.json(kind === "wrapped" ? { value: snapshot } : snapshot)
      },
      { tenant: "tenant" },
    )
    const outcome = await new Restorer(graph, { mode: "replace", assignments: false }).restore(
      "b/DeviceCategories/d.json",
      snapshot,
    )
    if (kind === "bare" || kind === "wrapped")
      expect.soft(outcome).toMatchObject({ success: true, action: "unchanged" })
    else expect.soft(outcome.success).toBe(false)
    expect(writes).toEqual([])
  },
)

it.each(["parent", "child"])(
  "only verifies deletion if the missing endpoint is the parent, with a %s 404",
  async (missing) => {
    const { readBack } = await import("../src/main/features/change-sets/graph")
    const { typeForFolder } = await import("../src/shared/intune/registry")
    const graph: GraphCall = async (_method, path): ReturnType<GraphCall> => {
      if (missing === "parent" || path.includes("/assignments")) return { status: 404, body: {} }
      return { status: 200, body: { id: "existing", name: "Settings", settings: [] } }
    }
    const check = await readBack(graph, typeForFolder("ConfigurationPolicies")!, {
      action: "delete",
      objectId: "existing",
      proposed: null,
      assignments: null,
    })
    expect(check.state === "match").toBe(missing === "parent")
  },
)


it.each([undefined, "original"])("blocks uncertain legacy create history with source %s", async sourceId => {
  const tenant = "tenant", path = "deviceManagement/deviceCategories", body = { displayName: "Pilot" }
  saveWrite({ key: writeKey(tenant, "POST", path, body), tenant, method: "POST", path, at: new Date().toISOString(), state: "uncertain", sourceId })
  const fetcher = vi.fn<typeof fetch>()
  const graph = graphCaller("mock", fetcher, { tenant })
  await expect(graph("POST", path, body, { sourceId: "original" })).rejects.toThrow("Reconcile")
  expect(fetcher).not.toHaveBeenCalled()
})

it("remaps only actual references and leaves GUIDs inside text, URLs, scripts and portable IDs alone", async () => {
  const id = "AABBCCDD-1111-4111-8111-111111111111"
  const graph = vi.fn<GraphCall>(async () => ({ status: 201, body: { id: "created" } }))
  const restorer = new Restorer(graph, { mode: "copy", assignments: false })
  await restorer.restore("b/AssignmentFilters/filter.json", { id, displayName: "Filter", rule: "true", platform: "macOS" })
  const unchanged = { description: `Group ${id}`, scriptContent: id, templateId: id, appUrl: `https://example.com/${id}`, omaSettings: [{ value: id }] }
  const result = await restorer.restore("b/DeviceConfigurations/p.json", { id: "p", displayName: "Pilot", ...unchanged, filterId: id.toLowerCase(), "filter@odata.bind": `https://graph.microsoft.com/beta/deviceManagement/assignmentFilters('${id}')` })
  expect(result.success).toBe(true)
  expect(graph.mock.calls.at(-1)?.[2]).toMatchObject({ ...unchanged, filterId: "created", "filter@odata.bind": "https://graph.microsoft.com/beta/deviceManagement/assignmentFilters('created')" })
})

it("keeps a confirmed assignment remap separate from a filter with the same ID", async () => {
  const id = "aabbccdd-1111-4111-8111-111111111111"
  const group = "aabbccdd-1111-4111-8111-222222222222"
  const graph = vi.fn<GraphCall>(async (_method, path) => ({
    status: 201, body: { id: path.endsWith("assignmentFilters") ? "new-filter" : "new-policy" },
  }))
  const restorer = new Restorer(graph, { mode: "copy", assignments: true })
  restorer.mapGroups([{ sourceId: id, targetId: group }])
  await restorer.restore("b/AssignmentFilters/filter.json", { id, displayName: "Filter", rule: "true", platform: "macOS" })
  const result = await restorer.restore("b/DeviceConfigurations/p.json", {
    id: "p", displayName: "Pilot", omaSettings: [],
    assignments: [{ target: {
      "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: id,
      deviceAndAppManagementAssignmentFilterId: id, deviceAndAppManagementAssignmentFilterType: "include",
    } }],
  })
  expect(result.success).toBe(true)
  expect(graph.mock.calls.at(-1)?.[2]).toMatchObject({
    assignments: [{ target: { groupId: group, deviceAndAppManagementAssignmentFilterId: "new-filter" } }],
  })
})

it.each([400, 404])("blocks a replacement when a later assignments page returns HTTP %i", async status => {
  const graph = vi.fn<GraphCall>(async (_, path): ReturnType<GraphCall> => {
    if (path.includes("$skiptoken")) return { status, body: { error: { code: "ResourceNotFound" } } }
    if (path.endsWith("/assignments")) return { status: 200, body: {
      value: [], "@odata.nextLink": "https://graph.microsoft.com/beta/deviceManagement/configurationPolicies/existing/assignments?$skiptoken=2",
    } }
    return { status: 200, body: { id: "existing", name: "Settings", settings: [] } }
  })
  const outcome = await new Restorer(graph, { mode: "replace", assignments: true })
    .restore("b/ConfigurationPolicies/p.json", { id: "existing", name: "Settings", settings: [], assignments: [] })
  expect(graph.mock.calls.some(([, path]) => path.includes("$skiptoken"))).toBe(true)
  expect(outcome).toMatchObject({ success: false, auditUncertain: false })
  expect(graph.mock.calls.every(([method]) => method === "GET")).toBe(true)
})

it("blocks a changed create request until an earlier outcome for the same source is resolved", async () => {
  const tenant = "tenant", path = "deviceManagement/deviceCategories"
  const sourceId = "aabbccdd-1111-4111-8111-111111111111"
  const fetcher = vi.fn<typeof fetch>(async () => { throw new Error("response lost") })
  const graph = graphCaller("mock", fetcher, { tenant })
  await expect(graph("POST", path, { displayName: "Pilot" }, { sourceId })).rejects.toThrow("response lost")
  await expect(graph("POST", path, { displayName: "Updated" }, { sourceId: sourceId.toUpperCase() })).rejects.toThrow("Reconcile")
  expect(fetcher).toHaveBeenCalledOnce()
  expect(writeRecords()).toMatchObject([{ state: "uncertain", sourceId }])
})

it("does not let a completed creation mask unresolved history from before 0.6.6", async () => {
  const tenant = "tenant", path = "deviceManagement/deviceCategories", body = { displayName: "Pilot" }
  const record = { tenant, method: "POST", path, at: new Date().toISOString() }
  saveWrite({ ...record, key: writeKey(tenant, "POST", path, body), state: "uncertain" })
  saveWrite({ ...record, key: writeKey(tenant, "POST", path, ["original", body]), state: "complete", sourceId: "original" })
  const fetcher = vi.fn<typeof fetch>()
  await expect(graphCaller("mock", fetcher, { tenant })("POST", path, body, { sourceId: "original" })).rejects.toThrow("Reconcile")
  expect(fetcher).not.toHaveBeenCalled()
})

it("finds earlier endpoint security creations by their template action and verifies the live intent", async () => {
  const templateId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
  const snapshot = { id: "original", displayName: "Baseline", templateId, settings: [], assignments: [], roleScopeTagIds: ["0"], description: null }
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path.endsWith("/intents/original")) return Response.json({}, { status: 404 })
    if (init?.method === "POST") return Response.json({ id: "created" }, { status: 201 })
    if (path.endsWith("/intents/created")) return Response.json({ ...snapshot, id: "created" })
    if (path.endsWith("/settings") || path.endsWith("/assignments")) return Response.json({ value: [] })
    throw new Error("unexpected request")
  })
  const run = () => new Restorer(graphCaller("mock", fetcher, { tenant: "tenant" }), { mode: "replace", assignments: false })
    .restore("b/EndpointSecurityIntents/p.json", snapshot)
  expect(await run()).toMatchObject({ success: true, action: "created", policyId: "created" })
  expect(await run()).toMatchObject({ success: true, action: "unchanged", policyId: "created" })
  expect(fetcher.mock.calls.filter(([, init]) => init?.method !== "GET")).toHaveLength(1)
})
