import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync, truncateSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { historyBroker } from "../src/main/managed-backup/broker"
import { HistoryReader } from "../src/main/managed-backup/history"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { handleLocalBlobRequest } from "../src/main/storage/blob-emulator"
import { AuditStorageService } from "../src/portal/lib/audit/storage"
import { effectiveRights, type Role } from "../src/shared/managed-access"
import { BACKUP_CONTAINER as container, localStorageAccountName, BACKUP_OWNER_FILE } from "../src/shared/constants"

const tenant = randomUUID(), actor = "first", account = localStorageAccountName(tenant)
const rights = (role: Role) => effectiveRights([{ sid: actor, role, workloads: ["intune"] }], [actor])
const good = "backup-2026-03-01-010101", bad = "backup-2026-03-02-010101"
const item = "/DeviceConfigurations/one.json", meta = "/metadata.json"
const body = JSON.stringify({ id: "one", password: "secret" })
const sha256 = createHash("sha256").update(body).digest("hex")
const manifest = (folder: string) => JSON.stringify({ TenantId: tenant, BackupFolder: folder, Status: "Success",
  Items: { "DeviceConfigurations/one": { file: "one.json", sha256 } } })

it.each([item, meta])("keeps the healthy encrypted backup readable after truncating %s", async damaged => {
  const root = mkdtempSync(join(tmpdir(), "history-"))
  try {
    const store = new LocalBlobStore(root, [randomBytes(32)])
    await store.createContainer(account, container)
    const dir = join(root, account, container)
    let target = ""
    for (const folder of [good, bad]) {
      for (const path of [item, meta, "/" + BACKUP_OWNER_FILE]) {
        const before = readdirSync(dir)
        const text = path === item ? body : path === meta ? manifest(folder) : JSON.stringify({ TenantId: tenant })
        await store.put(account, container, folder + path, Buffer.from(text), "application/json")
        if (folder === bad && path === damaged) target = readdirSync(dir).find(file => !before.includes(file) && file.endsWith(".tvb"))!
      }
    }
    truncateSync(join(dir, target), 3)
    const broker = historyBroker(tenant, account, async (input, init) => handleLocalBlobRequest(store, new Request(input, init)), async () => "")
    for (const role of ["viewer", "restoreOperator", "auditor"] as const) {
      const reader = new HistoryReader(query => broker(query, rights(role), actor))
      const list = await (await reader.list(container, new URLSearchParams())).text()
      expect(list).toContain(good + meta)
      expect(list).not.toContain(bad)
      expect(list).toContain("<SharedUnresolved>1<")
      expect(list).toContain("<SharedUnreadable>1")
      expect(list).not.toContain(target)
      expect(list).not.toContain(bad + item)
      const [broken, intact] = await Promise.all([bad, good].map(folder => reader.read(container, folder + meta, false)))
      expect(broken!.status).toBe(409)
      expect(intact!.status).toBe(200)
      if (role === "auditor") expect(list).not.toContain(item)
      else {
        const page = await broker({ operation: "batch", container, names: [bad + item, good + item] }, rights(role), actor)
        expect(page).toMatchObject({ files: [{ unverified: true }, { redacted: role === "viewer" }] })
      }
    }
  } finally { rmSync(root, { force: true, recursive: true }) }
})

it.each([403, 429, 503])("delivers the completed prefix and surfaces HTTP %i on retry without progress", async status => {
  const broker = historyBroker(tenant, "example", async url => String(url).includes(bad)
    ? new Response(null, { status }) : String(url).endsWith(meta) ? new Response(manifest(good)) : new Response(body), async () => "")
  const calls: string[][] = []
  const reader = new HistoryReader(query => {
    if (query.operation === "batch") calls.push(query.names)
    return broker(query, rights("viewer"), actor)
  })
  const results = await Promise.allSettled([good, bad].map(folder => reader.read(container, folder + item, false)))
  expect(results[0]).toMatchObject({ status: "fulfilled", value: { status: 200 } })
  expect(results[1]).toMatchObject({ status: "rejected", reason: { cause: { code: "unavailable" } } })
  expect(calls).toEqual([[good + item, bad + item], [bad + item]])
})

