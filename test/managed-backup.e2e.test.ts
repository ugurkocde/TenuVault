import { it, expect } from "vitest"
import JSZip from "jszip"
import { DatabaseSync } from "node:sqlite"
import { randomBytes, randomUUID, createHash } from "node:crypto"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { S3Client } from "@aws-sdk/client-s3"
import { SharedPolicies } from "../src/main/managed-backup/policy"
import { CopyQueue, recoverCopy } from "../src/main/managed-backup/copies"
import { folderTarget, s3Target } from "../src/main/managed-backup/targets"
import { runManagedTick } from "../src/main/managed-backup/runner"
import { importArchive } from "../src/main/backup/archive"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { handleLocalBlobRequest, localAccountFromUrl } from "../src/main/storage/blob-emulator"
import { localStorageAccountName, BACKUP_CONTAINER } from "../src/shared/constants"
import { location, loopbackS3 } from "./managed-s3-loopback"
import { INTUNE_TYPES } from "../src/shared/intune/registry"

it("hands off a policy, stages a committed backup, restarts and recovers on an empty store", async () => {
  const evidence = process.env.TENUVAULT_MANAGED_LOKKA
  const { tenantId, items }: { tenantId: string; items: { id: string; displayName: string }[] } = evidence
    ? JSON.parse(await readFile(evidence, "utf8"))
    : { tenantId: randomUUID(), items: [{ id: randomUUID(), displayName: "Example policy" }] }
  expect(items.length).toBeGreaterThan(0)
  const root = await mkdtemp(join(tmpdir(), "tv-handoff-"))
  const path = join(root, "shared.sqlite")
  let db = new DatabaseSync(path)
  const server = await loopbackS3()
  try {
    const destination = randomUUID(), bucketId = randomUUID(), shareId = randomUUID()
    const enrolled = new Set<string>([destination, bucketId, shareId])
    const admin = (name: string) => new SharedPolicies(db, {
      authorize: (tenant, op) => {
        if (tenant !== tenantId || !name || (op === "claim" && name !== "runner")) throw new Error("Denied")
        return name
      },
      plan: () => "pro",
      enrolled: (_, id) => enrolled.has(id),
    })
    const first = admin("first"), second = admin("second")
    first.save(tenantId, 0, {
      schedule: { tenantId, timeZone: "UTC", enabled: true, frequency: "daily", time: "01:00" },
      scope: { excluded: INTUNE_TYPES.map(t => t.folder).filter(f => !["DeviceConfigurations", "DeviceCategories", "DeviceCleanupRules"].includes(f)) },
      retentionDays: 30, secondaryId: destination, additionalId: bucketId, thirdId: shareId,
    })
    const current = second.read(tenantId)!
    second.save(tenantId, current.revision, { ...current.policy, retentionDays: 60 })
    expect(first.read(tenantId)).toMatchObject({ actor: "second", policy: { retentionDays: 60 } })
    expect(() => first.save(tenantId, 1, current.policy)).toThrow("Reload")
    expect(() => admin("").read(tenantId)).toThrow("Denied")
    expect(() => first.save(tenantId, 2, { ...current.policy, secondaryId: randomUUID() })).toThrow("unavailable")
    const now = new Date(Date.now() + 86400_000)
    now.setUTCHours(1, 10, 0, 0)
    const key = randomBytes(32)
    const primary = new LocalBlobStore(join(root, "primary"), [randomBytes(32)])
    const account = localStorageAccountName(tenantId)
    const folder = folderTarget(destination, join(root, "secondary"))
    await mkdir(join(root, "share"))
    const share = folderTarget(shareId, join(root, "share"))
    const bucket = s3Target({ ...location, id: bucketId, format: "encrypted" }, server.client)
    let starts = 0
    const tick = (time: Date) => runManagedTick({
      policies: admin("runner"), queue: new CopyQueue(db), store: primary,
      destination: (_, id) => ({ target: id === bucketId ? bucket : id === shareId ? share : folder, key }),
      reader: () => {
        starts++
        return { mode: "app-only", registrationId: randomUUID(), graph: async () => "replay", excludedTypes: async () => ["DeviceCategories", "DeviceCleanupRules"], storage: async () => "local" }
      },
      fetch: async (input, init) => {
        const request = new Request(input, init)
        const url = new URL(request.url)
        if (localAccountFromUrl(url)) return handleLocalBlobRequest(primary, request)
        if (url.hostname !== "graph.microsoft.com" || request.method !== "GET") throw new Error("Unexpected request")
        const base = "/beta/deviceManagement/deviceConfigurations"
        if (url.pathname === base) return Response.json({ value: items })
        const item = items.find(row => url.pathname === base + "/" + row.id)
        if (!item) throw new Error("Unexpected Graph path")
        return Response.json({ ...item, assignments: [] })
      },
    }, tenantId, time)
    const initial = await tick(now)
    expect(initial).toMatchObject({ staging: "queued", delivery: "failed" })
    const job = initial.job!
    expect(job.status).toBe("Completed")
    expect(job.totalPolicies).toBe(items.length)
    // An unavailable folder cannot prevent verification at the other two destinations or force a second backup.
    const queued = new CopyQueue(db)
    expect(queued.status(destination, tenantId)).toMatchObject({ pending: 1, failed: 1 })
    const uploaded = queued.status(bucketId, tenantId)
    expect(uploaded).toMatchObject({ pending: 0, lastBackup: job.backupFolder })
    const remote = await recoverCopy(await bucket.read(uploaded.lastObject!), key, tenantId, job.backupFolder!)
    expect(remote.count).toBe(items.length)
    const shared = queued.status(shareId, tenantId)
    expect(shared).toMatchObject({ pending: 0, lastBackup: job.backupFolder })
    expect((await recoverCopy(await share.read(shared.lastObject!), key, tenantId, job.backupFolder!)).contentDigest).toBe(remote.contentDigest)
    db.close()
    db = new DatabaseSync(path)
    await mkdir(join(root, "secondary"))
    expect((await tick(now)).delivery).toBe("idle")
    const sent = await tick(new Date(now.getTime() + 31000))
    expect(sent.delivery).toBe("verified")
    const name = sent.name
    expect(starts).toBe(1)
    const bytes = await folder.read(name!)
    expect(bytes.includes(Buffer.from(items[0]!.displayName))).toBe(false)
    const archive = await recoverCopy(bytes, key, tenantId, job.backupFolder!)
    expect(archive.count).toBe(items.length)
    expect(archive.contentDigest).toBe(remote.contentDigest)
    expect(server.requests).toEqual(["PUT", "GET", "GET"])
    expect(JSON.parse(archive.files.get("metadata.json")!.toString())).toMatchObject({
      Coverage: "Incomplete", AppOnlyExcludedTypes: expect.arrayContaining(["DeviceCategories", "DeviceCleanupRules"]),
    })
    const restored = new LocalBlobStore(join(root, "recovered"), [randomBytes(32)])
    await importArchive(restored, archive)
    for (const [file, body] of archive.files) {
      if (file === "metadata.json") continue
      const get = async (store: LocalBlobStore) => (await store.get(account, BACKUP_CONTAINER, archive.backupId + "/" + file)).data
      expect((await get(primary)).equals(body)).toBe(true)
      expect((await get(restored)).equals(body)).toBe(true)
    }
    await expect(recoverCopy(bytes, key, randomUUID(), job.backupFolder!)).rejects.toThrow("tenant")
    bytes[50] = bytes[50]! ^ 1
    await expect(recoverCopy(bytes, key, tenantId, job.backupFolder!)).rejects.toThrow()
  } finally { server.close(); db.close(); await rm(root, { recursive: true, force: true }) }
})

