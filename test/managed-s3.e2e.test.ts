import { expect, it } from "vitest"
import { randomBytes, randomUUID } from "node:crypto"
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3"
import { DatabaseSync } from "node:sqlite"
import JSZip from "jszip"
import { CopyQueue, reviewStoredCopy } from "../src/main/managed-backup/copies"
import { checkDestination, s3Target } from "../src/main/managed-backup/targets"

// Only the throwaway loopback emulator is accepted here. No cloud account is used.
const endpoint = process.env.TENUVAULT_S3_EMULATOR
it.skipIf(!endpoint)("round trips a multipart object through an S3-compatible service", async () => {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint!)) throw new Error("Expected loopback")
  const bucket = "test-" + randomUUID(), region = "us-east-1"
  const client = new S3Client({ region, endpoint, forcePathStyle: true, credentials: { accessKeyId: "test", secretAccessKey: "test" } })
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }))
    const target = s3Target({ id: randomUUID(), owner: "123456789012", prefix: "secondary", bucket, region }, client)
    await checkDestination(target)
    const tenant = randomUUID(), backup = "backup-2026-12-15-010000", key = randomBytes(32)
    const zip = new JSZip()
    zip.file("metadata.json", JSON.stringify({ TenantId: tenant, BackupFolder: backup, Status: "Success", Coverage: "Complete",
      Failures: 0, Items: {}, ItemCounts: { TotalPolicies: 0 }, FormatVersion: 1 }))
    zip.file("tenuvault-manifest.json", JSON.stringify({ version: 1, sourceTenantId: tenant, backupId: backup }))
    const db = new DatabaseSync(":memory:")
    try {
      const queue = new CopyQueue(db)
      await queue.enqueue(target.id, tenant, await zip.generateAsync({ type: "nodebuffer" }), key)
      const catalog = await queue.deliverNext(target, tenant)
      const archive = await reviewStoredCopy(target, catalog!, [key], tenant, backup)
      expect(archive.backupId).toBe(backup)
    } finally { db.close() }
    const bytes = randomBytes(17 * 1024 * 1024)
    const name = "b".repeat(64) + ".part"
    await target.putOnce(name, bytes)
    expect((await target.read(name)).equals(bytes)).toBe(true)
    await expect(target.read("../other")).rejects.toThrow("Invalid recovery object")
  } finally { client.destroy() }
})
