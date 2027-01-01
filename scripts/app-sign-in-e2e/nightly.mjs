/**
 * Runs the app sign-in test for the newest nightly once, on the computers at home:
 *
 *   node scripts/app-sign-in-e2e/nightly.mjs <config.json> [tag]
 *
 * A timer starts it (README.md). It does nothing when the newest nightly already has a result.
 * The result is the commit status "App sign-in end to end" on the nightly's commit, which the
 * stable release gate reads. A failure is tried once more, because Microsoft's pages and the home
 * network are not always there, and is then emailed. The repository is public, so the status names
 * the failed check and nothing else; the log stays on this computer.
 */
import { createHash } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const STATUS_CONTEXT = "App sign-in end to end"
const REPOSITORY = "ugurkocde/TenuVault"
const NIGHTLY = /^v\d+\.\d+\.\d+-nightly\.\d{14}$/

/** The newest nightly of a list of releases, by the time in its tag. */
export function newestNightly(releases) {
  const time = (release) => release.tag_name.slice(-14)
  return releases.filter((release) => NIGHTLY.test(release.tag_name) && release.prerelease && !release.draft)
    .sort((a, b) => time(b).localeCompare(time(a)))[0] ?? null
}

/** Whether the nightly still needs a run: it has no result, or a run that began long ago never recorded one. */
export function needsRun(statuses, tag, now = Date.now()) {
  // GitHub lists the newest status first. Two nightlies can share a commit, so the tag decides.
  const latest = statuses.find((status) => status.context === STATUS_CONTEXT && status.description?.startsWith(`${tag}:`))
  if (!latest) return true
  return latest.state === "pending" && now - Date.parse(latest.created_at) > 3 * 3_600_000
}

// Partial runs and license recovery are useful for diagnosis, but cannot certify a nightly.
export function checkTargets(targets, recover) {
  if (recover) throw new Error("Use run.mjs directly for license recovery.")
  if (!Array.isArray(targets) || targets.some(target => target?.os === "windows" && target.disposable !== true)) {
    throw new Error("App sign-in needs a dedicated, disposable Windows target.")
  }
  for (const [os, required] of [["windows", ["generated", "tpm", "managedIdentity"]], ["macos", ["generated"]]]) {
    const covers = targets.some(target => target?.os === os && Array.isArray(target.credentials) && required.every(kind => target.credentials.includes(kind)))
    if (!covers) throw new Error(`The ${os} target is missing or does not test all required Backup Reader credentials.`)
  }
}

/** What a run's output says, for a status everyone can read. */
export function outcome(code, output) {
  const checks = output.split("\n").flatMap((line) => /^(ok  |FAIL) (.+?) \(\d+ ms\)/.exec(line)?.slice(1, 3).join("|") ?? [])
  const failed = checks.filter((check) => check.startsWith("FAIL")).map((check) => check.split("|")[1])
  if (code === 0 && failed.length === 0 && checks.length > 0 && output.trimEnd().endsWith("App sign-in works end to end.")) {
    return { state: "success", text: `${checks.length} checks passed on Windows and macOS` }
  }
  return { state: "failure", text: failed.length ? `failed: ${failed[0]}${failed.length > 1 ? ` and ${failed.length - 1} more` : ""}` : "the test did not finish" }
}

const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64e6 })
const log = (text) => console.log(`${new Date().toISOString()} ${text}`)

function setStatus(sha, state, description) {
  gh("api", `repos/${REPOSITORY}/statuses/${sha}`, "-f", `state=${state}`, "-f", `context=${STATUS_CONTEXT}`, "-f", `description=${description.slice(0, 140)}`)
}

