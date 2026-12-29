import { expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BackupKeys } from "../src/main/backup/keys"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { AUDIT_ARCHIVE_FILE } from "../src/shared/intune/audit-archive"
import { CopyQueue, recoverCopy, recoveryIndex, reviewStoredCopy } from "../src/main/managed-backup/copies"
import { copyHoldAlerts, DesktopCopies } from "../src/main/managed-backup/desktop"
import { folderTarget } from "../src/main/managed-backup/targets"
import { stageCopy } from "../src/main/managed-backup/stage"
import { importLargeArchive } from "../src/main/backup/large-archive"
import { BACKUP_ASSIGNED_GROUPS_FILE, BACKUP_CONTAINER } from "../src/shared/constants"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { memoryStore } from "./helpers"

const tenant = randomUUID(), account = "azureprimary"
const backup = "backup-2026-12-15-010000", large = "backup-large-2026-12-15-010000"
const base = { Status: "Success", Failures: 0, TenantId: tenant, RunId: "run", Coverage: "Complete", FormatVersion: 2 }
const inventory = { ...base, BackupFolder: large, Items: {}, ItemCounts: { AutopilotDevices: 0, TotalPolicies: 0 },
  LargeItems: { AutopilotDevices: { version: 1, count: 0, shards: 0, complete: true } } }

it.each([true, false])("streams encrypted recovery and imports without a plaintext tar (mixed=%s)", async mixed => {
  const root = await mkdtemp(join(tmpdir(), "tv-service-test-"))
  const db = new DatabaseSync(":memory:")
  try {
    const queue = new CopyQueue(db), key = randomBytes(32), id = randomUUID()
    const target = folderTarget(id, root)
    const groups = Buffer.from(JSON.stringify({ version: 1, groups: {}, capturedAt: new Date().toISOString() }))
    const item = { id: "sample", displayName: "Example" }
    const window = { from: "2026-12-21T00:00:00.000Z", to: "2026-12-22T00:00:00.000Z", count: 1 }
    const audit = Buffer.from(JSON.stringify({ window, value: [{ id: "event", activityDateTime: window.to }] }))
    const manifest = { ...base, BackupFolder: backup, CompanionBackup: large, RunStatus: "Success",
      AssignedGroups: { file: BACKUP_ASSIGNED_GROUPS_FILE, sha256: createHash("sha256").update(groups).digest("hex"), count: 0 },
      AuditArchive: { ...window, sha256: createHash("sha256").update(audit).digest("hex") },
      ItemCounts: { DeviceConfigurations: 1, TotalPolicies: 1 },
      Items: { "DeviceConfigurations/sample": { file: "sample.json", hash: snapshotHash(item) } } }
    const backupId = mixed ? backup : large
    await stageCopy(queue, tenant, account, id, key)({ jobId: "test", tenantId: tenant, storageAccountName: account, backupId,
      manifest: JSON.stringify(mixed ? manifest : inventory),
      companion: mixed ? JSON.stringify({ ...inventory, CompanionBackup: backup }) : undefined,
      read: async path => path.endsWith(BACKUP_ASSIGNED_GROUPS_FILE) ? groups : path.endsWith(AUDIT_ARCHIVE_FILE) ? audit : Buffer.from(JSON.stringify(item)),
    })
    const name = await queue.deliverNext(target, tenant)
    expect(name).toBeTruthy()
    const reviewed = await reviewStoredCopy(target, name!, [randomBytes(32), key], tenant, backupId)
    if (!("path" in reviewed)) throw new Error("Missing archive stream")
    const store = new LocalBlobStore(join(root, "imported"), [randomBytes(32)])
    await importLargeArchive(store, reviewed)
    if (mixed) for (const [name, body] of [[BACKUP_ASSIGNED_GROUPS_FILE, groups], [AUDIT_ARCHIVE_FILE, audit]] as const) {
      expect((await store.get("tvlocal-" + tenant, BACKUP_CONTAINER, `${backup}/${name}`)).data.equals(body), name).toBe(true)
    }
    const names = await readdir(root)
    expect(names.some(name => name.endsWith(".tar"))).toBe(false)
    await unlink(join(root, names.find(name => name.endsWith(".part"))!))
    await expect(reviewStoredCopy(target, name!, [key], tenant, backupId)).rejects.toThrow()
  } finally { db.close(); await rm(root, { force: true, recursive: true }) }
})

