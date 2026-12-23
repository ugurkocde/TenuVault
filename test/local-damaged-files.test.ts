import { emptyIntuneRead, withServerDate } from "./helpers"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BackupEngine } from "../src/main/backup/engine"
import { exportMixedArchive, importLargeArchive, reviewLargeArchive } from "../src/main/backup/large-archive"
import { localDamageReport } from "../src/main/backup/local-inventory"
import { InventoryDamagedError, storageFailure } from "../src/main/backup/request"
import { handleLocalBlobRequest, localAccountFromUrl } from "../src/main/storage/blob-emulator"
import { IncompleteInventoryError, LocalBlobStore } from "../src/main/storage/local-blob-store"
import { BACKUP_OWNER_FILE, localStorageAccountName } from "../src/shared/constants"
import { backupBlobName, LARGE_BACKUP_CONTAINER, untrustedTimeMarker } from "../src/shared/backup-storage"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { AUDIT_ARCHIVE_FILE } from "../src/shared/intune/audit-archive"
import { indexPath, relationPath } from "../src/shared/large-backup"

const TENANT = "11111111-1111-1111-1111-111111111111"
const CLIENT = "22222222-2222-2222-2222-222222222222"
const account = localStorageAccountName(TENANT)
const CONTAINER = "intune-backups"
const OLD = "backup-2026-08-01-020000"
const NEW = "backup-2026-09-20-020000"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "tv-damaged-")); roots.push(root)
  const key = randomBytes(32)
  const store = new LocalBlobStore(root, [key])
  await store.createContainer(account, CONTAINER)
  return { root, key, store, dir: join(root, account, CONTAINER) }
}

/** A backup with a manifest that lists its two policy files, as the engine writes it. */
async function backup(store: LocalBlobStore, folder: string, manifest = true) {
  for (const id of ["a", "b"]) await store.put(account, CONTAINER, `${folder}/CompliancePolicies/${id}.json`, Buffer.from(`{"id":"${id}"}`), "application/json")
  await store.put(account, CONTAINER, `${folder}/${BACKUP_OWNER_FILE}`, Buffer.from(`{"TenantId":"${TENANT}"}`), "application/json")
  const metadata = manifest
    ? { Status: "Success", TenantId: TENANT, Items: { "CompliancePolicies/a": { file: "a.json" }, "CompliancePolicies/b": { file: "b.json" } } }
    : { Status: "Success" }
  await store.put(account, CONTAINER, `${folder}/metadata.json`, Buffer.from(JSON.stringify(metadata)), "application/json")
}

/** The encrypted file that holds a blob. */
async function fileOf(store: LocalBlobStore, name: string, container = CONTAINER): Promise<string> {
  const entries = await (store as unknown as { entries: (a: string, c: string) => Promise<Map<string, { file: string }>> }).entries(account, container)
  return entries.get(name)!.file
}

/** Flips the last byte of a file (its body's authentication tag) or, with header, a header byte. Returns the original bytes. */
function damage(dir: string, file: string, header = false): Buffer {
  const path = join(dir, file)
  const original = readFileSync(path)
  const bytes = Buffer.from(original)
  const at = header ? 4 + 2 + 12 + 16 : bytes.length - 1
  bytes.writeUInt8(bytes.readUInt8(at) ^ 0xff, at)
  writeFileSync(path, bytes)
  return original
}

const text = async (store: LocalBlobStore, name: string) => (await store.get(account, CONTAINER, name)).data.toString()

