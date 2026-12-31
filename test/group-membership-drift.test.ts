import { createHash, randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AccessGate } from "../src/main/managed-backup/gate"
import { historyBroker } from "../src/main/managed-backup/broker"
import { sharedHistory } from "../src/main/managed-backup/history"
import { effectiveRights } from "../src/shared/managed-access"
import type { ManagedStatus } from "../src/shared/managed-backup"
import { ApiHost } from "../src/main/api/host"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { handleLocalBlobRequest } from "../src/main/storage/blob-emulator"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { backupBlobName, LARGE_BACKUP_CONTAINER } from "../src/shared/backup-storage"
import { DELEGATED_CLIENT_SECRET, localStorageAccountName } from "../src/shared/constants"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "../src/main/api/next-server-shim"
import { compareGroupMembers } from "../src/main/backup/group-membership-drift"
import { POST as compare } from "../src/portal/app/api/large-backup-page/route"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { indexPath, relationPath } from "../src/shared/large-backup"

const id = "aaaaaaaa-1111-4111-8111-111111111111"
const member = (n: number) => `bbbbbbbb-1111-4111-8111-${String(n).padStart(12, "0")}`
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2))
const sha256 = (value: Uint8Array) => createHash("sha256").update(value).digest("hex")
const meta = { LargeItems: { Groups: { version: 1, count: 1, shards: 1, complete: true } } }
function inventory(ids: string[]) {
  const declaration = (ids: string[]) => ({
    format: "sorted-id-shards-v1", complete: true, count: ids.length, shards: Math.ceil(ids.length / 1000),
    hash: createHash("sha256").update(ids.map(entry => JSON.stringify(entry) + "\n").join("")).digest("hex"),
  })
  const snapshot = { id, displayName: "Team", members: declaration(ids), owners: declaration([]), settings: { ...declaration([]), format: "sorted-object-shards-v1" } }
  const files = new Map<string, unknown>([
    [indexPath("Groups", 0), [{ id, file: `${id}.json`, hash: snapshotHash(snapshot) }]],
    [`Groups/${id}.json`, snapshot],
  ])
  for (let at = 0; at < ids.length; at += 1000) files.set(relationPath("Groups", id, "members", at / 1000), ids.slice(at, at + 1000))
  return { files, read: async (name: string) => bytes(files.get(name)), snapshot }
}

describe("group membership drift", () => {
  it("finds member swaps at the same count and treats case-only ID changes as unchanged", async () => {
    const a = inventory([member(1), member(2)]), b = inventory([member(2).toUpperCase(), member(3)])
    expect(await compareGroupMembers(id, meta, meta, a.read, b.read)).toEqual({ added: [member(3)], removed: [member(1)], addedCount: 1, removedCount: 1 })
  })
  it("shows a bounded sample while checking every shard and counting all IDs", async () => {
    const a = inventory(Array.from({ length: 1_003 }, (_, n) => member(n))), b = inventory([])
    const result = await compareGroupMembers(id, meta, meta, a.read, b.read)
    expect(result.removedCount).toBe(1_003)
    expect(result.removed).toHaveLength(100)
    a.files.set(relationPath("Groups", id, "members", 1), [member(1000), member(1001), member(1004)])
    await expect(compareGroupMembers(id, meta, meta, a.read, b.read)).rejects.toThrow("fingerprint")
  })
  it("refuses unknown IDs, incomplete coverage and mismatched snapshots", async () => {
    const a = inventory([]), b = inventory([])
    await expect(compareGroupMembers(member(1), meta, meta, a.read, b.read)).rejects.toThrow("missing")
    await expect(compareGroupMembers(id, {}, meta, a.read, b.read)).rejects.toThrow("complete")
    a.snapshot.displayName = "Changed"
    await expect(compareGroupMembers(id, meta, meta, a.read, b.read)).rejects.toThrow("fingerprint")
  })
  it.each([null, [], {}, { [indexPath("Groups", 0)]: 42 }])("requires a fingerprint for every visited shard when the map is present (%#)", async hashes => {
    const data = inventory([])
    await expect(compareGroupMembers(id, { ...meta, LargeIndexHashes: hashes }, meta, data.read, data.read)).rejects.toThrow("Invalid inventory shard")
  })
  it("verifies the navigation shard before using its first or last group ID", async () => {
    const data = inventory([])
    const path = indexPath("Groups", 1)
    const large = { LargeItems: { Groups: { version: 1, count: 1001, shards: 2, complete: true } }, LargeIndexHashes: { [path]: "0".repeat(64) } }
    const read = vi.fn(async () => bytes([{ id: member(1), file: `${member(1)}.json`, hash: "a".repeat(22) }]))
    await expect(compareGroupMembers(id, meta, large, data.read, read)).rejects.toThrow("fingerprint")
    expect(read).toHaveBeenCalledExactlyOnceWith(path)
  })
  it("finds the group in a large sorted index without reading every group or index shard", async () => {
    const data = inventory([member(2)])
    const large = { LargeItems: { Groups: { version: 1, count: 500_000, shards: 500, complete: true } } }
    const read = vi.fn(async (name: string) => {
      if (!name.startsWith("_index/")) return data.read(name)
      const start = Number(name.slice(-11, -5)) * 1000
      return bytes(Array.from({ length: 1000 }, (_, offset) => {
        const key = start + offset === 0 ? id : member(start + offset)
        return { id: key, file: `${key}.json`, hash: key === id ? snapshotHash(data.snapshot) : "a".repeat(22) }
      }))
    })
    expect(await compareGroupMembers(id, large, meta, read, data.read)).toMatchObject({ addedCount: 0, removedCount: 0 })
    expect(read.mock.calls.length).toBeLessThanOrEqual(11)
    expect(read.mock.calls.filter(([name]) => name.startsWith("Groups/"))).toHaveLength(1)
  })
})

