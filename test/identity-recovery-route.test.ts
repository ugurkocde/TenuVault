import { afterEach, beforeEach, expect, it, vi } from "vitest"
vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))
import { POST } from "../src/portal/app/api/identity-recovery/route"
import { directoryMappingKey } from "../src/main/restore/directory-object-state"
import { setObjectIdMapStore } from "../src/main/restore/object-id-map"
import { setRestoreJournalStore } from "../src/main/storage/restore-journal"
import type { KeyValueStore } from "../src/main/storage/secure-store"
import { requiredFeatures } from "../src/main/api/plan-gates"
import { IDENTITY_RECOVERY_CAP } from "../src/shared/intune/identity-recovery"

const tenant = "00000000-0000-4000-8000-000000000001"
const guid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
const [U_LIVE, U_RECYCLE, U_RECREATE, U_MAPPED, U_NEW] = [10, 11, 12, 13, 14].map(guid) as [string, string, string, string, string]
const [G_LIVE, G_RECREATE, G_RECYCLE] = [20, 21, 22].map(guid) as [string, string, string]
const [D_LIVE, D_MATCH, D_MAPPED, D_NEW] = [30, 31, 32, 33].map(guid) as [string, string, string, string]
const DAY = 86_400_000
const base = { tenantId: tenant, appId: "app", clientSecret: "placeholder", storageAccountName: "store", backupId: "backup" }
const request = (body: object) => new Request("http://localhost/api/identity-recovery", { method: "POST", body: JSON.stringify(body) }) as Parameters<typeof POST>[0]
const store = (backing: Map<string, string>): KeyValueStore => ({ get: key => backing.get(key) ?? null, set: (key, value) => { backing.set(key, value) }, delete: key => { backing.delete(key) } })
const entries = (ids: string[], names: string[] = []) => ids.map((id, index) => ({ id, file: `${id}.json`, hash: "A".repeat(22), displayName: names[index] ?? `Name ${id.slice(-2)}` }))
const index = (count: number) => ({ version: 1, count, shards: Math.ceil(count / 1000), complete: true })

let mapping: Map<string, string>, calls: Array<{ method: string; url: string }>
interface World { owner?: string; live?: string[]; getByIds?: number; deletedUsers?: number; deletedGroups?: number; folders?: Record<string, string[]>; counts?: Record<string, number> }
function world({ owner = tenant, live, getByIds = 200, deletedUsers = 200, deletedGroups = 200, folders, counts }: World = {}) {
  const inventory = folders ?? { Users: [U_LIVE, U_RECYCLE, U_RECREATE, U_MAPPED], Groups: [G_LIVE, G_RECREATE, G_RECYCLE], EntraDevices: [D_LIVE, D_MATCH, D_MAPPED] }
  const known = new Set(live ?? [U_LIVE, U_NEW, G_LIVE, D_LIVE, D_NEW])
  const metadata = { TenantId: owner, LargeItems: Object.fromEntries(Object.entries(inventory).map(([folder, ids]) => [folder, index(counts?.[folder] ?? ids.length)])) }
  const deleted = { value: [{ id: U_RECYCLE, deletedDateTime: new Date(Date.now() - 8 * DAY - 3_600_000).toISOString() }] }
  const deletedGroup = { value: [{ id: G_RECYCLE, deletedDateTime: new Date(Date.now() - 29 * DAY).toISOString() }] }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET"
    if (url.includes("oauth2")) return Response.json({ access_token: "test-token" })
    calls.push({ method, url })
    if (url.endsWith("/metadata.json")) return Response.json(metadata)
    if (url.endsWith(".tenuvault-owner.json")) return new Response(null, { status: 404 })
    const shard = url.match(/_index\/(\w+)\/(\d{6})\.json/)
    if (shard) return Response.json(entries(inventory[shard[1]!]!.slice(Number(shard[2]) * 1000, Number(shard[2]) * 1000 + 1000)))
    if (url.endsWith("/directoryObjects/getByIds")) {
      if (getByIds !== 200) return Response.json({ error: { code: "Authorization_RequestDenied" } }, { status: getByIds })
      const ids = JSON.parse(String(init?.body)).ids as string[]
      return Response.json({ value: ids.filter(id => known.has(id)).map(id => ({ id })) })
    }
    if (url.includes("/directory/deletedItems/microsoft.graph.user")) return deletedUsers === 200 ? Response.json(deleted) : Response.json({}, { status: deletedUsers })
    if (url.includes("/directory/deletedItems/microsoft.graph.group")) return deletedGroups === 200 ? Response.json(deletedGroup) : Response.json({}, { status: deletedGroups })
    return Response.json({}, { status: 404 })
  }))
}
const graphCalls = () => calls.filter(call => call.url.startsWith("https://graph.microsoft.com"))
const run = async (body: object = base) => { const response = await POST(request(body)); return { response, json: await response.json() } }

beforeEach(() => {
  mapping = new Map(); calls = []
  setObjectIdMapStore(store(mapping)); setRestoreJournalStore(store(new Map()))
  mapping.set(directoryMappingKey(tenant, "Users", U_MAPPED), U_NEW)
  mapping.set(directoryMappingKey(tenant, "EntraDevices", D_MAPPED), D_NEW)
})
afterEach(() => { vi.unstubAllGlobals(); vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true) })

