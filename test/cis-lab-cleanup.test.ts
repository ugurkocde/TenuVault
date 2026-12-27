import { expect, it, vi } from "vitest"
import type { Item } from "../src/shared/intune/registry"
import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import { labResources } from "./cis-lab-cleanup"

const prefix = "tv-check-11111111-2222-4333-8444-555555555555-"
const id = "22222222-3333-4444-8555-666666666666"
const catalog = "deviceManagement/configurationPolicies"
const ok = (body: Item) => ({ status: 200, body })
const missing = { status: 404, body: {} }
const pause = async () => {}

it("sends DELETE even after a transient 404 and requires consecutive missing reads", async () => {
  let reads = 0
  const graph: GraphCall = async (method, path) => {
    if (method === "DELETE") return { status: 204, body: {} }
    expect(path).toBe(catalog + "/" + id)
    return ++reads === 3 ? { status: 200, body: { name: prefix + "own", id } } : missing
  }
  const send = vi.fn(graph)
  const run = labResources(prefix, send, vi.fn(), pause)
  run.record(catalog, id)
  await run.remove(catalog, id)
  expect(send.mock.calls.some(([method]) => method === "DELETE")).toBe(true)
  expect(reads).toBeGreaterThanOrEqual(6)
})

it("finds only exact run names beyond empty pages, including baseline creations", async () => {
  const graph: GraphCall = async (_, path) => {
    if (path.startsWith("groups")) return { status: 200, body: { value: [] } }
    if (!path.includes("skiptoken")) return ok({ value: [], "@odata.nextLink": "https://graph.microsoft.com/beta/" + catalog + "?$skiptoken=2" })
    return { status: 200, body: { value: [{ id, name: "[Baseline] " + prefix + "extra" }, { id: "foreign", name: "other-" + prefix }] } }
  }
  expect(await labResources(prefix, graph, vi.fn(), pause).list()).toEqual([[catalog, id]])
  expect(() => labResources("tv-check-", graph, vi.fn(), pause)).toThrow()
})

it("refuses renamed resources, unknown IDs and groups with members", async () => {
  const graph: GraphCall = async (_, path) => path.includes("/members") ? ok({ value: [{ id }] }) : ok({ id, displayName: prefix + "group", name: "renamed" })
  const send = vi.fn(graph)
  const run = labResources(prefix, send, vi.fn(), pause)
  await expect(run.remove(catalog, id)).rejects.toThrow()
  run.record(catalog, id)
  run.record("groups", id)
  await expect(run.remove(catalog, id)).rejects.toThrow()
  await expect(run.remove("groups", id)).rejects.toThrow()
  expect(send.mock.calls.every(([method]) => method === "GET")).toBe(true)
})

it("waits for group replication and stops after a bounded number of missing reads", async () => {
  let reads = 0
  const graph: GraphCall = async (_, path) => ++reads < 3 ? missing : path.includes("/members") ? ok({ value: [] }) : ok({ id, displayName: prefix + "pilot" })
  const run = labResources(prefix, graph, vi.fn(), pause)
  run.record("groups", id)
  await run.waitForGroup(id)
  expect(reads).toBeGreaterThan(3)
  const absent = labResources(prefix, async () => missing, vi.fn(), pause)
  absent.record("groups", id)
  await expect(absent.waitForGroup(id)).rejects.toThrow()
})

it("recovers unrecorded creations by prefix, then lists both collections again", async () => {
  let exists = true
  const log = vi.fn()
  const row = { id, name: prefix + "extra" }
  const graph: GraphCall = async (method, path) => {
    if (method === "DELETE") {
      expect(path).toBe(catalog + "/" + id)
      exists = false
      return { status: 204, body: {} }
    }
    if (path.includes("?")) return ok({ value: path.startsWith(catalog) && exists ? [row] : [] })
    return exists ? ok(row) : missing
  }
  const send = vi.fn(graph)
  await labResources(prefix, send, log, pause).cleanup()
  expect(exists).toBe(false)
  expect(log).toHaveBeenCalledWith(catalog + "/" + id)
  expect(send.mock.calls.filter(([, path]) => path.includes("?$select="))).toHaveLength(4)
})

it("accepts Settings Catalog ResourceNotFound on reads and DELETE without skipping cleanup", async () => {
  const absent = { status: 400, body: { error: { code: "BadRequest", message: "ResourceNotFound" } } }
  const graph = vi.fn<GraphCall>(async () => absent)
  const run = labResources(prefix, graph, vi.fn(), pause)
  run.record(catalog, id)
  await run.remove(catalog, id)
  expect(graph.mock.calls.map(([method]) => method)).toEqual(["GET", "DELETE", "GET", "GET", "GET"])
})

it("restarts the three-read readiness streak after either the group or its members disappear", async () => {
  let group = 0, members = 0
  const run = labResources(prefix, async (_, path) => {
    if (path.includes("/members")) return ++members === 3 ? missing : ok({ value: [] })
    return ++group === 2 ? missing : ok({ id, displayName: prefix + "pilot" })
  }, vi.fn(), pause)
  run.record("groups", id)
  await run.waitForGroup(id)
  expect(group).toBe(7)
  expect(members).toBe(6)
})

it("rechecks ownership after missing members and never retries a nonempty or unreadable group", async () => {
  let count = 0
  const graph = vi.fn<GraphCall>(async (_, path) => {
    if (!path.includes("/members")) return ok({ id, displayName: prefix + "pilot" })
    return ++count === 1 ? missing : ok({ value: [] })
  })
  const run = labResources(prefix, graph, vi.fn(), pause)
  run.record("groups", id)
  await run.emptyGroup(id)
  expect(graph).toHaveBeenCalledTimes(4)
  for (const response of [ok({ value: [{ id }] }), ok({ value: [], "@odata.nextLink": "more" }), { status: 403, body: {} }]) {
    graph.mockClear().mockImplementationOnce(async () => ok({ id, displayName: prefix + "pilot" })).mockImplementationOnce(async () => response)
    await expect(run.waitForGroup(id)).rejects.toThrow(/empty|403/)
    expect(graph).toHaveBeenCalledTimes(2)
  }
  graph.mockClear().mockImplementation(async () => missing)
  await expect(run.emptyGroup(id)).rejects.toThrow(/missing/)
  expect(graph).toHaveBeenCalledTimes(4)
})

it("waits for consecutive missing group reads even after a late reappearance", async () => {
  let deleted = false, checks = 0
  const run = labResources(prefix, async (method, path) => {
    if (method === "DELETE") { deleted = true; return { status: 204, body: {} } }
    if (path.includes("/members")) return ok({ value: [] })
    if (deleted && (++checks % 3 !== 0 || checks > 12)) return missing
    return ok({ id, displayName: prefix + "pilot" })
  }, vi.fn(), pause)
  run.record("groups", id)
  await run.remove("groups", id)
  expect(checks).toBeGreaterThanOrEqual(15)
})

it("rechecks a stale final group listing without repeating DELETE", async () => {
  let listings = 0, deletes = 0
  const group = { id, displayName: prefix + "group" }
  const run = labResources(prefix, async (method, path) => {
    if (path.startsWith("groups?")) return ok({ value: ++listings <= 2 ? [group] : [] })
    if (method === "DELETE") { deletes++; return { status: 204, body: {} } }
    if (path.includes("/members") || path.startsWith(catalog)) return ok({ value: [] })
    return deletes ? missing : ok(group)
  }, vi.fn(), pause)
  await run.cleanup()
  expect(listings).toBe(3)
  expect(deletes).toBe(1)
})
