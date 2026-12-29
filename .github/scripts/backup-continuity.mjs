// Runs only on a fresh hosted runner. Replace the installed app in place, keeping the
// default profile, native credential store and backup folder across all three versions.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { checkContinuity } from "../../scripts/backup-continuity.mjs"

const { RUNNER_TEMP, STABLE: stable, NIGHTLY: nightly, CANDIDATE: candidate, EXPECTED_PUBLISHER } = process.env
const mac = process.platform === "darwin"
assert(process.env.GITHUB_ACTIONS === "true" && (mac || process.platform === "win32"), "Requires a disposable macOS or Windows runner")
assert(stable && nightly && candidate, "Missing a required backup upgrade version")
const data = mac ? join(homedir(), "Library", "Application Support") : process.env.APPDATA
assert(!existsSync(join(data, "TenuVault", "app-state.bin")), "Expected a new installation")
delete process.env.EXPECTED_PUBLISHER

function install(version) {
  console.log(`Installing signed TenuVault ${version}`)
  const suffix = mac ? `mac-${process.arch}.zip` : "win-x64.exe"
  const file = join(RUNNER_TEMP, "installers", `TenuVault-${version}-${suffix}`)
  assert(existsSync(file), `Missing installer for ${version}`)
  const result = mac
    ? spawnSync("bash", ["scripts/nightly-verification/install-macos.sh", file, join(RUNNER_TEMP, "Applications"), "--upgrade-zip"], { encoding: "utf8" })
    : spawnSync("pwsh", ["-NoProfile", "-File", "scripts/nightly-verification/install-windows.ps1", "-Downloads", file, "-ExpectedPublisher", EXPECTED_PUBLISHER, "-UpgradeExe"], { encoding: "utf8" })
  if (result.error) throw result.error
  console.log(result.stdout)
  if (result.stderr) console.error(result.stderr)
  assert.equal(result.status, 0, `Could not verify and install ${version}`)
  const path = result.stdout.trim().split(/\r?\n/).at(-1)
  assert(isAbsolute(path) && existsSync(path), "Missing installed executable")
  return path
}

await checkContinuity({ candidate, stable, nightly, install, defaultProfile: true })
