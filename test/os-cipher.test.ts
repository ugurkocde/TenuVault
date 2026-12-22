import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { hasEncryptedStores, LateResultError, osCipher, settled, type AsyncSafeStorage } from "../src/main/storage/os-cipher"
import { DirectoryRestoreStore } from "../src/main/storage/directory-restore-store"
import { LockedStoreError, SecureStore, UnreadableStoreError, type Cipher } from "../src/main/storage/secure-store"

/** What `encryptString` and `decryptString` did in earlier versions, on the same format as the asynchronous methods. */
const earlier: Cipher = {
  encrypt: (text) => Buffer.concat([Buffer.from("v10"), Buffer.from(text).map((byte) => byte ^ 7)]),
  decrypt: (data) => {
    if (data.subarray(0, 3).toString() !== "v10") throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.")
    return Buffer.from(data.subarray(3).map((byte) => byte ^ 7)).toString()
  },
}

/** Like Electron: pending until the credential store has answered once, settled on return from then on. */
function electron(changes: { encrypt?: Cipher["encrypt"]; decrypt?: Cipher["decrypt"] } = {}): AsyncSafeStorage {
  let ready = false
  const answer = async <T>(work: () => T): Promise<T> => {
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 5))
    ready = true
    return work()
  }
  return {
    encryptStringAsync: (text) => answer(() => (changes.encrypt ?? earlier.encrypt)(text)),
    decryptStringAsync: (data) => answer(() => ({ result: (changes.decrypt ?? earlier.decrypt)(data), shouldReEncrypt: false })),
  }
}

let root: string, file: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tv-os-cipher-"))
  file = join(root, "app-state.bin")
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe("osCipher", () => {
  it("has a save in the store file when set returns, readable for earlier versions", async () => {
    new SecureStore(file, earlier).set("backup.keyring", "K1")
    const store = new SecureStore(file, await osCipher(electron()))
    expect(store.get("backup.keyring")).toBe("K1")
    store.set("license.key", "TV1.ü")
    // Read in the same step: nothing has been awaited since the save.
    const downgraded = new SecureStore(file, earlier)
    expect(downgraded.get("license.key")).toBe("TV1.ü")
    expect(downgraded.get("backup.keyring")).toBe("K1")
    expect(readdirSync(root)).toEqual(["app-state.bin"])
  })

  it("reports data it cannot decrypt as unreadable and leaves it alone", async () => {
    writeFileSync(file, "saved by another user")
    const store = new SecureStore(file, await osCipher(electron()))
    expect(() => store.open()).toThrow(UnreadableStoreError)
    expect(() => store.set("a", "1")).toThrow(UnreadableStoreError)
    expect(readFileSync(file, "utf8")).toBe("saved by another user")
  })

  it("does not call saved data unreadable while the credential store refuses", async () => {
    new SecureStore(file, earlier).set("a", "1")
    let refused = false
    const cipher = await osCipher(electron({
      decrypt: (data) => {
        if (refused) throw new Error("safeStorage.decryptStringAsync is temporarily unavailable. Please try again.")
        return earlier.decrypt(data)
      },
    }))
    refused = true
    expect(() => new SecureStore(file, cipher).open()).toThrow(LockedStoreError)
    refused = false
    expect(new SecureStore(file, cipher).get("a")).toBe("1")
  })

  it("keeps the saved state when encryption fails or its result is late", async () => {
    let mode: "works" | "fails" | "late" = "works"
    const storage = electron()
    const cipher = await osCipher({
      ...storage,
      encryptStringAsync: (text) => {
        if (mode === "fails") return Promise.reject(new Error("Error while encrypting the text provided to safeStorage.encryptStringAsync."))
        if (mode === "late") return new Promise((resolve) => setTimeout(() => resolve(earlier.encrypt(text)), 1))
        return storage.encryptStringAsync(text)
      },
    })
    const store = new SecureStore(file, cipher)
    store.set("a", "1")
    for (mode of ["fails", "late"] as const) {
      expect(() => store.set("a", "2")).toThrow(mode === "fails" ? LockedStoreError : LateResultError)
      expect(store.get("a")).toBe("1")
      expect(new SecureStore(file, earlier).get("a")).toBe("1")
      expect(readdirSync(root)).toEqual(["app-state.bin"])
    }
  })

  it("does not call saved data unreadable when the result is late", async () => {
    new SecureStore(file, earlier).set("a", "1")
    let late = false
    const storage = electron()
    const cipher = await osCipher({
      ...storage,
      decryptStringAsync: (data) => late ? new Promise((resolve) => setTimeout(() => resolve({ result: "{}" }), 1)) : storage.decryptStringAsync(data),
    })
    late = true
    const store = new SecureStore(file, cipher)
    expect(() => store.open()).toThrow(LateResultError)
    expect(() => store.set("a", "2")).toThrow(LateResultError)
    expect(new SecureStore(file, earlier).get("a")).toBe("1")
  })

  it("does not start with encryption that does not work", async () => {
    const refuse = () => { throw new Error("refused") }
    await expect(osCipher(electron({ encrypt: refuse }))).rejects.toThrow(LockedStoreError)
    await expect(osCipher(electron({ decrypt: refuse }))).rejects.toThrow(LockedStoreError)
    await expect(osCipher(electron({ decrypt: () => "something else" }))).rejects.toThrow(LockedStoreError)
    // An Electron whose promises settle later than today's.
    await expect(osCipher({ ...electron(), encryptStringAsync: async (text) => { await Promise.resolve(); return earlier.encrypt(text) } })).rejects.toThrow(LateResultError)
  })

  it("refuses the fixed key Electron falls back to on Linux", async () => {
    await expect(osCipher(electron(), "v10")).rejects.toThrow(LockedStoreError)
    await expect(osCipher(electron(), "v11")).resolves.toBeDefined()
  })
})

