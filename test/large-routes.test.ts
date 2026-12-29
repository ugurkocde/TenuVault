import { POST as history } from "../src/portal/app/api/list-backups/route"
import { afterEach, expect, it, vi } from "vitest"
import { NextRequest } from "../src/main/api/next-server-shim"
import { ApiHost, DOWNLOAD_CANCELLED_HEADER } from "../src/main/api/host"
import { browseLargeFolder, compareLargePage } from "../src/main/backup/large-page"
import { saveArchiveResponse } from "../src/main/backup/large-archive"
import { POST as contents } from "../src/portal/app/api/list-backup-contents/route"
import { POST as compare } from "../src/portal/app/api/large-backup-page/route"
import { POST as download } from "../src/portal/app/api/download-backup/route"
import { POST as preview } from "../src/portal/app/api/restore-preview/route"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
const tenant = "11111111-1111-1111-1111-111111111111", backup = "backup-large-2026-11-16-000000", before = "backup-large-2026-11-15-000000"
const snapshot = { id: "one" }, entry = { id: "one", file: "one.json", hash: snapshotHash(snapshot) }
const metadata = { TenantId: tenant, BackupFolder: backup, Status: "Success", Failures: 0, Coverage: "Complete", Items: {}, LargeItems: { DeviceConfigurations: { version: 1, count: 1, shards: 1, complete: true } }, Scope: { Included: ["DeviceConfigurations"] }, ItemCounts: { DeviceConfigurations: 1, TotalPolicies: 1 } }
const body = { tenantId: tenant, appId: "client", clientSecret: "placeholder", subscriptionId: "local", resourceGroupName: "local", storageAccountName: "contoso", backupId: backup, largeInventory: true }
const request = (extra = {}) => new NextRequest("http://tenuvault.internal/api/test", { method: "POST", body: JSON.stringify({ ...body, ...extra }) })
afterEach(() => vi.unstubAllGlobals())
function install(foreign = false, newer: Record<string, unknown> = {}) {
  const read: string[] = []
  vi.stubGlobal("fetch", vi.fn(async input => {
    const url = new URL(String(input)); read.push(url.pathname + url.search)
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "storage" })
    if (url.pathname.endsWith("metadata.json")) return Response.json({ ...metadata, ...(url.pathname.includes(before) ? {} : newer), BackupFolder: url.pathname.includes(before) ? before : backup, TenantId: foreign ? "22222222-2222-2222-2222-222222222222" : tenant })
    if (url.pathname.endsWith("000000.json")) return Response.json([entry])
    if (url.pathname.endsWith("one.json")) return Response.json(snapshot)
    return new Response(null, { status: 404 })
  }))
  return read
}
it("serves one contents page without requesting a blob listing or snapshots", async () => {
  const reads = install()
  const response = await contents(request())
  expect(response.status).toBe(200)
  expect((await response.json()).content.groups[0].policies).toHaveLength(1)
  expect(reads.some(path => path.includes("comp=list") || path.endsWith("one.json"))).toBe(false)
  expect(reads.filter(path => !path.includes("/oauth2/"))).toEqual([
    `/intune-backups-large/${backup}/metadata.json`,
    `/intune-backups-large/payload/${backup}/_index/DeviceConfigurations/000000.json`,
  ])
})
it("lists one large folder with names, reading only its own shard", async () => {
  const reads = install()
  const response = await contents(request({ largeFolder: "DeviceConfigurations" }))
  expect(await response.json()).toEqual({ folder: "DeviceConfigurations", count: 1, items: [{ id: "one" }], next: null })
  expect(reads.filter(path => path.includes("_index"))).toHaveLength(1)
  expect((await (await contents(request({ largeFolder: "DeviceConfigurations", largeSearch: "two" }))).json()).items).toEqual([])
})
it.each([[{ largeFolder: 1 }, 400], [{ largeFolder: "DeviceConfigurations", largeSearch: "x".repeat(201) }, 400], [{ largeFolder: "Groups" }, 409], [{ largeFolder: "constructor" }, 409]])("refuses to list %j", async (extra, status) => {
  const reads = install()
  expect((await contents(request(extra))).status).toBe(status)
  expect(reads.some(path => path.includes("_index"))).toBe(false)
})
it("refuses to list an inventory that was not saved completely", async () => {
  install(false, { LargeItems: { DeviceConfigurations: { version: 1, count: 1, shards: 1, complete: false } } })
  expect((await contents(request({ largeFolder: "DeviceConfigurations" }))).status).toBe(409)
})
it("searches names and IDs across shards in bounded steps", async () => {
  const total = 60_000, id = (at: number) => `id-${String(at).padStart(6, "0")}`, hash = "a".repeat(22)
  const large = { LargeItems: { Groups: { version: 1, count: total, shards: 60, complete: true } } }
  const read = vi.fn(async (name: string) => {
    const shard = Number(name.slice(-11, -5))
    return Array.from({ length: 1000 }, (_, at) => ({ id: id(shard * 1000 + at), file: `${id(shard * 1000 + at)}.json`, hash, displayName: shard === 59 && at === 7 ? "Sales Berlin" : "Other" }))
  })
  const first = await browseLargeFolder(large, "Groups", 0, "berlin SALES", read)
  expect(first).toMatchObject({ items: [], next: 48 })
  expect(read).toHaveBeenCalledTimes(48)
  expect(await browseLargeFolder(large, "Groups", first.next!, "berlin SALES", read)).toMatchObject({ items: [{ id: id(59_007), name: "Sales Berlin" }], next: null })
  // A common word stops at the first shard that fills the answer, and the next request continues after it.
  expect(await browseLargeFolder(large, "Groups", 0, "other", read)).toMatchObject({ items: { length: 1000 }, next: 1 })
  expect((await browseLargeFolder(large, "Groups", 3, "", read)).items[0]).toEqual({ id: id(3000), name: "Other" })
  await expect(browseLargeFolder(large, "Groups", 60, "", read)).rejects.toThrow("Invalid inventory page")
})
it("names compared objects, using the older name of a removed one", async () => {
  const hash = "a".repeat(22), one = { version: 1, count: 1, shards: 1, complete: true }
  const side = (name: string) => async () => Buffer.from(JSON.stringify([{ id: name.toLowerCase(), file: `${name.toLowerCase()}.json`, hash, displayName: name }]))
  const page = await compareLargePage("Groups", { LargeItems: { Groups: one } }, { LargeItems: { Groups: one } }, [0, 0], side("Alpha"), side("Beta"))
  expect(page.changes).toEqual([{ id: "alpha", name: "Alpha", change: "removed" }, { id: "beta", name: "Beta", change: "added" }])
})
it("keeps listed directory names when previewing large inventory without reading snapshots", async () => {
  const reads = install()
  const paths = [`${backup}/Groups/one.json`, `${backup}/EntraDevices/one.json`]
  const response = await preview(request({ paths }))
  expect(response.status).toBe(200)
  const { items } = await response.json()
  expect(items).toMatchObject(paths.map(path => ({ path, blocker: expect.any(String) })))
  expect(items[0].blocker).toBe("Groups are restored one at a time in a review step.")
  for (const item of items) expect(item).not.toHaveProperty("name")
  expect(reads.some(path => path.endsWith("one.json"))).toBe(false)
})
it("compares a bounded inventory page after verifying ownership of both backups", async () => {
  const reads = install()
  const response = await compare(request({ baseline: before, folder: "DeviceConfigurations" }))
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ unchanged: 1, changes: [], next: null })
  expect(reads.filter(path => path.endsWith("metadata.json"))).toHaveLength(2)
  expect(reads.some(path => path.endsWith("one.json"))).toBe(false)
})
it("refuses an inventory with a skipped outcome even when its index looks complete", async () => {
  const reads = install(false, { Outcomes: [{ Folder: "DeviceConfigurations", Outcome: "skipped" }] })
  const response = await compare(request({ baseline: before, folder: "DeviceConfigurations" }))
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: "Both backups must completely cover this inventory" })
  expect(reads.some(path => path.includes("_index"))).toBe(false)
})
it("refuses a foreign inventory without reading its shards", async () => {
  const reads = install(true)
  expect((await compare(request({ baseline: before, folder: "DeviceConfigurations" }))).status).toBe(403)
  expect(reads.some(path => path.includes("_index"))).toBe(false)
})
it("streams large downloads through the host save destination rather than buffering for IPC", async () => {
  const reads = install()
  let bytes = 0
  const host = new ApiHost({ routes: { "/api/download-backup": { POST: download } }, saveDownload: async response => {
    expect(response.headers.get("content-type")).toBe("application/x-tar")
    for await (const chunk of response.body!) bytes += chunk.length
    return Response.json({ saved: true })
  } })
  const result = await host.handleIpc({ path: "/api/download-backup", method: "POST", headers: {}, body: new TextEncoder().encode(JSON.stringify(body)) })
  expect(JSON.parse(new TextDecoder().decode(result.body))).toEqual({ saved: true })
  expect(bytes).toBeGreaterThan(2048)
  expect(reads.some(path => path.includes("comp=list"))).toBe(false)
})
it.each([
  ["saved", async (response: Response) => { for await (const _chunk of response.body!) { /* drain */ } return Response.json({ saved: true }) }, 200, false],
  ["cancelled", async (response: Response) => { await response.body?.cancel(); return Response.json({ saved: false }, { headers: { [DOWNLOAD_CANCELLED_HEADER]: "1" } }) }, 200, true],
  ["failed", async () => { throw new Error("A snapshot could not be read") }, 500, false],
] as const)("audits a large download only from what its save did: %s", async (_case, saveDownload, status, cancelled) => {
  install()
  const handled: Response[] = []
  const host = new ApiHost({ routes: { "/api/download-backup": { POST: download } }, saveDownload, onHandled: (_request, _body, response) => { handled.push(response) } })
  const result = await host.handleIpc({ path: "/api/download-backup", method: "POST", headers: {}, body: new TextEncoder().encode(JSON.stringify(body)) })
  expect(result.status).toBe(status)
  // The audit sees the outcome of the save, never the archive response that preceded it.
  expect(handled).toHaveLength(1)
  expect(handled[0]!.status).toBe(status)
  expect(handled[0]!.headers.get("content-type")).not.toBe("application/x-tar")
  expect(Boolean(handled[0]!.headers.get(DOWNLOAD_CANCELLED_HEADER))).toBe(cancelled)
})
it("answers a cancelled save as cancelled even when the archive already failed while the dialog was open", async () => {
  const failed = new Response(new ReadableStream({ pull() { throw new Error("Backup fingerprint mismatch") }, cancel() { return Promise.reject(new Error("Backup fingerprint mismatch")) } }), { headers: { "content-type": "application/x-tar", "content-disposition": 'attachment; filename="backup-1.tar"' } })
  const choose = vi.fn(async () => ({ canceled: true }))
  const result = await saveArchiveResponse(failed, choose)
  expect(choose).toHaveBeenCalledWith("backup-1.tar")
  expect(result.status).toBe(200)
  expect(result.headers.get(DOWNLOAD_CANCELLED_HEADER)).toBe("1")
})
it("validates the paging request before sending anything to Microsoft", async () => {
  const reads = install()
  expect((await compare(new NextRequest("http://tenuvault.internal/api/test", { method: "POST", body: "{}" }))).status).toBe(400)
  expect(reads).toEqual([])
})