/** Downloads what the computers install and checks it against the digests GitHub lists. */
function download(release, folder) {
  const wanted = release.assets.filter((asset) => /-(mac-arm64\.zip|win-x64\.exe)$/.test(asset.name))
  if (wanted.length !== 2) throw new Error(`${release.tag_name} does not have both installers.`)
  for (const asset of wanted) {
    const path = join(folder, asset.name)
    const digest = () => { try { return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}` } catch { return "" } }
    if (digest() !== asset.digest) gh("release", "download", release.tag_name, "-R", REPOSITORY, "-D", folder, "-p", asset.name, "--clobber")
    if (!asset.digest || digest() !== asset.digest) throw new Error(`${asset.name} does not match the digest GitHub lists.`)
  }
}

async function email(config, subject, text) {
  if (!config.email) return
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST", signal: AbortSignal.timeout(60_000), body: JSON.stringify({ from: config.email.from, to: [config.email.to], subject, text }),
    headers: { Authorization: `Bearer ${readFileSync(config.email.keyFile, "utf8").trim()}`, "Content-Type": "application/json", "User-Agent": "tenuvault-app-sign-in-e2e/1.0" },
  })
  if (!response.ok) log(`The email was not sent: ${response.status}`)
}

async function main() {
  const [configPath, wantedTag] = process.argv.slice(2)
  if (!configPath) throw new Error("Usage: nightly.mjs <config.json> [tag]")
  const home = dirname(resolve(configPath))
  const config = JSON.parse(readFileSync(configPath, "utf8"))
  const releases = JSON.parse(gh("api", `repos/${REPOSITORY}/releases?per_page=30`))
  const release = wantedTag ? releases.find((entry) => entry.tag_name === wantedTag && NIGHTLY.test(entry.tag_name)) : newestNightly(releases)
  if (!release) throw new Error("There is no such nightly.")
  const tag = release.tag_name
  const sha = JSON.parse(gh("api", `repos/${REPOSITORY}/commits/${tag}`)).sha
  if (!wantedTag && !needsRun(JSON.parse(gh("api", `repos/${REPOSITORY}/commits/${sha}/statuses?per_page=100`)), tag)) return

  // One run at a time: they share the test tenant's reader and policy.
  const lock = join(home, "run.lock")
  let handle
  try { handle = openSync(lock, "wx") } catch {
    const owner = Number(readFileSync(lock, "utf8"))
    try { process.kill(owner, 0); log("Another run is active."); return } catch { rmSync(lock, { force: true }); handle = openSync(lock, "wx") }
  }
  writeFileSync(handle, String(process.pid))
  closeSync(handle)
  let result = { state: "error", text: "the test could not start" }
  let output = ""
  let startingTargets = false
  try {
    log(`Testing ${tag}`)
    setStatus(sha, "pending", `${tag}: running`)
    checkTargets(config.targets, process.env.APP_SIGN_IN_E2E_RECOVER)
    const root = join(home, "installers")
    const installers = join(root, tag)
    mkdirSync(installers, { recursive: true })
    for (const old of readdirSync(root)) if (old !== tag) rmSync(join(root, old), { recursive: true, force: true })
    download(release, installers)
    startingTargets = true
    if (config.before) execFileSync(resolve(home, config.before[0]), config.before.slice(1), { stdio: "inherit", timeout: 300_000 })
    for (let attempt = 1; attempt <= 2 && result.state !== "success"; attempt++) {
      const run = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "run.mjs"), resolve(configPath), tag, installers], { encoding: "utf8", timeout: 90 * 60_000, maxBuffer: 64e6 })
      output += `Attempt ${attempt}\n${run.stdout}\n${run.stderr}\n`
      result = outcome(run.status, run.stdout ?? "")
      log(`Attempt ${attempt}: ${result.text}`)
    }
  } catch (error) {
    output += `${error?.stack ?? error}\n`
    log(error?.message ?? error)
  } finally {
    if (startingTargets && config.after) spawnSync(resolve(home, config.after[0]), config.after.slice(1), { stdio: "inherit", timeout: 300_000 })
    mkdirSync(join(home, "logs"), { recursive: true })
    writeFileSync(join(home, "logs", `${tag}.log`), output)
    rmSync(lock, { force: true })
  }
  setStatus(sha, result.state, `${tag}: ${result.text}`)
  if (result.state !== "success") {
    await email(config, `TenuVault nightly: app sign-in test ${result.state === "failure" ? "failed" : "did not run"}`, `${tag}\n\n${result.text}\n\nThe log is on ${config.computer ?? "the test computer"}: ${join(home, "logs", `${tag}.log`)}\n\n${output.split("\n").filter((line) => /^(ok  |FAIL|- )/.test(line)).join("\n").slice(-4000)}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
