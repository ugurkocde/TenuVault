import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import JSZip from "jszip"
import { expect, it } from "vitest"
import { reviewArchive } from "../src/main/backup/archive"
import { exportMixedArchive, importLargeArchive, reviewEncryptedArchive } from "../src/main/backup/large-archive"
import { publishJson, reviewJson } from "../src/main/managed-backup/json-copy"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { BACKUP_ASSIGNED_GROUPS_FILE, BACKUP_CONTAINER, localStorageAccountName } from "../src/shared/constants"

const tenant = randomUUID(), backup = "backup-2026-12-29-010000", companion = "backup-large-2026-12-29-010000"
const catalog = "a".repeat(64) + ".json"
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n")
const snapshot = { id: "one", displayName: "A readable policy 🌍", description: 'A quoted "value" with a newline\n' }
const policy = json(snapshot)
const groups = json({ version: 1, groups: {}, capturedAt: "2026-12-29T01:00:00Z" })
const base = { FormatVersion: 2, RunId: "test", TenantId: tenant, Status: "Success", Coverage: "Complete", Failures: 0 }
const manifest = {
  ...base, BackupFolder: backup, ItemCounts: { DeviceConfigurations: 1, TotalPolicies: 1 },
  Items: { "DeviceConfigurations/one": { file: "one.json", hash: snapshotHash(snapshot), sha256: sha(policy) } },
  AssignedGroups: { file: BACKUP_ASSIGNED_GROUPS_FILE, count: 0, sha256: sha(groups) },
}

async function ordinary() {
  const zip = new JSZip()
  zip.file("metadata.json", json(manifest))
  zip.file("tenuvault-manifest.json", json({ version: 1, sourceTenantId: tenant, backupId: backup }))
  zip.file(BACKUP_ASSIGNED_GROUPS_FILE, groups)
  zip.file("DeviceConfigurations/one.json", policy)
  return reviewArchive(await zip.generateAsync({ type: "nodebuffer" }))
}

function destination() {
  const objects = new Map<string, Buffer>()
  const reads: string[] = []
  return {
    id: randomUUID(), objects, reads,
    async putOnce(name: string, data: Buffer) {
      expect(name).toMatch(/^[a-f0-9]{64}\.json$/)
      if (objects.has(name)) expect(data.equals(objects.get(name)!)).toBe(true)
      objects.set(name, data)
    },
    async read(name: string) {
      reads.push(name)
      const bytes = objects.get(name)
      if (!bytes) throw new Error("Missing object")
      return bytes
    },
  }
}

it("publishes readable, capture-specific documents before a deterministic catalog and preserves exact file bytes", async () => {
  const target = destination(), archive = await ordinary()
  await publishJson(archive, catalog, target.putOnce)
  await publishJson(archive, catalog, target.putOnce)
  const [segment] = target.objects.keys()
  const data = target.objects.get(segment!)!
  expect([...target.objects.keys()]).toEqual([sha(data) + ".json", catalog])
  const batch = JSON.parse(data.toString())
  expect(batch).toMatchObject({ tenant, backup })
  expect(batch.files).toContainEqual({ file: { name: "DeviceConfigurations/one.json", bytes: policy.length }, content: snapshot })
  const recovered = await reviewJson(target, catalog, tenant, "")
  if (!("files" in recovered)) throw new Error("Expected ordinary backup")
  for (const [name, bytes] of archive.files) expect(recovered.files.get(name)?.equals(bytes), name).toBe(true)
})

it("rejects foreign, unsafe and oversized catalogs before reading any referenced object", async () => {
  const target = destination()
  await publishJson(await ordinary(), catalog, target.putOnce)
  const valid = JSON.parse(target.objects.get(catalog)!.toString())
  for (const change of [
    { version: 2 }, { tenant: randomUUID() }, { backup: companion }, { size: 33 * 1024 ** 3 }, { chunks: [] },
    { chunks: [{ hash: "../unknown", bytes: 42 }] }, { chunks: [{ hash: "b".repeat(64), bytes: 512 * 1024 ** 2 }] },
  ]) {
    target.objects.set(catalog, json({ ...valid, ...change }))
    target.reads.length = 0
    await expect(reviewJson(target, catalog, tenant, backup)).rejects.toThrow("Invalid JSON catalog")
    expect(target.reads).toEqual([catalog])
  }
})

it("rejects missing and malformed data, including a rehashed batch from another tenant", async () => {
  const target = destination()
  await publishJson(await ordinary(), catalog, target.putOnce)
  const valid = JSON.parse(target.objects.get(catalog)!.toString())
  const name = valid.chunks[0].hash + ".json"
  const batch = target.objects.get(name)!
  target.objects.delete(name)
  await expect(reviewJson(target, catalog, tenant, backup)).rejects.toThrow("Missing object")
  target.objects.set(name, Buffer.alloc(batch.length))
  await expect(reviewJson(target, catalog, tenant, backup)).rejects.toThrow("JSON copy changed")
  const foreign = Buffer.from(batch.toString().replace(tenant, randomUUID()))
  target.objects.set(sha(foreign) + ".json", foreign)
  valid.chunks[0].hash = sha(foreign)
  target.objects.set(catalog, json(valid))
  await expect(reviewJson(target, catalog, tenant, backup)).rejects.toThrow("Invalid JSON copy")
})

it("streams a mixed backup through review and a second verified import, including raw hashed snapshots", async () => {
  const large = {
    ...base, BackupFolder: companion, CompanionBackup: backup, Items: {}, ItemCounts: { AutopilotDevices: 0, TotalPolicies: 0 },
    LargeItems: { AutopilotDevices: { version: 1, count: 0, shards: 0, complete: true } },
  }
  const stream = exportMixedArchive(tenant, backup, { ...manifest, RunStatus: "Success", CompanionBackup: companion },
    companion, large, async () => snapshot, async () => groups, "secondary")
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  const tar = Buffer.concat(chunks)
  const archive = await reviewEncryptedArchive(() => ({
    async stat() { return { size: tar.length } },
    async read(buffer, offset, length, position) { return { bytesRead: tar.copy(buffer, offset, position, position + length) } },
    async close() {},
  }))
  const target = destination()
  await publishJson(archive, catalog, target.putOnce)
  const reviewed = await reviewJson(target, catalog, tenant, backup)
  if (!("path" in reviewed)) throw new Error("Missing archive stream")
  expect(reviewed).toMatchObject({ digest: archive.digest, companionId: companion })
  const root = await mkdtemp(join(tmpdir(), "tv-json-test-"))
  try {
    const restored = new LocalBlobStore(root, [randomBytes(32)])
    await importLargeArchive(restored, reviewed)
    const result = await restored.get(localStorageAccountName(tenant), BACKUP_CONTAINER, backup + "/" + BACKUP_ASSIGNED_GROUPS_FILE)
    expect(result.data.equals(groups)).toBe(true)
    const [segment] = target.objects.keys()
    expect(target.reads).toEqual([catalog, segment, segment])
    target.objects.set(segment!, Buffer.alloc(20))
    await expect(importLargeArchive(new LocalBlobStore(join(root, "other"), [randomBytes(32)]), reviewed)).rejects.toThrow("JSON copy changed")
  } finally { await rm(root, { force: true, recursive: true }) }
})
