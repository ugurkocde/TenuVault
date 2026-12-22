import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createContext, Script } from "node:vm"
import { LockedStoreError, type Cipher } from "./secure-store"

/** The part of Electron's `safeStorage` the stores use. Electron 46 has no synchronous methods. */
export interface AsyncSafeStorage {
  encryptStringAsync: (text: string) => Promise<Buffer>
  decryptStringAsync: (data: Buffer) => Promise<{ result: string }>
}

/** The credential store answered later than the stores need. Like every LockedStoreError it says nothing about the saved data. */
export class LateResultError extends LockedStoreError {
  override readonly name = "LateResultError"
}

/** Whether any store in the profile was saved with encryption. Without it, a store is plain JSON (development only). */
export function hasEncryptedStores(userData: string): boolean {
  const records = join(userData, "directory-restore")
  const files = [
    ...["app-state.bin", "token-cache.bin", "workspace.bin", "drift-results.bin"].map((name) => join(userData, name)),
    ...(existsSync(records) ? readdirSync(records).filter((name) => name.endsWith(".bin")).map((name) => join(records, name)) : []),
  ]
  return files.some((file) => existsSync(file) && readFileSync(file).subarray(0, 1).toString() !== "{")
}

type Outcome<T> = { value: T } | { error: unknown } | null

// A context with its own microtask queue, which Node empties before `runInContext` returns
// (`microtaskMode`, see the Node documentation of `vm`). Only the two callbacks below ever run in it.
const context = createContext({ call: null }, { microtaskMode: "afterEvaluate" })
const settle = new Script("(call => { call.promise.then(value => { call.outcome = { value } }, error => { call.outcome = { error } }) })(call)")

/** What a promise has already settled to, or null while it is still pending. */
export function settled<T>(promise: Promise<T>): Outcome<T> {
  // An object for this call only: a promise that settles later must not answer a later call.
  const call: { promise: Promise<T>; outcome: Outcome<T> } = { promise, outcome: null }
  context.call = call
  try {
    settle.runInContext(context)
    return call.outcome
  } finally {
    context.call = null
  }
}

function now<T>(promise: Promise<T>): T {
  const outcome = settled(promise)
  if (!outcome) throw new LateResultError()
  if ("error" in outcome) throw outcome.error
  return outcome.value
}

/**
 * The cipher of the app's stores: Electron `safeStorage` (DPAPI on Windows, Keychain on macOS), in the
 * format every earlier version reads and writes.
 *
 * A save must be on disk when it returns, because the restore journals rely on that, so the stores need
 * a synchronous cipher. The methods Electron 46 keeps return promises, but once the credential store has
 * answered the first call, they do all their work before they return, and the promise is settled already.
 * If that ever changes, LateResultError is thrown, by this function at startup or by the single save or
 * read that got no answer, and the saved data stays as it was.
 *
 * Throws LockedStoreError when encryption does not work. `isAsyncEncryptionAvailable` cannot tell: it says
 * yes even after a refused Keychain prompt. `refusedPrefix` marks data encrypted with a key that protects nothing.
 */
export async function osCipher(storage: AsyncSafeStorage, refusedPrefix?: string): Promise<Cipher> {
  const cipher: Cipher = {
    encrypt: (text) => {
      try {
        return now(storage.encryptStringAsync(text))
      } catch (error) {
        throw error instanceof LockedStoreError ? error : new LockedStoreError(error)
      }
    },
    decrypt: (data) => {
      try {
        return now(storage.decryptStringAsync(data)).result
      } catch (error) {
        // The key is there but cannot be used right now, so the data may be fine.
        if (error instanceof Error && /temporarily unavailable/i.test(error.message)) throw new LockedStoreError(error)
        throw error
      }
    },
  }
  const probe = "TenuVault"
  try {
    // Waits for the credential store, including a Keychain prompt.
    await storage.encryptStringAsync(probe)
    const data = cipher.encrypt(probe)
    const refused = refusedPrefix !== undefined && data.subarray(0, refusedPrefix.length).toString("latin1") === refusedPrefix
    if (!refused && cipher.decrypt(data) === probe) return cipher
  } catch (error) {
    throw error instanceof LockedStoreError ? error : new LockedStoreError(error)
  }
  throw new LockedStoreError()
}
