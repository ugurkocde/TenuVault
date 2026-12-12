import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { openRunJournal } from "../lib/run-journal.mjs"

/** @import { JournalEvent, RecoveryTarget } from "../types.ts" */

const scope = "00000000-0000-0000-0000-000000000001"
const copy = { scope, id: "00000000-0000-0000-0000-000000000002" }
const existing = { scope, id: "00000000-0000-0000-0000-000000000003" }
const before = { setting: "baseline", assignments: [] }

/** @param {import("node:test").TestContext} t */
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "video-journal-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, "run.json")
  const journal = openRunJournal(file)
  return { dir, file, journal }
}

/** @param {ReturnType<typeof openRunJournal>} journal */
function recordWrites(journal) {
  journal.append({ type: "begin-update", stepId: "restore", resource: existing, before })
  journal.append({ type: "verified", stepId: "restore" })
  journal.append({ type: "begin-create", stepId: "copy", scope })
  journal.append({ type: "owned", stepId: "copy", resource: copy })
}

/** @type {RecoveryTarget[]} */
const targets = [
  { stepId: "restore", kind: "rollback", resource: existing, before },
  { stepId: "copy", kind: "cleanup", resource: copy },
]

test("append-only journal persists exact scoped IDs, pre-change state, status, and a halt across reload", async t => {
  const { dir, file, journal } = await setup(t)
  assert.equal(journal.halted, false)
  recordWrites(journal)
  const beforeFailure = JSON.parse(await readFile(file, "utf8"))
  journal.append({ type: "failed", stepId: "copy", reason: "Verification was incomplete." })
  assert.equal(journal.halted, true)
  assert.deepEqual(await readdir(dir), ["run.json"])

  const reloaded = openRunJournal(file)
  assert.equal(reloaded.halted, true)
  assert.deepEqual(reloaded.events.slice(0, -1), beforeFailure.events)
  assert.deepEqual(reloaded.outstandingCleanup(), { targets, unresolvedCreates: [] })
  assert.throws(() => reloaded.append({ type: "begin-create", stepId: "later", scope }), { code: "JOURNAL_HALTED" })
  assert.throws(() => reloaded.append({ type: "begin-update", stepId: "later", resource: existing, before }), { code: "JOURNAL_HALTED" })
  assert.throws(() => reloaded.append({ type: "verified", stepId: "copy" }), { code: "JOURNAL_INVALID_TRANSITION" })
  assert.deepEqual(openRunJournal(file).events, reloaded.events)
})

test("exact-ID recovery verifies absence and restored state independently after a failure", async t => {
  const { file, journal } = await setup(t)
  recordWrites(journal)
  journal.append({ type: "failed", stepId: "copy", reason: "Live read interrupted." })
  const results = await journal.verifyRecovery(async target => {
    if (target.kind === "cleanup") return { status: "absent", resource: target.resource }
    return { status: "present", resource: target.resource, state: before }
  })
  assert.deepEqual(results, { verified: targets, cleanupCandidates: [], unverified: [], unresolvedCreates: [] })
  const reloaded = openRunJournal(file)
  assert.deepEqual(reloaded.outstandingCleanup(), { targets: [], unresolvedCreates: [] })
  assert.deepEqual(reloaded.events.slice(-2).map(event => event.type), ["rollback-verified", "cleanup-verified"])
  assert.equal(reloaded.halted, true)
})

test("recovery refuses unowned IDs and never reads or suggests deleting mismatched resources", async t => {
  const { journal } = await setup(t)
  recordWrites(journal)
  const [rollback, cleanup] = targets
  let reads = 0
  /** @param {RecoveryTarget} target */
  const readBack = async target => {
    reads++
    return /** @type {const} */ ({ status: "present", resource: target.resource, owned: true })
  }
  for (const target of [
    { ...cleanup, resource: existing },
    { ...cleanup, resource: { ...copy, scope: "other-scope" } },
    { ...rollback, kind: /** @type {const} */ ("cleanup") },
    { ...cleanup, stepId: "unrecorded" },
  ]) {
    await assert.rejects(journal.verifyRecovery(readBack, [cleanup, target]), { code: "RECOVERY_TARGET_NOT_RECORDED" })
  }
  assert.equal(reads, 0)
  const result = await journal.verifyRecovery(readBack, [cleanup])
  assert.deepEqual(result.cleanupCandidates, [cleanup])
  assert.deepEqual(result.verified, [])
  assert.deepEqual(journal.outstandingCleanup().targets, targets)

  // Caller-supplied rollback data cannot replace the original pre-change state.
  assert.deepEqual((await journal.verifyRecovery(async target => ({
    status: "present", resource: target.resource, state: {},
  }), [{ ...rollback, kind: "rollback", before: {} }])).unverified, [rollback])
})