it("copies the Intune audit archive with an ordinary backup and refuses a changed one", async () => {
  const db = new DatabaseSync(":memory:")
  try {
    const queue = new CopyQueue(db), key = randomBytes(32), id = randomUUID()
    const window = { from: "2026-12-21T00:00:00.000Z", to: "2026-12-22T00:00:00.000Z", count: 0 }
    const audit = Buffer.from(JSON.stringify({ window, value: [] }))
    const manifest = { ...base, BackupFolder: backup, Items: {}, ItemCounts: { TotalPolicies: 0 }, AuditArchive: { ...window, sha256: createHash("sha256").update(audit).digest("hex") } }
    const stage = (body: Buffer) => stageCopy(queue, tenant, account, id, key)({ jobId: "test", tenantId: tenant, storageAccountName: account, backupId: backup, manifest: JSON.stringify(manifest), companion: undefined, read: async () => body })
    await expect(stage(Buffer.from("{}"))).rejects.toThrow("changed before staging")
    await stage(audit)
    let stored: Buffer | undefined
    await queue.deliverNext({ id, putOnce: async (_, data) => { stored = data }, read: async () => stored! }, tenant)
    expect((await recoverCopy(stored!, key, tenant, backup)).files.get(AUDIT_ARCHIVE_FILE)?.equals(audit)).toBe(true)
  } finally { db.close() }
})

