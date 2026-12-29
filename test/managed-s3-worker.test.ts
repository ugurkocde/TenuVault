import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { BackupReaderService } from "../src/main/auth/backup-reader"
import { BackupKeys } from "../src/main/backup/keys"
import { CopyQueue } from "../src/main/managed-backup/copies"
import { stageCopy } from "../src/main/managed-backup/stage"
import * as targets from "../src/main/managed-backup/targets"
import { startWorker } from "../src/main/managed-backup/worker"
import { memoryStore } from "./helpers"
import { location, loopbackS3 } from "./managed-s3-loopback"

it("keeps the service key requirement for local storage and encrypted S3, and reports JSON upload failures safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "tv-service-s3-"))
  const tenant = randomUUID(), master = randomBytes(32), actor = "S-1-5-21"
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const iat = Math.floor(Date.now() / 1000)
  const body = Buffer.from(JSON.stringify({ v: 2, tenantId: tenant, status: "granted", plan: "pro", iat, exp: iat + 3600 })).toString("base64url")
  const token = body + "." + sign(null, Buffer.from(body), privateKey).toString("base64url")
  const azure = "examplestorage"
  const folder = { kind: "folder", root: join(root, "secondary") }
  const share = { kind: "folder", root: join(root, "share") }
  const start = (account: string, format?: "json" | "encrypted", multi = false) => {
    const secondary = { ...location, format, kmsKey: "arn:aws:kms:eu-north-1:123456789012:key/example" }
    writeFileSync(join(root, "deployment.json"), JSON.stringify(multi ? { account, destinations: [folder, secondary, share] } : { account, secondary }))
    return startWorker(tenant, root, "1.0", [publicKey.export({ type: "spki", format: "pem" }).toString()], master)
  }
  const server = await loopbackS3()
  const s3Target = targets.s3Target
  const target = vi.spyOn(targets, "s3Target").mockImplementation((input, _, signal) => s3Target(input, server.client, signal))
  const reader = vi.spyOn(BackupReaderService.prototype, "status").mockReturnValue({
    tenantId: tenant, clientId: randomUUID(), state: "verified", credential: "generated",
    certificateName: "", certificatePem: "", thumbprint: "", thumbprintSha256: "", notAfter: "",
    verifiedRoles: [], verifiedAt: null, exportedCertificate: null, lastTest: null, lastRun: null,
    excludedTypes: [], roleChange: null, renewalPending: false,
  })
  let worker = start("", "json")
  const read = async () => (await worker.dispatch(actor, { request: { action: "read" } })).status
  const save = (secondaryId: string) => worker.dispatch(actor, { token, request: {
    action: "save", expected: 0, policy: { secondaryId, scope: { excluded: [] }, retentionDays: 30,
      schedule: { tenantId: tenant, enabled: true, frequency: "daily", time: "01:00", timeZone: "UTC" } },
  } })
  try {
    await expect(save((await read()).secondaryId!)).rejects.toThrow("Save the service recovery key")
    await worker.stop()
    worker = start(azure)
    const legacy = (await read()).secondaryId!
    await expect(save(legacy)).rejects.toThrow("Save the service recovery key")
    await worker.stop()
    worker = start(azure, "encrypted")
    expect((await read()).secondaryId).toBe(legacy)
    await expect(save(legacy)).rejects.toThrow("Save the service recovery key")
    await worker.stop()
    worker = start(azure, "json")
    const id = (await read()).secondaryId!
    expect(id).not.toBe(legacy)
    const deployment = { ...location, kmsKey: "arn:aws:kms:eu-north-1:123456789012:key/example" }
    const downgraded = createHash("sha256").update(tenant + JSON.stringify(deployment, Object.keys(deployment).sort())).digest("hex")
    expect(id.replaceAll("-", "")).not.toBe(downgraded.slice(0, 32))
    expect(server.requests).toEqual([])
    target.mockImplementationOnce(() => { throw Object.assign(new Error("private-diagnostic"), { name: "CredentialsProviderError" }) })
    await expect(save(id)).rejects.toThrow("AWS credentials were not found. Configure an AWS profile for the Windows service identity.")
    const { status } = await save(id)
    expect(status.savedKey).toBe(false)
    expect(status.copies?.location).toEqual(location)
    expect(server.requests).toEqual(["PUT", "GET"])
    // Keep scheduled reads disabled even if the test crosses a slot boundary.
    const policy = status.policy!
    await worker.dispatch(actor, { token, request: { action: "save", expected: status.revision,
      policy: { ...policy, schedule: { ...policy.schedule, enabled: false } } } })

    // A manual run follows the same key rule as the schedule. Keep the primary offline.
    const runner = await import("../src/main/managed-backup/runner")
    const tick = vi.spyOn(runner, "runManagedTick").mockResolvedValue({ staging: "disabled", delivery: "idle" })
    try {
      await worker.dispatch(actor, { token, request: { action: "run" } })
      expect(tick).toHaveBeenCalledOnce()
      expect(tick.mock.calls[0]?.[0].claim?.policy.secondaryId).toBe(id)
    } finally { tick.mockRestore() }

    // Seed a completed primary run, then let the actual background worker drain its outbox.
    const keys = new BackupKeys(memoryStore())
    keys.importRecoveryKey((await worker.dispatch(actor, { token, request: { action: "recovery" } })).file!)
    const backupId = "backup-2026-12-15-010000"
    const db = new DatabaseSync(join(root, "managed.sqlite"))
    try {
      await stageCopy(new CopyQueue(db), tenant, azure, id, keys.keyring()[0]!)({
        tenantId: tenant, storageAccountName: azure, backupId, jobId: randomUUID(),
        manifest: JSON.stringify({ TenantId: tenant, BackupFolder: backupId, Status: "Success", Coverage: "Complete",
          Failures: 0, Items: {}, ItemCounts: { TotalPolicies: 0 } }),
        read: async () => { throw new Error("Unexpected snapshot") },
      })
    } finally { db.close() }
    const retry = async () => {
      await worker.dispatch(actor, { token, request: { action: "retryCopies" } })
      await vi.waitFor(async () => expect(await read()).toMatchObject({ running: false, transferring: false }), { timeout: 4000 })
      return (await read()).copies!
    }
    server.fault = "denied"
    const failed = await retry()
    expect(failed).toMatchObject({ pending: 1, failed: 1, problem: "S3 denied access. Check the bucket owner account ID and permissions for this prefix." })
    expect(JSON.stringify(failed)).not.toContain("private-diagnostic")
    server.fault = undefined
    const sent = await retry()
    expect(sent).toMatchObject({ pending: 0, failed: 0, lastObject: expect.stringMatching(/\.json$/), lastBackup: backupId })
    expect(sent.problem).toBeUndefined()
    const { index } = await worker.dispatch(actor, { token, request: { action: "index" } })
    expect(index).toMatchObject({ destination: location, entries: [{ backupId, catalog: sent.lastObject }] })

    // Reinstall with the existing JSON destination and two folders. The original
    // history and approval must survive even when the folder is listed first.
    await worker.stop()
    mkdirSync(folder.root)
    mkdirSync(share.root)
    worker = start(azure, "json", true)
    const multi = await read()
    const folderId = multi.secondaryId!
    const shareId = multi.copies!.destinations![2]!.destinationId!
    expect(multi.copies?.destinations?.find(d => d.destinationId === id)?.lastObject).toBe(sent.lastObject)
    const all = { ...multi.policy!, additionalId: folderId, thirdId: shareId }
    const saveAll = () => worker.dispatch(actor, { token, request: { action: "save", expected: multi.revision, policy: all } })
    await expect(worker.dispatch(actor, { token, request: { action: "save", expected: multi.revision,
      policy: { ...all, schedule: { ...all.schedule, enabled: true } } } })).rejects.toThrow("Save the service recovery key")
    await worker.dispatch(actor, { token, request: { action: "saved" } })
    const enabled = (await saveAll()).status
    expect(enabled.policy).toMatchObject({ secondaryId: id, additionalId: folderId, thirdId: shareId })
    await expect(worker.dispatch(actor, { token, request: { action: "index" } })).rejects.toThrow("unavailable")
    const next = "backup-2026-12-16-010000"
    const reopened = new DatabaseSync(join(root, "managed.sqlite"))
    try {
      const queue = new CopyQueue(reopened)
      for (const destination of [id, folderId, shareId]) {
        await stageCopy(queue, tenant, azure, destination, keys.keyring()[0]!)({
          tenantId: tenant, storageAccountName: azure, backupId: next, jobId: randomUUID(),
          manifest: JSON.stringify({ TenantId: tenant, BackupFolder: next, Status: "Success", Coverage: "Complete",
            Failures: 0, Items: {}, ItemCounts: { TotalPolicies: 0 } }),
          read: async () => { throw new Error("Unexpected snapshot") },
        })
      }
    } finally { reopened.close() }
    server.fault = "denied"
    for (const destinationId of [id, folderId, shareId]) await worker.dispatch(actor, { token, request: { action: "retryCopies", destinationId } })
    await vi.waitFor(async () => expect((await read()).transferring).toBe(false))
    const after = await read()
    expect(after.copies?.destinations).toMatchObject([
      { destinationId: folderId, pending: 0, lastBackup: next, lastObject: expect.stringMatching(/\.tvc$/) },
      { destinationId: id, failed: 1, pending: 1, lastBackup: backupId, problem: expect.stringContaining("S3 denied") },
      { destinationId: shareId, pending: 0, lastBackup: next, lastObject: expect.stringMatching(/\.tvc$/) },
    ])
    const folderIndex = await worker.dispatch(actor, { token, request: { action: "index", destinationId: folderId } })
    expect(folderIndex.index).toMatchObject({ destination: folder, entries: [{ backupId: next }] })
    const shareIndex = await worker.dispatch(actor, { token, request: { action: "index", destinationId: shareId } })
    expect(shareIndex.index).toMatchObject({ destination: share, entries: [{ backupId: next }] })
    const discarded = await worker.dispatch(actor, { token, request: { action: "discard", expected: after.revision, pending: 1, destinationId: id } })
    expect(discarded.status.pending).toBe(0)
    expect(discarded.status.policy?.secondaryId).toBe(folderId)
    expect(discarded.status.policy?.additionalId).toBe(shareId)
    expect(discarded.status.policy?.thirdId).toBeUndefined()
    expect(discarded.status.copies?.destinations?.[0]?.lastBackup).toBe(next)
  } finally {
    await worker.stop()
    target.mockRestore()
    reader.mockRestore()
    server.close()
    rmSync(root, { force: true, recursive: true })
  }
}, 12_000)