it.each(["app-state.bin", "token-cache.bin", "workspace.bin", "drift-results.bin", "directory-restore"])("finds encrypted data in %s of a profile", (name) => {
  const plain: Cipher = { encrypt: (text) => Buffer.from(text), decrypt: (data) => data.toString() }
  const save = (cipher: Cipher) => name === "directory-restore"
    ? new DirectoryRestoreStore(join(root, name), cipher).set("restore.directory.a", "1")
    : new SecureStore(join(root, name), cipher).set("a", "1")
  expect(hasEncryptedStores(root)).toBe(false)
  save(plain)
  expect(hasEncryptedStores(root)).toBe(false)
  rmSync(join(root, name), { recursive: true })
  save(earlier)
  // Another store that is plain or missing does not hide it.
  expect(hasEncryptedStores(root)).toBe(true)
})

describe("settled", () => {
  it("never answers a call with the late result of an earlier one", async () => {
    let resolve!: (value: string) => void, reject!: (error: Error) => void
    const value = new Promise<string>((done) => { resolve = done }), error = new Promise<string>((_done, fail) => { reject = fail })
    expect(settled(value)).toBeNull()
    expect(settled(error)).toBeNull()
    resolve("earlier save")
    reject(new Error("earlier failure"))
    await Promise.resolve()
    // The callbacks of both earlier calls run during this one.
    expect(settled(new Promise(() => {}))).toBeNull()
    expect(settled(Promise.resolve("this save"))).toEqual({ value: "this save" })
  })

  it("returns the outcome without running anything else that is waiting", async () => {
    const order: string[] = []
    void Promise.resolve().then(() => order.push("other work"))
    expect(settled(Promise.resolve(1))).toEqual({ value: 1 })
    expect(settled(Promise.reject(new Error("no")))).toEqual({ error: new Error("no") })
    expect(settled(new Promise(() => {}))).toBeNull()
    order.push("after")
    await Promise.resolve()
    expect(order).toEqual(["after", "other work"])
  })
})