test("inconclusive, rejected, mismatched and unowned read-backs stay outstanding and are read only once", async t => {
  const { journal } = await setup(t)
  recordWrites(journal)
  const [rollback, cleanup] = targets
  for (const observed of /** @type {const} */ ([
    { status: "inconclusive" },
    { status: "absent", resource: existing },
    { status: "absent", resource: { ...copy, scope: "other-scope" } },
    { status: "present", resource: copy },
    { status: "present", resource: existing, owned: true },
  ])) {
    let calls = 0
    const result = await journal.verifyRecovery(async () => { calls++; return observed }, [cleanup])
    assert.equal(calls, 1)
    assert.deepEqual(result, { verified: [], cleanupCandidates: [], unverified: [cleanup], unresolvedCreates: [] })
  }
  assert.deepEqual((await journal.verifyRecovery(async () => { throw new Error("read unavailable") }, [rollback])).unverified, [rollback])
  assert.deepEqual((await journal.verifyRecovery(async () => ({ status: "absent", resource: existing }), [rollback])).unverified, [rollback])
  assert.deepEqual(journal.outstandingCleanup().targets, targets)
})

test("an interrupted create is visible without inventing a cleanup ID", async t => {
  const { file, journal } = await setup(t)
  journal.append({ type: "begin-create", stepId: "copy", scope })
  journal.append({ type: "failed", stepId: "copy", reason: "Create result unknown." })
  const reloaded = openRunJournal(file)
  const result = await reloaded.verifyRecovery(async () => assert.fail("Unresolved creates have no exact ID"))
  assert.deepEqual(result.unresolvedCreates, [{ stepId: "copy", scope }])
  assert.deepEqual(result.cleanupCandidates, [])
  reloaded.append({ type: "owned", stepId: "copy", resource: copy })
  assert.deepEqual(reloaded.outstandingCleanup(), { targets: [targets[1]], unresolvedCreates: [] })
})

test("corruption, stale writers, and unverifiable transitions cannot overwrite valid journal entries", async t => {
  const { file, journal } = await setup(t)
  const stale = openRunJournal(file)
  recordWrites(journal)
  assert.throws(() => stale.append({ type: "begin-create", stepId: "later", scope }), { code: "JOURNAL_CHANGED" })
  await assert.rejects(stale.verifyRecovery(async () => assert.fail("Stale journal must stop before reading")), { code: "JOURNAL_CHANGED" })
  for (const event of /** @type {const} */ ([
    { type: "begin-create", stepId: "copy", scope },
    { type: "owned", stepId: "restore", resource: existing },
    { type: "owned", stepId: "copy", resource: existing },
  ])) {
    assert.throws(() => journal.append(event), { code: "JOURNAL_INVALID_TRANSITION" })
  }
  const fabricated = /** @type {JournalEvent} */ ({ type: "cleanup-verified", stepId: "copy" })
  assert.throws(() => Reflect.apply(journal.append, journal, [fabricated]), { code: "JOURNAL_READBACK_REQUIRED" })
  assert.equal(openRunJournal(file).events.length, 4)
  await writeFile(file, '{"version":1,"events":[{"type":"verified","stepId":"unknown"}]}')
  assert.throws(() => openRunJournal(file), { code: "JOURNAL_UNREADABLE" })
})

test("recovery discards read-back if another writer changes the journal while it is in flight", async t => {
  const { file, journal } = await setup(t)
  recordWrites(journal)
  await assert.rejects(journal.verifyRecovery(async target => {
    const other = openRunJournal(file)
    other.append({ type: "failed", stepId: "copy", reason: "Capture stopped while reconciling." })
    return { status: "present", resource: target.resource, owned: true }
  }, [targets[1]]), { code: "JOURNAL_CHANGED" })
  const reloaded = openRunJournal(file)
  assert.equal(reloaded.halted, true)
  assert.deepEqual(reloaded.outstandingCleanup().targets, targets)
})

test("journal writer lock refuses concurrent append and keeps the existing log intact", async t => {
  const { file, dir, journal } = await setup(t)
  recordWrites(journal)
  const lock = file + ".lock"
  await writeFile(lock, "", { flag: "wx" })
  assert.throws(() => journal.append({ type: "verified", stepId: "copy" }), { code: "JOURNAL_LOCKED" })
  assert.deepEqual((await readdir(dir)).sort(), ["run.json", "run.json.lock"])
  assert.equal(openRunJournal(file).events.length, 4)
  await rm(lock)
  journal.append({ type: "verified", stepId: "copy" })
  assert.equal(openRunJournal(file).events.at(-1)?.type, "verified")
})
