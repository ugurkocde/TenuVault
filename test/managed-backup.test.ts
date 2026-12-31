import { DEFAULT_SELECTION } from "../src/shared/services/modules"
import { committedRun, runManagedTick } from "../src/main/managed-backup/runner"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { localStorageAccountName } from "../src/shared/constants"
import { BackupEngine, type BackupJob } from "../src/main/backup/engine"
import { it, expect, vi } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import JSZip from "jszip"
import { SharedPolicies } from "../src/main/managed-backup/policy"
import { CopyQueue, recoverCopy } from "../src/main/managed-backup/copies"
import { sameCopyLocation } from "../src/main/managed-backup/desktop"

it("treats a KMS key change as a different S3 copy location", () => {
  const location = { kind: "s3" as const, bucket: "backups", prefix: "secondary", region: "us-east-1", owner: "123456789012" }
  const keyed = { ...location, kmsKey: "alias/backup" }
  expect(sameCopyLocation(keyed, { ...keyed })).toBe(true)
  expect(sameCopyLocation(keyed, { ...keyed, kmsKey: "alias/backup-next" })).toBe(false)
  expect(sameCopyLocation(keyed, location)).toBe(false)
})

const tenant = randomUUID(), destination = randomUUID()
const backup = "backup-2026-12-15-010000", large = "backup-large-2026-12-15-010000"
const date = (time: string) => new Date("2026-12-15T" + time + ":00Z")

it("keeps all three approvals distinct and drops only the unavailable one from a scheduled run", () => {
  const db = new DatabaseSync(":memory:")
  try {
    const additionalId = randomUUID(), thirdId = randomUUID()
    const enrolled = new Set<string>([destination, additionalId, thirdId])
    const policies = new SharedPolicies(db, {
      authorize: () => "operator", plan: () => "pro", enrolled: (_, id) => enrolled.has(id),
    }, () => date("00:10").getTime())
    const draft = { schedule: { tenantId: tenant, enabled: true, frequency: "daily" as const, time: "01:00", timeZone: "UTC" },
      secondaryId: destination, additionalId, thirdId, scope: { excluded: [] }, retentionDays: 60 }
    for (const invalid of [{ secondaryId: null }, { additionalId: undefined }, { thirdId: destination }, { thirdId: additionalId },
      { thirdId: "invalid" }, { thirdId: randomUUID() }]) {
      expect(() => policies.save(tenant, 0, { ...draft, ...invalid })).toThrow("Destination unavailable")
    }
    policies.save(tenant, 0, draft)
    expect(policies.deliveryDestinations(tenant)).toEqual([destination, additionalId, thirdId])
    enrolled.delete(additionalId)
    const run = policies.claim(tenant, date("01:00"))
    expect(run).toMatchObject({ secondaryUnavailable: true, policy: { secondaryId: destination, additionalId: thirdId, thirdId: undefined } })
    expect(policies.deliveryDestinations(tenant)).toEqual([destination, thirdId])
    expect(policies.read(tenant)?.policy).toMatchObject({ secondaryId: destination, additionalId, thirdId })
  } finally { db.close() }
})

it("defers blackout slots, ignores pre-enrollment slots and keeps the primary running after secondary removal", () => {
  const db = new DatabaseSync(":memory:")
  try {
    let now = date("00:10"), available = true
    const policies = new SharedPolicies(db, {
      authorize: () => "operator", plan: () => "pro", enrolled: () => available,
    }, () => now.getTime())
    policies.save(tenant, 0, {
      schedule: { tenantId: tenant, enabled: true, frequency: "daily", time: "01:00", timeZone: "UTC", blackout: { start: "00:55", end: "02:00" } },
      scope: { excluded: [] }, secondaryId: destination, retentionDays: 60,
    })
    expect(policies.claim(tenant, now)).toBeNull()
    expect(policies.claim(tenant, date("01:30"))).toBeNull()
    available = false
    now = date("02:00")
    const first = policies.claim(tenant, now)!
    expect(first).toMatchObject({ secondaryUnavailable: true, policy: { secondaryId: null } })
    policies.finish(tenant, first.token, { status: "Failed", message: "offline", unreachable: true })
    expect(policies.claim(tenant, date("02:14"))).toBeNull()
    for (const time of ["02:15", "02:30", "02:45"]) {
      now = date(time)
      const retry = policies.claim(tenant, now)!
      expect(retry.slot).toBe(first.slot)
      expect(() => policies.finish(tenant, first.token, { status: "Completed", message: "" })).toThrow("active")
      policies.finish(tenant, retry.token, { status: "Failed", message: "failed" })
    }
    expect(policies.claim(tenant, date("03:00"))).toBeNull()
  } finally { db.close() }
})