describe("group member comparison route", () => {
  afterEach(() => vi.unstubAllGlobals())
  const tenantId = member(11), baseline = "backup-large-2026-12-27-120000", backupId = "backup-large-2026-12-28-120000"
  const request = (extra = {}) => new NextRequest("https://tenuvault.internal/api/large-backup-page", {
    method: "POST", body: JSON.stringify({ tenantId, baseline, backupId, storageAccountName: "store", appId: "client", clientSecret: "fixture", folder: "Groups", groupId: id, ...extra }),
  })
  it.each(["valid", "stale baseline", "stale comparison", "snapshot bytes"])("verifies both encrypted inventories through the desktop API (%s)", async mode => {
    const root = await mkdtemp(join(tmpdir(), "tv-membership-"))
    try {
      const storageAccountName = localStorageAccountName(tenantId)
      const store = new LocalBlobStore(root, [randomBytes(32)])
      await store.createContainer(storageAccountName, LARGE_BACKUP_CONTAINER)
      const index = indexPath("Groups", 0), group = `Groups/${id}.json`
      const contents = (ids: string[]) => {
        const { files, snapshot } = inventory(ids)
        files.set(index, [{ id, file: `${id}.json`, hash: snapshotHash(snapshot), sha256: sha256(bytes(snapshot)) }])
        return files
      }
      for (const backup of [baseline, backupId]) {
        const before = backup === baseline
        const recorded = contents([member(before ? 1 : 2)])
        // The stale shard, snapshot and relationship agree with each other, but not the manifest.
        const stale = mode === (before ? "stale baseline" : "stale comparison")
        const payload = stale ? contents([member(3)]) : recorded
        const put = (file: string, value: Buffer) => store.put(storageAccountName, LARGE_BACKUP_CONTAINER, backupBlobName(`${backup}/${file}`), value, "application/json")
        for (const [file, value] of payload) {
          const raw = !before && mode === "snapshot bytes" && file === group ? Buffer.from(JSON.stringify(value)) : bytes(value)
          await put(file, raw)
        }
        await put("metadata.json", bytes({ ...meta, TenantId: tenantId, BackupFolder: backup, Status: "Success", Scope: { Included: ["Groups"] }, LargeIndexHashes: { [index]: sha256(bytes(recorded.get(index))) } }))
      }
      const path = "/api/large-backup-page"
      const host = new ApiHost({ routes: { [path]: { POST: compare } } })
      const offline = vi.fn(async (): Promise<never> => { throw new Error("Unexpected network request") })
      vi.stubGlobal("fetch", createBridgedFetch({ fetch: offline, getDelegatedToken: offline, handleLocalBlob: request => handleLocalBlobRequest(store, request), dispatch: request => host.dispatch(request) }))
      const call = async (groupId?: string) => {
        const body = bytes({ tenantId, storageAccountName, baseline, backupId, folder: "Groups", groupId })
        const result = await host.handleIpc({ path, method: "POST", headers: { "content-type": "application/json" }, body })
        return { status: result.status, ...JSON.parse(new TextDecoder().decode(result.body)) }
      }
      const refused = { status: 400, error: "This backup file does not match its recorded fingerprint." }
      const list = await call()
      if (mode.startsWith("stale")) expect(list).toEqual(refused)
      else expect(list).toMatchObject({ status: 200, changes: [{ id, change: "modified" }] })
      const result = await call(id)
      if (mode === "valid") expect(result).toEqual({ status: 200, added: [member(2)], removed: [member(1)], addedCount: 1, removedCount: 1 })
      else expect(result).toEqual(refused)
      expect(offline).not.toHaveBeenCalled()
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  it.each(["entra", "intune"] as const)("reads verified projected member IDs only with Entra history access (%s)", async workload => {
    const rights = effectiveRights([{ sid: id, role: "viewer", workloads: [workload] }], [id])
    const gate = new AccessGate({ enabled: true, mode: async () => "roles", read: async () => ({
      serviceVersion: "1", mode: "roles", protocolVersion: 2, schemaVersion: 5, account: "store", rights,
    } as ManagedStatus), tenants: () => [tenantId], selection: () => ({ services: ["intune"] }), jobTenant: () => undefined })
    const files = new Map<string, Buffer>()
    for (const backup of [baseline, backupId]) {
      const { files: payload, snapshot } = inventory([member(backup === baseline ? 1 : 2)])
      const index = indexPath("Groups", 0)
      payload.set(index, [{ id, file: id + ".json", hash: snapshotHash(snapshot), sha256: sha256(bytes(snapshot)) }])
      payload.set("metadata.json", { ...meta, TenantId: tenantId, BackupFolder: backup, Status: "Success",
        Scope: { Included: ["Groups"] }, LargeIndexHashes: { [index]: sha256(bytes(payload.get(index))) } })
      for (const [file, value] of payload) files.set(backupBlobName(backup + "/" + file), bytes(value))
    }
    const storage = vi.fn(async (input: RequestInfo | URL) => {
      const value = files.get(new URL(String(input)).pathname.split("/").slice(2).join("/"))
      return value ? new Response(new Uint8Array(value)) : new Response(null, { status: 404 })
    })
    const broker = historyBroker(tenantId, "store", storage, async () => "fixture")
    const history = sharedHistory(gate, () => async query => broker(query, rights, id))
    const path = "/api/large-backup-page"
    const host = new ApiHost({ routes: { [path]: { POST: compare } }, guard: (req, meta) => gate.guard(req, meta.trigger, meta),
      bindAccess: (req, body, meta) => gate.bindAccess(new URL(req.url).pathname, JSON.parse(body), meta) })
    const offline = vi.fn(async (): Promise<never> => { throw new Error("Unexpected network request") })
    vi.stubGlobal("fetch", createBridgedFetch({ history, fetch: offline, getDelegatedToken: offline, dispatch: req => host.dispatch(req) }))
    const result = await host.dispatch(request({ appId: tenantId, clientSecret: DELEGATED_CLIENT_SECRET }))
    if (workload === "entra") {
      expect(await result.json()).toEqual({ added: [member(2)], removed: [member(1)], addedCount: 1, removedCount: 1 })
    } else {
      expect(result.status).toBe(403)
      expect(storage).not.toHaveBeenCalled()
    }
    expect(offline).not.toHaveBeenCalled()
  })
  it.each([{ tenantId: "common" }, { groupId: "../other" }, { storageAccountName: `tvlocal-${member(12)}` }, { folder: "Users" }])("refuses invalid scopes before reading storage %j", async extra => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    expect((await compare(request(extra))).status).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
  })
  it.each([tenantId, member(12), undefined])("requires positive ownership on both inventories (baseline tenant %s)", async owner => {
    const older = inventory([member(1)]), newer = inventory([member(2)])
    const payloads: string[] = []
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input)
      if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "storage" })
      const before = url.pathname.includes(baseline)
      if (url.pathname.endsWith("/metadata.json")) return Response.json({ ...meta, TenantId: before ? owner : tenantId, Status: "Success", Scope: { Included: ["Groups"] } })
      if (!url.pathname.includes("/payload/")) return new Response(null, { status: 404 })
      payloads.push(url.pathname)
      const file = url.pathname.split(`/${before ? baseline : backupId}/`)[1]!
      return new Response(await (before ? older : newer).read(file))
    })
    const response = await compare(request())
    if (owner === tenantId) {
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ added: [member(2)], removed: [member(1)], addedCount: 1, removedCount: 1 })
    } else {
      expect(response.status).toBe(owner ? 403 : 400)
      expect(payloads).toEqual([])
    }
  })
})