describe("damaged local backup files", () => {
  it("reports all affected files in both inventories without exporting private paths or arbitrary text", async () => {
    const files = Array.from({ length: 1525 }, (_, i) => ({
      file: `${i.toString(16).padStart(40, "0")}.tvb`, kind: "key" as const, reason: "private details", backup: null,
    }))
    const damage = vi.fn(async (_account: string, container: string) => ({
      files: container === CONTAINER ? files : [
        { file: "abc.tvb", kind: "os" as const, reason: "/private/path", code: "EACCES", backup: "private backup" },
      ],
      unavailable: new Map(), unattributed: 0,
    }))
    const { csv, count } = await localDamageReport({ damage }, TENANT)
    expect(damage.mock.calls).toEqual([[account, CONTAINER], [account, LARGE_BACKUP_CONTAINER]])
    expect(count).toBe(1526)
    expect(csv.trim().split("\r\n")).toHaveLength(1527)
    expect(csv).toContain(`${CONTAINER},${files.at(-1)!.file},Different recovery key or damaged file,`)
    expect(csv).toContain(`${LARGE_BACKUP_CONTAINER},abc.tvb,File system could not open file,EACCES`)
    expect(csv).not.toContain("private")
  })

  it("identifies files held after interrupted cleanup without leaking the original paths", async () => {
    const files = [".retired-abc/123.tvb", "123.tvb.456.partial"].map(file => ({
      file, kind: "damaged" as const, reason: "held at /private/path", backup: null,
    }))
    const { csv, count } = await localDamageReport({ damage: async (_, container) => ({
      files: container === CONTAINER ? files : [], unavailable: new Map(), unattributed: 0,
    }) }, TENANT)
    expect(count).toBe(2)
    for (const { file } of files) expect(csv).toContain(`${file},Interrupted cleanup - keep all copies`)
    expect(csv).not.toContain("/private/path")
  })

  it("keeps the affected and healthy files intact and reports only safe names from the requested tenant", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    const file = await fileOf(store, `${OLD}/CompliancePolicies/a.json`)
    damage(dir, file, true)
    writeFileSync(join(dir, "=unsafe,filename.tvb"), "damaged")
    const snapshot = () => readdirSync(dir).filter(name => name.endsWith(".tvb")).map(name => [name, readFileSync(join(dir, name))])
    const before = snapshot()
    const { csv, count } = await localDamageReport(store, TENANT)
    expect(count).toBe(2)
    expect(csv).toContain(file)
    expect(csv).toContain("Unrecognized file name")
    expect(csv).not.toContain("unsafe")
    expect(csv).not.toContain("CompliancePolicies")
    expect(snapshot()).toEqual(before)
    expect((await localDamageReport(store, CLIENT)).count).toBe(0)
    await expect(localDamageReport(store, "../other")).rejects.toThrow("Unknown tenant")
  })

  it.each([CONTAINER, LARGE_BACKUP_CONTAINER])("authenticates the payload body before deleting any record in %s", async container => {
    const { store, root, key } = await setup()
    const folder = container === CONTAINER ? OLD : OLD.replace("backup-", "backup-large-")
    const policy = backupBlobName(`${folder}/CompliancePolicies/a.json`)
    const dir = join(root, account, container)
    await store.createContainer(account, container)
    await store.put(account, container, policy, Buffer.from('{"id":"a"}'), "application/json")
    const file = readdirSync(dir).find(name => name.endsWith(".tvb"))!
    await store.put(account, container, `${folder}/metadata.json`, Buffer.from('{"Status":"Success"}'), "application/json")
    damage(dir, file)
    const fresh = new LocalBlobStore(root, [key])
    expect(await fresh.list(account, container)).toHaveLength(2)
    await expect(fresh.delete(account, container, `${folder}/metadata.json`)).rejects.toThrow(IncompleteInventoryError)
    expect(readdirSync(dir).filter(name => name.endsWith(".tvb"))).toHaveLength(2)
  })

  it("keeps the healthy backups usable when a file of another backup is damaged", async () => {
    const { store, dir, root, key } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    damage(dir, await fileOf(store, `${OLD}/CompliancePolicies/a.json`), true)

    const fresh = new LocalBlobStore(root, [key])
    // The healthy backup reads and lists as before.
    expect(await text(fresh, `${NEW}/CompliancePolicies/a.json`)).toBe('{"id":"a"}')
    expect((await fresh.list(account, CONTAINER, `${NEW}/`)).map((blob) => blob.name)).toHaveLength(4)
    // The damaged file is traced to its backup through the manifest: only that backup is unavailable.
    const damagedFile = await fileOf(store, `${OLD}/CompliancePolicies/a.json`)
    await expect(fresh.list(account, CONTAINER, `${OLD}/`)).rejects.toThrow(`Backup ${OLD} is unavailable: 1 file listed in its manifest is missing or damaged. Affected file in the backup folder: ${damagedFile}.`)
    await expect(fresh.get(account, CONTAINER, `${OLD}/CompliancePolicies/b.json`)).rejects.toBeInstanceOf(IncompleteInventoryError)
    const report = await fresh.damage(account, CONTAINER)
    expect(report.files).toMatchObject([{ reason: "it is damaged, or was encrypted with a key this device does not have", backup: OLD }])
    expect([...report.unavailable.keys()]).toEqual([OLD])
    expect(report.unattributed).toBe(0)
    // A listing of every backup still names both folders, so history can show the unavailable one.
    const folders = new Set((await fresh.list(account, CONTAINER)).map((blob) => blob.name.split("/")[0]))
    expect([...folders].sort()).toEqual([OLD, NEW])
  })

  it("traces a damaged manifest and a damaged ownership marker to their backup", async () => {
    for (const name of ["metadata.json", BACKUP_OWNER_FILE]) {
      const { store, dir, root, key } = await setup()
      await backup(store, OLD)
      await backup(store, NEW)
      damage(dir, await fileOf(store, `${OLD}/${name}`), true)
      const fresh = new LocalBlobStore(root, [key])
      expect((await fresh.damage(account, CONTAINER)).files).toMatchObject([{ backup: OLD }])
      await expect(fresh.list(account, CONTAINER, `${OLD}/`)).rejects.toBeInstanceOf(IncompleteInventoryError)
      expect(await text(fresh, `${NEW}/metadata.json`)).toContain('"Status":"Success"')
    }
  })

  it("keeps backups with a complete manifest usable next to a file that cannot be traced", async () => {
    const { store, dir, root, key } = await setup()
    await backup(store, NEW)
    await backup(store, OLD, false)
    // A file made with another installation's key cannot be traced to any backup.
    const foreign = new LocalBlobStore(mkdtempSync(join(tmpdir(), "tv-foreign-")), [randomBytes(32)])
    await foreign.createContainer(account, CONTAINER)
    await foreign.put(account, CONTAINER, "backup-2026-07-01-020000/metadata.json", Buffer.from("{}"), "application/json")
    const [foreignFile] = readdirSync(join((foreign as unknown as { root: string }).root, account, CONTAINER))
    writeFileSync(join(dir, foreignFile!), readFileSync(join((foreign as unknown as { root: string }).root, account, CONTAINER, foreignFile!)))

    const fresh = new LocalBlobStore(root, [key])
    const report = await fresh.damage(account, CONTAINER)
    expect(report).toMatchObject({ unattributed: 1, files: [{ file: foreignFile, reason: "it is damaged, or was encrypted with a key this device does not have", backup: null }] })
    // The manifest proves the new backup complete; the older one without a manifest cannot be checked.
    expect(await text(fresh, `${NEW}/CompliancePolicies/b.json`)).toBe('{"id":"b"}')
    await expect(fresh.list(account, CONTAINER, `${OLD}/`)).rejects.toThrow("has no manifest")
    // A blob that is not listed may be in the unreadable file, so it is not reported as missing.
    await expect(fresh.get(account, CONTAINER, "backup-2026-07-01-020000/metadata.json")).rejects.toThrow("may be in one of them")
  })

  it("deletes nothing while any file is damaged, and again once the damage is resolved", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    const newFiles = await Promise.all(["metadata.json", BACKUP_OWNER_FILE, "CompliancePolicies/a.json", "CompliancePolicies/b.json"].map((name) => fileOf(store, `${NEW}/${name}`)))
    const damaged = newFiles[2]!
    damage(dir, damaged, true)
    // Retention lists the folder before it deletes; the listing finds the file damaged in place.
    await store.list(account, CONTAINER)
    await expect(store.delete(account, CONTAINER, `${OLD}/metadata.json`)).rejects.toThrow("Nothing in the backup folder is deleted until this is resolved")
    expect(readdirSync(dir)).toHaveLength(8)

    // The damaged file cannot be recovered and is removed: its backup now misses a manifest item,
    // so it stays unavailable and nothing is deleted yet.
    rmSync(join(dir, damaged))
    await expect(store.delete(account, CONTAINER, `${OLD}/metadata.json`)).rejects.toThrow("1 backup is unavailable")
    // Once the rest of that backup is removed as well, deleting works again.
    for (const file of newFiles) rmSync(join(dir, file), { force: true })
    await store.delete(account, CONTAINER, `${OLD}/metadata.json`)
    expect(readdirSync(dir)).toHaveLength(3)
  })

  it("lets an archive import that is rolled back remove the files it just wrote", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    damage(dir, await fileOf(store, `${OLD}/CompliancePolicies/a.json`), true)
    await store.put(account, CONTAINER, `${NEW}/CompliancePolicies/a.json`, Buffer.from("{}"), "application/json")
    await store.list(account, CONTAINER)
    await expect(store.delete(account, CONTAINER, `${NEW}/CompliancePolicies/a.json`)).rejects.toBeInstanceOf(IncompleteInventoryError)
    await store.delete(account, CONTAINER, `${NEW}/CompliancePolicies/a.json`, { despiteDamage: true })
    expect((await store.list(account, CONTAINER)).some((blob) => blob.name.startsWith(NEW))).toBe(false)
  })

  it("keeps a backup that is still being written readable next to a file that cannot be traced", async () => {
    const { store, dir } = await setup()
    writeFileSync(join(dir, `${"f".repeat(40)}.tvb`), Buffer.concat([Buffer.from("TVB2"), randomBytes(80)]))
    // No metadata.json yet: the backup can read back what it wrote, for example after a retried upload.
    await store.put(account, CONTAINER, `${NEW}/${BACKUP_OWNER_FILE}`, Buffer.from("{}"), "application/json")
    expect(await text(store, `${NEW}/${BACKUP_OWNER_FILE}`)).toBe("{}")
    expect(await store.damage(account, CONTAINER)).toMatchObject({ unattributed: 1, unavailable: new Map() })
  })

  it("checks damage on container properties of the backup container only", async () => {
    const { store, root, key } = await setup()
    const audit = new LocalBlobStore(root, [randomBytes(32)])
    await audit.createContainer(account, "audit-logs")
    await audit.put(account, "audit-logs", "events.json", Buffer.from("{}"), "application/json")
    // The audit container holds a file this key cannot read; its properties still answer.
    const response = await handleLocalBlobRequest(new LocalBlobStore(root, [key]), new Request(`https://${account}.blob.core.windows.net/audit-logs?restype=container`, { method: "HEAD" }))
    expect(response.status).toBe(200)
    expect(response.headers.get("x-tenuvault-unreadable-files")).toBe("0")
    expect(await store.damage(account, CONTAINER)).toMatchObject({ files: [] })
  })

  it("remembers a damaged body found on read: the backup becomes unavailable and nothing is deleted", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    damage(dir, await fileOf(store, `${NEW}/CompliancePolicies/a.json`))
    await expect(store.get(account, CONTAINER, `${NEW}/CompliancePolicies/a.json`)).rejects.toThrow("could not be read")
    await expect(store.list(account, CONTAINER, `${NEW}/`)).rejects.toThrow(`Backup ${NEW} is unavailable`)
    await expect(store.delete(account, CONTAINER, `${OLD}/metadata.json`)).rejects.toThrow("Nothing in the backup folder is deleted")
  })

  it.each([["body", false], ["header", true]] as const)("keeps the policies usable when the %s of the saved Intune audit events is damaged", async (_part, header) => {
    const { store, dir, root, key } = await setup()
    // One without a manifest too: it must not be blamed for a file nobody can trace.
    await backup(store, OLD, false)
    await backup(store, NEW)
    const audit = `${NEW}/${AUDIT_ARCHIVE_FILE}`
    await store.put(account, CONTAINER, audit, Buffer.from('{"window":{},"value":[]}'), "application/json")
    const file = await fileOf(store, audit)
    const original = damage(dir, file, header)
    const check = async (from: LocalBlobStore) => {
      await expect(from.get(account, CONTAINER, audit)).rejects.toThrow()
      expect(await text(from, `${NEW}/CompliancePolicies/a.json`)).toBe('{"id":"a"}')
      expect(await text(from, `${OLD}/CompliancePolicies/a.json`)).toBe('{"id":"a"}')
      expect((await from.list(account, CONTAINER, `${NEW}/CompliancePolicies/`))).toHaveLength(2)
      expect((await from.damage(account, CONTAINER)).files).toMatchObject([{ file, backup: NEW }])
      // It can be the only copy of those events, so nothing is deleted meanwhile.
      await expect(from.delete(account, CONTAINER, `${OLD}/metadata.json`)).rejects.toThrow("Nothing in the backup folder is deleted")
    }
    await check(store)
    await check(new LocalBlobStore(root, [key]))
    writeFileSync(join(dir, file), original)
    expect(await text(new LocalBlobStore(root, [key]), audit)).toContain("window")
  })

  it("still knows a damaged body after a restart, until the file is restored", async () => {
    const { store, dir, root, key } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    const file = await fileOf(store, `${NEW}/CompliancePolicies/a.json`)
    const original = damage(dir, file)
    await expect(store.get(account, CONTAINER, `${NEW}/CompliancePolicies/a.json`)).rejects.toThrow("could not be read")
    // A new store, as after a restart: the backup is still unavailable and nothing is deleted.
    const restarted = new LocalBlobStore(root, [key])
    await expect(restarted.list(account, CONTAINER, `${NEW}/`)).rejects.toThrow(`Backup ${NEW} is unavailable`)
    expect((await restarted.damage(account, CONTAINER)).files).toMatchObject([{ file, backup: NEW }])
    await expect(restarted.delete(account, CONTAINER, `${OLD}/metadata.json`)).rejects.toThrow("Nothing in the backup folder is deleted")
    // The record holds file names only, and is never listed as a blob.
    expect(readFileSync(join(dir, ".tenuvault-damaged.json"), "utf8")).not.toContain("CompliancePolicies")
    expect((await restarted.list(account, CONTAINER)).every((blob) => blob.name.startsWith("backup-"))).toBe(true)
    // Restored from a copy: the file changed, so the record is dropped and the backup is usable again.
    writeFileSync(join(dir, file), original)
    expect(await text(new LocalBlobStore(root, [key]), `${NEW}/CompliancePolicies/a.json`)).toBe('{"id":"a"}')
    expect(readdirSync(dir)).not.toContain(".tenuvault-damaged.json")
  })

  it("never writes over a damaged file", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    const file = await fileOf(store, `${OLD}/CompliancePolicies/a.json`)
    damage(dir, file, true)
    const damaged = readFileSync(join(dir, file))
    await store.list(account, CONTAINER)
    await expect(store.put(account, CONTAINER, `${OLD}/CompliancePolicies/a.json`, Buffer.from("{}"), "application/json")).rejects.toThrow("is kept for recovery")
    expect(readFileSync(join(dir, file))).toEqual(damaged)
  })

  it("checks every file again before a delete once the last check is a few seconds old", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    await store.list(account, CONTAINER)
    damage(dir, await fileOf(store, `${NEW}/CompliancePolicies/a.json`), true)
    const now = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 10_000)
    try {
      await expect(store.delete(account, CONTAINER, `${OLD}/metadata.json`)).rejects.toThrow("Nothing in the backup folder is deleted")
    } finally {
      clock.mockRestore()
    }
  })

  it("notices a damaged file restored in place and makes its backup available again", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    const file = await fileOf(store, `${OLD}/CompliancePolicies/b.json`)
    const original = damage(dir, file, true)
    await expect(store.list(account, CONTAINER, `${OLD}/`)).rejects.toBeInstanceOf(IncompleteInventoryError)
    writeFileSync(join(dir, file), original)
    expect(await store.list(account, CONTAINER, `${OLD}/`)).toHaveLength(4)
    expect(await store.damage(account, CONTAINER)).toMatchObject({ files: [], unattributed: 0 })
    await store.delete(account, CONTAINER, `${OLD}/metadata.json`)
  })

  it("refuses a damaged body when it is read, with a refusal retrying cannot change", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    damage(dir, await fileOf(store, `${OLD}/CompliancePolicies/a.json`))
    const response = await handleLocalBlobRequest(store, new Request(`https://${account}.blob.core.windows.net/${CONTAINER}/${OLD}/CompliancePolicies/a.json`))
    expect(response.status).toBe(409)
    expect(await response.text()).toContain(`${OLD}/CompliancePolicies/a.json could not be read: it is damaged, or was encrypted with a key this device does not have.`)
    // The rest of that backup is unavailable now; other backups are not affected.
    await expect(store.get(account, CONTAINER, `${OLD}/CompliancePolicies/b.json`)).rejects.toThrow(`Backup ${OLD} is unavailable`)
    expect(await text(store, `${NEW}/CompliancePolicies/b.json`)).toBe('{"id":"b"}')
  })

  it.each([
    { count: 3, omitCount: false, files: "3 files" },
    { count: 1, omitCount: false, files: "1 file" },
    { count: 3, omitCount: true, files: "some files" },
  ])("pauses retention for $files without naming the marker it could not read", async ({ count, omitCount, files }) => {
    const { store, root } = await setup()
    await backup(store, OLD)
    const companion = OLD.replace("backup-", "backup-large-")
    const manifest = JSON.parse(await text(store, `${OLD}/metadata.json`))
    const run = { TenantId: TENANT, RunId: "test-run", Status: "Success", RunStatus: "Success", Coverage: "Complete", Failures: 0 }
    await store.put(account, CONTAINER, `${OLD}/metadata.json`, Buffer.from(JSON.stringify({
      ...manifest, ...run, BackupFolder: OLD, CompanionBackup: companion,
    })), "application/json")
    await store.createContainer(account, LARGE_BACKUP_CONTAINER)
    await store.put(account, LARGE_BACKUP_CONTAINER, `${companion}/metadata.json`, Buffer.from(JSON.stringify({
      ...run, BackupFolder: companion, CompanionBackup: OLD, Items: {},
    })), "application/json")

    const foreign = await setup()
    await foreign.store.createContainer(account, LARGE_BACKUP_CONTAINER)
    const foreignDir = join(foreign.root, account, LARGE_BACKUP_CONTAINER)
    const dir = join(root, account, LARGE_BACKUP_CONTAINER)
    for (let i = 0; i < count; i++) {
      const name = backupBlobName(`${companion}/AuthorizationPolicy/${i}.json`)
      await foreign.store.put(account, LARGE_BACKUP_CONTAINER, name, Buffer.from("{}"), "application/json")
    }
    for (const file of readdirSync(foreignDir).filter(name => name.endsWith(".tvb"))) {
      writeFileSync(join(dir, file), readFileSync(join(foreignDir, file)))
    }
    expect(await store.damage(account, LARGE_BACKUP_CONTAINER)).toMatchObject({ unattributed: count })

    let markerRefusal: string | null = null
    const now = new Date("2026-09-24T12:00:00Z")
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (!localAccountFromUrl(url)) return withServerDate(emptyIntuneRead(url.pathname), now)
      const response = await handleLocalBlobRequest(store, request)
      if (request.method === "GET" && url.pathname.endsWith(`/${untrustedTimeMarker(companion)}`)) {
        markerRefusal = response.headers.get("x-ms-error-code")
        if (omitCount) response.headers.delete("x-tenuvault-unreadable-files")
      }
      return response
    }) as typeof fetch
    const engine = new BackupEngine({ fetch: fetchImpl, getToken: async () => "token", retentionDays: () => 30, now: () => now })
    const job = await engine.waitForJob(engine.get(engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)!)
    expect(markerRefusal, job.log.join("\n")).toBe("InventoryIncomplete")
    expect(job.status).toBe("Completed")
    const warnings = job.log.filter(line => line.includes("Retention cleanup is paused"))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(`Retention cleanup is paused because ${files} in the backup folder cannot be read. New backups can continue. Older backups are kept to protect the last readable copy. Review the affected files in Backup & Restore.`)
    expect(warnings[0]).not.toMatch(/untrusted-time|\.json/)
    const folders = new Set((await store.list(account, CONTAINER)).map(blob => blob.name.split("/")[0]))
    expect([...folders].sort()).toEqual([OLD, "backup-2026-09-24-120000"])
    expect((await store.list(account, LARGE_BACKUP_CONTAINER)).map(blob => blob.name)).toContain(`${companion}/metadata.json`)
  })

  it("keeps the named retention warning for an unavailable backup and still saves the new backup", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    damage(dir, await fileOf(store, `${NEW}/CompliancePolicies/a.json`), true)
    const graph = (url: URL) => emptyIntuneRead(url.pathname)
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      return localAccountFromUrl(url) ? handleLocalBlobRequest(store, request) : withServerDate(graph(url), new Date("2026-09-24T12:00:00Z"))
    }) as typeof fetch
    const engine = new BackupEngine({ fetch: fetchImpl, getToken: async () => "token", retentionDays: () => 30, now: () => new Date("2026-09-24T12:00:00Z") })
    const job = await engine.waitForJob(engine.get(engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account }).id)!)
    expect(job.status).toBe("Completed")
    const log = job.log.join("\n")
    expect(log).toContain(`Retention is paused. Backup ${NEW} is unavailable: 1 file listed in its manifest is missing or damaged.`)
    expect(log).not.toContain("Removed")
    // The expired backup is still there, next to the one just written.
    const folders = new Set((await store.list(account, CONTAINER)).map((blob) => blob.name.split("/")[0]))
    expect([...folders].sort()).toEqual([OLD, NEW, "backup-2026-09-24-120000"])
  })
})

