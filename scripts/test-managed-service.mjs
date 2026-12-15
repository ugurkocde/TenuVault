// Opt-in, elevated Windows integration test. The temporary trust root never enters the release output.
import { generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

if (process.platform !== "win32") throw new Error("Run in an elevated Windows terminal")
const dir = mkdtempSync(join(tmpdir(), "tv-service-test-"))
try {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const tenantId = randomUUID()
  const payload = Buffer.from(JSON.stringify({ v: 2, tenantId, plan: "pro", exp: Math.floor(Date.now() / 1000) + 3600,
    status: "granted", installId: "isolated-test", act: "fixture" })).toString("base64url")
  const token = payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url")
  const policy = { scope: { excluded: [] }, schedule: { tenantId, enabled: false, time: "01:00", timeZone: "UTC", frequency: "daily" },
    secondaryId: null, retentionDays: 30 }
  writeFileSync(join(dir, "example.json"), JSON.stringify({ token, request: { action: "ACTION", expected: 0, policy } }))
  execFileSync(process.execPath, [join(import.meta.dirname, "build-managed-service.mjs"), dir], { stdio: "inherit",
    env: { ...process.env, TV_SERVICE_PUBLIC_KEYS: JSON.stringify([publicKey.export({ type: "spki", format: "pem" })]) } })
  const script = join(dir, "managed-service-smoke.ps1")
  copyFileSync(join(import.meta.dirname, "managed-service-smoke.ps1"), script)
  execFileSync(process.argv.includes("--pwsh") ? "pwsh.exe" : "powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { stdio: "inherit" })
} finally { rmSync(dir, { recursive: true, force: true }) }
