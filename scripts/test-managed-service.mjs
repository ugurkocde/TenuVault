// Elevated Windows integration test. Use a disposable package and restore any previous build output.
import { generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

if (process.platform !== "win32") throw new Error("Run in an elevated Windows terminal")
if (process.env.TENUVAULT_RELEASE_BUILD || process.env.AZURE_TRUSTED_SIGNING_ENDPOINT) throw new Error("Use an unsigned test build")
const root = join(import.meta.dirname, "..")
const dir = mkdtempSync(join(root, ".service-test-"))
const out = join(root, "out")
const previous = join(dir, "previous")
if (existsSync(out)) renameSync(out, previous)
try {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const tenantId = randomUUID()
  const payload = Buffer.from(JSON.stringify({ v: 2, tenantId, plan: "pro", iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600,
    status: "granted", installId: "isolated-test", act: "fixture" })).toString("base64url")
  const token = payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url")
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const olderVersion = version.split(/[+-]/)[0] + "-nightly.1"
  const policy = { scope: { excluded: [] }, schedule: { tenantId, enabled: false, time: "01:00", timeZone: "UTC", frequency: "daily" },
    secondaryId: null, retentionDays: 30 }
  writeFileSync(join(dir, "example.json"), JSON.stringify({ version, olderVersion, token, request: { action: "ACTION", expected: 0, policy } }))
  // Exercise the same main bundle and fuses with an ephemeral verification key. No runtime override.
  const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false",
    TENUVAULT_LICENSE_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString() }
  const run = (...args) => execFileSync(process.execPath, args, { cwd: root, stdio: "inherit", env })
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
  execFileSync(process.argv.includes("--pwsh") ? "pwsh.exe" : "powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-FixtureRuntime", process.execPath], { stdio: "inherit" })
} finally {
  rmSync(out, { recursive: true, force: true })
  if (existsSync(previous)) renameSync(previous, out)
  rmSync(dir, { recursive: true, force: true })
}