async function archive(year: number, extra: Record<string, unknown> = {}, groups = false) {
  const zip = new JSZip()
  const options = { date: new Date(year, 1, 1) }
  const content = JSON.stringify({ version: 1, capturedAt: "2026-12-15", groups: {} })
  const file = "assigned-groups.json"
  if (groups) zip.file(file, content, options)
  zip.file("metadata.json", JSON.stringify({ TenantId: tenant, BackupFolder: backup, Status: "Success", Coverage: "Complete",
    Failures: 0, Items: {}, ItemCounts: { TotalPolicies: 0 }, FormatVersion: groups ? 2 : 1,
    ...(groups ? { AssignedGroups: { file, count: 0, sha256: createHash("sha256").update(content).digest("hex") } } : {}), ...extra }), options)
  zip.file("tenuvault-manifest.json", JSON.stringify({ version: 1, sourceTenantId: tenant, backupId: backup }), options)
  return zip.generateAsync({ type: "nodebuffer" })
}

it.each([false, true])("deduplicates exports after ZIP time changes and reconciles a rebuilt queue (groups=%s)", async groups => {
  const db = new DatabaseSync(":memory:"), rebuilt = new DatabaseSync(":memory:")
  try {
    const queue = new CopyQueue(db), key = randomBytes(32)
    const name = await queue.enqueue(destination, tenant, await archive(2025, {}, groups), key)
    const again = await archive(2026, {}, groups)
    expect(await queue.enqueue(destination, tenant, again, key)).toBe(name)
    await expect(queue.enqueue(destination, tenant, await archive(2026, { RunId: "different" }, groups), key)).rejects.toThrow("changed")
    let stored: Buffer | undefined
    const target = { id: destination, putOnce: async (_: string, data: Buffer) => { stored ??= data }, read: async () => stored! }
    expect(await queue.deliverNext(target, tenant)).toBe(name)
    await expect(recoverCopy(stored!, key, tenant, "another")).rejects.toThrow("identity")
    await expect(recoverCopy(stored!, randomBytes(32), tenant, backup)).rejects.toThrow("recovery key")
    const replacement = new CopyQueue(rebuilt)
    await replacement.enqueue(destination, tenant, again, key)
    expect(await replacement.deliverNext(target, tenant, Date.now(), key)).toBe(name)
    expect((await recoverCopy(stored!, key, tenant, backup)).files.has("assigned-groups.json")).toBe(groups)
  } finally { db.close(); rebuilt.close() }
})

it("refuses partial, mixed and changed group snapshots", async () => {
  const db = new DatabaseSync(":memory:")
  try {
    const queue = new CopyQueue(db)
    for (const extra of [{ Coverage: "Incomplete" }, { CompanionBackup: "backup-large-x" }, { AssignedGroups: { file: "assigned-groups.json", sha256: "wrong" } }]) {
      await expect(queue.enqueue(destination, tenant, await archive(2026, extra, true), randomBytes(32))).rejects.toThrow()
    }
  } finally { db.close() }
})

it("normalizes retired workload choices, pauses empty selections and permits a repair", () => {
  const db = new DatabaseSync(":memory:")
  try {
    const policies = new SharedPolicies(db, { authorize: () => "operator", plan: () => "pro", enrolled: () => true }, () => date("00:10").getTime())
    const policy = { schedule: { tenantId: tenant, enabled: true, frequency: "daily" as const, time: "01:00", timeZone: "UTC" },
      secondaryId: destination, scope: { excluded: [] }, retentionDays: 30 }
    policies.save(tenant, 0, policy)
    const retired = { ...policy, scope: { excluded: ["retired"] }, selection: { services: [...DEFAULT_SELECTION.services, "old"], areas: { old: ["removed"] } } }
    db.prepare("UPDATE policy_history SET policy=?").run(JSON.stringify(retired))
    expect(policies.read(tenant)?.policy.selection?.services).toEqual(DEFAULT_SELECTION.services)
    expect(policies.deliveryDestinations(tenant)).toEqual([destination])
    expect(() => policies.save(tenant, 1, { ...policy, scope: retired.scope })).toThrow("scope")
    db.prepare("UPDATE policy_history SET policy=?").run(JSON.stringify({ ...retired, selection: { services: ["old"] } }))
    expect(policies.read(tenant)?.policy.schedule.enabled).toBe(false)
    expect(policies.claim(tenant, date("02:00"))).toBeNull()
    expect(policies.save(tenant, 1, policy)).toBe(2)
    policies.pauseForStorageChange(tenant)
    expect(policies.read(tenant)?.policy.schedule.enabled).toBe(false)
    expect(policies.claim(tenant, date("02:00"))).toBeNull()
  } finally { db.close() }
})

