import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { importConfirmedArchive } from "../src/main/backup/archive"
import { BackupKeys } from "../src/main/backup/keys"
import { CopyQueue, recoveryIndex } from "../src/main/managed-backup/copies"
import { copyRequestTenant, DesktopCopies } from "../src/main/managed-backup/desktop"
import { readRecoveryIndex } from "../src/main/managed-backup/recovery-index"
import * as targets from "../src/main/managed-backup/targets"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { BACKUP_CONTAINER, localStorageAccountName } from "../src/shared/constants"
import type { CopyAction } from "../src/shared/managed-backup"
import { memoryStore } from "./helpers"
import { location, loopbackS3 } from "./managed-s3-loopback"

const tenant = randomUUID()
const backupId = "backup-2026-12-15-010000"
const jobId = randomUUID()
const item = { id: randomUUID(), displayName: "Sample configuration" }
const file = item.id + ".json"
const path = backupId + "/DeviceConfigurations/" + file
const bytes = Buffer.from(JSON.stringify(item))
const manifest = JSON.stringify({ TenantId: tenant, BackupFolder: backupId, RunId: jobId,
  Status: "Success", Coverage: "Complete", Failures: 0, ItemCounts: { DeviceConfigurations: 1, TotalPolicies: 1 },
  Items: { ["DeviceConfigurations/" + item.id]: { id: item.id, file, hash: snapshotHash(item), sha256: createHash("sha256").update(bytes).digest("hex") } } })
const intent = { jobId, tenantId: tenant, auth: "delegated" as const, backupId, storageAccountName: localStorageAccountName(tenant), manifest }

it("migrates pending jobs, independently retries staging, and cancels all remaining intents for a failed primary", async () => {
  const db = new DatabaseSync(":memory:")
  const first = randomUUID(), second = randomUUID(), key = randomBytes(32)
  try {
    const before = new CopyQueue(db)
    before.prepare(first, intent, key)
    db.exec(`ALTER TABLE intents RENAME TO temp_intents;
      CREATE TABLE intents (destination TEXT NOT NULL, tenant TEXT NOT NULL, job TEXT NOT NULL PRIMARY KEY, body BLOB NOT NULL,
        next_try INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0);
      INSERT INTO intents SELECT destination,tenant,job,body,99,1 FROM temp_intents;
      DROP TABLE temp_intents`)
    const queue = new CopyQueue(db)
    queue.prepare(second, intent, key)
    expect(await queue.materialize(first, tenant, [key], () => async () => bytes, 98)).toBe(false)
    await expect(queue.materialize(second, tenant, [key], () => async () => bytes, 98)).rejects.toThrow("Commit")
    expect(await queue.materialize(first, tenant, [key], () => async name => name === path ? bytes : Buffer.from(manifest), 99)).toBe(true)
    expect(queue.waiting(tenant, undefined, second)).toBe(true)
    expect(queue.waiting(tenant, jobId)).toBe(false)
    queue.prepare(first, intent, key)
    queue.cancelIntent(jobId)
    expect(queue.waiting(tenant)).toBe(false)
    expect(queue.status(first, tenant)).toMatchObject({ pending: 1, failed: 0 })
    expect(queue.status(second, tenant)).toMatchObject({ pending: 0, failed: 0 })
  } finally { db.close() }
})

it("limits offline IPC to explicit recovery sources and requires a valid source tenant", () => {
  const connected = vi.fn(() => { throw new Error("No Microsoft connection") })
  const source = { ...location, format: "encrypted" as const }
  const action = { action: "recover" as const, offline: true, source, name: "a".repeat(64) + ".tvc", backup: backupId }
  for (const request of [action, { action: "file", offline: true }, { action: "openIndex", offline: true }] as const) {
    expect(copyRequestTenant(tenant.toUpperCase(), request, connected)).toBe(tenant)
    expect(() => copyRequestTenant("", request, connected)).toThrow("tenant ID")
  }
  for (const request of [
    { ...action, source: undefined }, { ...action, destinationId: randomUUID() },
    ...["status", "inspect", "history", "retry", "index", "s3", "folder", "disable", "abandon"].map(action => ({ action, offline: true })),
  ]) expect(() => copyRequestTenant(tenant, request as CopyAction, connected)).toThrow("recovery object")
  expect(connected).not.toHaveBeenCalled()
  expect(() => copyRequestTenant(tenant, { action: "status" }, connected)).toThrow("No Microsoft connection")
})

