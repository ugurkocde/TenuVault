// Elevated Windows integration test. Use a disposable package and restore any previous build output.
import { generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { spawn, execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { buildSync } from "esbuild"
import { join } from "node:path"

if (process.platform !== "win32") throw new Error("Run in an elevated Windows terminal")
if (process.env.TENUVAULT_RELEASE_BUILD || process.env.AZURE_TRUSTED_SIGNING_ENDPOINT) throw new Error("Use an unsigned test build")
const root = join(import.meta.dirname, "..")
const dir = mkdtempSync(join(root, ".service-test-"))
const out = join(root, "out")
const previous = join(dir, "previous")
const remove = path => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
let prepared = false
try {
  if (existsSync(out)) renameSync(out, previous)
  prepared = true
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const tenantId = randomUUID()
  function grant(seconds) {
    const iat = Math.floor(Date.now() / 1000)
    const payload = Buffer.from(JSON.stringify({ v: 2, tenantId, plan: "pro", iat, exp: iat + seconds,
      status: "granted", installId: "isolated-test", act: "fixture" })).toString("base64url")
    return payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url")
  }
  const token = grant(3600)
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const olderVersion = version.split(/[+-]/)[0] + "-nightly.1"
  const policy = { scope: { excluded: [] }, schedule: { tenantId, enabled: false, time: "01:00", timeZone: "UTC", frequency: "daily" },
    secondaryId: null, retentionDays: 30 }
  writeFileSync(join(dir, "example.json"), JSON.stringify({ version, olderVersion, token, request: { action: "ACTION", expected: 0, policy } }))
  // Exercise the same main bundle and fuses with an ephemeral verification key. No runtime override.
  const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false",
    TENUVAULT_LICENSE_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString() }
  const run = (...args) => execFileSync(process.execPath, args, { cwd: root, stdio: "inherit", env })
  // Check desktop-only boundaries using isolated storage and DNS before packaging.
  run("node_modules/vitest/vitest.mjs", "run", "test/managed-gate.test.ts", "test/managed-webhook.test.ts",
    "-t", "pre-change backup|pins each service delivery")
  run("node_modules/electron-vite/bin/electron-vite.js", "build")
  const pack = (output, ...options) => run("node_modules/electron-builder/cli.js", "--config", "electron-builder.config.cjs", "--win", "--x64",
    "--dir", "--publish", "never", "-c.directories.output=" + output, ...options)
  pack(dir)
  run("scripts/check-fuses.cjs", join(dir, "win-unpacked", "TenuVault.exe"))
  // Use the same numeric Windows version for both packages to exercise prerelease ordering.
  run("scripts/build-managed-service.mjs", join(out, "helper/managed"), olderVersion)
  pack(join(dir, "older"), "-c.extraMetadata.version=" + olderVersion)
  run("scripts/check-fuses.cjs", join(dir, "older", "win-unpacked", "TenuVault.exe"))
  const script = join(dir, "managed-service-smoke.ps1")
  copyFileSync(join(import.meta.dirname, "managed-service-smoke.ps1"), script)
  copyFileSync(join(import.meta.dirname, "managed-service-roles.ps1"), join(dir, "managed-service-roles.ps1"))
  buildSync({ entryPoints: [join(import.meta.dirname, "managed-service-seed.mjs")], bundle: true, platform: "node",
    format: "esm", outfile: join(dir, "seed.mjs") })
  const smoke = spawn(process.argv.includes("--pwsh") ? "pwsh.exe" : "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-FixtureRuntime", process.execPath],
    { cwd: root, stdio: ["pipe", "pipe", "pipe"] })
  // Windows PowerShell signature checks run in child shells with their own
  // progress preferences. Keep error records, including mixed CLIXML frames.
  const diagnostics = createInterface({ input: smoke.stderr })
  diagnostics.on("line", line => {
    const record = line.replace(/#< CLIXML$/, "")
    // PowerShell can append plain error text without a separating newline.
    const frame = record.match(/^<Objs [^>]+><Obj S="progress" [^>]+>.*?<\/Obj><\/Objs>/)?.[0]
    const message = frame && !/ S="(?!progress")/.test(frame) ? record.slice(frame.length) : record
    if (message) console.error(message)
  })
  // Issue a newer short grant only when the worker is ready. Packaging and updates take variable time.
  const output = createInterface({ input: smoke.stdout })
  output.on("line", line => {
    if (line === "REQUEST_SHORT_GRANT") smoke.stdin.end(grant(8) + "\n")
    else console.log(line)
  })
  const [code] = await once(smoke, "close")
  if (code !== 0) throw new Error("Windows service smoke failed: " + code)
} finally {
  try {
    if (prepared) remove(out)
    if (existsSync(previous)) renameSync(previous, out)
  } finally {
    // Preserve the original build if a scanner prevents restoring it.
    if (!existsSync(previous)) remove(dir)
  }
}