it("reports an unreadable audit file without exposing its name or dropping healthy events", async () => {
  const event = { id: "one", timestamp: "2026-03-01T10:00:00Z", user: { tenantId: tenant }, resource: { type: "backup" },
    action: "Complete backup", eventType: "BACKUP_COMPLETED", result: "SUCCESS", severity: "INFO" }
  const prefix = "2026/03/01/audit-log-20260301-event-"
  const broker = historyBroker(tenant, "example", async url => {
    if (String(url).includes("?")) return new Response("<EnumerationResults>" + ["broken", "one"].map(id =>
      "<Blob><Name>" + prefix + id + ".json</Name></Blob>").join("") + "</EnumerationResults>")
    return String(url).includes("broken") ? new Response("{") : Response.json({ entries: [event] })
  }, async () => "")
  const reader = new HistoryReader(query => broker(query, rights("auditor"), actor))
  const storage = new AuditStorageService({ storageAccountName: "example", accessToken: "x", fetch: async input => {
    const url = new URL(String(input))
    return url.search ? reader.list("audit-logs", url.searchParams) : reader.read("audit-logs", url.pathname.slice(12), false)
  } })
  const filter = { tenantId: tenant, startDate: new Date("2026-03-01"), endDate: new Date("2026-03-01T23:59:59Z") }
  const xml = await (await reader.list("audit-logs", new URLSearchParams())).text()
  expect(xml).not.toContain("broken")
  await expect(storage.queryAllLogs(filter)).rejects.toThrow("unavailable")
  storage.reportReadGaps = true
  expect((await storage.queryAllLogs(filter, new Set())).map(entry => entry.id)).toEqual(["one"])
  expect(storage.auditRead.unreadable).toBe(1)
})

it("reports an unreadable encrypted audit header once across dates while ordinary access stays closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "audit-"))
  try {
    const keys = [randomBytes(32)], logs = "audit-logs"
    const store = new LocalBlobStore(root, keys)
    await store.createContainer(account, logs)
    const dir = join(root, account, logs)
    const event = { id: "one", timestamp: "2026-03-01T10:00:00Z", user: { tenantId: tenant }, resource: { type: "backup" },
      action: "Complete backup", eventType: "BACKUP_COMPLETED", result: "SUCCESS", severity: "INFO" }
    const save = (id: string) => store.put(account, logs, "2026/03/01/audit-log-20260301-event-" + id + ".json",
      Buffer.from(JSON.stringify({ entries: [{ ...event, id }] })), "application/json")
    await save("broken")
    const target = readdirSync(dir).find(file => file.endsWith(".tvb"))!
    await save("one")
    truncateSync(join(dir, target), 3)
    await expect(store.list(account, logs)).rejects.toThrow()
    const partial = LocalBlobStore.sharedAuditReader(root, keys)
    const broker = historyBroker(tenant, account, async (input, init) => handleLocalBlobRequest(partial, new Request(input, init)), async () => "")
    const reader = new HistoryReader(query => broker(query, rights("auditor"), actor))
    const storage = new AuditStorageService({ storageAccountName: account, accessToken: "x", fetch: async input => {
      const url = new URL(String(input))
      return url.search ? reader.list(logs, url.searchParams) : reader.read(logs, url.pathname.slice(12), false)
    } })
    storage.reportReadGaps = true
    const entries = await storage.queryAllLogs({ tenantId: tenant, startDate: new Date("2026-03-01"), endDate: new Date("2026-03-03") }, new Set())
    expect(entries.map(entry => entry.id)).toEqual(["one"])
    expect(storage.auditRead.unreadable).toBe(1)
  } finally { rmSync(root, { force: true, recursive: true }) }
})

it("admits a marker-only run without exposing files, and never lets a marker override foreign ownership", async () => {
  const marker = "/" + BACKUP_OWNER_FILE
  const files = new Map([[bad + marker, JSON.stringify({ TenantId: tenant, RunId: "run", secret: "hidden" })],
    [bad + item, body], [good + meta, manifest(good)]])
  const broker = historyBroker(tenant, "example", async input => {
    const url = new URL(String(input))
    if (url.search) return new Response("<EnumerationResults>" + [...files.keys()].map(name =>
      "<Blob><Name>" + name + "</Name></Blob>").join("") + "</EnumerationResults>")
    const text = files.get(url.pathname.slice(container.length + 2))
    return text ? new Response(text) : new Response(null, { status: 404 })
  }, async () => "")
  const reader = new HistoryReader(query => broker(query, rights("viewer"), actor))
  const list = async () => (await reader.list(container, new URLSearchParams())).text()
  expect(await list()).toContain(bad + marker)
  expect(await list()).not.toContain(bad + item)
  expect(await (await reader.read(container, bad + marker, false)).json()).toEqual({ TenantId: tenant, BackupFolder: bad, RunId: "run" })
  expect((await reader.read(container, bad + meta, false)).status).toBe(404)
  files.set(bad + meta, manifest(bad).replace(tenant, randomUUID()))
  expect(await list()).not.toContain(bad)
  expect((await reader.read(container, bad + marker, false)).status).toBe(404)
  files.set(bad + meta, manifest(bad).replace(sha256, ""))
  expect((await reader.read(container, bad + meta, false)).status).toBe(409)
  files.set(bad + meta, manifest(bad))
  files.delete(bad + item)
  expect((await reader.read(container, bad + meta, false)).status).toBe(200)
  await expect(reader.read(container, bad + item, false)).rejects.toThrow("could not verify")
})

