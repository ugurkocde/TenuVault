import { randomUUID } from "node:crypto"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import JSZip from "jszip"
import { expect, it } from "vitest"
import { BackupKeys } from "../src/main/backup/keys"
import { CopyQueue, reviewStoredCopy } from "../src/main/managed-backup/copies"
import { stageCopy } from "../src/main/managed-backup/stage"
import { folderTarget } from "../src/main/managed-backup/targets"
import { memoryStore } from "./helpers"

const tenant = randomUUID(), id = randomUUID()
const backup = "backup-2026-12-15-010000", large = "backup-large-2026-12-16-010000"
const base = { TenantId: tenant, Status: "Success", Coverage: "Complete", Failures: 0, Items: {}, ItemCounts: { TotalPolicies: 0 } }

it("migrates existing history and measures a resumed transfer without counting reused bytes in its speed", async () => {
  const root = await mkdtemp(join(tmpdir(), "tv-copy-stats-"))
  const path = join(root, "queue.sqlite")
  let db = new DatabaseSync(path)
  try {
    db.exec(`CREATE TABLE copies (
      destination TEXT NOT NULL, tenant TEXT NOT NULL, backup TEXT NOT NULL, digest TEXT NOT NULL,
      name TEXT NOT NULL UNIQUE, payload BLOB, attempts INTEGER NOT NULL DEFAULT 0,
      next_try INTEGER NOT NULL DEFAULT 0, verified_at INTEGER, PRIMARY KEY(destination, tenant, backup)
    )`)
    db.prepare("INSERT INTO copies(destination,tenant,backup,digest,name,verified_at) VALUES(?,?,?,'old',?,1)")
      .run(id, tenant, backup, "a".repeat(64) + ".tvc")
    const keys = new BackupKeys(memoryStore()), target = folderTarget(id, root)
    const queue = new CopyQueue(db)
    expect(queue.status(id, tenant)).toMatchObject({ lastBackup: backup, lastVerified: 1 })
    expect(queue.status(id, tenant).sizeBytes).toBeUndefined()
    const manifest = JSON.stringify({ ...base, BackupFolder: large, ItemCounts: { AutopilotDevices: 0, TotalPolicies: 0 },
      LargeItems: { AutopilotDevices: { version: 1, count: 0, shards: 0, complete: true } } })
    await stageCopy(queue, tenant, "primary", id, keys.keyring()[0]!)({
      tenantId: tenant, storageAccountName: "primary", jobId: "test", backupId: large, manifest,
      read: async () => { throw new Error("Unexpected snapshot") },
    })
    let segmentBytes = 0, totalBytes = 0
    await expect(queue.deliverNext({
      ...target,
      async putOnce(name, data, report) {
        if (name.endsWith(".tvc")) throw new Error("Disconnected")
        segmentBytes = data.length
        report!(10)
        const partial = queue.status(id, tenant).progress!
        report!(20)
        expect(partial.sentBytes).toBe(10)
        const current = queue.status(id, tenant).progress!
        expect(current.sentBytes).toBe(20)
        expect(current.bytesPerSecond).toBeGreaterThan(0)
        expect(queue.status(id, randomUUID()).progress).toBeUndefined()
        expect(queue.status(randomUUID(), tenant).progress).toBeUndefined()
        totalBytes = current.totalBytes
        await target.putOnce(name, data)
      },
    }, tenant)).rejects.toThrow("Disconnected")
    expect(queue.status(id, tenant)).toMatchObject({ pending: 1, failed: 1, lastBackup: backup })
    expect(queue.status(id, tenant).progress).toBeUndefined()
    db.close()
    db = new DatabaseSync(path)
    const restarted = new CopyQueue(db)
    restarted.retry(id, tenant)
    const catalog = await restarted.deliverNext({
      ...target,
      async putOnce(name, data) {
        expect(name).toMatch(/\.tvc$/)
        expect(restarted.status(id, tenant).progress).toEqual({ sentBytes: segmentBytes, totalBytes, bytesPerSecond: 0 })
        await target.putOnce(name, data)
      },
      async read(name) {
        if (name.endsWith(".tvc")) expect(restarted.status(id, tenant).progress?.sentBytes).toBe(totalBytes)
        return target.read(name)
      },
    }, tenant)
    expect(totalBytes).toBe(segmentBytes + (await stat(join(root, catalog!))).size)
    db.close()
    db = new DatabaseSync(path)
    const status = new CopyQueue(db).status(id, tenant)
    expect(status).toMatchObject({ lastBackup: large, lastObject: catalog, pending: 0, failed: 0,
      segmentCount: 1, sizeBytes: totalBytes, keyFingerprint: keys.fingerprint() })
    expect(status.lastUploaded).toBeGreaterThan(0)
    expect(status.lastUploaded).toBeLessThanOrEqual(status.lastVerified!)
    expect(status.progress).toBeUndefined()
    expect((await reviewStoredCopy(target, catalog!, keys.keyring(), tenant, large)).backupId).toBe(large)
  } finally { db.close(); await rm(root, { recursive: true, force: true }) }
})

it("displays the actual stored size and key when a rebuilt queue reuses an older catalog", async () => {
  const original = new DatabaseSync(":memory:"), rebuilt = new DatabaseSync(":memory:")
  try {
    const first = new CopyQueue(original), second = new CopyQueue(rebuilt)
    const keys = new BackupKeys(memoryStore()), rotated = new BackupKeys(memoryStore())
    const zip = new JSZip()
    zip.file("metadata.json", JSON.stringify({ ...base, BackupFolder: backup }))
    zip.file("tenuvault-manifest.json", JSON.stringify({ version: 1, sourceTenantId: tenant, backupId: backup }))
    let stored: Buffer | undefined
    const target = { id, putOnce: async (_: string, data: Buffer) => { stored ??= data }, read: async () => stored! }
    await first.enqueue(id, tenant, await zip.generateAsync({ type: "nodebuffer" }), keys.keyring()[0]!)
    await first.deliverNext(target, tenant)
    await second.enqueue(id, tenant, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), rotated.keyring()[0]!)
    await expect(second.deliverNext(target, tenant)).rejects.toThrow("verification failed")
    expect(second.status(id, tenant).lastUploaded).toBeUndefined()
    second.retry(id, tenant)
    await second.deliverNext(target, tenant, Date.now(), [...rotated.keyring(), ...keys.keyring()])
    expect(second.status(id, tenant)).toMatchObject({ keyFingerprint: keys.fingerprint(), segmentCount: 0, sizeBytes: stored!.length })
  } finally { original.close(); rebuilt.close() }
})
