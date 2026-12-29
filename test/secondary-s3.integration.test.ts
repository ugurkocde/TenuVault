import { GetObjectCommand, HeadBucketCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { importArchive } from "../src/main/backup/archive"
import { BackupKeys } from "../src/main/backup/keys"
import { importLargeArchive } from "../src/main/backup/large-archive"
import { CopyQueue, recoveryIndex, reviewStoredCopy } from "../src/main/managed-backup/copies"
import { checkedS3, DesktopCopies } from "../src/main/managed-backup/desktop"
import { parseRecoveryIndex } from "../src/main/managed-backup/recovery-index"
import { stageCopy } from "../src/main/managed-backup/stage"
import { checkDestination, s3Target } from "../src/main/managed-backup/targets"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { backupBlobName, backupContainer } from "../src/shared/backup-storage"
import { localStorageAccountName } from "../src/shared/constants"
import { indexPath } from "../src/shared/large-backup"
import type { S3Location } from "../src/shared/managed-backup"
import { memoryStore } from "./helpers"

// Require explicit opt-in even on developer machines with a default AWS profile.
const bucket = process.env.TENUVAULT_TEST_S3_BUCKET ?? ""
const owner = process.env.TENUVAULT_TEST_S3_ACCOUNT_ID ?? ""
const region = process.env.AWS_REGION || "eu-north-1"
const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_PROFILE } = process.env
const credentials = AWS_ACCESS_KEY_ID || AWS_SECRET_ACCESS_KEY ? AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY : AWS_PROFILE
const enabled = Boolean(bucket && owner && credentials)
const prefix = `ci-nightly/${process.env.GITHUB_RUN_ID || Date.now()}-${randomUUID()}`
const destination = { Bucket: bucket, ExpectedBucketOwner: owner }
const marker = "TenuVault-S3-private-fixture-"

function fixture(tenantId: string, large: boolean, padding = 0) {
  const backupId = large ? "backup-large-2026-12-15-010000" : "backup-2026-12-15-010000"
  const jobId = randomUUID()
  const folder = large ? "AutopilotDevices" : "DeviceConfigurations"
  const files = new Map<string, Buffer>()
  const entries = (large ? ["item1", "item2", "item3"] : ["item1"]).map(id => {
    const item = { id, displayName: marker + id, description: large ? "x".repeat(padding) + marker : marker }
    const bytes = Buffer.from(JSON.stringify(item))
    const file = id + ".json"
    files.set(`${backupId}/${folder}/${file}`, bytes)
    return { id, file, hash: snapshotHash(item), sha256: createHash("sha256").update(bytes).digest("hex") }
  })
  if (large) files.set(`${backupId}/${indexPath(folder, 0)}`, Buffer.from(JSON.stringify(entries)))
  const manifest = JSON.stringify({
    FormatVersion: 2, TenantId: tenantId, BackupFolder: backupId, RunId: jobId,
    Status: "Success", Coverage: "Complete", Failures: 0,
    ItemCounts: { [folder]: entries.length, TotalPolicies: large ? 0 : entries.length },
    Items: large ? {} : { [folder + "/item1"]: entries[0] },
    ...(large && { LargeItems: { [folder]: { version: 1, count: entries.length, shards: 1, complete: true } } }),
  })
  return { files, intent: { tenantId, backupId, jobId, manifest, storageAccountName: localStorageAccountName(tenantId), auth: "delegated" as const } }
}

