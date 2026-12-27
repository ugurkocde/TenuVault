import { mkdtemp, readdir, utimes, rm, symlink, writeFile, readFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, expect, it, vi } from "vitest"
import { copyVerifiedBackups, copyLabBackups, guardLabBackupWrites, isStableBackupFolder, LAB_FOLDER_ERROR } from "../src/main/backup/lab-folder"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { BACKUP_CONTAINER, localStorageAccountName } from "../src/shared/constants"
import { backupBlobName, LARGE_BACKUP_CONTAINER } from "../src/shared/backup-storage"

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
const account = localStorageAccountName("11111111-1111-1111-1111-111111111111")
const keys = [Buffer.alloc(32, 5)]
const ordinary = "backup-2026-11-01-020000"
const large = "backup-large-2026-11-01-020000"
const content = Buffer.from('{"Status":"Success","Items":{}}')

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "tv-lab-folder-"))
  roots.push(root)
  const stable = join(root, "TenuVault Backups")
  const lab = join(root, "TenuVault Lab Backups")
  const alias = join(root, "saved-override")
  const store = new LocalBlobStore(stable, keys)
  await store.createContainer(account, BACKUP_CONTAINER)
  await store.put(account, BACKUP_CONTAINER, `${ordinary}/metadata.json`, content, "application/json")
  await symlink(stable, alias, "junction")
  return { root, stable, lab, alias, store, guard: guardLabBackupWrites(stable) }
}

it("allows old Lab backups to be read through an alias and blocks mutations through the saved override", async () => {
  const { alias, stable, lab, guard, store } = await setup()
  const browse = new LocalBlobStore(alias, keys, undefined, guard)
  const name = `${ordinary}/metadata.json`
  expect((await browse.get(account, BACKUP_CONTAINER, name)).data).toEqual(content)
  await expect(browse.createContainer(account, LARGE_BACKUP_CONTAINER)).rejects.toThrow(LAB_FOLDER_ERROR)
  await expect(browse.put(account, BACKUP_CONTAINER, name, Buffer.from("{}"), "application/json")).rejects.toThrow(LAB_FOLDER_ERROR)
  await expect(browse.delete(account, BACKUP_CONTAINER, name)).rejects.toThrow(LAB_FOLDER_ERROR)
  expect((await store.get(account, BACKUP_CONTAINER, name)).data).toEqual(content)
  expect(isStableBackupFolder(join(alias, "..", "TENuVAULT BACKUPS"), stable)).toBe(true)
  expect(isStableBackupFolder(join(alias, "new"), stable)).toBe(true)
  expect(() => guard(lab)).not.toThrow()
})

it("checks existing child aliases and rechecks redirected folders before a write", async () => {
  const { root, alias, stable, lab, guard } = await setup()
  await mkdir(lab)
  await symlink(join(stable, account), join(lab, account), "junction")
  const guarded = new LocalBlobStore(lab, keys, undefined, guard)
  await expect(guarded.createContainer(account, BACKUP_CONTAINER)).rejects.toThrow(LAB_FOLDER_ERROR)
  const deferred = join(root, "deferred")
  const store = new LocalBlobStore(deferred, keys, undefined, guard)
  await symlink(alias, deferred, "junction")
  await expect(store.createContainer(account, BACKUP_CONTAINER)).rejects.toThrow(LAB_FOLDER_ERROR)
})

