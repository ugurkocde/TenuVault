import { beforeEach, describe, expect, it, vi } from "vitest"
import { directoryMappingKey } from "../src/main/restore/directory-object-state"
import { resolveObjectIds, setObjectIdMapStore } from "../src/main/restore/object-id-map"
import { saveWrite, setRestoreJournalStore } from "../src/main/storage/restore-journal"
import type { KeyValueStore } from "../src/main/storage/secure-store"
import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import type { AssignedGroupMember } from "../src/shared/intune/assigned-groups"

const TENANT = "11111111-1111-4111-8111-111111111111"
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222"
const guid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
const USER = guid(1), USER_NEW = guid(2), DEVICE = guid(3), DEVICE_NEW = guid(4), GROUP = guid(5), GROUP_NEW = guid(6), GROUP_OTHER = guid(7)

let mapping: Map<string, string>
let journal: Map<string, string>
const memory = (backing: Map<string, string>): KeyValueStore => ({
  get: key => backing.get(key) ?? null, set: (key, value) => { backing.set(key, value) }, delete: key => { backing.delete(key) },
})

/** Fakes `directoryObjects/getByIds`: returns the requested IDs that are in `live`. */
const directory = (live: readonly string[], onBatch?: (ids: string[]) => void) => vi.fn<GraphCall>(async (method, path, body) => {
  expect(method).toBe("POST")
  expect(path).toBe("directoryObjects/getByIds")
  const ids = (body as { ids: string[] }).ids
  onBatch?.(ids)
  const known = new Set(live.map(id => id.toLowerCase()))
  return { status: 200, body: { value: ids.filter(id => known.has(id.toLowerCase())).map(id => ({ id })) } }
})
const member = (id: string, type: AssignedGroupMember["type"]): AssignedGroupMember => ({ id, type })
const record = (sourceId: string, objectId: string, extra: Record<string, unknown> = {}) => saveWrite({
  key: `${sourceId}-${objectId}-${Math.random()}`, tenant: TENANT, method: "POST", path: "groups", at: new Date().toISOString(),
  state: "complete", sourceId, objectId, ...extra,
})
const map = (folder: string, source: string, target: string, tenant = TENANT) => mapping.set(directoryMappingKey(tenant, folder, source), target)

beforeEach(() => {
  mapping = new Map()
  journal = new Map()
  setObjectIdMapStore(memory(mapping))
  setRestoreJournalStore(memory(journal))
})

