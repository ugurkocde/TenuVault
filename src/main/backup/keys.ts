import { createHash, randomBytes } from "node:crypto"
import type { KeyValueStore } from "../storage/secure-store"

const KEYRING = "backup.keyring"
const EXPORTED_KEY = "backup.recovery-exported"
const EXPORTED_BUNDLE = "backup.recovery-bundle"
const RECOVERY_PREFIX = "TVK1."
const BUNDLE_PREFIX = "TVK2."

function encodeBundle(keys: Buffer[]): string {
  return BUNDLE_PREFIX + keys.map((key) => key.toString("base64url")).join(".")
}

function bundleDigest(bundle: string): string {
  return createHash("sha256").update(bundle).digest("hex")
}

/**
 * Encryption keys for backups stored on this device.
 *
 * The master key is random and lives in the app's encrypted store (DPAPI / Keychain).
 * Admins can export the entire keyring as a versioned recovery bundle to read the backups on another device or
 * after reinstalling. Importing a recovery key makes it the current key and keeps the
 * previous ones, so no existing backup becomes unreadable.
 */
export class BackupKeys {
  constructor(private readonly store: KeyValueStore) {}

  /** Current key first. Creates the first key on demand. */
  keyring(): Buffer[] {
    const stored = this.read()
    if (stored.length > 0) return stored
    const key = randomBytes(32)
    this.write([key])
    return [key]
  }

  /** Read-only: browsing a source folder must never mint new encryption keys. */
  existingKeyring(): Buffer[] { return this.read() }

  exportRecoveryKey(): string {
    return encodeBundle(this.keyring())
  }

  /** Capture the file and its receipt together. An import can finish while the file is being saved. */
  prepareRecoveryExport() {
    const keys = this.keyring()
    const fingerprint = this.keyFingerprint(keys[0]!)
    const recoveryKey = encodeBundle(keys)
    return {
      fingerprint, recoveryKey,
      record: { [EXPORTED_KEY]: fingerprint, [EXPORTED_BUNDLE]: bundleDigest(recoveryKey) },
    }
  }

  importRecoveryKey(recoveryKey: string): void {
    const trimmed = recoveryKey.trim()
    const encoded = trimmed.startsWith(BUNDLE_PREFIX)
      ? trimmed.slice(BUNDLE_PREFIX.length).split(".")
      : trimmed.startsWith(RECOVERY_PREFIX) ? [trimmed.slice(RECOVERY_PREFIX.length)] : []
    // Buffer's decoder accepts malformed base64. Require a canonical 32-byte key.
    if (encoded.length === 0 || encoded.some((value) =>
      !/^[A-Za-z0-9_-]{43}$/.test(value) || Buffer.from(value, "base64url").toString("base64url") !== value,
    )) {
      throw new Error("This is not a TenuVault recovery key. Use a TVK2 bundle or a legacy TVK1 key.")
    }
    const keys = [...new Set([...encoded, ...this.read().map((key) => key.toString("base64url"))])]
    this.write(keys.map((key) => Buffer.from(key, "base64url")))
  }

  /** Short, non-secret identifier so admins can tell keys apart. */
  fingerprint(): string {
    return this.keyFingerprint(this.keyring()[0]!)
  }

  /** Checking readiness must never create a new key or return a key identifier to a client. */
  recoveryExportRecorded(coverage: "all" | "current" = "all"): boolean | null {
    const keys = this.existingKeyring()
    if (!keys.length) return null
    if (this.store.get(EXPORTED_KEY) !== this.keyFingerprint(keys[0]!)) return false
    // Older versions only recorded the active key. That covers a single-key profile and
    // new secondary copies, but cannot prove that the export includes every older key.
    return coverage === "current" || keys.length === 1 || this.store.get(EXPORTED_BUNDLE) === bundleDigest(encodeBundle(keys))
  }

  private keyFingerprint(key: Buffer): string {
    return createHash("sha256").update(key).digest("hex").slice(0, 12).toUpperCase().replace(/(.{4})(?!$)/g, "$1-")
  }

  private read(): Buffer[] {
    const value = this.store.get(KEYRING)
    if (value === null) return []
    try {
      const parsed: unknown = JSON.parse(value)
      if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((key) =>
        typeof key !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, "base64").toString("base64") !== key,
      )) throw new Error("Invalid keyring")
      return parsed.map((key: string) => Buffer.from(key, "base64"))
    } catch {
      throw new Error("The stored backup encryption keyring is malformed. TenuVault will not replace it. Recover the original app-state.bin before continuing.")
    }
  }

  private write(keys: Buffer[]): void {
    this.store.set(KEYRING, JSON.stringify(keys.map((k) => k.toString("base64"))))
  }
}