it("copies and verifies readable Lab backups from both containers and keeps every original", async () => {
  const { stable, lab, alias, guard, store } = await setup()
  await store.createContainer(account, LARGE_BACKUP_CONTAINER)
  const payload = backupBlobName(`${large}/Users/one.json`)
  await store.put(account, LARGE_BACKUP_CONTAINER, payload, Buffer.from('{"id":"one"}'), "application/json")
  await store.put(account, LARGE_BACKUP_CONTAINER, `${large}/metadata.json`, content, "application/json")
  const foreign = "backup-2026-11-02-020000/metadata.json"
  await new LocalBlobStore(stable, [Buffer.alloc(32, 6)]).put(account, BACKUP_CONTAINER, foreign, content, "application/json")

  const files = async (root: string) => {
    const paths = await readdir(root, { recursive: true, withFileTypes: true })
    return Promise.all(paths.filter(file => file.isFile()).map(file => readFile(join(file.parentPath, file.name))))
  }
  const original = await files(stable)
  expect(await copyLabBackups(alias, lab, keys, guard)).toMatchObject({ copied: 2, skipped: expect.any(Number) })
  expect(await files(stable)).toEqual(original)
  const copy = new LocalBlobStore(lab, keys)
  expect((await copy.get(account, BACKUP_CONTAINER, `${ordinary}/metadata.json`)).data).toEqual(content)
  expect((await copy.get(account, LARGE_BACKUP_CONTAINER, payload)).data.toString()).toBe('{"id":"one"}')
  expect(await copy.list(account, BACKUP_CONTAINER)).toHaveLength(1)

  await copy.put(account, LARGE_BACKUP_CONTAINER, payload, Buffer.from('{"id":"conflict"}'), "application/json")
  expect((await copyLabBackups(alias, lab, keys, guard)).copied).toBe(1)
  expect((await copy.get(account, LARGE_BACKUP_CONTAINER, payload)).data.toString()).toBe('{"id":"conflict"}')
  expect(await files(stable)).toEqual(original)
})

it("does not copy a manifest when a source policy cannot be authenticated", async () => {
  const { stable, lab, guard, store } = await setup()
  const dir = join(stable, account, BACKUP_CONTAINER)
  const before = await readdir(dir)
  await store.put(account, BACKUP_CONTAINER, `${ordinary}/DeviceConfigurations/a.json`, Buffer.from('{"id":"a"}'), "application/json")
  const path = join(dir, (await readdir(dir)).find(name => !before.includes(name))!)
  const raw = await readFile(path)
  raw[raw.length - 1]! ^= 1
  await writeFile(path, raw)
  expect(await copyLabBackups(stable, lab, keys, guard)).toEqual({ copied: 0, skipped: 1 })
  expect(await new LocalBlobStore(lab, keys).list(account, BACKUP_CONTAINER)).toEqual([])
  expect(await readFile(path)).toEqual(raw)
})

it("limits shared history to the selected account and keeps the encrypted source read-only", async () => {
  const { root, stable, store } = await setup()
  const other = localStorageAccountName("22222222-2222-2222-2222-222222222222")
  const target = join(root, "profile")
  const name = ordinary + "/metadata.json"
  await store.createContainer(other, BACKUP_CONTAINER)
  await store.put(other, BACKUP_CONTAINER, name, content, "application/json")
  const original = await store.get(account, BACKUP_CONTAINER, name)
  expect(await copyVerifiedBackups(stable, target, keys, guardLabBackupWrites(stable), account)).toEqual({ copied: 1, skipped: 0 })
  const copy = new LocalBlobStore(target, keys)
  expect((await copy.get(account, BACKUP_CONTAINER, name)).data).toEqual(content)
  expect(await copy.containerExists(other, BACKUP_CONTAINER)).toBe(false)
  expect((await store.get(account, BACKUP_CONTAINER, name)).blob.etag).toBe(original.blob.etag)
})

it("copies service audit pages and roots once per operator without replacing conflicts or leaking tenants", async () => {
  const { stable, lab, guard, store } = await setup()
  const tenantId = account.slice(8)
  const container = "audit-logs"
  await store.createContainer(account, container)
  const put = (name: string, value: unknown) => store.put(account, container, name, Buffer.from(JSON.stringify(value)), "application/json")
  await put("job-details/2026-01-01/id/0.json", { tenantId, items: [] })
  await put("audit-event-id.json", { entries: [{ user: { tenantId }, id: "id", timestamp: "2026-01-01", job: { detailPages: 1 } }] })
  for (const target of [lab, lab + "2"]) {
    const operator = new LocalBlobStore(target, keys)
    for (let i = 0; i < 2; i++) await copyVerifiedBackups(stable, target, keys, guard, account)
    expect(await operator.list(account, container)).toHaveLength(2)
  }
  await put("foreign.json", { entries: [{ user: { tenantId: "foreign" } }] })
  expect((await copyVerifiedBackups(stable, lab, keys, guard, account)).auditSkipped).toBeGreaterThan(0)
  expect(await new LocalBlobStore(lab, keys).list(account, container)).toHaveLength(2)
})

