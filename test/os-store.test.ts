import * as fs from "node:fs"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DamagedSaveError, LockedStoreError, OsCrypt, OsFile, OsStore, type AsyncSafeStorage } from "../src/main/storage/os-store"
import { SecureStore, UnreadableStoreError } from "../src/main/storage/secure-store"

vi.mock("node:fs", { spy: true })

/** What `encryptString` and `decryptString` did in earlier versions, on the same file format as the asynchronous methods. */
const earlier = {
  encrypt: (text: string) => Buffer.concat([Buffer.from("v10"), Buffer.from(text).map((byte) => byte ^ 7)]),
  decrypt: (data: Buffer) => {
    if (data.subarray(0, 3).toString() !== "v10") throw new Error("Ciphertext does not appear to be encrypted.")
    return Buffer.from(data.subarray(3).map((byte) => byte ^ 7)).toString()
  },
}
const safeStorage = {
  encryptStringAsync: async (text) => earlier.encrypt(text),
  decryptStringAsync: async (data) => ({ result: earlier.decrypt(data), shouldReEncrypt: false }),
} satisfies AsyncSafeStorage

let root: string, file: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tv-os-store-"))
  file = join(root, "app-state.bin")
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

/** A new start of the app: another key, nothing in memory. */
async function start(storage: AsyncSafeStorage = safeStorage): Promise<OsStore> {
  const store = new OsStore(file, await OsCrypt.create(storage))
  await store.unlock()
  return store
}
const settled = () => vi.waitFor(() => expect(existsSync(`${file}.pending`)).toBe(false))
const earlierVersion = () => new SecureStore(file, earlier)

