import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs"
import { parseValues, requireDirectorySync, SecureStore, syncDirectorySync, UnreadableStoreError, writeDurableSync } from "./secure-store"

/** The part of Electron's `safeStorage` the stores use. Electron 46 has no synchronous methods. */
export interface AsyncSafeStorage {
  encryptStringAsync: (text: string) => Promise<Buffer>
  decryptStringAsync: (data: Buffer) => Promise<{ result: string; shouldReEncrypt: boolean }>
}

/** Stands in for `safeStorage` on a development computer without a credential store. */
export const PLAIN_TEXT: AsyncSafeStorage = {
  encryptStringAsync: (text) => Promise.resolve(Buffer.from(text, "utf8")),
  decryptStringAsync: (data) => Promise.resolve({ result: data.toString("utf8"), shouldReEncrypt: false }),
}

/** The credential store refused or did not answer. The saved data may be fine, so starting over is never offered. */
export class LockedStoreError extends Error {
  constructor(cause?: unknown) {
    super("The credential store of the operating system (the Keychain on macOS) did not give TenuVault access. Your saved data was not changed. Allow access, then start TenuVault again.", { cause })
    this.name = "LockedStoreError"
  }
}

/** The file opens, but the save after it, left in `.pending`, is damaged. */
export class DamagedSaveError extends UnreadableStoreError {}

/** How long `published` keeps trying while another program holds the file, in milliseconds between attempts. */
const RETRY_DELAYS = [50, 150, 300, 500, 1000]

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex")