it("cleans service copies by event date and does not reimport retired roots or pages", async () => {
  const { handleLocalBlobRequest } = await import("../src/main/storage/blob-emulator")
  const { AuditStorageService } = await import("../src/portal/lib/audit/storage")
  const { stable, lab, guard, store } = await setup()
  const tenantId = account.slice(8)
  const root = "2020/01/01/audit-log-20200101-event-test.json"
  const container = "audit-logs"
  await store.createContainer(account, container)
  await store.put(account, container, root, Buffer.from(JSON.stringify({ entries: [{ id: "test", timestamp: "2020-01-01T01:00:00Z",
    user: { tenantId }, details: { source: "windows-service" }, job: { detailPages: 1 } }] })), "application/json")
  await store.put(account, container, "job-details/2020-01-01/test/0.json", Buffer.from(JSON.stringify({ tenantId, items: [] })), "application/json")
  await copyVerifiedBackups(stable, lab, keys, guard, account)
  const operator = new LocalBlobStore(lab, keys)
  const service = new AuditStorageService({ storageAccountName: account, accessToken: "",
    fetch: (url, init) => handleLocalBlobRequest(operator, new Request(url, init)) })
  expect((await service.cleanupOldLogs(tenantId)).deleted).toBe(0)
  vi.useFakeTimers({ toFake: ["Date"] })
  try {
    vi.setSystemTime(Date.now() + 120 * 86400000)
    expect((await service.cleanupOldLogs(tenantId)).deleted).toBe(2)
  } finally { vi.useRealTimers() }
  await copyVerifiedBackups(stable, lab, keys, guard, account)
  expect((await operator.list(account, container)).filter(blob => blob.name.endsWith(".json"))).toHaveLength(0)
  expect(await store.list(account, container)).toHaveLength(2)
})

it("skips a damaged recent file and uses the source file age for future service timestamps", async () => {
  const { AuditStorageService } = await import("../src/portal/lib/audit/storage")
  const tenantId = account.slice(8)
  const now = new Date().toUTCString()
  const old = "2020-01-01T00:00:00Z"
  const service = new AuditStorageService({ storageAccountName: account, accessToken: "",
    fetch: async url => {
      if (String(url).includes("comp=list")) return new Response("<Blobs>" + ["broken", "recent", "future", "old"].map(id =>
        "<Blob><Name>" + id + ".json</Name><Last-Modified>" + now + "</Last-Modified></Blob>").join("") + "</Blobs>")
      if (String(url).includes("broken")) return new Response(null, { status: 500 })
      const timestamp = String(url).includes("future") ? "2099-01-01T00:00:00Z" : String(url).includes("recent") ? now : old
      return Response.json({ entries: [{ timestamp, user: { tenantId }, details: { source: "windows-service" } }] },
        { headers: { "x-ms-meta-service_modified": old } })
    } })
  const progress = { count: 0, files: 0, cutoff: "" }
  await service.cleanupOldLogs(tenantId, 90, progress, true)
  expect(progress).toMatchObject({ count: 2, unreadable: 1 })
})