it.each([
  ["Success", "Completed", false], ["Failed", "Failed", true], ["CompletedWithWarnings", "Partial", true], ["Cancelled", "Cancelled", false],
])("reconciles an unanswered %s commit after restart", async (stored, status, shouldRetry) => {
  const db = new DatabaseSync(":memory:")
  try {
    let now = date("00:10")
    const open = () => new SharedPolicies(db, { authorize: () => "service", plan: () => "pro", enrolled: () => true }, () => now.getTime())
    const policy = open()
    policy.save(tenant, 0, { schedule: { tenantId: tenant, enabled: true, frequency: "daily", time: "01:00", timeZone: "UTC" },
      secondaryId: null, scope: { excluded: [] }, retentionDays: 0 })
    now = date("01:00")
    const claim = policy.claim(tenant, now)!
    const pending = { job: randomUUID(), folder: backup, account: localStorageAccountName(tenant) }
    policy.finish(tenant, claim.token, { status: "Failed", message: "lost response" }, pending)
    const manifest = { TenantId: tenant, RunId: pending.job, BackupFolder: backup, AuthMode: "app-only", Status: "Success", Coverage: "Complete", Failures: 0 }
    expect(await committedRun({ readJson: async () => null }, tenant, pending)).toBe(false)
    // An outcome this version does not know is retried, it never holds the slot.
    expect(await committedRun({ readJson: async () => ({ ...manifest, Status: "SomethingNew" }) }, tenant, pending)).toMatchObject({ folder: backup, status: "Failed", retry: true })
    const companion = { ...manifest, BackupFolder: large, CompanionBackup: backup }
    for (const immutable of [true, false]) {
      const primary = { ...manifest, CompanionBackup: large, RunStatus: immutable ? undefined : stored }
      expect(await committedRun({ readJson: async file => file.startsWith(large + "/") ? companion :
        file.endsWith("metadata.json") ? primary : { ...manifest, RunStatus: stored } }, tenant, pending)).toMatchObject({ folder: backup, status })
    }
    const tick = (record: object) => runManagedTick({
      policies: open(), queue: new CopyQueue(db), store: new LocalBlobStore("unused", [randomBytes(32)]),
      fetch: async (_input, init) => { expect(init?.method).toBe("GET"); return Response.json(record) },
      reader: () => ({ mode: "app-only", registrationId: randomUUID(), graph: async () => { throw new Error("Unexpected replay") }, storage: async () => "" }),
      destination: () => { throw new Error("No copies") },
    }, tenant, now)
    now = date("01:15")
    await expect(tick({ ...manifest, RunId: "other" })).rejects.toThrow("Conflicting")
    now = date("01:30")
    expect((await tick({ ...manifest, Status: stored })).reconciled).toMatchObject({ folder: backup, status, retry: shouldRetry })
    expect(open().claim(tenant, date("01:44"))).toBeNull()
    const retry = open().claim(tenant, date("01:45"))
    if (shouldRetry) expect(retry).toMatchObject({ slot: claim.slot, pending: undefined })
    else expect(retry).toBeNull()
  } finally { db.close() }
})

