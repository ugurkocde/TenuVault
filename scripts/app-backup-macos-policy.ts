// Read the public control exactly as a packaged Mac would, without signing in or starting a capture.
import { requireCaptureEnabled } from "../src/main/app-backup/capture-policy.ts"
import { checkLicensePublicKey, checkRotationLicensePublicKeys, ROTATION_LICENSE_PUBLIC_KEYS } from "./license-public-key.ts"

// The shipped public key. Importing license-canary.ts under Node would also run a paid activation.
const publicKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAh/aEyyt/J6FTGT43Pit8wgz3oJfCAhSmZYfdAMQDzYg=
-----END PUBLIC KEY-----`

async function main() {
  const [version, expectation, ...extra] = process.argv.slice(2)
  const appVersion = version?.replace(/^v/, "")
  if (!appVersion || !/^\d+\.\d+\.\d+(?:-nightly\.\d{14})?$/.test(appVersion) ||
      (expectation !== undefined && expectation !== "--expect-update") || extra.length) {
    throw new Error("Usage: node scripts/app-backup-macos-policy.ts <version or tag> [--expect-update]")
  }
  checkLicensePublicKey(publicKey, true)
  checkRotationLicensePublicKeys(ROTATION_LICENSE_PUBLIC_KEYS, publicKey)
  try {
    await requireCaptureEnabled({
      keys: [publicKey, ...ROTATION_LICENSE_PUBLIC_KEYS], platform: "darwin",
      appVersion, signal: new AbortController().signal,
    })
  } catch (error) {
    // Paused, unavailable, invalid and expired controls must fail even for a negative check.
    if (!expectation || !(error instanceof Error) || !error.message.startsWith("Update TenuVault before starting a new app backup.")) throw error
    console.log(`Signed macOS capture policy requires an update for ${appVersion} as expected.`)
    return
  }
  if (expectation) throw new Error(`The signed macOS capture policy unexpectedly allowed ${appVersion}.`)
  console.log(`Signed macOS capture policy allows ${appVersion}.`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The macOS capture policy check failed.")
  process.exitCode = 1
})