it.each([
  { old: false, preview: true }, { old: false, preview: false },
  { old: true, preview: true }, { old: true, preview: false },
])("keeps a damaged encrypted audit file alongside a healthy old file (old $old, preview $preview)", async ({ old, preview }) => {
  const { handleLocalBlobRequest } = await import("../src/main/storage/blob-emulator")
  const { AuditStorageService } = await import("../src/portal/lib/audit/storage")
  const { stable, store } = await setup()
  const tenantId = account.slice(8)
  const container = "audit-logs"
  const dir = join(stable, account, container)
  const files = async () => (await readdir(dir)).filter(name => name.endsWith(".tvb"))
  const date = new Date("2020-01-01")
  const body = Buffer.from(JSON.stringify({ entries: [{ user: { tenantId } }] }))
  await store.createContainer(account, container)
  await store.put(account, container, "broken.json", body, "application/json")
  const broken = join(dir, (await files())[0]!)
  const damaged = await readFile(broken)
  damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1
  await writeFile(broken, damaged)
  if (old) await utimes(broken, date, date)
  await store.put(account, container, "valid.json", body, "application/json")
  const valid = join(dir, (await files()).find(name => join(dir, name) !== broken)!)
  await utimes(valid, date, date)

  const reader = new LocalBlobStore(stable, keys)
  const service = new AuditStorageService({ storageAccountName: account, accessToken: "",
    fetch: (url, init) => handleLocalBlobRequest(reader, new Request(url, init)) })
  const progress = { count: 0, files: 0, cutoff: "" }
  expect(await service.cleanupOldLogs(tenantId, 90, progress, preview)).toEqual({ kept: 1, deleted: preview ? 0 : 1 })
  expect(progress).toMatchObject({ unreadable: 1, count: 1 })
  expect(await readFile(broken)).toEqual(damaged)
  if (preview) expect(await readFile(valid)).toBeTruthy()
  else await expect(readFile(valid)).rejects.toMatchObject({ code: "ENOENT" })
})

it.each(["damaged", "service copy", "invalid JSON"])("keeps the entire audit event when the second page is unreadable (%s)", async kind => {
  const { handleLocalBlobRequest } = await import("../src/main/storage/blob-emulator")
  const { AuditStorageService } = await import("../src/portal/lib/audit/storage")
  const { stable, store } = await setup()
  const tenantId = account.slice(8)
  const container = "audit-logs"
  const dir = join(stable, account, container)
  const root = "2020/01/01/audit-log-20200101-event-a.json"
  const healthy = "2020/01/01/audit-log-20200101-event-b.json"
  const pages = [0, 1, 2].map(i => `job-details/2020-01-01/a/${i}.json`)
  const put = (name: string, body: string) => store.put(account, container, name, Buffer.from(body), "application/json")
  const page = JSON.stringify({ tenantId, items: [] })
  await store.createContainer(account, container)
  await put(pages[1]!, kind === "invalid JSON" ? "{" : page)
  const second = join(dir, (await readdir(dir)).find(name => name.endsWith(".tvb"))!)
  const entry = { user: { tenantId }, timestamp: "2020-01-01T01:00:00Z" }
  await put(root, JSON.stringify({ entries: [{ ...entry, id: "a", job: { detailPages: 3 },
    details: kind === "service copy" ? { source: "windows-service" } : undefined }] }))
  await put(pages[0]!, page)
  await put(pages[2]!, page)
  await put(healthy, JSON.stringify({ entries: [{ ...entry, id: "b" }] }))
  if (kind !== "invalid JSON") {
    const bytes = await readFile(second)
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1
    await writeFile(second, bytes)
  }
  const date = new Date("2020-01-01")
  for (const name of await readdir(dir)) if (name.endsWith(".tvb")) await utimes(join(dir, name), date, date)
  const reader = new LocalBlobStore(stable, keys)
  const names = async () => (await reader.list(account, container)).map(blob => blob.name)
  const service = new AuditStorageService({ storageAccountName: account, accessToken: "",
    fetch: (url, init) => handleLocalBlobRequest(reader, new Request(url, init)) })
  for (const [preview, count, deleted] of [[true, 1, 0], [false, 1, 1], [false, 0, 0]] as const) {
    const progress = { count: 0, files: 0, cutoff: "" }
    expect.soft(await service.cleanupOldLogs(tenantId, 90, progress, preview)).toEqual({ kept: 1, deleted })
    expect.soft(progress).toMatchObject({ unreadable: 1, count, files: deleted })
    expect.soft(await names()).toEqual(preview ? [root, healthy, ...pages] : [root, ...pages])
  }
})