it.each([409, 412, 404])("rejects unavailable inventory shards (%i) while returning other manifests", async status => {
  const large = "intune-backups-large"
  const first = bad.replace("backup-", "backup-large-"), second = good.replace("backup-", "backup-large-")
  const broker = historyBroker(tenant, "example", async url => {
    if (String(url).includes("_index/")) return new Response(null, { status, headers: { "x-ms-error-code": "BlobQuarantined" } })
    if (String(url).includes(second)) return Response.json({ TenantId: tenant, BackupFolder: second, Items: {} })
    return Response.json({ TenantId: tenant, BackupFolder: first, Items: {},
      LargeItems: { Groups: { version: 1, count: 1, shards: 1, complete: true } },
      LargeIndexHashes: { "_index/Groups/000000.json": sha256 } })
  }, async () => "")
  const access = effectiveRights([{ sid: actor, role: "viewer", workloads: ["entra"] }], [actor])
  expect(await broker({ operation: "batch", container: large, names: [first + meta, second + meta] }, access, actor))
    .toMatchObject({ files: [{ data: expect.any(String) }, { data: expect.any(String) }] })
  const name = "payload/" + first + "/_index/Groups/000000.json"
  expect(await broker({ operation: "batch", container: large, names: [name, second + meta] }, access, actor))
    .toMatchObject({ files: [{ unverified: true }, { data: expect.any(String) }] })
})

it.each(["token", "network"])("does not convert %s failures to file damage", async failure => {
  const broker = historyBroker(tenant, "example", async () => { throw new Error("offline") }, async () => {
    if (failure === "token") throw new Error("token")
    return ""
  })
  await expect(broker({ operation: "batch", container, names: [good + meta] }, rights("viewer"), actor))
    .rejects.toMatchObject({ code: "unavailable" })
})

it.each(["BlobArchived", "ContainerBeingDeleted", "LeaseAlreadyPresent", "unknown"])("keeps a 409 %s retryable", async code => {
  const broker = historyBroker(tenant, "example", async () =>
    new Response(null, { status: 409, headers: { "x-ms-error-code": code } }), async () => "")
  const queries: Parameters<typeof broker>[0][] = [
    { operation: "batch", names: [good + meta], container },
    { operation: "list", prefix: good + "/", container },
  ]
  for (const query of queries) {
    await expect(broker(query, rights("viewer"), actor)).rejects.toMatchObject({ code: "unavailable" })
  }
})

it("discards earlier pages and starts again when the service loses its cursor", async () => {
  const { listBlobPages } = await import("../src/portal/lib/storage/list")
  const fresh = historyBroker(tenant, "example", async url => String(url).includes("?")
    ? new Response(`<EnumerationResults><BlobPrefix><Name>${good}/</Name></BlobPrefix></EnumerationResults>`)
    : new Response(manifest(good)), async () => "")
  let calls = 0
  const reader = new HistoryReader(async query => {
    if (++calls === 1) return { entries: [{ name: bad + "/", prefix: true }], marker: "lost" }
    return fresh(query, rights("viewer"), actor)
  })
  const xml = await listBlobPages("https://example.test/?delimiter=/", "", undefined, async input => {
    const params = new URL(String(input)).searchParams
    return reader.list(container, params, params.get("marker")?.slice(8) || undefined)
  })
  expect(calls).toBe(3)
  expect(xml).toContain(good)
  expect(xml).not.toContain(bad)
})

it("reuses a checked inventory across service pages and invalidates it on publication", async () => {
  const root = mkdtempSync(join(tmpdir(), "history-"))
  try {
    const store = new LocalBlobStore(root, [randomBytes(32)])
    await store.createContainer(account, container)
    const save = (index: number) => store.put(account, container, good + "/DeviceConfigurations/" + index + ".json", Buffer.from(body), "application/json")
    for (let i = 100; i < 170; i++) await save(i)
    const checks = vi.spyOn(store as unknown as { checkedEntries: () => Promise<unknown> }, "checkedEntries")
    const page = (marker = "") => store.historyPage(account, container, "", "", marker)
    const first = await page()
    const second = await page(first.next)
    expect(second.rows).toHaveLength(32)
    expect(checks).toHaveBeenCalledTimes(1)
    await save(170)
    const final = await page(second.next)
    expect(final.rows.at(-1)?.name).toContain("/170.json")
    expect(checks).toHaveBeenCalledTimes(2)
  } finally { rmSync(root, { force: true, recursive: true }) }
})