it.each([false, true])("describes 150000 unfinished snapshots without enumerating them (summary: %s)", async summary => {
  const running = "backup-large-" + new Date().toISOString().slice(0, 19).replace("T", "-").replace(/:/g, "")
  const listings: string[] = []
  vi.stubGlobal("fetch", vi.fn(async input => {
    const url = new URL(String(input))
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "storage" })
    if (url.searchParams.get("comp") === "list") {
      listings.push(url.pathname + url.searchParams.get("prefix"))
      if (url.pathname === "/intune-backups") return new Response("")
      expect(url.searchParams.get("prefix")).toBe("backup-large-")
      // The virtual payload prefix can hold 150000 objects. It must never be listed.
      return new Response([running, before].map(name => `<Blob><Name>${name}/.tenuvault-owner.json</Name><Properties><Content-Length>150</Content-Length></Properties></Blob>`).join(""))
    }
    if (url.pathname.endsWith(".tenuvault-owner.json")) return Response.json({ TenantId: tenant, RunId: "unfinished", Status: "Success", LargeInventory: { version: 1 } })
    return new Response(null, { status: 404 })
  }))
  const response = await history(request({ summary }))
  expect(response.status).toBe(200)
  expect((await response.json()).backups).toMatchObject([
    { id: running, status: "running", runId: "unfinished", largeInventory: true, configs: 0 },
    { id: before, status: "incomplete", runId: "unfinished", largeInventory: true, configs: 0 },
  ])
  expect(listings).toEqual(["/intune-backups", "/intune-backups-largebackup-large-"])
})