it.each([false, true])("only accepts declared Reader exclusions in a split run (immutable=%s)", async immutable => {
  const pending = { job: randomUUID(), folder: backup, account: localStorageAccountName(tenant) }
  const base = { TenantId: tenant, RunId: pending.job, AuthMode: "app-only", Status: "Success", Failures: 0, AppOnlyExcludedTypes: ["Excluded"] }
  const read = { Folder: "Read", Outcome: "saved" }
  const skip = { Folder: "Excluded", Outcome: "skipped", Cause: "permission", Reader: true }
  const half = { ...base, BackupFolder: large, CompanionBackup: backup, Coverage: "Incomplete", Outcomes: [read, skip] }
  const primary = { ...base, BackupFolder: backup, CompanionBackup: large, Coverage: "Complete" }
  const check = (other: Record<string, unknown>, recorded = skip) => {
    const final = { ...primary, RunStatus: "Success", LargeBackupOutcomes: [read, recorded] }
    return committedRun({ readJson: async file => file.startsWith(large + "/") ? other :
      immutable && file.endsWith("metadata.json") ? primary : final }, tenant, pending)
  }
  expect(await check(half)).toMatchObject({ status: "Completed" })
  expect(await check({ ...half, SkippedTypes: ["Unexpected"] })).toMatchObject({ status: "Partial" })
  expect(await check(half, { ...skip, Folder: "Unexpected" })).toMatchObject({ status: "Partial" })
})

it.each(["Success", "CompletedWithWarnings", "missing"])("resolves the last response (%s) without a fourth execution", async final => {
  const db = new DatabaseSync(":memory:")
  let now = date("00:10"), attempts = 0
  const start = vi.spyOn(BackupEngine.prototype, "start").mockImplementation(() => {
    attempts++
    return { id: String(attempts), backupFolder: backup, status: attempts === 1 ? "Completed" : "Failed",
      failures: attempts === 1 ? 1 : 0, coverage: "incomplete", commitUnconfirmed: attempts > 1, progressMessage: "test" } as BackupJob
  })
  const wait = vi.spyOn(BackupEngine.prototype, "waitForJob").mockImplementation(async job => job)
  try {
    const policies = new SharedPolicies(db, { authorize: () => "service", plan: () => "pro", enrolled: () => true }, () => now.getTime())
    policies.save(tenant, 0, { schedule: { tenantId: tenant, enabled: true, frequency: "daily", time: "01:00", timeZone: "UTC" },
      secondaryId: null, scope: { excluded: [] }, retentionDays: 0 })
    const queue = new CopyQueue(db)
    const tick = (time: string) => runManagedTick({
      policies, queue, store: new LocalBlobStore("unused", [randomBytes(32)]),
      fetch: async () => attempts === 3 && final === "missing" ? new Response(null, { status: 404 }) : Response.json({
        TenantId: tenant, RunId: String(attempts), BackupFolder: backup, AuthMode: "app-only", Coverage: "Complete",
        Status: attempts === 2 ? "CompletedWithWarnings" : final, Failures: attempts === 2 ? 1 : 0,
      }),
      reader: () => ({ mode: "app-only", registrationId: tenant, graph: async () => "", storage: async () => "" }),
      destination: () => { throw new Error("No copies") },
    }, tenant, now = date(time))
    expect((await tick("01:00")).job?.id).toBe("1")
    expect((await tick("01:15")).job?.id).toBe("2")
    expect((await tick("01:30")).reconciled?.status).toBe("Partial")
    expect((await tick("01:45")).job?.id).toBe("3")
    const last = (await tick("02:00")).reconciled
    expect(last?.status).toBe(final === "missing" ? "Failed" : final === "Success" ? "Completed" : "Partial")
    expect(last?.missing).toBe(final === "missing" ? true : undefined)
    expect(policies.claim(tenant, date("02:15"))).toBeNull()
    expect(db.prepare("SELECT attempts,pending_commit FROM schedule_claims").get()).toMatchObject({ attempts: 3, pending_commit: null })
    expect(attempts).toBe(3)
  } finally { wait.mockRestore(); start.mockRestore(); db.close() }
})

it("keeps the slot when a stored run only has a coverage gap, and retries one with failures", async () => {
  const pending = { job: randomUUID(), folder: backup, account: localStorageAccountName(tenant) }
  const record = { TenantId: tenant, RunId: pending.job, BackupFolder: backup, AuthMode: "app-only", Status: "Success" }
  const gap = await committedRun({ readJson: async () => ({ ...record, Coverage: "Incomplete", SkippedTypes: ["Unexpected"] }) }, tenant, pending)
  expect(gap).toMatchObject({ status: "Partial", retry: false })
  const warned = await committedRun({ readJson: async () => ({ ...record, Status: "CompletedWithWarnings" }) }, tenant, pending)
  expect(warned).toMatchObject({ status: "Partial", retry: true })
})