describe("OsStore", () => {
  it("reads what earlier versions saved and saves what they can read", async () => {
    earlierVersion().set("backup.keyring", "key")
    const store = await start()
    expect(store.get("backup.keyring")).toBe("key")
    store.set("license.key", "TV1.abc")
    await settled()
    expect(readdirSync(root)).toEqual(["app-state.bin"])
    expect(earlierVersion().get("backup.keyring")).toBe("key")
    expect(earlierVersion().get("license.key")).toBe("TV1.abc")
  })

  it("replaces the store file within the same turn of the event loop", async () => {
    const store = await start()
    store.set("a", "1")
    await new Promise(setImmediate)
    expect(earlierVersion().get("a")).toBe("1")
    expect(readdirSync(root)).toEqual(["app-state.bin"])
  })

  it("has a value on disk when set returns, without readable text", async () => {
    earlierVersion().set("backup.keyring", "key")
    const before = readFileSync(file)
    const store = await start()
    store.set("restore.journal", "group-was-created")
    // The app ends here: safeStorage never answered.
    expect(readFileSync(file)).toEqual(before)
    const pending = readFileSync(`${file}.pending`)
    expect(pending.toString("latin1")).not.toContain("group-was-created")
    const crash = mkdtempSync(join(tmpdir(), "tv-os-store-crash-"))
    writeFileSync(join(crash, "app-state.bin"), before)
    writeFileSync(join(crash, "app-state.bin.pending"), pending)
    await settled()
    const other = file
    file = join(crash, "app-state.bin")
    try {
      const recovered = await start()
      expect(recovered.get("restore.journal")).toBe("group-was-created")
      expect(recovered.get("backup.keyring")).toBe("key")
      expect(readdirSync(crash)).toEqual(["app-state.bin"])
      expect(earlierVersion().get("restore.journal")).toBe("group-was-created")
    } finally {
      file = other
      rmSync(crash, { recursive: true, force: true })
    }
  })

  it("recovers the first save of a new install", async () => {
    const store = await start({ ...safeStorage, encryptStringAsync: neverAfter(1) })
    store.set("a", "1")
    expect(readdirSync(root)).toEqual(["app-state.bin.pending"])
    expect((await start()).get("a")).toBe("1")
  })

  it("keeps the newest of several saves made before safeStorage answers", async () => {
    earlierVersion().set("a", "0")
    const store = await start({ ...safeStorage, encryptStringAsync: neverAfter(1) })
    store.set("a", "1")
    store.set("a", "2")
    store.set("b", "3")
    const recovered = await start()
    expect([recovered.get("a"), recovered.get("b")]).toEqual(["2", "3"])
  })

  it("saves again when a value changes while safeStorage encrypts", async () => {
    const store = await start()
    store.set("a", "1")
    await Promise.resolve()
    store.set("a", "2")
    await settled()
    expect(earlierVersion().get("a")).toBe("2")
    store.set("a", "3")
    await settled()
    expect(earlierVersion().get("a")).toBe("3")
  })

  it("drops a leftover save when an earlier version saved after it", async () => {
    earlierVersion().set("a", "0")
    const store = await start({ ...safeStorage, encryptStringAsync: neverAfter(1) })
    store.set("a", "from the new version")
    earlierVersion().set("a", "from the earlier version")
    expect((await start()).get("a")).toBe("from the earlier version")
    expect(readdirSync(root)).toEqual(["app-state.bin"])
  })

  it("drops a leftover save that already reached the store file", async () => {
    const store = await start()
    store.set("a", "1")
    const pending = readFileSync(`${file}.pending`)
    await settled()
    store.set("a", "2")
    await settled()
    writeFileSync(`${file}.pending`, pending)
    expect((await start()).get("a")).toBe("2")
  })

  it("keeps saving, and catches up later, while the store file cannot be replaced", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    earlierVersion().set("a", "0")
    const store = await start()
    const { renameSync } = await vi.importActual<typeof fs>("node:fs")
    let locked = true
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (locked && to === file) throw Object.assign(new Error("in use"), { code: "EPERM" })
      renameSync(from, to)
    })
    store.set("a", "1")
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
    expect(store.get("a")).toBe("1")
    expect(earlierVersion().get("a")).toBe("0")
    store.set("a", "2")
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2))
    locked = false
    store.set("b", "3")
    await settled()
    expect([earlierVersion().get("a"), earlierVersion().get("b")]).toEqual(["2", "3"])
  })

  it.skipIf(process.platform === "win32")("refers to the replaced file when only syncing its directory failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    earlierVersion().set("a", "0")
    const store = await start()
    const { fsyncSync, fstatSync } = await vi.importActual<typeof fs>("node:fs")
    let directories = 0
    vi.mocked(fs.fsyncSync).mockImplementation((handle) => {
      // The first directory sync belongs to `.pending`, the second to the store file.
      if (fstatSync(handle).isDirectory() && ++directories === 2) throw Object.assign(new Error("sync failed"), { code: "EIO" })
      fsyncSync(handle)
    })
    store.set("a", "1")
    await new Promise(setImmediate)
    expect(earlierVersion().get("a")).toBe("1")
    expect(existsSync(`${file}.pending`)).toBe(true)
    store.set("a", "2")
    const saved = [readFileSync(file), readFileSync(`${file}.pending`)] as const
    await settled()
    writeFileSync(file, saved[0])
    writeFileSync(`${file}.pending`, saved[1])
    expect((await start()).get("a")).toBe("2")
  })

  it("leaves everything as it was when a save cannot be written", async () => {
    const store = await start()
    store.set("a", "1")
    await settled()
    vi.mocked(fs.fsyncSync).mockImplementationOnce(() => { throw new Error("disk full") })
    expect(() => store.set("a", "2")).toThrow("disk full")
    expect(store.get("a")).toBe("1")
    expect(readdirSync(root)).toEqual(["app-state.bin"])
    expect((await start()).get("a")).toBe("1")
  })

  it("never changes a store it cannot decrypt, and moves it aside with its last save", async () => {
    writeFileSync(file, "garbage")
    const store = new OsStore(file, await OsCrypt.create(safeStorage))
    await expect(store.unlock()).rejects.toThrow(UnreadableStoreError)
    expect(() => store.set("a", "1")).toThrow(UnreadableStoreError)
    expect(readdirSync(root)).toEqual(["app-state.bin"])
    writeFileSync(`${file}.pending`, "last save")
    const backup = store.moveAside()
    expect(readFileSync(backup, "utf8")).toBe("garbage")
    expect(readFileSync(`${backup}.pending`, "utf8")).toBe("last save")
    store.set("a", "1")
    await settled()
    expect((await start()).get("a")).toBe("1")
  })

  it("does not offer to start over while the credential store refuses", async () => {
    earlierVersion().set("a", "1")
    let refused = false
    const store = new OsStore(file, await OsCrypt.create({
      ...safeStorage,
      decryptStringAsync: async (data) => {
        if (refused) throw new Error("safeStorage.decryptStringAsync is temporarily unavailable. Please try again.")
        return safeStorage.decryptStringAsync(data)
      },
    }))
    refused = true
    const error: unknown = await store.unlock().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(LockedStoreError)
    expect(error).not.toBeInstanceOf(UnreadableStoreError)
    expect(earlierVersion().get("a")).toBe("1")
  })

  it("asks before it uses the save before a damaged last one, and keeps the damaged file", async () => {
    earlierVersion().set("a", "1")
    const store = await start({ ...safeStorage, encryptStringAsync: neverAfter(1) })
    store.set("a", "2")
    const damaged = readFileSync(`${file}.pending`)
    damaged[damaged.length - 1]! ^= 1
    writeFileSync(`${file}.pending`, damaged)
    const reopened = new OsStore(file, await OsCrypt.create(safeStorage))
    await expect(reopened.unlock()).rejects.toThrow(DamagedSaveError)
    // Quit: the next start asks again.
    expect(readFileSync(`${file}.pending`)).toEqual(damaged)
    await expect(start()).rejects.toThrow(DamagedSaveError)
    const kept = await reopened.unlockOlderSave()
    expect(reopened.get("a")).toBe("1")
    expect(readFileSync(kept)).toEqual(damaged)
    expect((await start()).get("a")).toBe("1")
  })

  it("encrypts again when safeStorage asks for it", async () => {
    earlierVersion().set("a", "1")
    const encryptStringAsync = vi.fn(safeStorage.encryptStringAsync)
    await start({ encryptStringAsync, decryptStringAsync: async (data) => ({ ...(await safeStorage.decryptStringAsync(data)), shouldReEncrypt: true }) })
    // Once for the key of this run and once for the store.
    expect(encryptStringAsync).toHaveBeenCalledTimes(2)
    expect(earlierVersion().get("a")).toBe("1")
  })

  it("reports encryption that does not work before anything is opened", async () => {
    await expect(OsCrypt.create({ ...safeStorage, encryptStringAsync: async () => { throw new Error("refused") } })).rejects.toThrow(LockedStoreError)
    await expect(OsCrypt.create({ ...safeStorage, decryptStringAsync: async () => ({ result: "other", shouldReEncrypt: false }) })).rejects.toThrow(LockedStoreError)
  })
})

