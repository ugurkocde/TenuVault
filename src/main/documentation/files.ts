import { DocumentationError } from "./errors"
import { createHash, randomUUID } from "node:crypto"
import { link, lstat, open, realpath, rename, unlink } from "node:fs/promises"
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path"
import type { KeyValueStore } from "../storage/secure-store"
import type { DocumentFormat } from "../../shared/documentation"

export const digestOf = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const MAX_OUTPUT = 128 * 1024 * 1024

export interface Destination {
  path: string
  identity: string
}

/** Resolve the native folder selection once. Stop if a folder gets replaced or redirected. */
export async function inspectFolder(selected: string): Promise<Destination> {
  if (!isAbsolute(selected) || selected.startsWith("\\\\") || selected.startsWith("//")) throw new DocumentationError("Choose a local folder.")
  const path = await realpath(selected)
  if (path.startsWith("\\\\") || path.startsWith("//")) throw new DocumentationError("Choose a local folder.")
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory()) throw new DocumentationError("Choose a folder for documentation.")
  return { path, identity: [info.dev, info.ino].join(":") }
}

/** Scheduled exports are plaintext. Check again if the backup root is moved. */
export async function outsideBackups(path: string, root?: string) {
  if (!root) return
  const backup = await realpath(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return root
    throw error
  })
  const delta = relative(backup, await realpath(path))
  if (!isAbsolute(delta) && delta !== ".." && !delta.startsWith(".." + sep)) {
    throw new DocumentationError("Choose a report folder outside backup storage.")
  }
}

export async function checkFolder(expected: Destination) {
  const current = await inspectFolder(expected.path)
  if (current.path !== expected.path || current.identity !== expected.identity) throw new DocumentationError("The documentation folder changed. Choose it again.")
}

const stagePrefix = "documentation.staging."
const fileId = (info: { dev: bigint; ino: bigint; birthtimeNs: bigint }) =>
  [info.dev, info.ino, info.birthtimeNs].join(":")

/** Exercise the same exclusive, same-directory publication used by the scheduler. */
export async function probePublication(folder: Destination) {
  const source = join(folder.path, ".tv-doc-" + randomUUID() + ".tmp")
  const target = source + ".link"
  try {
    await checkFolder(folder)
    const file = await open(source, "wx", 0o600)
    try {
      const identity = fileId(await file.stat({ bigint: true }))
      const clean = async (path: string) => {
        const info = await lstat(path, { bigint: true })
        if (info.isFile() && fileId(info) === identity) await unlink(path)
      }
      try {
        await link(source, target)
        try {
          const info = await lstat(target, { bigint: true })
          if (fileId(info) !== identity || info.nlink !== 2n) throw new Error("Invalid hard link")
          await checkFolder(folder)
        } finally { await clean(target) }
      } finally { await clean(source) }
    } finally { await file.close() }
  } catch {
    throw new DocumentationError("Scheduled reports require hard links. Choose a different local folder that supports hard links.")
  }
}

/** Called once under the profile lock. Never scan user folders or remove a
 * similarly named file which has replaced an interrupted export. */
export async function recoverStaging(store: KeyValueStore & { keys(): string[] }) {
  for (const key of store.keys().filter(key => key.startsWith(stagePrefix))) {
    try {
      const { path, identity } = JSON.parse(store.get(key)!)
      if (!isAbsolute(path) || basename(path) !== ".tv-doc-" + key.slice(stagePrefix.length) + ".tmp") continue
      const info = await lstat(path, { bigint: true })
      if (info.isFile() && fileId(info) === identity) await unlink(path)
      store.delete(key)
    } catch (error) {
      // A detached volume may be available at a later launch.
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") store.delete(key)
    }
  }
}

export async function publishDocument(
  path: string, format: DocumentFormat | "zip", bytes: Buffer, validate: () => Promise<void>, destination?: Destination, journal?: KeyValueStore,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  if (!bytes.length || bytes.length > MAX_OUTPUT || (format === "pdf" ? bytes.toString("ascii", 0, 5) !== "%PDF-" : bytes.readUInt32LE(0) !== 0x04034b50)) {
    throw new DocumentationError("The report could not be saved in this format. Try fewer sections.")
  }
  if (extname(path).toLowerCase() !== "." + format || !isAbsolute(path)) throw new DocumentationError("Keep the selected report extension.")
  if (destination) {
    if (dirname(path) !== destination.path) throw new DocumentationError("Invalid documentation folder.")
    await checkFolder(destination)
  }
  const id = randomUUID()
  const temp = join(dirname(path), ".tv-doc-" + id + ".tmp")
  const file = await open(temp, "wx", 0o600)
  try {
    try {
      if (journal) {
        const identity = fileId(await file.stat({ bigint: true }))
        journal.set(stagePrefix + id, JSON.stringify({ path: temp, identity }))
      }
      await file.writeFile(bytes, { signal })
      signal?.throwIfAborted()
      await file.sync()
    } finally { await file.close() }
    // A native Save dialog confirms replacement. An unattended run must never overwrite.
    await validate()
    signal?.throwIfAborted()
    if (destination) {
      await checkFolder(destination)
      await link(temp, path)
    } else await rename(temp, path)
  } finally {
    try {
      await unlink(temp).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error })
      journal?.delete(stagePrefix + id)
    } catch { /* Retry cleanup under the profile lock on launch. */ }
  }
}

/** Only an unchanged, single-link file in the user's original folder is eligible for pruning. */
export async function matchingReport(folder: Destination, name: string, digest: string) {
  if (basename(name) !== name || !/^TenuVault-[\da-f-]+-\d{8}T\d{6}Z-[\da-f]{20}\.(pdf|docx)$/.test(name)) return
  await checkFolder(folder)
  return matchingDocument(join(folder.path, name), digest, folder)
}

/** Recheck the file published by Desktop before handing it to another application. */
export async function matchingDocument(path: string, digest: string, folder?: Destination, signal?: AbortSignal) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return undefined
  })
  if (!info?.isFile() || info.nlink !== 1 || info.size > MAX_OUTPUT) return
  const file = await open(path, "r")
  try {
    const current = await file.stat()
    if (current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size) return
    // Keep verification cancellable without allocating another full PDF.
    const hash = createHash("sha256")
    const block = Buffer.allocUnsafe(Math.min(info.size, 1024 * 1024))
    for (let offset = 0; offset < info.size;) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(block, 0, Math.min(block.length, info.size - offset), offset)
      if (!bytesRead) return
      hash.update(block.subarray(0, bytesRead))
      offset += bytesRead
    }
    if (hash.digest("hex") !== digest) return
  } finally { await file.close() }
  if (folder) await checkFolder(folder)
  const latest = await lstat(path)
  if (latest.ino === info.ino && latest.dev === info.dev && latest.ctimeMs === info.ctimeMs && latest.isFile()) return path
}

export async function removeGenerated(folder: Destination, name: string, digest: string) {
  const path = await matchingReport(folder, name, digest)
  if (path) await unlink(path)
}