describe("object id map", () => {
  it("resolves an ID that is still live as the same object", async () => {
    const graph = directory([USER, GROUP])
    const result = await resolveObjectIds(graph, TENANT, [member(USER, "user"), member(GROUP, "group")])
    expect(result.get(USER)).toEqual({ sourceId: USER, type: "user", targetId: USER, via: "same" })
    expect(result.get(GROUP)).toEqual({ sourceId: GROUP, type: "group", targetId: GROUP, via: "same" })
    expect(graph).toHaveBeenCalledTimes(1)
    expect(graph.mock.calls[0]![3]).toEqual({ version: "v1.0" })
    expect(graph.mock.calls[0]![2]).toEqual({ ids: [USER, GROUP], types: ["user", "device", "group"] })
  })

  it("normalizes case and deduplicates input IDs", async () => {
    const seen: string[][] = []
    const result = await resolveObjectIds(directory([USER], ids => seen.push(ids)), TENANT, [member(USER.toUpperCase(), "user"), member(USER, "user")])
    expect(seen).toEqual([[USER]])
    expect([...result.keys()]).toEqual([USER])
    expect(result.get(USER)).toMatchObject({ via: "same" })
  })

  it("resolves a recreated user through the Users mapping", async () => {
    map("Users", USER, USER_NEW)
    const graph = directory([USER_NEW])
    const result = await resolveObjectIds(graph, TENANT, [member(USER, "user")])
    expect(result.get(USER)).toEqual({ sourceId: USER, type: "user", targetId: USER_NEW, via: "mapped" })
    expect(graph.mock.calls.map(call => (call[2] as { ids: string[] }).ids)).toEqual([[USER], [USER_NEW]])
  })

  it("resolves a recreated device through the EntraDevices mapping", async () => {
    map("EntraDevices", DEVICE, DEVICE_NEW)
    const result = await resolveObjectIds(directory([DEVICE_NEW]), TENANT, [member(DEVICE, "device")])
    expect(result.get(DEVICE)).toEqual({ sourceId: DEVICE, type: "device", targetId: DEVICE_NEW, via: "mapped" })
  })

  it("reads the folder that matches the member type", async () => {
    map("Users", GROUP, GROUP_NEW)
    const result = await resolveObjectIds(directory([GROUP_NEW]), TENANT, [member(GROUP, "device")])
    expect(result.get(GROUP)).toMatchObject({ unresolved: "missing" })
  })

  it("resolves a group through the newest journal record for the same tenant", async () => {
    record(GROUP, GROUP_OTHER)
    record(GROUP, GROUP_NEW)
    record(GROUP, guid(99), { tenant: OTHER_TENANT })
    const result = await resolveObjectIds(directory([GROUP_NEW, GROUP_OTHER, guid(99)]), TENANT, [member(GROUP, "group")])
    expect(result.get(GROUP)).toEqual({ sourceId: GROUP, type: "group", targetId: GROUP_NEW, via: "journal" })
  })

  it("matches journal tenants case-insensitively and ignores unfinished or foreign records", async () => {
    record(GROUP, GROUP_OTHER, { state: "uncertain" })
    record(GROUP, guid(98), { path: "users" })
    record(GROUP, guid(97), { objectId: "not-a-guid" })
    record(GROUP, GROUP_NEW, { tenant: TENANT.toUpperCase() })
    const result = await resolveObjectIds(directory([GROUP_NEW, GROUP_OTHER, guid(98)]), TENANT, [member(GROUP, "group")])
    expect(result.get(GROUP)).toMatchObject({ targetId: GROUP_NEW, via: "journal" })
  })

  it("does not use another tenant’s journal when the tenant is unknown", async () => {
    record(GROUP, GROUP_NEW, { tenant: OTHER_TENANT })
    const result = await resolveObjectIds(directory([GROUP_NEW]), undefined, [member(GROUP, "group")])
    expect(result.get(GROUP)).toMatchObject({ unresolved: "missing" })
  })

  it("prefers a mapping store hit over the journal", async () => {
    map("Groups", GROUP, GROUP_NEW)
    record(GROUP, GROUP_OTHER)
    const result = await resolveObjectIds(directory([GROUP_NEW, GROUP_OTHER]), TENANT, [member(GROUP, "group")])
    expect(result.get(GROUP)).toMatchObject({ targetId: GROUP_NEW, via: "mapped" })
  })

  it("never uses the journal for users or devices", async () => {
    record(USER, USER_NEW)
    record(DEVICE, DEVICE_NEW)
    const result = await resolveObjectIds(directory([USER_NEW, DEVICE_NEW]), TENANT, [member(USER, "user"), member(DEVICE, "device")])
    expect(result.get(USER)).toMatchObject({ unresolved: "missing" })
    expect(result.get(DEVICE)).toMatchObject({ unresolved: "missing" })
  })

  it("reports a mapping whose target is gone as stale", async () => {
    map("Users", USER, USER_NEW)
    record(GROUP, GROUP_NEW)
    const result = await resolveObjectIds(directory([]), TENANT, [member(USER, "user"), member(GROUP, "group")])
    expect(result.get(USER)).toEqual({ sourceId: USER, type: "user", unresolved: "stale-mapping" })
    expect(result.get(GROUP)).toEqual({ sourceId: GROUP, type: "group", unresolved: "stale-mapping" })
  })

  it("reports an ID with no live object and no candidate as missing", async () => {
    const result = await resolveObjectIds(directory([]), TENANT, [member(USER, "user")])
    expect(result.get(USER)).toEqual({ sourceId: USER, type: "user", unresolved: "missing" })
  })

  it("ignores non-GUID mapping values and reports non-GUID source IDs as missing", async () => {
    map("Users", USER, "not-a-guid")
    const graph = directory([])
    const result = await resolveObjectIds(graph, TENANT, [member(USER, "user"), member("garbage", "user")])
    expect(result.get(USER)).toMatchObject({ unresolved: "missing" })
    expect(result.get("garbage")).toMatchObject({ unresolved: "missing" })
    expect(graph.mock.calls.flatMap(call => (call[2] as { ids: string[] }).ids)).toEqual([USER])
  })

  it("never maps type other", async () => {
    for (const folder of ["Users", "Groups", "EntraDevices", "Other"]) map(folder, USER, USER_NEW)
    const result = await resolveObjectIds(directory([USER_NEW]), TENANT, [member(USER, "other")])
    expect(result.get(USER)).toEqual({ sourceId: USER, type: "other", unresolved: "missing" })
  })

  it("still resolves live IDs as the same when no store is set", async () => {
    setObjectIdMapStore(undefined as unknown as KeyValueStore)
    const result = await resolveObjectIds(directory([USER]), TENANT, [member(USER, "user"), member(DEVICE, "device")])
    expect(result.get(USER)).toMatchObject({ via: "same" })
    expect(result.get(DEVICE)).toMatchObject({ unresolved: "missing" })
  })

  it("does not map without a tenant", async () => {
    map("Users", USER, USER_NEW)
    const result = await resolveObjectIds(directory([USER_NEW]), undefined, [member(USER, "user")])
    expect(result.get(USER)).toMatchObject({ unresolved: "missing" })
  })

  it.each<[string, GraphCall]>([
    ["an incomplete page", async () => ({ status: 200, body: { value: [], "@odata.nextLink": "next" } })],
    ["a count mismatch", async () => ({ status: 200, body: { value: [], "@odata.count": 1 } })],
    ["403", async () => ({ status: 403, body: {} })],
    ["500", async () => ({ status: 500, body: {} })],
    ["a malformed body", async () => ({ status: 200, body: { value: "nope" } })],
    ["a malformed entry", async () => ({ status: 200, body: { value: [{ id: 5 }] } })],
    ["a thrown error", async () => { throw new Error("offline") }],
  ])("fails closed when getByIds answers with %s", async (_name, respond) => {
    map("Users", USER, USER_NEW)
    const result = await resolveObjectIds(respond, TENANT,[member(USER, "user"), member(GROUP, "group")])
    expect(result.get(USER)).toEqual({ sourceId: USER, type: "user", unresolved: "unverified" })
    expect(result.get(GROUP)).toEqual({ sourceId: GROUP, type: "group", unresolved: "unverified" })
  })

  it("marks candidates unverified when the verification call fails", async () => {
    map("Users", USER, USER_NEW)
    const graph = vi.fn<GraphCall>(async (_method, _path, body) => ({
      status: (body as { ids: string[] }).ids.includes(USER_NEW) ? 500 : 200, body: { value: [] },
    }))
    const result = await resolveObjectIds(graph, TENANT, [member(USER, "user")])
    expect(result.get(USER)).toMatchObject({ unresolved: "unverified" })
  })

  it("fails closed when a store or journal read throws", async () => {
    const throwing = { get: () => { throw new Error("locked") }, set: vi.fn(), delete: vi.fn() }
    setObjectIdMapStore(throwing)
    setRestoreJournalStore(throwing)
    const result = await resolveObjectIds(directory([]), TENANT, [member(USER, "user"), member(GROUP, "group"), member(DEVICE, "other")])
    expect(result.get(USER)).toMatchObject({ unresolved: "unverified" })
    expect(result.get(GROUP)).toMatchObject({ unresolved: "unverified" })
    expect(result.get(DEVICE)).toMatchObject({ unresolved: "missing" })
  })

  it("keeps a failed batch from affecting the others", async () => {
    const ids = Array.from({ length: 1500 }, (_, index) => guid(1000 + index))
    let call = 0
    const graph = vi.fn<GraphCall>(async (_method, _path, body) => {
      call++
      const batch = (body as { ids: string[] }).ids
      return { status: call === 1 ? 429 : 200, body: { value: call === 1 ? [] : batch.map(id => ({ id })) } }
    })
    const result = await resolveObjectIds(graph, TENANT, ids.map(id => member(id, "user")))
    expect(result.get(ids[0]!)).toMatchObject({ unresolved: "unverified" })
    expect(result.get(ids[999]!)).toMatchObject({ unresolved: "unverified" })
    expect(result.get(ids[1000]!)).toMatchObject({ via: "same" })
  })

  it("sends getByIds in batches of at most 1000", async () => {
    const ids = Array.from({ length: 2500 }, (_, index) => guid(1000 + index))
    const sizes: number[] = []
    const result = await resolveObjectIds(directory(ids, batch => sizes.push(batch.length)), TENANT, ids.map(id => member(id, "user")))
    expect(sizes).toEqual([1000, 1000, 500])
    expect(result.size).toBe(2500)
    expect([...result.values()].every(entry => "via" in entry && entry.via === "same")).toBe(true)
  })

  it("never writes the store, the journal or Graph", async () => {
    map("Users", USER, USER_NEW)
    record(GROUP, GROUP_NEW)
    const before = [JSON.stringify([...mapping]), JSON.stringify([...journal])]
    const graph = directory([USER_NEW, GROUP_NEW])
    await resolveObjectIds(graph, TENANT, [member(USER, "user"), member(GROUP, "group")])
    expect([JSON.stringify([...mapping]), JSON.stringify([...journal])]).toEqual(before)
    expect(graph.mock.calls.every(([method, path]) => method === "POST" && path === "directoryObjects/getByIds")).toBe(true)
  })
})
