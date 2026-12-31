import { randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { importArchive } from "../src/main/backup/archive"
import { importLargeArchive } from "../src/main/backup/large-archive"
import { CopyQueue, recoveryIndex, reviewStoredCopy } from "../src/main/managed-backup/copies"
import { parseRecoveryIndex } from "../src/main/managed-backup/recovery-index"
import { stageCopy } from "../src/main/managed-backup/stage"
import { s3Target } from "../src/main/managed-backup/targets"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { backupContainer } from "../src/shared/backup-storage"
import { localStorageAccountName } from "../src/shared/constants"
import { location, loopbackS3 } from "./managed-s3-loopback"

it.each(["backup-2026-12-15-010000", "backup-large-2026-12-15-010000"])(
  "keeps %s sealed locally, retries verified JSON publication and recovers without the staging key",
  async backupId => {
    const tenant = randomUUID(), id = randomUUID(), key = randomBytes(32), jobId = randomUUID()
    const storageAccountName = localStorageAccountName(tenant)
    const manifest = JSON.stringify({ TenantId: tenant, BackupFolder: backupId, RunId: jobId,
      Status: "Success", Coverage: "Complete", Failures: 0, Items: {}, ItemCounts: { TotalPolicies: 0 },
      ...(backupId.startsWith("backup-large-") && {
        ItemCounts: { AutopilotDevices: 0, TotalPolicies: 0 },
        LargeItems: { AutopilotDevices: { version: 1, count: 0, shards: 0, complete: true } },
      }),
    })
    const server = await loopbackS3()
    const { client, requests, objects } = server
    server.fault = "corrupt"
    const target = s3Target({ id, ...location }, client)
    const root = await mkdtemp(join(tmpdir(), "tv-json-"))
    const db = new DatabaseSync(":memory:")
    try {
      const queue = new CopyQueue(db)
      const stage = () => stageCopy(queue, tenant, storageAccountName, id, key)({
        tenantId: tenant, storageAccountName, jobId, backupId, manifest, read: async () => { throw new Error("Unexpected snapshot") },
      })
      await stage()
      for (const row of db.prepare("SELECT payload FROM copies UNION ALL SELECT payload FROM segments").all()) {
        const sealed = Buffer.from(row.payload as Uint8Array)
        expect(sealed.subarray(0, 4).toString()).toBe("TVC1")
        expect(sealed.includes(jobId)).toBe(false)
      }
      await expect(queue.deliverNext(target, tenant, 0, randomBytes(32))).rejects.toThrow("recovery key")
      expect(requests).toEqual([])
      queue.retry(id, tenant)
      await expect(queue.deliverNext(target, tenant, 0, key)).rejects.toThrow("verification failed")
      expect(requests).toEqual(["PUT", "GET"])
      expect(queue.recoveryPage(id, tenant, location).entries).toEqual([])
      expect(queue.status(id, tenant)).toMatchObject({ pending: 1, failed: 1 })
      server.fault = undefined
      queue.retry(id, tenant)
      const catalog = await queue.deliverNext(target, tenant, 0, key)
      expect(catalog).toMatch(/\.json$/)
      expect(requests).toEqual(["PUT", "GET", "PUT", "GET", "PUT", "GET"])
      expect(objects.size).toBe(2)
      expect([...objects.keys()].at(-1)).toBe(catalog)
      const payloads = [...objects.values()]
      expect(JSON.parse(payloads[0]!.toString())).toMatchObject({ tenant, backup: backupId, files: expect.arrayContaining([
        expect.objectContaining({ file: expect.objectContaining({ name: "metadata.json" }), content: JSON.parse(manifest) }),
      ]) })
      expect(JSON.parse(payloads[1]!.toString())).toMatchObject({ tenant, backup: backupId })
      expect(db.prepare("SELECT hash FROM segments").all()).toEqual([])
      await stage()
      const status = queue.status(id, tenant)
      expect(status).toMatchObject({ pending: 0, failed: 0, lastObject: catalog, segmentCount: 1, sizeBytes: Buffer.concat(payloads).length })
      expect(status.keyFingerprint).toBeUndefined()
      const saved = await recoveryIndex(tenant, async before => queue.recoveryPage(id, tenant, location, before))
      const restored = parseRecoveryIndex(saved, tenant)
      expect(restored.destination).toEqual(location)
      const entry = restored.entries[0]!
      expect(entry).toMatchObject({ catalog, backupId })
      const archive = await reviewStoredCopy(target, entry.catalog, [], tenant, entry.backupId)
      const store = new LocalBlobStore(root, [randomBytes(32)])
      if ("files" in archive) await importArchive(store, archive)
      else await importLargeArchive(store, archive)
      const { data } = await store.get(storageAccountName, backupContainer(backupId), backupId + "/metadata.json")
      expect(JSON.parse(data.toString())).toMatchObject(JSON.parse(manifest))
      expect(new Set(requests)).toEqual(new Set(["GET", "PUT"]))
    } finally { server.close(); db.close(); await rm(root, { recursive: true, force: true }) }
  },
)