function readOptional(path: string): Buffer | null {
  try {
    return readFileSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

/** Header of a pending save, authenticated together with its encrypted values. */
interface PendingHeader {
  v: 1
  /** SHA-256 of the store file this save replaces, null when there was none. */
  base: string | null
  /** The key of the values below, encrypted by the operating system. */
  key: string
  iv: string
}

/**
 * Encryption by the operating system, plus a key for this run that `safeStorage` has already
 * encrypted. With it a save can be encrypted at once, without waiting for `safeStorage`.
 */
export class OsCrypt {
  private constructor(
    private readonly storage: AsyncSafeStorage,
    private readonly key: Buffer,
    private readonly wrappedKey: string,
  ) {}

  /**
   * Throws LockedStoreError when encryption does not work: `isAsyncEncryptionAvailable` also says yes
   * after a refused Keychain prompt. `refusedPrefix` marks data encrypted with a key that protects nothing.
   */
  static async create(storage: AsyncSafeStorage, refusedPrefix?: string): Promise<OsCrypt> {
    const key = randomBytes(32)
    const text = key.toString("base64")
    try {
      const wrapped = await storage.encryptStringAsync(text)
      const refused = refusedPrefix !== undefined && wrapped.subarray(0, refusedPrefix.length).toString("latin1") === refusedPrefix
      if (!refused && (await storage.decryptStringAsync(wrapped)).result === text) return new OsCrypt(storage, key, wrapped.toString("base64"))
    } catch (error) {
      throw new LockedStoreError(error)
    }
    throw new LockedStoreError()
  }

  async encrypt(text: string): Promise<Buffer> {
    return this.storage.encryptStringAsync(text)
  }

  async decrypt(data: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
    try {
      return await this.storage.decryptStringAsync(data)
    } catch (error) {
      if (error instanceof Error && /temporarily unavailable/i.test(error.message)) throw new LockedStoreError(error)
      throw error
    }
  }

  seal(text: string, base: string | null): Buffer {
    const iv = randomBytes(12)
    const header = Buffer.from(`${JSON.stringify({ v: 1, base, key: this.wrappedKey, iv: iv.toString("base64") } satisfies PendingHeader)}\n`)
    const cipher = createCipheriv("aes-256-gcm", this.key, iv)
    cipher.setAAD(header)
    return Buffer.concat([header, cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()])
  }

  /** The values of a pending save, or null when the store file was saved again after it. Throws for a damaged save, whatever its header says. */
  async unseal(data: Buffer, base: string | null): Promise<string | null> {
    const end = data.indexOf("\n") + 1
    const header = JSON.parse(data.subarray(0, end).toString("utf8")) as PendingHeader
    if (header.v !== 1) throw new Error("unknown version")
    const { result } = await this.decrypt(Buffer.from(header.key, "base64"))
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(result, "base64"), Buffer.from(header.iv, "base64"), { authTagLength: 16 })
    decipher.setAAD(data.subarray(0, end))
    decipher.setAuthTag(data.subarray(-16))
    const text = Buffer.concat([decipher.update(data.subarray(end, -16)), decipher.final()]).toString("utf8")
    return header.base === base ? text : null
  }
}

/**
 * One file encrypted with Electron `safeStorage` (DPAPI on Windows, Keychain on macOS).
 *
 * `safeStorage` only encrypts asynchronously, but callers such as the restore write journals rely
 * on their data being on disk when `save` returns. So a save happens in two steps:
 *
 * 1. `save` writes `<file>.pending`, encrypted with the key of this run.
 * 2. Right after, `safeStorage` encrypts the same text, the file is replaced and `.pending` is removed.
 *
 * The file keeps the format of every earlier version, so an older TenuVault can open it.
 * A `.pending` file left by a crash is used at the next start, but only while the file is still the
 * one it was written against. Otherwise that file is newer, for example because an older version
 * saved in between, and the leftover is dropped. (macOS encrypts the same text to the same bytes, so
 * an older version that ends on exactly the text of that file does not count as newer.)
 */
export class OsFile {
  private readonly pendingPath: string
  /** SHA-256 of the file on disk, null when there is none. */
  private base: string | null = null
  /** Text that is not in the file yet. */
  private unpublished: string | null = null
  private publishing: Promise<void> | null = null

  constructor(
    private readonly path: string,
    private readonly crypt: OsCrypt,
  ) {
    this.pendingPath = `${path}.pending`
  }

  /** The saved text, null when nothing was saved. Throws DamagedSaveError when only `.pending` is unreadable. */
  async read(): Promise<string | null> {
    const file = readOptional(this.path)
    this.base = file && digest(file)
    // First, so that `.pending` is left alone when this start has the wrong key, for example that of another user.
    const saved = file && await this.crypt.decrypt(file)
    const pending = await this.readPending(file !== null)
    if (pending !== null || saved?.shouldReEncrypt) this.unpublished = pending ?? saved!.result
    await this.publish()
    return pending ?? saved?.result ?? null
  }

  /**
   * Returns once the text survives a crash, or throws and leaves the saved text as it was.
   * A caller that must know whether the directory was synced passes its own step and syncs afterwards.
   */
  save(text: string, syncDirectory = syncDirectorySync): void {
    writeDurableSync(this.pendingPath, () => this.crypt.seal(text, this.base), syncDirectory)
    this.unpublished = text
    void this.publish()
  }

  remove(): void {
    // In this order, an end in between leaves a `.pending` that no longer belongs to a file and is
    // dropped. The other way round it would bring back the text from before the last save.
    rmSync(this.path, { force: true })
    this.base = null
    this.unpublished = null
    rmSync(this.pendingPath, { force: true })
  }

  /**
   * Resolves once the file holds the last save, so that an older version would find it too. Wait for
   * it before anything that must not outlive the save: a request that changes a tenant, or a backup
   * encrypted with a key that was just created. Throws when the file cannot be replaced.
   */
  async published(): Promise<void> {
    for (const delay of [...RETRY_DELAYS, null]) {
      while (this.unpublished !== null) {
        await this.publish()
        if (this.publishing === null) break
      }
      if (this.unpublished === null) return
      if (delay !== null) await new Promise((resolve) => setTimeout(resolve, delay))
    }
    throw new Error("TenuVault could not finish saving its data on this computer, so it did not continue. Another program may be using the TenuVault data folder. Try again in a moment.")
  }

  /** Puts a damaged `.pending` aside, so that `read` returns the save before it. */
  dropDamagedSave(): string {
    const kept = `${this.pendingPath}.unreadable-${Date.now()}`
    renameSync(this.pendingPath, kept)
    return kept
  }

  /** Renames the file and a pending save. The pending save goes first: without its file it would be dropped at the next start. */
  moveTo(backup: string): void {
    for (const [from, to] of [[this.pendingPath, `${backup}.pending`], [this.path, backup]] as const) if (existsSync(from)) renameSync(from, to)
    this.unpublished = null
    this.base = null
  }

  private async readPending(hasOlderSave: boolean): Promise<string | null> {
    const pending = readOptional(this.pendingPath)
    if (!pending) return null
    try {
      const text = await this.crypt.unseal(pending, this.base)
      if (text === null) rmSync(this.pendingPath, { force: true })
      return text
    } catch (error) {
      if (!hasOlderSave || error instanceof LockedStoreError) throw error
      throw new DamagedSaveError(this.pendingPath, error)
    }
  }

  /** Brings the file up to date. If that fails the text stays in `.pending` until the next save or start. */
  private publish(): Promise<void> {
    if (this.unpublished === null) return Promise.resolve()
    return this.publishing ??= this.replaceFile()
  }

  private async replaceFile(): Promise<void> {
    // Saves made in the same step are written once.
    await Promise.resolve()
    try {
      while (this.unpublished !== null) {
        const text = this.unpublished
        const data = await this.crypt.encrypt(text)
        // Saved again or removed while waiting: `.pending` already holds the newer state.
        if (text !== this.unpublished) continue
        // Strict, so `.pending` is only removed once the renamed file is certain to stay.
        writeDurableSync(this.path, () => data, requireDirectorySync)
        this.base = digest(data)
        this.unpublished = null
        rmSync(this.pendingPath, { force: true })
      }
    } catch (error) {
      console.warn(`[storage] Could not update ${this.path}; the last save is kept in ${this.pendingPath}:`, error)
      // The file may have been replaced before the failure, and the next save must refer to what is there now.
      try {
        const file = readOptional(this.path)
        this.base = file && digest(file)
      } catch { /* Unreadable right now: the save before this one still refers to the right file. */ }
    } finally {
      this.publishing = null
    }
  }
}

/** The app's SecureStore, encrypted by the operating system through OsFile. */
export class OsStore extends SecureStore {
  private readonly file: OsFile

  constructor(filePath: string, crypt: OsCrypt) {
    // Never used to save or read: `flush` and `unlock` below do that. Reading a store that was not unlocked is refused.
    const locked = () => { throw new UnreadableStoreError(filePath, "not unlocked") }
    super(filePath, { encrypt: locked, decrypt: locked })
    this.file = new OsFile(filePath, crypt)
  }

  /** Decrypts the store. Call it before anything else; it throws UnreadableStoreError like `open`. */
  async unlock(): Promise<void> {
    try {
      const text = await this.file.read()
      this.values = text === null ? {} : parseValues(text)
    } catch (error) {
      if (error instanceof LockedStoreError || error instanceof DamagedSaveError) throw error
      throw new UnreadableStoreError(this.filePath, error)
    }
  }

  /** After DamagedSaveError: opens the save before the damaged one and returns where the damaged one is kept. */
  async unlockOlderSave(): Promise<string> {
    const kept = this.file.dropDamagedSave()
    await this.unlock()
    return kept
  }

  /** See OsFile. */
  published(): Promise<void> {
    return this.file.published()
  }

  protected override moveFile(backup: string): void {
    this.file.moveTo(backup)
  }

  protected override flush(values: Record<string, string>): void {
    this.file.save(JSON.stringify(values))
  }
}