it("sends conditional signed S3 requests and checks an existing object over loopback", async () => {
  const owner = "123456789012"
  const tenant = randomUUID(), key = randomBytes(32), backup = "backup-2026-12-15-010000"
  const zip = new JSZip()
  zip.file("metadata.json", JSON.stringify({ TenantId: tenant, BackupFolder: backup, Status: "Success", Coverage: "Complete",
    Failures: 0, Items: {}, ItemCounts: { TotalPolicies: 0 } }))
  zip.file("tenuvault-manifest.json", JSON.stringify({ version: 1, sourceTenantId: tenant, backupId: backup }))
  const db = new DatabaseSync(":memory:")
  const queue = new CopyQueue(db)
  const requests: string[] = []
  let stored: Buffer | undefined
  const server = createServer(async (req, res) => {
    requests.push(req.method!)
    if (!req.headers.authorization?.startsWith("AWS4-HMAC-SHA256") || req.headers["x-amz-expected-bucket-owner"] !== owner
      || !req.url?.startsWith("/test-bucket/backups/")) { res.writeHead(403).end(); return }
    if (req.method === "PUT") {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const data = Buffer.concat(chunks)
      if (req.headers["if-none-match"] !== "*" || req.headers["x-amz-checksum-sha256"] !== createHash("sha256").update(data).digest("base64")) {
        res.writeHead(400).end(); return
      }
      if (stored) { res.writeHead(412).end(); return }
      stored = data
      // Simulate a successful write whose response was lost.
      res.writeHead(503).end()
    } else res.end(stored)
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No port")
  const region = "us-east-1"
  const client = new S3Client({ region, endpoint: "http://127.0.0.1:" + address.port, forcePathStyle: true,
    credentials: { accessKeyId: "test", secretAccessKey: "test" }, maxAttempts: 1 })
  try {
    const target = s3Target({ id: randomUUID(), region, owner, bucket: "test-bucket", prefix: "backups" }, client)
    const name = await queue.enqueue(target.id, tenant, await zip.generateAsync({ type: "nodebuffer" }), key)
    await expect(queue.deliverNext(target, tenant, 0)).rejects.toThrow()
    expect(await queue.deliverNext(target, tenant, 30000)).toBe(name)
    expect((await recoverCopy(stored!, key, tenant, backup)).backupId).toBe(backup)
    expect(requests).toEqual(["PUT", "PUT", "GET"])
  } finally { client.destroy(); server.close(); db.close() }
})