it("does not bring back an earlier state when the app ends while a file is removed", async () => {
  const record = new OsFile(file, await OsCrypt.create(safeStorage))
  record.save("first")
  await settled()
  const crypt = await OsCrypt.create({ ...safeStorage, encryptStringAsync: neverAfter(1) })
  const stopped = new OsFile(file, crypt)
  expect(await stopped.read()).toBe("first")
  stopped.save("second")
  const { rmSync: remove } = await vi.importActual<typeof fs>("node:fs")
  let removals = 0
  vi.mocked(fs.rmSync).mockImplementation((path, options) => {
    if (removals++) throw new Error("the app ended")
    remove(path, options)
  })
  expect(() => stopped.remove()).toThrow("the app ended")
  vi.mocked(fs.rmSync).mockImplementation(remove)
  expect(await new OsFile(file, await OsCrypt.create(safeStorage)).read()).toBeNull()
  expect(readdirSync(root)).toEqual([])
})

it("accepts a save after a removal that could not finish", async () => {
  await start().then((store) => { store.set("n", "0") })
  await settled()
  const file1 = new OsFile(file, await OsCrypt.create({ ...safeStorage, encryptStringAsync: neverAfter(1) }))
  await file1.read()
  file1.save("before")
  const { rmSync: remove } = await vi.importActual<typeof fs>("node:fs")
  vi.mocked(fs.rmSync).mockImplementation((path, options) => {
    if (String(path).endsWith(".pending")) throw Object.assign(new Error("in use"), { code: "EPERM" })
    remove(path, options)
  })
  expect(() => file1.remove()).toThrow("in use")
  vi.mocked(fs.rmSync).mockImplementation(remove)
  file1.save("after")
  // The app ends before safeStorage answers.
  expect(await new OsFile(file, await OsCrypt.create(safeStorage)).read()).toBe("after")
})

it("refuses a save whose header was damaged instead of returning the state before it", async () => {
  const written = new OsFile(file, await OsCrypt.create(safeStorage))
  written.save("captured")
  await settled()
  const stopped = new OsFile(file, await OsCrypt.create({ ...safeStorage, encryptStringAsync: neverAfter(1) }))
  await stopped.read()
  stopped.save("uncertain")
  const damaged = readFileSync(`${file}.pending`)
  const at = damaged.indexOf('"base":"') + 8
  damaged[at] = damaged[at] === 0x61 ? 0x62 : 0x61
  writeFileSync(`${file}.pending`, damaged)
  await expect(new OsFile(file, await OsCrypt.create(safeStorage)).read()).rejects.toThrow()
  expect(readFileSync(`${file}.pending`)).toEqual(damaged)
})