it("lists live, recycle-bin, missing and recreated users, groups and devices", async () => {
  world()
  const { response, json } = await run()
  expect(response.status).toBe(200)
  const by = (list: Array<{ sourceId: string; action?: string }>, id: string) => list.find(item => item.sourceId === id)!
  expect(by(json.users, U_LIVE)).toMatchObject({ status: "live" })
  expect(by(json.users, U_LIVE).action).toBeUndefined()
  expect(by(json.users, U_RECYCLE)).toMatchObject({ status: "recycle", detail: "22 days left", action: "Restore" })
  expect(by(json.users, U_RECREATE)).toMatchObject({ status: "recreate", action: "Recreate" })
  expect(by(json.users, U_MAPPED)).toMatchObject({ status: "mapped", detail: `Recreated as ${U_NEW}`, action: "Review memberships" })
  expect(by(json.groups, G_LIVE)).toMatchObject({ status: "live" })
  expect(by(json.groups, G_RECREATE)).toMatchObject({ status: "recreate", action: "Recreate" })
  expect(by(json.groups, G_RECYCLE)).toMatchObject({ status: "recycle", detail: "1 day left", action: "Restore" })
  expect(by(json.devices, D_LIVE)).toMatchObject({ status: "live" })
  expect(by(json.devices, D_MATCH)).toMatchObject({ status: "match", action: "Confirm device" })
  expect(by(json.devices, D_MAPPED)).toMatchObject({ status: "mapped", detail: "Matched", action: "Review groups" })
  expect(json.users[0].name).toBe(`Name ${U_LIVE.slice(-2)}`)
  expect(json.truncated).toBe(false)
})

it("never writes: only reads and the getByIds lookup reach Graph", async () => {
  world()
  await run()
  const graph = graphCalls()
  expect(graph.length).toBeGreaterThan(0)
  for (const call of graph) expect(call.method === "GET" || (call.method === "POST" && call.url.endsWith("/directoryObjects/getByIds"))).toBe(true)
  expect(calls.every(call => call.method === "GET" || call.url.endsWith("/getByIds"))).toBe(true)
  expect(graph.some(call => call.url.includes("/directory/deletedItems/microsoft.graph.user?$select=id,deletedDateTime&$top=999"))).toBe(true)
  expect(mapping.size).toBe(2)
})

it("marks everything unverified, with no action, when getByIds is refused", async () => {
  world({ getByIds: 403 })
  const { json } = await run()
  for (const item of [...json.users, ...json.groups, ...json.devices]) {
    expect(item).toMatchObject({ status: "unverified", detail: "Could not be checked" })
    expect(item.action).toBeUndefined()
  }
})

it("marks missing users and groups unverified when the deleted listing is refused, and leaves the rest alone", async () => {
  world({ deletedUsers: 403, deletedGroups: 403 })
  const { json } = await run()
  const status = (list: Array<{ sourceId: string; status: string }>, id: string) => list.find(item => item.sourceId === id)!
  expect(status(json.users, U_LIVE).status).toBe("live")
  expect(status(json.users, U_MAPPED).status).toBe("mapped")
  for (const id of [U_RECYCLE, U_RECREATE]) {
    expect(status(json.users, id)).toMatchObject({ status: "unverified", detail: "Could not be checked" })
    expect(status(json.users, id)).not.toHaveProperty("action")
  }
  for (const id of [G_RECREATE, G_RECYCLE]) expect(status(json.groups, id).status).toBe("unverified")
  expect(status(json.devices, D_MATCH).status).toBe("match")
})

it("reads at most 5,000 items per folder and reports truncation", async () => {
  const many = Array.from({ length: IDENTITY_RECOVERY_CAP + 1 }, (_, i) => guid(0x1000 + i))
  world({ folders: { Users: many }, live: many })
  const { json } = await run()
  expect(json.users).toHaveLength(IDENTITY_RECOVERY_CAP)
  expect(json.truncated).toBe(true)
  expect(calls.some(call => call.url.includes("_index/Users/000005.json"))).toBe(false)
})

it("is gated to the directory restore plan", () => {
  expect(requiredFeatures("/api/identity-recovery", base)).toEqual(["directoryRestore"])
})

it("refuses another tenant's backup and malformed requests", async () => {
  world({ owner: "00000000-0000-4000-8000-000000000002" })
  expect((await run()).response.status).toBe(403)
  expect((await run({ ...base, backupId: "../x" })).response.status).toBe(400)
  expect((await run({ ...base, tenantId: "tenant" })).response.status).toBe(400)
  expect(graphCalls()).toHaveLength(0)
})

it("has no route and reads nothing with the lab flag off", async () => {
  vi.resetModules()
  vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", false)
  world()
  const off = await import("../src/portal/app/api/identity-recovery/route")
  const offPlanGates = await import("../src/main/api/plan-gates")
  expect(offPlanGates.requiredFeatures("/api/identity-recovery", base)).toEqual([])
  const response = await off.POST(request(base))
  expect(response.status).toBe(404)
  expect(calls).toHaveLength(0)
})