async function checkObjects(s3: S3Client, location: S3Location, catalog: string, large: boolean, tenant: string, backup: string) {
  const { prefix: path, format } = location
  const { Contents, IsTruncated } = await s3.send(new ListObjectsV2Command({ ...destination, Prefix: path + "/" }))
  expect(IsTruncated).toBe(false)
  const names = (Contents ?? []).map(object => object.Key!.slice(path.length + 1))
  expect(names.filter(name => /^[a-f0-9]{64}\.check$/.test(name))).toHaveLength(1)
  const payloads = names.filter(name => !name.endsWith(".check"))
  expect(payloads).toContain(catalog)
  const segments = payloads.filter(name => name !== catalog)
  if (format === "json") {
    expect(segments.length).toBeGreaterThan(large ? 1 : 0)
    for (const name of payloads) expect(name).toMatch(/^[a-f0-9]{64}\.json$/)
  } else {
    expect(catalog).toMatch(/^[a-f0-9]{64}\.tvc$/)
    expect(segments).toHaveLength(large ? 2 : 0)
    for (const name of segments) expect(name).toMatch(/^[a-f0-9]{64}\.part$/)
  }
  if (large && format === "encrypted") {
    const segment = Contents?.find(object => object.Key?.endsWith(".part") && (object.Size ?? 0) > 8 * 1024 * 1024)
    if (!segment?.Key) throw new Error("Missing multipart recovery segment")
    const head = await s3.send(new HeadObjectCommand({ ...destination, Key: segment.Key, PartNumber: 1 }))
    expect(head.PartsCount).toBeGreaterThan(1)
  }
  let readable = false, sizeBytes = 0
  for (const name of payloads) {
    const { Body, Expiration, VersionId, LastModified } = await s3.send(new GetObjectCommand({ ...destination, Key: path + "/" + name }))
    if (bucket === "tenuvault-nightly-test-863864096227") {
      expect(VersionId).toBeTruthy()
      expect(VersionId).not.toBe("null")
      expect(Expiration).toContain('rule-id="expire-nightly-test-objects"')
      const expiry = Date.parse(Expiration?.match(/expiry-date="([^"]+)"/)?.[1] ?? "")
      // S3 rounds the three-day lifecycle period up to the next UTC midnight.
      const day = 86_400_000
      expect(expiry % day).toBe(0)
      expect(expiry - LastModified!.getTime()).toBeGreaterThanOrEqual(3 * day)
      expect(expiry - LastModified!.getTime()).toBeLessThanOrEqual(4 * day)
    }
    const raw = Buffer.from(await Body!.transformToByteArray())
    sizeBytes += raw.length
    if (format === "json") {
      const value = JSON.parse(raw.toString("utf8"))
      if (name === catalog) {
        expect(value).toMatchObject({ version: 1, tenant, backup, kind: large ? "large" : "ordinary" })
        expect(value.chunks).toHaveLength(segments.length)
      } else {
        expect(name).toBe(createHash("sha256").update(raw).digest("hex") + ".json")
        readable ||= raw.includes(marker)
      }
    } else {
      expect(raw.subarray(0, 4).toString()).toBe("TVC1")
      // ZIP leaves file names visible even when the payload is compressed.
      for (const text of [marker, tenant, backup, "metadata.json"]) expect(raw.includes(text), name).toBe(false)
    }
  }
  if (format === "json") expect(readable).toBe(true)
  return { sizeBytes, segmentCount: segments.length }
}