it("pins the selected destination, checks recovery export, and refuses a partial source", async () => {
  const root = await mkdtemp(join(tmpdir(), "tv-copy-test-"))
  try {
    const store = memoryStore(), keys = new BackupKeys(store)
    let committed = Buffer.alloc(0)
    const copies = new DesktopCopies({ source: () => async () => committed, store, keys, path: ":memory:", primary: () => join(root, "primary"), account: () => account, allowed: () => true })
    const folder = { kind: "folder" as const, root: join(root, "secondary") }
    expect(() => copies.configure(tenant, folder)).toThrow("recovery key")
    store.set("backup.recovery-exported", keys.fingerprint())
    // Older versions recorded only the active key. It still protects new secondary copies
    // even when Settings asks for a full export to cover an additional historical key.
    keys.importRecoveryKey(keys.exportRecoveryKey() + "." + randomBytes(32).toString("base64url"))
    expect(keys.recoveryExportRecorded()).toBe(false)
    expect(() => copies.configure(tenant, { ...folder, root })).toThrow("separate")
    copies.configure(tenant, folder)
    copies.configure(tenant, { ...folder, root: join(root, "other") }, copies.config(tenant)!.id)
    const otherId = copies.config(tenant)!.id
    copies.configure(tenant, folder, otherId)
    const id = copies.config(tenant)!.id
    expect(id).not.toBe(otherId)
    copies.configure(tenant, { ...folder }, id)
    expect(copies.config(tenant)!.id).toBe(id)
    const metadata = { ...base, BackupFolder: backup, Items: {}, ItemCounts: { TotalPolicies: 0 } }
    const run = { jobId: "run", auth: "delegated" as const, tenantId: tenant, backupId: backup, storageAccountName: account, read: async () => Buffer.alloc(0), manifest: JSON.stringify(metadata) }
    copies.prepare(run, randomUUID())
    expect(copies.status(tenant).pending).toBe(0)
    copies.prepare(run, id)
    const saved = store.get("copies." + tenant)!
    store.set("copies." + tenant, "{")
    expect(() => copies.config(tenant)).toThrow("Storage and recovery")
    expect(copies.waiting(tenant)).toBe(true)
    store.set("copies." + tenant, saved)
    await expect(copies.deliver(tenant)).rejects.toThrow("Commit")
    expect(copies.waiting(tenant)).toBe(true)
    committed = Buffer.from(run.manifest)
    await expect(copies.deliver(tenant, true)).rejects.toThrow()
    expect(copies.waiting(tenant)).toBe(false)
    expect(copies.status(tenant)).toMatchObject({ pending: 1, failed: 1 })
    expect(() => copies.configure(tenant, null)).toThrow("pending")
    await mkdir(folder.root)
    await copies.deliver(tenant, true)
    const result = copies.status(tenant)
    expect(result).toMatchObject({ pending: 0, failed: 0, lastBackup: backup })
    expect((await copies.review(tenant, result.lastObject!, "")).backupId).toBe(backup)
    copies.prepare(run, id)
    copies.abandon(tenant, id)
    expect(copies.status(tenant).pending).toBe(0)
    expect(await readdir(folder.root)).toContain(result.lastObject)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it.each(["intact", "missing", "damaged"])("checks previously verified segments before publishing a catalog (%s)", async state => {
  const db = new DatabaseSync(":memory:")
  try {
    const queue = new CopyQueue(db), id = randomUUID()
    const stream = (async function* () { yield Buffer.alloc(17 * 1024 * 1024, 17) })()
    const catalog = await queue.enqueueLarge(id, tenant, large, stream, randomBytes(32))
    const objects = new Map<string, Buffer>()
    let fail = true
    const target = {
      id,
      async putOnce(name: string, data: Buffer) {
        if (objects.size && fail) { fail = false; throw new Error("Disconnected") }
        expect(objects.has(name)).toBe(false)
        objects.set(name, data)
      },
      async read(name: string) { return objects.get(name)! },
    }
    await expect(queue.deliverNext(target, tenant)).rejects.toThrow("Disconnected")
    expect(objects.size).toBe(1)
    expect(objects.has(catalog)).toBe(false)
    const part = [...objects.keys()][0]!
    if (state === "missing") objects.clear()
    if (state === "damaged") objects.set(part, Buffer.from("changed"))
    const restarted = new CopyQueue(db)
    restarted.retry(id, tenant)
    if (state === "damaged") {
      await expect(restarted.deliverNext(target, tenant)).rejects.toThrow("verification")
      expect(objects.has(catalog)).toBe(false)
      expect(restarted.status(id, tenant).pending).toBe(1)
      return
    }
    expect(await restarted.deliverNext(target, tenant)).toBe(catalog)
    expect(objects.has(part)).toBe(true)
    expect([...objects.keys()].at(-1)).toBe(catalog)
    expect(objects.size).toBe(3)
    expect(db.prepare("SELECT count(*) AS n FROM segments").get()?.n).toBe(0)
  } finally { db.close() }
})

it("holds retention after bounded retries until the operator finishes or discards the copy", async () => {
  const db = new DatabaseSync(":memory:")
  try {
    const queue = new CopyQueue(db), id = randomUUID(), key = randomBytes(32)
    const intent = { jobId: "run", auth: "delegated" as const, tenantId: tenant, backupId: backup, storageAccountName: account,
      manifest: JSON.stringify({ ...base, BackupFolder: backup, Items: {}, ItemCounts: { TotalPolicies: 0 } }) }
    queue.prepare(id, intent, key)
    expect(queue.waiting(tenant, undefined, randomUUID())).toBe(false)
    expect(queue.waiting(tenant, intent.jobId, id)).toBe(false)
    const source = () => async () => { throw new Error("Missing") }
    for (let attempt = 0; attempt < 24; attempt++) {
      await expect(queue.materialize(id, tenant, [key], source, attempt * 4_000_000)).rejects.toThrow("Missing")
    }
    expect(new CopyQueue(db).waiting(tenant)).toBe(true)
    expect(queue.status(id, tenant)).toMatchObject({ pending: 0, failed: 0, needsAttention: 1 })
    const notices: boolean[] = []
    const check = copyHoldAlerts((_, shared) => notices.push(shared))
    check(tenant, false, queue.status(id, tenant))
    check(tenant, false, queue.status(id, tenant))
    check(tenant, true, queue.status(id, tenant))
    expect(notices).toEqual([false, true])
    expect(await queue.materialize(id, tenant, [key], source)).toBe(false)
    queue.retry(id, tenant)
    expect(queue.waiting(tenant)).toBe(true)
    expect(queue.status(id, tenant)).toMatchObject({ pending: 1, failed: 0, needsAttention: 0 })
    check(tenant, false, queue.status(id, tenant))
    db.prepare("UPDATE intents SET attempts=24").run()
    check(tenant, false, queue.status(id, tenant))
    expect(notices).toEqual([false, true, false])
    queue.abandon(id, tenant)
    expect(queue.waiting(tenant)).toBe(false)
    expect(queue.pendingDestinations(tenant)).toEqual([])
  } finally { db.close() }
})

it("returns disk space after a stopped transfer is discarded in a service transaction", async () => {
  const root = await mkdtemp(join(tmpdir(), "tv-service-db-"))
  const db = new DatabaseSync(join(root, "queue.sqlite"))
  try {
    const queue = new CopyQueue(db), id = randomUUID()
    const pages = () => Number(db.prepare("PRAGMA page_count").get()?.page_count)
    const before = pages()
    await queue.enqueueLarge(id, tenant, large, (async function* () { yield Buffer.alloc(1024 * 1024) })(), randomBytes(32))
    expect(pages()).toBeGreaterThan(before + 100)
    const controller = new AbortController()
    controller.abort()
    await expect(queue.deliverNext(folderTarget(id, root), tenant, Date.now(), undefined, controller.signal)).rejects.toThrow()
    expect(queue.status(id, tenant)).toMatchObject({ pending: 1, failed: 0 })
    db.exec("BEGIN IMMEDIATE")
    queue.abandon(id, tenant, false)
    db.exec("COMMIT")
    expect(pages()).toBeLessThanOrEqual(before + 1)
  } finally { db.close(); await rm(root, { recursive: true, force: true }) }
})

it("orders verified catalogs by capture time and exports only this tenant and destination across pages", async () => {
  const db = new DatabaseSync(":memory:")
  try {
    const queue = new CopyQueue(db), id = randomUUID()
    const location = { kind: "s3" as const, bucket: "example-archive", owner: "123456789012", region: "eu-west-1", prefix: "daily", kmsKey: "omit" }
    const add = db.prepare("INSERT INTO copies(destination,tenant,backup,digest,name,verified_at) VALUES(?,?,?,'digest',?,?)")
    const catalog = (i: number) => i.toString(16).padStart(64, "0") + ".tvc"
    const latest = "backup-2026-12-17-012345"
    add.run(id, tenant, latest, catalog(0), 1)
    for (let i = 1; i <= 500; i++) {
      add.run(id, tenant, "backup-large-2026-12-15-" + String(Math.floor(i / 60) * 100 + i % 60).padStart(6, "0"), catalog(i), i + 1)
    }
    const newer = "backup-2026-12-18-012345"
    add.run(id, tenant, newer, catalog(501), null)
    add.run(randomUUID(), tenant, newer, catalog(502), 1000)
    add.run(id, randomUUID(), newer, catalog(503), 1000)
    expect(queue.status(id, tenant)).toMatchObject({ lastBackup: latest, lastObject: catalog(0), capturedAt: "2026-12-17T01:23:45.000Z" })
    const page = async (before?: number) => queue.recoveryPage(id, tenant, location, before)
    const index = JSON.parse(await recoveryIndex(tenant, page))
    expect(index.entries).toHaveLength(501)
    expect(index.entries[0]).toEqual({ backupId: latest, capturedAt: "2026-12-17T01:23:45.000Z", catalog: catalog(0) })
    expect(index.destination).toEqual({ kind: "s3", bucket: location.bucket, region: location.region, owner: location.owner, prefix: location.prefix })
    await expect(recoveryIndex(tenant, async before => before ? undefined : page())).rejects.toThrow("destination changed")
  } finally { db.close() }
})

it("checks access before background or retry delivery can read the primary for a JSON copy", async () => {
  const store = memoryStore()
  let reads = 0
  const released: string[] = []
  const copies = new DesktopCopies({
    store, keys: new BackupKeys(store), path: ":memory:", primary: () => "/primary",
    account: () => account, allowed: () => true,
    release: async hold => { released.push(hold.jobId) },
    authorize: async id => { expect(id).toBe(tenant); throw new Error("Access denied") },
    source: () => { reads++; throw new Error("Unexpected primary read") },
  })
  copies.configure(tenant, { kind: "s3", format: "json", bucket: "example-archive", prefix: "daily", owner: "123456789012", region: "eu-west-1" })
  for (const jobId of ["run", "discarded"]) copies.prepare({ jobId, sharedHold: true, auth: "delegated", tenantId: tenant, backupId: backup, storageAccountName: account,
    manifest: JSON.stringify({ ...base, BackupFolder: backup, Items: {}, ItemCounts: { TotalPolicies: 0 } }) }, copies.config(tenant)!.id)
  copies.cancelIntent("discarded")
  for (const retry of [false, true]) await expect(copies.deliver(tenant, retry)).rejects.toThrow("Access denied")
  expect(released).toEqual(["discarded"])
  expect(reads).toBe(0)
  expect(copies.status(tenant).pending).toBe(1)
})