it.each(["slow", "failed", "concurrent"])("delivers a healthy folder with a %s hold release", async scenario => {
  const root = await mkdtemp(join(tmpdir(), "tv-holds-"))
  const store = memoryStore(), keys = new BackupKeys(store)
  keys.exportRecoveryKey()
  store.set("backup.recovery-exported", keys.fingerprint())
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  const published: string[] = []
  const copies = new DesktopCopies({
    store, keys, path: ":memory:", primary: () => join(root, "primary"),
    account: () => intent.storageAccountName, allowed: () => true,
    source: () => async name => name === path ? bytes : Buffer.from(manifest),
    release: async hold => {
      published.push(hold.jobId)
      if (hold.jobId === "previous") await gate
    },
  })
  const scan = vi.spyOn(CopyQueue.prototype, "releaseHolds")
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
  try {
    await mkdir(join(root, "secondary"))
    copies.configure(tenant, { kind: "folder", root: join(root, "secondary") })
    const id = copies.config(tenant)!.id
    copies.prepare({ ...intent, sharedHold: true, jobId: "previous" }, id)
    copies.cancelIntent("previous")
    copies.prepare({ ...intent, sharedHold: true }, id)
    if (scenario === "failed") {
      scan.mockRejectedValueOnce(new Error("Cannot read holds"))
      resume()
    }
    const delivery = copies.deliver(tenant)
    if (scenario === "concurrent") await Promise.all([delivery, copies.deliver(tenant)])
    else await delivery
    expect(copies.status(tenant)).toMatchObject({ pending: 0, lastBackup: backupId })
    if (scenario !== "failed") expect(published).toEqual(["previous"])
    else expect(warning.mock.calls).toEqual([["[copies] Could not release staging holds. Will retry on the next poll."]])
    resume()
    await vi.waitFor(() => {
      expect(published).toEqual(["previous", jobId])
      copies.close()
    })
  } finally {
    resume()
    warning.mockRestore()
    scan.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(["local", "azure"])("delivers a %s primary to two folders and S3, restarts, then verifies and imports on a fresh machine", async primary => {
  const root = await mkdtemp(join(tmpdir(), "tv-dual-"))
  const folder = { kind: "folder" as const, root: join(root, "secondary") }
  const share = { kind: "folder" as const, root: join(root, "share") }
  const s3 = { ...location, format: "encrypted" as const }
  const server = await loopbackS3()
  const realTarget = targets.s3Target
  const sdk = vi.spyOn(targets, "s3Target").mockImplementation((input, _, signal) => realTarget(input, server.client, signal))
  const store = memoryStore(), keys = new BackupKeys(store)
  const saved = keys.exportRecoveryKey()
  store.set("backup.recovery-exported", keys.fingerprint())
  const account = primary === "azure" ? "exampleprimary" : intent.storageAccountName
  let running = false
  const options = { store, keys, path: join(root, "outbox.sqlite"), primary: () => join(root, "primary"),
    account: () => account, allowed: () => true, busy: () => running,
    source: () => async (name: string) => name === path ? bytes : Buffer.from(manifest) }
  const run = { ...intent, storageAccountName: account }
  const copies = new DesktopCopies(options)
  const restarted = new DesktopCopies(options)
  try {
    await mkdir(folder.root)
    await copies.enroll(tenant, s3)
    const bucketId = copies.config(tenant)!.id
    copies.prepare(run, [bucketId])
    await copies.enroll(tenant, folder)
    const folderId = copies.configs(tenant).find(c => c.location.kind === "folder")!.id
    await expect(copies.enroll(tenant, folder)).rejects.toThrow("separate folders")
    await expect(copies.enroll(tenant, { ...folder, root: join(folder.root, "sub") })).rejects.toThrow("separate folders")
    const alias = join(root, "alias")
    await symlink(folder.root, alias, "junction")
    await expect(copies.enroll(tenant, { ...folder, root: alias })).rejects.toThrow("separate folders")
    await mkdir(share.root)
    await copies.enroll(tenant, share)
    const shareId = copies.configs(tenant).find(c => c.location.kind === "folder" && c.location.root === share.root)!.id
    await expect(copies.enroll(tenant, { ...folder, root: join(root, "extra") })).rejects.toThrow("separate folders")
    await expect(copies.enroll(tenant, s3)).rejects.toThrow("one S3")
    await expect(copies.enroll(tenant, share, bucketId)).rejects.toThrow("changed")
    expect(copies.status(tenant, folderId).pending).toBe(0)
    copies.cancelIntent(jobId)
    copies.prepare(run, [bucketId, folderId, shareId])
    expect(copies.status(tenant).pending).toBe(3)
    server.fault = "denied"
    await expect(copies.deliver(tenant)).rejects.toThrow()
    expect(copies.status(tenant, bucketId)).toMatchObject({ failed: 1, pending: 1, problem: expect.stringContaining("S3 denied") })
    const sent = copies.status(tenant, folderId)
    expect(sent).toMatchObject({ pending: 0, failed: 0, lastBackup: backupId })
    expect(sent.problem).toBeUndefined()
    expect(await readdir(folder.root)).toContain(sent.lastObject)
    const shared = copies.status(tenant, shareId)
    expect(shared).toMatchObject({ pending: 0, failed: 0, lastBackup: backupId, location: share })
    expect(await readdir(share.root)).toContain(shared.lastObject)
    expect(copies.waiting(tenant)).toBe(false)
    expect(() => copies.configure(tenant, null, bucketId)).toThrow("pending")
    expect(() => copies.configure(tenant, null)).toThrow("destination")
    expect(() => copies.status(tenant, randomUUID())).toThrow("destination")
    copies.close()
    const shareArchive = await restarted.review(tenant, shared.lastObject!, backupId, undefined, shareId)
    expect(shareArchive.count).toBe(1)
    shareArchive.close()
    const folderArchive = await restarted.review(tenant, sent.lastObject!, backupId, undefined, folderId)
    expect(folderArchive.count).toBe(1)
    folderArchive.close()
    const requests = server.requests.length
    await restarted.deliver(tenant, true, folderId)
    expect(server.requests).toHaveLength(requests)
    server.fault = undefined
    await restarted.deliver(tenant, true, bucketId)
    expect(restarted.status(tenant, folderId)).toEqual(sent)
    expect(restarted.status(tenant, bucketId).problem).toBeUndefined()
    expect(restarted.status(tenant).pending).toBe(0)
    const indexPath = join(root, "recovery.json")
    await writeFile(indexPath, await recoveryIndex(tenant, async before => restarted.recoveryPage(tenant, before, bucketId)))
    const { destination, entries } = await readRecoveryIndex(indexPath, tenant)
    expect(entries).toHaveLength(1)
    const { catalog } = entries[0]!
    expect(catalog).not.toBe(sent.lastObject)
    expect(server.objects.get(catalog)?.includes(bytes)).toBe(false)
    if (destination.kind !== "s3") throw new Error("Wrong index")
    const fresh = memoryStore(), importedKeys = new BackupKeys(fresh)
    const reader = new DesktopCopies({ ...options, store: fresh, keys: importedKeys, path: ":memory:", allowed: () => false,
      account: () => undefined, source: () => { throw new Error("No primary or Microsoft sign-in") } })
    const start = server.requests.length
    await expect(reader.review(tenant, catalog, backupId, destination)).rejects.toThrow("recovery key")
    importedKeys.importRecoveryKey(saved)
    await expect(reader.review(randomUUID(), catalog, backupId, destination)).rejects.toThrow("tenant")
    await expect(reader.review(tenant, catalog, "backup-2026-12-15-020000", destination)).rejects.toThrow("identity")
    const checked = await reader.review(tenant, catalog, backupId, destination)
    try {
      if (!("files" in checked)) throw new Error("Unexpected archive")
      const local = new LocalBlobStore(join(root, "recovered"), importedKeys.existingKeyring())
      const license = vi.fn(async () => "community")
      expect(await importConfirmedArchive(local, checked, async () => false, license)).toBe(false)
      expect(license).not.toHaveBeenCalled()
      expect(await importConfirmedArchive(local, checked, async () => true, license)).toBe(true)
      expect(license).toHaveBeenCalledWith(tenant)
      await expect(importConfirmedArchive(local, checked, async () => true, license)).rejects.toThrow("already exists")
      expect((await local.get(localStorageAccountName(tenant), BACKUP_CONTAINER, path)).data.equals(bytes)).toBe(true)
      expect(reader.configs(tenant)).toEqual([])
      expect(server.requests.slice(start)).toEqual(["GET", "GET", "GET", "GET"])
    } finally { checked.close() }
    const replacement = { ...share, root: join(root, "other") }
    await mkdir(replacement.root)
    const probe = restarted.enroll(tenant, replacement, shareId)
    running = true
    await expect(probe).rejects.toThrow("backup to finish")
    expect(restarted.config(tenant, shareId)?.location).toEqual(share)
    running = false
    await restarted.enroll(tenant, replacement, shareId)
    const changed = restarted.configs(tenant).find(c => c.location.kind === "folder" && c.location.root === replacement.root)!
    expect(changed.id).not.toBe(shareId)
    await expect(restarted.enroll(tenant, share, shareId)).rejects.toThrow("changed")
    expect(restarted.status(tenant, folderId)).toEqual(sent)
    restarted.configure(tenant, null, changed.id)
    restarted.prepare(run, [folderId, bucketId])
    restarted.abandon(tenant, bucketId)
    expect(restarted.configs(tenant)).toEqual([{ id: folderId, location: folder }])
    expect(restarted.waiting(tenant)).toBe(true)
    restarted.cancelIntent(jobId)
    expect(restarted.status(tenant)).toEqual(sent)
  } finally {
    copies.close()
    restarted.close()
    sdk.mockRestore()
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})