describe.skipIf(!enabled)("Secondary Copies on Amazon S3", () => {
  let s3: S3Client
  beforeAll(async () => {
    s3 = new S3Client({ region, ignoreConfiguredEndpointUrls: true })
    const result = await s3.send(new HeadBucketCommand(destination))
    expect(result.BucketRegion).toBe(region)
  }, 60_000)

  // Only release local resources. S3 lifecycle expires this run's objects.
  afterAll(() => s3.destroy())

  it("checks the destination with the expected owner and rejects a different account", async () => {
    const location = { id: randomUUID(), bucket, region, prefix, owner, format: "encrypted" as const }
    await checkDestination(s3Target(location, s3))
    const wrongOwner = owner === "000000000000" ? "111111111111" : "000000000000"
    const target = s3Target({ ...location, owner: wrongOwner }, s3)
    await expect(checkDestination(target)).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } })
  }, 60_000)

  it.each([
    { format: "encrypted", kind: "ordinary" }, { format: "encrypted", kind: "large" },
    { format: "json", kind: "ordinary" }, { format: "json", kind: "large" },
  ] as const)("restores $kind backups in $format format on a fresh installation", async ({ format, kind }) => {
    const tenant = randomUUID(), large = kind === "large"
    // Three 6 MiB snapshots cross the 16 MiB encrypted segment boundary, triggering
    // S3 multipart upload. The JSON fixture needs only 4 MiB per item for chunking.
    const { files, intent } = fixture(tenant, large, (format === "encrypted" ? 6 : 4) * 1024 * 1024)
    const { backupId, storageAccountName, manifest } = intent
    const location = checkedS3({ kind: "s3", bucket, region, owner, prefix: prefix + "/" + format + "/" + kind, format })
    const root = await mkdtemp(join(tmpdir(), "tv-s3-"))
    try {
      const store = memoryStore(), keys = new BackupKeys(store)
      const saved = format === "encrypted" ? keys.exportRecoveryKey() : undefined
      if (saved) store.set("backup.recovery-exported", keys.fingerprint())
      const options = {
        path: ":memory:", primary: () => root, account: () => storageAccountName, allowed: () => true,
        source: () => async (path: string) => path === backupId + "/metadata.json" ? Buffer.from(manifest) : files.get(path)!,
      }
      const copies = new DesktopCopies({ ...options, store, keys })
      await copies.enroll(tenant, location)
      copies.prepare(intent, copies.config(tenant)!.id)
      await copies.deliver(tenant)
      expect(copies.status(tenant)).toMatchObject({ pending: 0, failed: 0, lastBackup: backupId })
      const savedIndex = await recoveryIndex(tenant, async before => copies.recoveryPage(tenant, before))
      const { destination: source, entries } = parseRecoveryIndex(savedIndex, tenant)
      if (source.kind !== "s3") throw new Error("Missing S3 destination in recovery index")
      const { catalog, backupId: selected } = entries[0]!
      expect(selected).toBe(backupId)
      expect(source.format ?? "encrypted").toBe(format)
      const stats = await checkObjects(s3, location, catalog, large, tenant, backupId)
      const status = copies.status(tenant)
      expect(status).toMatchObject({ ...stats, lastUploaded: expect.any(Number) })
      expect(status.keyFingerprint).toBe(format === "encrypted" ? keys.fingerprint() : undefined)

      // Simulate recovery on a different device without the sender's settings or queue.
      const fresh = memoryStore(), recovery = new BackupKeys(fresh)
      const reader = new DesktopCopies({ ...options, store: fresh, keys: recovery, source: () => { throw new Error("No primary backup") } })
      expect(reader.config(tenant)).toBeNull()
      if (saved) {
        recovery.keyring() // This device has its own, unrelated key.
        await expect(reader.review(tenant, catalog, selected, source)).rejects.toThrow("Import the recovery key saved when this copy was made")
        recovery.importRecoveryKey(saved)
      }
      const archive = await reader.review(tenant, catalog, selected, source)
      try {
        const restored = new LocalBlobStore(root, [randomBytes(32)])
        if ("files" in archive) await importArchive(restored, archive)
        else await importLargeArchive(restored, archive)
        const read = async (path: string) => (await restored.get(storageAccountName, backupContainer(backupId), backupBlobName(path))).data
        // Import adds provenance to the manifest. Every payload file must be byte-identical.
        expect(JSON.parse((await read(backupId + "/metadata.json")).toString())).toMatchObject(JSON.parse(manifest))
        for (const [path, original] of files) expect((await read(path)).equals(original), path).toBe(true)
        expect(reader.config(tenant)).toBeNull()
        if (format === "json") expect(recovery.existingKeyring()).toHaveLength(0)
      } finally { archive.close() }
    } finally { await rm(root, { recursive: true, force: true }) }
  }, 180_000)

  it("resumes an interrupted transfer after restart and rejects missing or corrupt segments", async () => {
    const tenant = randomUUID(), id = randomUUID(), key = randomBytes(32)
    // A small but valid sharded backup exercises the recovery path with one encrypted segment.
    const { intent, files } = fixture(tenant, true)
    const remote = (suffix: string) => s3Target({ id, bucket, region, owner, prefix: prefix + "/" + suffix, format: "encrypted" }, s3)
    const target = remote("resume")
    const root = await mkdtemp(join(tmpdir(), "tv-s3-resume-"))
    const path = join(root, "queue.sqlite")
    let db = new DatabaseSync(path)
    try {
      const queue = new CopyQueue(db)
      await stageCopy(queue, tenant, intent.storageAccountName, id, key)({ ...intent, read: async path => files.get(path)! })
      // Interrupt after S3 returned the segment but before the catalog can be published.
      const stop = new AbortController()
      await expect(queue.deliverNext({
        ...target, async read(name) {
          const bytes = await target.read(name)
          if (name.endsWith(".part")) stop.abort(new Error("Interrupted after segment"))
          return bytes
        },
      }, tenant, Date.now(), key, stop.signal)).rejects.toThrow("Interrupted after segment")
      expect(queue.status(id, tenant).pending).toBe(1)
      const { Contents } = await s3.send(new ListObjectsV2Command({ ...destination, Prefix: prefix + "/resume/" }))
      expect(Contents).toHaveLength(1)
      const segment = Contents?.[0]?.Key?.split("/").at(-1)
      if (!segment) throw new Error("Missing staged segment")
      expect(segment).toMatch(/^[a-f0-9]{64}\.part$/)

      db.close()
      db = new DatabaseSync(path)
      const resumed = new CopyQueue(db)
      resumed.retry(id, tenant)
      const writes: string[] = []
      const catalog = await resumed.deliverNext({
        ...target, async putOnce(name, data) {
          writes.push(name)
          await target.putOnce(name, data)
        },
      }, tenant)
      if (!catalog) throw new Error("Interrupted copy did not resume")
      expect(writes).toEqual([catalog])
      expect(resumed.status(id, tenant)).toMatchObject({ pending: 0, failed: 0, lastObject: catalog })
      const review = (suffix: string) => reviewStoredCopy(remote(suffix), catalog, [key], tenant, intent.backupId)
      expect((await review("resume")).count).toBe(3)

      // Give each damaged copy its own prefix. Never remove or overwrite an object.
      const index = await target.read(catalog)
      await remote("missing").putOnce(catalog, index)
      await expect(review("missing")).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
      const corrupt = await target.read(segment)
      corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1
      await remote("corrupt").putOnce(segment, corrupt)
      await remote("corrupt").putOnce(catalog, index)
      await expect(review("corrupt")).rejects.toThrow("Recovery segment changed")
    } finally { if (db.isOpen) db.close(); await rm(root, { recursive: true, force: true }) }
  }, 120_000)
})