it("asks again after moving an unreadable store aside was interrupted", async () => {
  writeFileSync(file, "garbage")
  writeFileSync(`${file}.pending`, "last save")
  const store = new OsStore(file, await OsCrypt.create(safeStorage))
  const { renameSync } = await vi.importActual<typeof fs>("node:fs")
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    if (from === file) throw new Error("the app ended")
    renameSync(from, to)
  })
  expect(() => store.moveAside()).toThrow("the app ended")
  vi.mocked(fs.renameSync).mockImplementation(renameSync)
  expect(readdirSync(root).map((name) => name.replace(/\d{5,}/, "N")).sort()).toEqual(["app-state.bin", "app-state.bin.unreadable-N.pending"])
  await expect(start()).rejects.toThrow(UnreadableStoreError)
})

it("refuses the fixed key Electron falls back to on Linux", async () => {
  await expect(OsCrypt.create(safeStorage, "v10")).rejects.toThrow(LockedStoreError)
  await expect(OsCrypt.create(safeStorage, "v11")).resolves.toBeInstanceOf(OsCrypt)
})

/** The credential store of another user: its own key works, but the saved data does not open. */
const otherUser: AsyncSafeStorage = {
  encryptStringAsync: async (text) => Buffer.from(`other${text}`),
  decryptStringAsync: async (data) => {
    if (!data.toString().startsWith("other")) throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.")
    return { result: data.toString().slice(5), shouldReEncrypt: false }
  },
}

it("changes nothing when it is started once as another user", async () => {
  earlierVersion().set("a", "1")
  const store = await start({ ...safeStorage, encryptStringAsync: neverAfter(1) })
  store.set("backup.keyring", "K1")
  const before = [readFileSync(file), readFileSync(`${file}.pending`)]
  await expect(start(otherUser)).rejects.toThrow(UnreadableStoreError)
  expect(readdirSync(root).sort()).toEqual(["app-state.bin", "app-state.bin.pending"])
  expect([readFileSync(file), readFileSync(`${file}.pending`)]).toEqual(before)
  expect((await start()).get("backup.keyring")).toBe("K1")
})

it("keeps the last save when the store file itself is damaged", async () => {
  earlierVersion().set("a", "1")
  const store = await start({ ...safeStorage, encryptStringAsync: neverAfter(1) })
  store.set("a", "2")
  const pending = readFileSync(`${file}.pending`)
  writeFileSync(file, "damaged")
  await expect(start()).rejects.toThrow(UnreadableStoreError)
  expect(readFileSync(`${file}.pending`)).toEqual(pending)
})

it("does not take a damaged first save for a new install", async () => {
  const store = await start({ ...safeStorage, encryptStringAsync: neverAfter(1) })
  store.set("backup.keyring", "K1")
  writeFileSync(`${file}.pending`, "damaged")
  await expect(start()).rejects.toThrow(UnreadableStoreError)
  expect(readdirSync(root)).toEqual(["app-state.bin.pending"])
})

describe("published", () => {
  it("resolves once an older version finds the last save", async () => {
    const store = await start()
    store.set("backup.keyring", "K1")
    store.set("a", "2")
    await store.published()
    expect(earlierVersion().get("backup.keyring")).toBe("K1")
    expect(earlierVersion().get("a")).toBe("2")
    await store.published()
  })

  it("waits for a program that holds the file briefly, and refuses when it stays held", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const store = await start()
    const { renameSync } = await vi.importActual<typeof fs>("node:fs")
    let failures = 2
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (to === file && failures-- > 0) throw Object.assign(new Error("in use"), { code: "EPERM" })
      renameSync(from, to)
    })
    store.set("a", "1")
    await store.published()
    expect(earlierVersion().get("a")).toBe("1")

    failures = Infinity
    store.set("a", "2")
    await expect(store.published()).rejects.toThrow("could not finish saving")
    // Still there for the next start of this version.
    expect(store.get("a")).toBe("2")
    expect(existsSync(`${file}.pending`)).toBe(true)
  })
})

/** Encrypts `count` times, then never answers again, like an app that ends right after a save. */
function neverAfter(count: number): AsyncSafeStorage["encryptStringAsync"] {
  let left = count
  return (text) => left-- > 0 ? safeStorage.encryptStringAsync(text) : new Promise<never>(() => {})
}
