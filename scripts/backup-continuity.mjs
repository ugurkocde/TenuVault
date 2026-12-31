/**
 * Exercise the installed app through its normal local backup, history and download routes.
 * The release job supplies signed installers. A single packaged build can also be exercised
 * with TENUVAULT_SMOKE_APP=<executable> node scripts/backup-continuity.mjs.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { pathToFileURL } from "node:url"
import { createJiti } from "jiti"
import JSZip from "jszip"
import { launch, sleep } from "./nightly-verification/app.mjs"
import { disableAutoUpdate, RUN_SWITCH } from "./smoke-update-policy.mjs"

// No tenant connection or Graph objects. The app creates a real encrypted ownership marker
// and manifest. The frozen 0.5.x test separately exercises snapshots with policy contents.
const { INTUNE_TYPES } = await createJiti(import.meta.url).import("../src/shared/intune/registry.ts")
const excluded = INTUNE_TYPES.map(type => type.folder)
assert(excluded.length > 0)

function scenario(name, profile) {
  const tenantId = randomUUID()
  const request = {
    tenantId, appId: randomUUID(), clientSecret: "tenuvault-desktop-delegated-auth",
    subscriptionId: "local", resourceGroupName: "local", storageAccountName: `tvlocal-${tenantId}`,
  }
  return { name, profile, request, backups: [], files: new Map() }
}

async function post(app, route, body) {
  const [status, bytes] = await app.evaluate(`fetch("/api/${route}", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(${JSON.stringify(body)})
  }).then(async r => [r.status, Array.from(new Uint8Array(await r.arrayBuffer()))])`)
  assert.equal(status, 200, `${route} returned HTTP ${status}`)
  const data = Buffer.from(bytes)
  return route === "download-backup" ? data : JSON.parse(data.toString())
}

async function saveBackup(app, run) {
  const { jobId } = await post(app, "backup/start", { ...run.request, scope: { excluded } })
  assert(jobId, "No backup job was started")
  for (let attempt = 0; attempt < 120; attempt++) {
    const job = await post(app, "backup/status", { jobId })
    if (job.isComplete) {
      assert(job.isSuccessful && job.backupFolder, `Backup ended with ${job.status}`)
      run.backups.push({ id: job.backupFolder, jobId })
      return
    }
    await sleep(250)
  }
  throw new Error("Backup did not finish")
}

const inventoryProblem = (app, run) =>
  app.evaluate(`window.tenuvault.backups.inventoryProblem(${JSON.stringify(run.request.tenantId)})`)

export async function verifyHistory(app, run) {
  const { request, backups } = run
  assert.equal(await inventoryProblem(app, run), null, "The backup folder contains unreadable files")
  for (const summary of [false, true]) {
    const history = await post(app, "list-backups", { ...request, summary })
    assert(!history.warnings?.length && !history.damagedFiles && !history.unreadableBackups, "Backup History reported damage")
    assert.deepEqual(history.backups.map(row => [row.id, row.status]).sort(), backups.map(row => [row.id, "Success"]).sort(), "Backup History changed")
  }
  for (const backup of backups) {
    const data = await post(app, "download-backup", { ...request, backupId: backup.id })
    const archive = await JSZip.loadAsync(data, { checkCRC32: true })
    const json = async name => JSON.parse(await archive.file(name).async("string"))
    const metadata = await json("metadata.json")
    assert.equal(metadata.RunId, backup.jobId)
    assert.equal(metadata.TenantId, request.tenantId)
    assert.equal(metadata.Status, "Success")
    assert.deepEqual(metadata.Scope.Included, [])
    assert.deepEqual(await json("tenuvault-manifest.json"), { version: 1, sourceTenantId: request.tenantId, backupId: backup.id })
    backup.original ??= metadata
    assert.deepEqual(metadata, backup.original, `Downloaded metadata changed for ${backup.id}`)
  }
}

// Check the ciphertext itself, independently of what the app reports or caches.
function verifyFiles(run, added) {
  if (run.profile) {
    const state = readFileSync(join(run.profile, "app-state.bin"))
    assert(state.length && !state.includes("backup.keyring"), "Missing or unencrypted app state")
  }
  const dir = join(run.account, "intune-backups")
  const files = readdirSync(dir).filter(name => name.endsWith(".tvb"))
  assert.equal(files.length, run.files.size + (added ? 2 : 0), "Expected one owner and one manifest per backup")
  for (const name of run.files.keys()) assert(files.includes(name), `Missing encrypted backup file ${name}`)
  for (const name of files) {
    const data = readFileSync(join(dir, name))
    assert.equal(data.subarray(0, 4).toString(), "TVB2")
    if (run.files.has(name)) assert(data.equals(run.files.get(name)), `Rewritten encrypted backup file ${name}`)
    else run.files.set(name, data)
  }
}

export async function checkContinuity({ candidate, stable, nightly, install, defaultProfile = false }) {
  assert(candidate && Boolean(stable) === Boolean(nightly), "Supply both prior releases or just the packaged candidate")
  assert.notEqual(process.env.NIGHTLY_VERIFY_MOCK_KEYCHAIN, "1", "Backup continuity requires the OS credential store")
  const root = mkdtempSync(join(tmpdir(), "tenuvault-backup-"))
  const direct = scenario("stable", join(root, "stable"))
  const channel = scenario("nightly", defaultProfile ? null : join(root, "nightly"))
  const clean = scenario("clean", join(root, "clean"))
  const policy = await disableAutoUpdate()
  async function visit(executable, version, run, write) {
    console.log(`Checking ${run.name} profile on ${version} (${write ? "save" : "restart"})`)
    const app = await launch(executable, run.profile, root, {
      expectedVersion: version, updatesManaged: process.platform !== "linux",
      extraArgs: policy.token ? [`${RUN_SWITCH}=${policy.token}`] : [],
    })
    try {
      assert(await app.waitFor('Boolean(window.tenuvault?.backups && document.getElementById("root")?.childElementCount)'), "The renderer did not start")
      const { keyFingerprint, localFolder } = await app.evaluate("window.tenuvault.backups.settings()")
      assert(keyFingerprint && isAbsolute(localFolder), "Missing backup key or folder")
      if (!run.account) {
        const account = join(localFolder, run.request.storageAccountName)
        assert(!existsSync(account), "Synthetic tenant folder already exists")
        run.account = account
        run.fingerprint = keyFingerprint
      }
      assert.equal(join(localFolder, run.request.storageAccountName), run.account, "The backup folder changed")
      assert(keyFingerprint === run.fingerprint, "The backup key changed")
      // The same files must trigger the Settings warning from a profile without the key.
      // Reopen the original profile afterwards to prove the warning did not change them.
      if (run === clean && channel.account) {
        assert(keyFingerprint !== channel.fingerprint, "A fresh profile reused another profile's backup key")
        assert(await inventoryProblem(app, channel), "A fresh profile failed to warn about the missing backup key")
      }
      if (run.backups.length) await verifyHistory(app, run)
      if (write) {
        await saveBackup(app, run)
        await verifyHistory(app, run)
      }
    } finally {
      await app.close()
    }
    verifyFiles(run, write)
    console.log(`Verified ${run.backups.length} backup(s) and ${run.files.size} encrypted files`)
  }

  try {
    assert(!policy.error, policy.error)
    if (stable) {
      const first = await install(stable)
      await visit(first, stable, direct, true)
      await visit(first, stable, channel, true)
      await visit(await install(nightly), nightly, channel, true)
    }
    const current = await install(candidate)
    const runs = stable ? [direct, channel, clean] : [clean]
    for (const run of runs) await visit(current, candidate, run, true)
    for (const run of runs) await visit(current, candidate, run, false)
  } finally {
    if (!policy.restore()) process.exitCode = 1
    for (const run of [direct, channel, clean]) {
      if (run.account) rmSync(run.account, { recursive: true, force: true, maxRetries: 5 })
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const executable = process.env.TENUVAULT_SMOKE_APP
  assert(executable, "Set TENUVAULT_SMOKE_APP to the packaged executable")
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)))
  await checkContinuity({ candidate: version, install: () => executable })
}
