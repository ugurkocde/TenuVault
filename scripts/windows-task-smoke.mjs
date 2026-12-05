import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { promisify } from "node:util"
import { BackgroundLaunch } from "../src/main/backup/background-launch.ts"

const [expectedSid] = process.argv.slice(2)
const run = promisify(execFile)
const systemRoot = process.env.SystemRoot

async function smoke() {
  assert.equal(process.platform, "win32")
  assert.ok(systemRoot)
  const root = await mkdtemp(join(expectedSid ? process.cwd() : tmpdir(), "Tést Ünïcode & "))
  const executable = join(root, "TenuVault.exe")
  const operations = []
  let canDelete = false
  const exec = async (file, args) => {
    if (expectedSid && win32.basename(file) === "whoami.exe") {
      const { stdout } = await run(file, args, { windowsHide: true, timeout: 30_000 })
      assert.ok(stdout.trim().endsWith(`,"${expectedSid}"`), "Smoke must run as the standard user")
      return { stdout }
    }
    operations.push(args[0])
    assert.ok(canDelete || args[0] !== "/Delete", "Smoke requires an unused task name")
    return run(file, args, { encoding: "buffer", windowsHide: true, timeout: 30_000 })
  }
  const launcher = new BackgroundLaunch({ platform: "win32", packaged: true, executable, data: root, home: root, systemRoot, exec })
  const active = { supported: true, installed: true, active: true }
  const inactive = { supported: true, installed: false, active: false }
  try {
    await writeFile(executable, "")
    assert.deepEqual(await launcher.reconcile(false, false), inactive)
    canDelete = true
    assert.deepEqual(await launcher.reconcile(true, true), active)
    assert.deepEqual(await launcher.reconcile(true, true), active)
    assert.equal(operations.filter(operation => operation === "/Create").length, 1, "The second reconcile must find a current task")
    assert.deepEqual(await launcher.reconcile(false, false), inactive)
    assert.deepEqual(await launcher.reconcile(false, false), inactive)
    assert.equal(operations.filter(operation => operation === "/Delete").length, 1, "The second removal must find the task absent")
  } finally {
    if (canDelete && operations.includes("/Create")) await launcher.reconcile(false, false)
    await rm(root, { recursive: true, force: true })
  }
}

try {
  await smoke()
  const message = "Scheduler smoke passed: installed, current without reinstall, and removed."
  if (expectedSid) await writeFile("result.txt", message)
  console.log(message)
} catch (error) {
  if (expectedSid) await writeFile("result.txt", error.stack ?? String(error))
  throw error
}
