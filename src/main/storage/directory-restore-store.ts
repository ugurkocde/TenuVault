import { createHash } from "node:crypto"
import { mkdirSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { OsFile, type OsCrypt } from "./os-store"
import { requireDirectorySync, type KeyValueStore } from "./secure-store"
import { RestoreSafetyError } from "../../shared/intune/restore-guards"

export interface PartitionedRestoreStore extends KeyValueStore { readonly partitioned: true }

const RECORD_FILE = /^([\da-f]{64}\.bin)(?:\.pending)?$/
/** How many records are read at the same time at startup. */
const READERS = 32

/** `text` is undefined for a record that could not be decrypted. */
interface StoredRecord { file: OsFile; text: string | undefined }

/**
 * One encrypted file per record, so saving a batch never rewrites the full directory history.
 * Records are decrypted once in `open`, because `safeStorage` has no synchronous decryption.
 * Send barriers must fail closed, so a failed directory sync fails the save.
 */
export class DirectoryRestoreStore implements PartitionedRestoreStore {
  readonly partitioned = true as const
  private readonly records = new Map<string, StoredRecord>()
  /** Saved since `published` last succeeded. */
  private readonly saved = new Set<OsFile>()

  private constructor(private readonly directory: string, private readonly crypt: OsCrypt) {
    const first = mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (first) for (let current = directory; ; current = dirname(current)) {
      requireDirectorySync(current)
      if (current === dirname(first) || current === dirname(current)) break
    }
  }

  static async open(directory: string, crypt: OsCrypt): Promise<DirectoryRestoreStore> {
    const store = new DirectoryRestoreStore(directory, crypt)
    const names = [...new Set(readdirSync(directory).flatMap(name => RECORD_FILE.exec(name)?.[1] ?? []))].values()
    await Promise.all(Array.from({ length: READERS }, async () => {
      for (const name of names) await store.load(name)
    }))
    return store
  }

  private async load(name: string): Promise<void> {
    const file = new OsFile(join(this.directory, name), this.crypt)
    let text: string | null | undefined
    try { text = await file.read() } catch (error) { console.warn(`[storage] Could not read directory restore record ${name}:`, error) }
    if (text !== null) this.records.set(name, { file, text })
  }

  private name(key: string): string {
    if (!key.startsWith("restore.directory.")) throw new RestoreSafetyError("This store accepts directory restore records only.")
    return createHash("sha256").update(key).digest("hex") + ".bin"
  }

  get(key: string): string | null {
    const saved = this.records.get(this.name(key))
    if (!saved) return null
    try {
      const record = JSON.parse(saved.text ?? "")
      if (record.key !== key || typeof record.value !== "string") throw new Error("Invalid record")
      return record.value
    } catch { throw new RestoreSafetyError("Directory restore history could not be verified. No write was sent.") }
  }

  set(key: string, value: string): void {
    const name = this.name(key), text = JSON.stringify({ key, value })
    const file = this.records.get(name)?.file ?? new OsFile(join(this.directory, name), this.crypt)
    file.save(text, () => {})
    // The record is on disk from here on, so it is what `get` reports even if the sync below fails.
    this.records.set(name, { file, text })
    this.saved.add(file)
    requireDirectorySync(this.directory)
  }

  /** See OsFile. */
  async published(): Promise<void> {
    await Promise.all([...this.saved].map(async file => {
      await file.published()
      this.saved.delete(file)
    }))
  }

  delete(key: string): void {
    const name = this.name(key)
    this.records.get(name)?.file.remove()
    requireDirectorySync(this.directory)
    this.records.delete(name)
  }
}