describe("storage damage errors", () => {
  it.each([
    ["3", 3],
    [undefined, undefined],
    ["junk", undefined],
    ["3files", undefined],
    ["0", undefined],
    ["-1", undefined],
    ["1.5", undefined],
    ["1e2", undefined],
    ["9007199254740993", undefined],
  ] as const)("reads an unreadable-file count only from a positive integer header (%s)", async (header, expected) => {
    const headers = new Headers({ "x-ms-error-code": "InventoryIncomplete" })
    if (header !== undefined) headers.set("x-tenuvault-unreadable-files", header)
    const failure = await storageFailure(new Response("<Message>Inventory is incomplete.</Message>", { status: 409, headers }), account)
    expect(failure).toBeInstanceOf(InventoryDamagedError)
    expect(failure).toMatchObject({ inventoryIncomplete: true, unreadableFiles: expected, message: "Inventory is incomplete." })
  })
})

describe("backup history with damaged local files", () => {
  const groupId = "33333333-3333-4333-8333-333333333333"
  const memberId = "44444444-4444-4444-8444-444444444444"
  const group = `Groups/${groupId}.json`
  const members = relationPath("Groups", groupId, "members", 0)

  /** A real split run with two empty policy types and a group with one member. */
  async function saveGroups() {
    const { store, root, key } = await setup()
    const priorKey = randomBytes(32)
    const prior = new LocalBlobStore(root, [priorKey])
    const oldFile = backupBlobName("backup-large-2026-07-01-020000/Groups/earlier.json")
    await prior.createContainer(account, LARGE_BACKUP_CONTAINER)
    await prior.put(account, LARGE_BACKUP_CONTAINER, oldFile, Buffer.from("{}"), "application/json")
    const now = new Date("2026-09-24T12:00:00Z")
    const engine = new BackupEngine({
      fetch: async (input, init) => {
        const request = new Request(input, init)
        const url = new URL(request.url)
        if (localAccountFromUrl(url)) return handleLocalBlobRequest(store, request)
        const result = url.pathname === "/v1.0/groups" ? Response.json({ value: [{ id: groupId, displayName: "Example" }] })
          : url.pathname.endsWith("/members") ? Response.json({ value: [{ id: memberId }] })
          : url.pathname.endsWith("/ownerlessGroupPolicy") ? Response.json({ error: { code: "NotFound" } }, { status: 404 })
          : emptyIntuneRead(url.pathname)
        return withServerDate(result, now)
      },
      getToken: async () => "token", now: () => now, retentionDays: () => 30,
      services: () => ({ services: ["entra"], areas: { entra: ["groups"] } }),
    })
    const scope = { excluded: INTUNE_TYPES.filter(type => !["Groups", "GroupLifecyclePolicies", "OwnerlessGroupPolicy"].includes(type.folder)).map(type => type.folder) }
    const job = await engine.waitForJob(engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: account, scope }))
    expect(job.status, job.log.join("\n")).toBe("Completed")
    const folder = JSON.parse(await text(store, `${job.backupFolder}/metadata.json`)).CompanionBackup as string
    const name = (file: string) => backupBlobName(`${folder}/${file}`)
    const read = async (file: string) => JSON.parse((await store.get(account, LARGE_BACKUP_CONTAINER, name(file))).data.toString())
    return { store, root, key, priorKey, oldFile, job, folder, name, read }
  }

  it("keeps a new, verifiable group inventory readable beside older encrypted files without permitting cleanup", async () => {
    const { store, root, key, priorKey, oldFile, job, folder, name, read } = await saveGroups()
    expect(await read("metadata.json")).toMatchObject({ LargeItems: { Groups: { count: 1, complete: true } } })
    expect(await read(group)).toMatchObject({ id: groupId })
    expect(await read(members)).toEqual([memberId])
    for (const summary of [false, true]) {
      const data = await historyResponse(new LocalBlobStore(root, [key]), summary)
      expect(data.damagedFiles).toBe(1)
      expect(data.backups).toContainEqual(expect.objectContaining({
        id: job.backupFolder, status: "Success", companionId: folder, counts: { Groups: 1 }, totalPolicies: 1, policyCount: 0,
      }))
    }
    await expect(store.delete(account, LARGE_BACKUP_CONTAINER, name(group))).rejects.toThrow(IncompleteInventoryError)
    const recovered = new LocalBlobStore(root, [key, priorKey])
    expect((await localDamageReport(recovered, TENANT)).count).toBe(0)
    expect((await recovered.get(account, LARGE_BACKUP_CONTAINER, oldFile)).data.toString()).toBe("{}")
    expect((await recovered.get(account, LARGE_BACKUP_CONTAINER, name(group))).data.toString()).toContain(groupId)
  })

  it("only walks sharded payloads for unknown damage and reuses the result across unrelated changes", async () => {
    const { root, key, priorKey } = await saveGroups()
    const check = async (keys: Buffer[]) => {
      const store = new LocalBlobStore(root, keys)
      const reads = vi.spyOn(store as unknown as { readBody: () => Promise<unknown> }, "readBody")
      const refresh = () => store.damage(account, LARGE_BACKUP_CONTAINER)
      expect((await refresh()).unavailable.size).toBe(0)
      return { store, reads, refresh }
    }
    const healthy = await check([key, priorKey])
    expect(healthy.reads).not.toHaveBeenCalled()
    const { store, reads, refresh } = await check([key])
    expect(reads).toHaveBeenCalledTimes(3) // Index, snapshot, membership.
    await store.put(account, LARGE_BACKUP_CONTAINER, "unrelated.json", Buffer.from("{}"), "application/json")
    expect((await refresh()).unavailable.size).toBe(0)
    expect(reads).toHaveBeenCalledTimes(3)
  })

  it("verifies compact snapshots after a reviewed TAR round trip while still checking the original digest", async () => {
    const { store, root, job, folder, name, read } = await saveGroups()
    const ordinary = JSON.parse(await text(store, `${job.backupFolder}/metadata.json`))
    const archive = exportMixedArchive(TENANT, job.backupFolder!, ordinary, folder, await read("metadata.json"),
      path => read(path.slice(folder.length + 1)))
    const chunks: Buffer[] = []
    for await (const chunk of archive) chunks.push(chunk)
    const path = join(root, "review.tar")
    writeFileSync(path, Buffer.concat(chunks))
    const destination = await setup()
    await destination.store.createContainer(account, LARGE_BACKUP_CONTAINER)
    writeFileSync(join(destination.root, account, LARGE_BACKUP_CONTAINER, "deadbeef.tvb"), "unreadable")
    await importLargeArchive(destination.store, await reviewLargeArchive(path))
    const get = (file: string) => destination.store.get(account, LARGE_BACKUP_CONTAINER, name(file))
    const snapshot = await read(group)
    expect((await get(group)).data.toString()).toBe(JSON.stringify(snapshot))
    expect((await get(members)).data.toString()).toBe(JSON.stringify([memberId]))
    const metadata = JSON.parse((await get("metadata.json")).data.toString())
    delete metadata.Import
    await destination.store.put(account, LARGE_BACKUP_CONTAINER, name("metadata.json"), Buffer.from(JSON.stringify(metadata)), "application/json")
    await expect(get(group)).rejects.toThrow(IncompleteInventoryError)
  })

  it.each([indexPath("Groups", 0), group, members])("invalidates earlier verification when %s goes missing or fails authentication", async file => {
    const { store, root, name, read } = await saveGroups()
    expect(await read(members)).toEqual([memberId])
    const dir = join(root, account, LARGE_BACKUP_CONTAINER)
    const encrypted = await fileOf(store, name(file), LARGE_BACKUP_CONTAINER)
    const original = damage(dir, encrypted)
    await expect(store.list(account, LARGE_BACKUP_CONTAINER, name(""))).rejects.toThrow(IncompleteInventoryError)
    await expect(read("metadata.json")).rejects.toThrow(IncompleteInventoryError)
    rmSync(join(dir, encrypted))
    await expect(read("metadata.json")).rejects.toThrow(IncompleteInventoryError)
    writeFileSync(join(dir, encrypted), original)
    expect(await read(members)).toEqual([memberId])
  })

  it.each(["relationship hash", "index hash", "snapshot hash", "incomplete index", "inconsistent count", "different tenant", "different folder", "extra reference"])("rejects authenticated but inconsistent inventory data (%s)", async problem => {
    const { store, name, read } = await saveGroups()
    const metadata = await read("metadata.json")
    const write = (file: string, value: unknown) => store.put(account, LARGE_BACKUP_CONTAINER, name(file), Buffer.from(JSON.stringify(value)), "application/json")
    if (problem === "relationship hash") await write(members, [CLIENT])
    else if (problem === "snapshot hash") await write(group, { ...await read(group), displayName: "Changed" })
    else {
      if (problem === "index hash") metadata.LargeIndexHashes[indexPath("Groups", 0)] = "0".repeat(64)
      if (problem === "incomplete index") metadata.LargeItems.Groups.complete = false
      if (problem === "inconsistent count") metadata.ItemCounts.Groups++
      if (problem === "different tenant") metadata.TenantId = CLIENT
      if (problem === "different folder") metadata.BackupFolder = OLD
      if (problem === "extra reference") metadata.AssignedGroups = { file: "assigned-groups.json" }
      await write("metadata.json", metadata)
    }
    await expect(read("metadata.json")).rejects.toThrow(IncompleteInventoryError)
  })

  it("lists an ordinary local backup without warning when the optional large container does not exist", async () => {
    const { store } = await setup()
    await backup(store, NEW)
    expect(await store.containerExists(account, LARGE_BACKUP_CONTAINER)).toBe(false)
    for (const summary of [false, true]) {
      const data = await historyResponse(store, summary)
      expect(data.backups).toMatchObject([{ id: NEW, status: "Success" }])
      expect(data.warnings ?? []).toEqual([])
    }
  })

  it.each([["policy file", "CompliancePolicies/a.json"], ["manifest", "metadata.json"]])("lists a backup whose %s is damaged as unavailable next to the usable ones, in both list modes", async (_what, damagedName) => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    const damagedFile = await fileOf(store, `${OLD}/${damagedName}`)
    damage(dir, damagedFile, true)
    const { NextRequest } = await import("../src/main/api/next-server-shim")
    const { POST: listBackups } = await import("../src/portal/app/api/list-backups/route")
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "token" })
      if (localAccountFromUrl(url)) return handleLocalBlobRequest(store, request)
      throw new Error(`unexpected ${url}`)
    }))
    try {
      for (const summary of [false, true]) {
        const body = { tenantId: TENANT, appId: CLIENT, clientSecret: "x", storageAccountName: account, subscriptionId: "local", resourceGroupName: "local", summary }
        const response = await listBackups(new NextRequest("http://tenuvault.internal/api/list-backups", { method: "POST", body: JSON.stringify(body) }))
        expect(response.status).toBe(200)
        const data = await response.json()
        expect(data.damagedFiles).toBe(1)
        expect(data.damagedFileNames).toEqual([damagedFile])
        // A damaged header looks like a file made with another key, so it is sent as the key kind.
        expect(data.damagedKinds).toEqual({ counts: { key: 1, os: 0, duplicate: 0, damaged: 0 }, codes: [], names: { key: [damagedFile], os: [], duplicate: [], damaged: [] } })
        const byId = Object.fromEntries(data.backups.map((entry: { id: string }) => [entry.id, entry]))
        expect(byId[NEW]).toMatchObject({ status: "Success", totalPolicies: 2 })
        expect(byId[OLD]).toMatchObject({ status: "unavailable" })
        expect(byId[OLD].error).toContain(`Backup ${OLD} is unavailable:`)
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  async function historyResponse(store: LocalBlobStore, summary: boolean) {
    const { NextRequest } = await import("../src/main/api/next-server-shim")
    const { POST: listBackups } = await import("../src/portal/app/api/list-backups/route")
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "token" })
      if (localAccountFromUrl(url)) return handleLocalBlobRequest(store, request)
      throw new Error(`unexpected ${url}`)
    }))
    try {
      const body = { tenantId: TENANT, appId: CLIENT, clientSecret: "x", storageAccountName: account, subscriptionId: "local", resourceGroupName: "local", summary }
      return await (await listBackups(new NextRequest("http://tenuvault.internal/api/list-backups", { method: "POST", body: JSON.stringify(body) }))).json()
    } finally {
      vi.unstubAllGlobals()
    }
  }

  async function history(store: LocalBlobStore, summary: boolean) {
    const data = await historyResponse(store, summary)
    return Object.fromEntries(data.backups.map((entry: { id: string; status: string }) => [entry.id, entry.status])) as Record<string, string>
  }

  it("keeps a missing manifest item visible even with no unreadable files left to export", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    const file = await fileOf(store, `${OLD}/CompliancePolicies/b.json`)
    const original = readFileSync(join(dir, file))
    rmSync(join(dir, file))
    expect((await localDamageReport(store, TENANT)).count).toBe(0)
    for (const summary of [false, true]) {
      const data = await historyResponse(store, summary)
      expect(data.damagedFiles ?? 0).toBe(0)
      expect(data.backups).toContainEqual(expect.objectContaining({
        id: OLD, status: "unavailable", error: expect.stringContaining("1 file listed in its manifest is missing or damaged."),
      }))
    }
    writeFileSync(join(dir, file), original)
    expect(await history(store, false)).toMatchObject({ [OLD]: "Success", [NEW]: "Success" })
  })

  it("notices in a summary list that a backup became unavailable after its manifest was read", async () => {
    const { store, dir } = await setup()
    await backup(store, OLD)
    await backup(store, NEW)
    expect(await history(store, true)).toMatchObject({ [OLD]: "Success", [NEW]: "Success" })
    damage(dir, await fileOf(store, `${OLD}/CompliancePolicies/b.json`), true)
    expect(await history(store, true)).toMatchObject({ [OLD]: "unavailable", [NEW]: "Success" })
  })

  it("keeps a folder without a manifest running or incomplete next to a file that cannot be traced", async () => {
    const { store, dir } = await setup()
    await backup(store, NEW)
    // A backup that stopped before it wrote metadata.json, and a file no backup can be traced to.
    await store.put(account, CONTAINER, `${OLD}/CompliancePolicies/a.json`, Buffer.from("{}"), "application/json")
    writeFileSync(join(dir, `${"e".repeat(40)}.tvb`), Buffer.concat([Buffer.from("TVB2"), randomBytes(80)]))
    for (const summary of [false, true]) {
      expect(await history(store, summary)).toMatchObject({ [OLD]: "incomplete", [NEW]: "Success" })
    }
  })
})
