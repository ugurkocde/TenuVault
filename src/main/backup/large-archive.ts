import { completeHalf, copyableHalf, largeRunProblems, matchingCompanions, type RunManifest } from "../../shared/backup-companion"
import { BACKUP_ASSIGNED_GROUPS_FILE, BACKUP_CONTAINER, DOWNLOAD_CANCELLED_HEADER, MAX_BACKUP_ARCHIVE_BYTES } from "../../shared/constants"
import { backupBlobName, backupContainer } from "../../shared/backup-storage"
import { createHash, randomUUID } from "node:crypto"
import { link, lstat, open, rename, rm } from "node:fs/promises"
import type { SaveDownload } from "./lab-download"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createWriteStream } from "node:fs"
import { AUDIT_ARCHIVE_FILE } from "../../shared/intune/audit-archive"
import { verifiedAuditArchive } from "./audit-archive"
import { largeIndexes } from "../../shared/large-backup"
import { checkedLargeInventory, largeFiles, LARGE_ENTRY_MAX as ENTRY_MAX, type JsonFileReader } from "./large-files"
import type { LocalBlobStore } from "../storage/local-blob-store"

const BLOCK = 512
const FILES_MAX = 5_000_000
export const LARGE_ARCHIVE_MAX = 32 * 1024 * 1024 * 1024
const entryLimit = (name: string) => (name === "metadata.json" || name.endsWith("/metadata.json") || name.endsWith(`/${BACKUP_ASSIGNED_GROUPS_FILE}`) || name.endsWith(`/${AUDIT_ARCHIVE_FILE}`)) ? MAX_BACKUP_ARCHIVE_BYTES : ENTRY_MAX
function verifyAssignedGroupsEntry(value: { file?: unknown; sha256?: unknown } | null, bytes: Buffer | null): Buffer {
  if (!bytes || value?.file !== BACKUP_ASSIGNED_GROUPS_FILE || createHash("sha256").update(bytes).digest("hex") !== value.sha256) {
    throw new Error("Assigned groups do not match the backup manifest")
  }
  return bytes
}
function verifyAuditArchiveEntry(entry: { sha256?: unknown } | null, bytes: Buffer | null): Buffer {
  verifiedAuditArchive(bytes, entry)
  return bytes!
}

const identity = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
// Control characters and separators must be rejected before any path is used.
// oxlint-disable-next-line no-control-regex
const safeName = (name: string) => Buffer.byteLength(name) <= 1024 && !/[\\:\x00-\x1f]/.test(name) && !name.startsWith("/") && !name.split("/").some(part => !part || part === "." || part === "..")
function header(name: string, size: number, kind = 48): Buffer {
  if (!safeName(name)) throw new Error("Unsafe archive path")
  const out = Buffer.alloc(BLOCK)
  let leaf = name, prefix = ""
  if (Buffer.byteLength(name) > 100) { const cut = name.lastIndexOf("/"); prefix = name.slice(0, cut); leaf = name.slice(cut + 1) }
  if (Buffer.byteLength(leaf) > 100 || Buffer.byteLength(prefix) > 155) throw new Error("Archive path is too long")
  out.write(leaf, 0, 100); out.write("0000600\0", 100); out.write("0000000\0", 108); out.write("0000000\0", 116)
  out.write(size.toString(8).padStart(11, "0") + "\0", 124); out.write("00000000000\0", 136)
  out.fill(32, 148, 156); out[156] = kind; out.write("ustar\0", 257); out.write("00", 263); out.write(prefix, 345, 155)
  out.write(out.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148)
  return out
}
async function* record(name: string, value: unknown) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
  if (body.length > entryLimit(name)) throw new Error("Archive entry exceeds its size limit")
  const split = name.lastIndexOf("/")
  if (Buffer.byteLength(name) > 100 && (split < 0 || Buffer.byteLength(name.slice(0, split)) > 155 || Buffer.byteLength(name.slice(split + 1)) > 100)) {
    if (!safeName(name)) throw new Error("Unsafe archive path")
    const path = ` path=${name}\n`
    let length = Buffer.byteLength(path) + 1
    while (length !== Buffer.byteLength(path) + String(length).length) length = Buffer.byteLength(path) + String(length).length
    const pax = Buffer.from(`${length}${path}`)
    yield header("PaxHeader", pax.length, 120); yield pax
    if (pax.length % BLOCK) yield Buffer.alloc(BLOCK - pax.length % BLOCK)
    yield header("snapshot.json", body.length)
  } else yield header(name, body.length)
  yield body
  if (body.length % BLOCK) yield Buffer.alloc(BLOCK - body.length % BLOCK)
}
type Purpose = "archive" | "secondary"

function eligiblePair(id: string, ordinary: RunManifest, otherId: string, large: RunManifest, purpose: Purpose) {
  if (!matchingCompanions(id, ordinary, otherId, large) || Object.keys(largeIndexes(ordinary)).length) return false
  if (purpose === "archive") return completeHalf(ordinary) && completeHalf(large) && !largeRunProblems(ordinary).length
  if (!copyableHalf(ordinary) || !copyableHalf(large)) return false
  // The final ordinary record must agree with the companion about any excluded large types.
  return !largeRunProblems(ordinary).length || (large.Coverage === "Incomplete" &&
    JSON.stringify(ordinary.LargeBackupOutcomes) === JSON.stringify(large.Outcomes))
}

function allowance(metadata: Record<string, any>, requireLarge: boolean, purpose: Purpose) {
  const { indexes, count } = checkedLargeInventory(metadata, requireLarge, purpose)
  const limits = { count, files: 2 + count + Object.values(indexes).reduce((sum, index) => sum + index.shards, 0), bytes: Math.min(LARGE_ARCHIVE_MAX, 128 * 1024 * 1024 + count * 65536) }
  if (limits.files > FILES_MAX) throw new Error("Archive file count exceeds the inventory allowance")
  return {
    limits,
    // largeFiles calls this only for a bounded relationship declaration in a fingerprinted
    // snapshot. Every shard is then checked against that declaration and its own fingerprint.
    relationship: (shards: number) => {
      limits.files += shards
      if (limits.files > FILES_MAX) throw new Error("Archive file count exceeds the inventory allowance")
      limits.bytes = Math.min(LARGE_ARCHIVE_MAX, limits.bytes + shards * (ENTRY_MAX + BLOCK))
    },
  }
}

/** Uncompressed POSIX ustar avoids ZIP's entry ceiling and compression bombs and streams to disk. */
export async function* exportLargeArchive(tenantId: string, backupId: string, metadata: Record<string, any>, read: JsonFileReader, purpose: Purpose = "archive"): AsyncGenerator<Buffer> {
  const { limits, relationship } = allowance(metadata, true, purpose)
  if (!identity.test(tenantId) || !/^backup-large-\d{4}-\d{2}-\d{2}-\d{6}$/.test(backupId) || metadata.BackupFolder !== backupId) throw new Error("Invalid archive identity")
  let bytes = 0, files = 1
  for await (const chunk of record("tenuvault-manifest.json", { version: 2, sourceTenantId: tenantId, backupId })) { bytes += chunk.length; yield chunk }
  for await (const file of largeFiles(metadata, read, relationship)) {
    if (++files > limits.files) throw new Error("Archive file count exceeds the inventory allowance")
    for await (const chunk of record(file.name, file.value)) {
      bytes += chunk.length
      if (bytes > limits.bytes) throw new Error("Archive exceeds the inventory size allowance")
      yield chunk
    }
  }
  if (bytes + 2 * BLOCK > limits.bytes) throw new Error("Archive exceeds the inventory size allowance")
  yield Buffer.alloc(2 * BLOCK)
}

/** Version 3 keeps each half under its real folder, including both reciprocal manifests. */
export async function* exportMixedArchive(tenantId: string, ordinaryId: string, ordinary: Record<string, any>, largeId: string, large: Record<string, any>, read: JsonFileReader, readBytes?: (name: string) => Promise<Buffer | null>, purpose: Purpose = "archive"): AsyncGenerator<Buffer> {
  if (!identity.test(tenantId) || ordinary.TenantId?.toLowerCase() !== tenantId.toLowerCase() || !eligiblePair(ordinaryId, ordinary, largeId, large, purpose)) throw new Error("Only a verified complete mixed run can be exported")
  const halves = [{ id: ordinaryId, metadata: ordinary, budget: allowance(ordinary, false, purpose) }, { id: largeId, metadata: large, budget: allowance(large, true, purpose) }]
  yield* record("tenuvault-manifest.json", { version: 3, sourceTenantId: tenantId, backupId: ordinaryId, companionId: largeId })
  let total = 0, totalFiles = 1
  for (const half of halves) {
    let bytes = 0, files = 1
    for await (const file of largeFiles(half.metadata, name => read(`${half.id}/${name}`), half.budget.relationship)) {
      if (++totalFiles > FILES_MAX || ++files > half.budget.limits.files) throw new Error("Archive file count exceeds the inventory allowance")
      for await (const chunk of record(`${half.id}/${file.name}`, file.value)) {
        bytes += chunk.length; total += chunk.length
        if (bytes > half.budget.limits.bytes || total > LARGE_ARCHIVE_MAX - 4096) throw new Error("Archive exceeds the inventory size allowance")
        yield chunk
      }
    }
    // Files beside the snapshots, each named by the manifest with its hash.
    for (const [file, entry, verify] of [
      [BACKUP_ASSIGNED_GROUPS_FILE, half.metadata.AssignedGroups, verifyAssignedGroupsEntry],
      [AUDIT_ARCHIVE_FILE, half.metadata.AuditArchive, verifyAuditArchiveEntry],
    ] as const) {
      if (entry === undefined) continue
      const name = `${half.id}/${file}`
      const content = verify(entry, await readBytes?.(name) ?? null)
      if (++totalFiles > FILES_MAX) throw new Error("Archive file count exceeds the inventory allowance")
      for await (const chunk of record(name, content)) {
        bytes += chunk.length; total += chunk.length
        if (bytes > half.budget.limits.bytes || total > LARGE_ARCHIVE_MAX - 4096) throw new Error("Archive exceeds the inventory size allowance")
        yield chunk
      }
    }
  }
  yield Buffer.alloc(2 * BLOCK)
}

/**
 * Saves an archive response where the admin chooses. A cancelled choice answers with the cancelled
 * marker, even when the archive already failed while the dialog was open, so it is never reported as a
 * failed download.
 */
export async function saveArchiveResponse(response: Response, choose: (name: string) => Promise<{ canceled: boolean; filePath?: string }>, save?: SaveDownload): Promise<Response> {
  const name = /filename="([A-Za-z0-9-]+\.tar)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "backup.tar"
  const chosen = await choose(name)
  if (chosen.canceled || !chosen.filePath) {
    await response.body?.cancel().catch(() => undefined)
    return Response.json({ saved: false }, { headers: { [DOWNLOAD_CANCELLED_HEADER]: "1" } })
  }
  if (!response.body) throw new Error("The archive download has no content")
  try {
    if (save) await save(chosen.filePath, response.body)
    else await saveLargeDownload(response.body, chosen.filePath)
  } catch (error) {
    await response.body.cancel().catch(() => undefined)
    throw error
  }
  return Response.json({ saved: true })
}

/** Save atomically so a failed download never leaves a file presented as a complete archive. */
export async function saveLargeDownload(body: ReadableStream<Uint8Array>, destination: string): Promise<void> {
  const temporary = `${destination}.${randomUUID()}.partial`
  try {
    const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return null
    })
    if (existing && !existing.isFile()) throw new Error("Choose a regular file for this export.")
    await pipeline(Readable.fromWeb(body as never), createWriteStream(temporary, { flags: "wx", mode: 0o600 }))
    if (existing) {
      const current = await lstat(destination)
      if (!current.isFile() || existing.dev !== current.dev || existing.ino !== current.ino || existing.ctimeMs !== current.ctimeMs || existing.size !== current.size) {
        throw new Error("The selected file changed during export. Choose a destination again.")
      }
      await rename(temporary, destination)
    } else await link(temporary, destination)
  } finally { await rm(temporary, { force: true }) }
}

export interface ArchiveSource {
  stat(): Promise<{ size: number }>
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  close(): Promise<void>
}

type FileVisitor = (name: string, body: Buffer, archiveSize: number) => Promise<void>

class TarReader {
  offset = 0
  files = 0
  readonly hash = createHash("sha256")
  constructor(private readonly file: ArchiveSource, readonly size: number, private readonly onFile?: FileVisitor) {}
  async bytes(size: number): Promise<Buffer> {
    if (this.offset + size > this.size) throw new Error("Truncated archive")
    const buffer = Buffer.alloc(size)
    let read = 0
    while (read < size) { const next = await this.file.read(buffer, read, size - read, this.offset + read); if (!next.bytesRead) throw new Error("Truncated archive"); read += next.bytesRead }
    this.offset += size; this.hash.update(buffer)
    return buffer
  }
  async next(expected: string, raw = false): Promise<any> {
    if (!safeName(expected) || ++this.files > FILES_MAX) throw new Error("Unsafe archive path or count")
    let block = await this.bytes(BLOCK)
    const text = (start: number, length: number) => block.subarray(start, start + length).toString().replace(/\0.*$/s, "")
    const nameOf = () => [text(345, 155), text(0, 100)].filter(Boolean).join("/")
    const checkedSize = (kind: number) => {
      const checksum = text(148, 8).trim(), sizeText = text(124, 12).trim()
      if (!/^[0-7]+$/.test(checksum) || !/^[0-7]+$/.test(sizeText)) throw new Error("Invalid tar numeric field")
      const size = Number.parseInt(sizeText, 8), sum = Number.parseInt(checksum, 8)
      block.fill(32, 148, 156)
      if (block.reduce((total, byte) => total + byte, 0) !== sum || text(257, 6) !== "ustar" || block[156] !== kind || size > (kind === 48 ? entryLimit(expected) : ENTRY_MAX)) throw new Error("Unsafe or unexpected archive entry")
      return size
    }
    let extended: string | undefined
    if (block[156] === 120) {
      if (nameOf() !== "PaxHeader") throw new Error("Unsafe tar path record")
      const length = checkedSize(120)
      if (length > 2048) throw new Error("Oversized tar path record")
      const bytes = await this.bytes(length), path = bytes.toString("utf8")
      const match = /^(\d+) path=([^\n]+)\n$/.exec(path)
      if (!match || Number(match[1]) !== length || !Buffer.from(path).equals(bytes) || !safeName(match[2]!)) throw new Error("Unsafe tar path record")
      extended = match[2]
      if (length % BLOCK && (await this.bytes(BLOCK - length % BLOCK)).some(byte => byte !== 0)) throw new Error("Invalid tar padding")
      block = await this.bytes(BLOCK)
    }
    if (extended && nameOf() !== "snapshot.json") throw new Error("Unsafe extended archive entry")
    const name = extended ?? nameOf()
    const size = checkedSize(48)
    if (name !== expected || !safeName(name)) throw new Error("Unsafe or unexpected archive entry")
    const bytes = await this.bytes(size)
    const value = raw ? bytes : JSON.parse(bytes.toString("utf8"))
    if (size % BLOCK && (await this.bytes(BLOCK - size % BLOCK)).some(byte => byte !== 0)) throw new Error("Invalid tar padding")
    await this.onFile?.(expected, bytes, this.size)
    return value
  }
  async end() {
    if (this.size - this.offset !== 2 * BLOCK || (await this.bytes(2 * BLOCK)).some(byte => byte !== 0)) throw new Error("Archive has extra or missing files")
    return this.hash.digest("hex")
  }
}
export interface ReviewedLargeArchive { tenantId: string; backupId: string; digest: string; count: number; path: string; companionId?: string; source?: () => ArchiveSource }
async function visitArchive(path: string, visit?: (name: string, value: unknown) => Promise<void>, source?: () => ArchiveSource, onFile?: FileVisitor): Promise<ReviewedLargeArchive> {
  const purpose = source ? "secondary" : "archive"
  const file: ArchiveSource = source ? source() : await open(path, "r")
  try {
    const size = (await file.stat()).size
    if (size > LARGE_ARCHIVE_MAX) throw new Error("Archive exceeds 32 GiB")
    const tar = new TarReader(file, size, onFile)
    const manifest = await tar.next("tenuvault-manifest.json")
    const mixed = manifest?.version === 3
    if ((!mixed && manifest?.version !== 2) || !identity.test(manifest.sourceTenantId) || !(mixed ? /^backup-\d{4}-\d{2}-\d{2}-\d{6}$/ : /^backup-large-\d{4}-\d{2}-\d{2}-\d{6}$/).test(manifest.backupId) || (mixed && !/^backup-large-\d{4}-\d{2}-\d{2}-\d{6}$/.test(manifest.companionId))) throw new Error("Invalid archive identity")
    const ids: string[] = mixed ? [manifest.backupId, manifest.companionId] : [manifest.backupId]
    const manifests: Record<string, any>[] = []
    let count = 0, allowedBytes = 0
    for (const [index, id] of ids.entries()) {
      const prefix = mixed ? `${id}/` : ""
      const start = tar.offset
      const metadata = await tar.next(prefix + "metadata.json")
      if (metadata?.BackupFolder !== id || (metadata.TenantId && metadata.TenantId.toLowerCase() !== manifest.sourceTenantId.toLowerCase())) throw new Error("Archive source identity mismatch")
      const { limits, relationship } = allowance(metadata, !mixed || index === 1, purpose)
      const startFiles = tar.files
      const read: JsonFileReader = async name => {
        if (tar.files - startFiles + 2 >= limits.files) throw new Error("Archive file count exceeds the inventory allowance")
        const value = await tar.next(prefix + name)
        if (tar.offset - start > limits.bytes) throw new Error("Archive exceeds the inventory size allowance")
        return value
      }
      for await (const entry of largeFiles(metadata, read, relationship)) if (entry.name !== "metadata.json") await visit?.(`${id}/${entry.name}`, entry.value)
      if (mixed && metadata.AssignedGroups !== undefined) {
        const name = prefix + BACKUP_ASSIGNED_GROUPS_FILE
        const bytes = verifyAssignedGroupsEntry(metadata.AssignedGroups, await tar.next(name, true))
        await visit?.(name, bytes)
      }
      if (mixed && metadata.AuditArchive !== undefined) {
        const name = prefix + AUDIT_ARCHIVE_FILE
        const bytes = verifyAuditArchiveEntry(metadata.AuditArchive, await tar.next(name, true))
        await visit?.(name, bytes)
      }
      if (tar.offset - start > limits.bytes) throw new Error("Archive exceeds the inventory size allowance")
      count += limits.count
      allowedBytes += limits.bytes
      manifests.push(metadata)
    }
    if (mixed && !eligiblePair(ids[0]!, manifests[0]!, ids[1]!, manifests[1]!, purpose)) throw new Error("Archive companion does not match")
    const digest = await tar.end()
    if (size > Math.min(LARGE_ARCHIVE_MAX, allowedBytes)) throw new Error("Archive exceeds the inventory size allowance")
    // Both completion markers follow the digest and all referenced contents.
    for (const [index, id] of ids.entries()) await visit?.(`${id}/metadata.json`, manifests[index])
    return { tenantId: manifest.sourceTenantId.toLowerCase(), backupId: manifest.backupId, ...(mixed ? { companionId: manifest.companionId } : {}), digest, count, path }
  } finally { await file.close() }
}
export async function reviewEncryptedArchive(source: () => ArchiveSource): Promise<ReviewedLargeArchive> {
  return { ...await visitArchive("", undefined, source), source }
}

/** Re-read a reviewed archive in wire order, preserving the exact JSON used for file hashes. */
export async function visitArchiveFiles(archive: ReviewedLargeArchive, onFile: FileVisitor) {
  const checked = await visitArchive(archive.path, undefined, archive.source, onFile)
  if (checked.digest !== archive.digest || checked.tenantId !== archive.tenantId || checked.backupId !== archive.backupId) throw new Error("The archive changed since review")
}

/** Reconstruct the same tar stream for review and the second import pass, entirely in memory. */
export async function* archiveRecords(files: AsyncIterable<{ name: string; body: Buffer }>) {
  for await (const file of files) yield* record(file.name, file.body)
  yield Buffer.alloc(2 * BLOCK)
}

export const reviewLargeArchive = (path: string) => visitArchive(path)
export async function importLargeArchive(store: LocalBlobStore, archive: ReviewedLargeArchive): Promise<void> {
  const account = `tvlocal-${archive.tenantId}`
  const ids = [archive.backupId, ...(archive.companionId ? [archive.companionId] : [])]
  // Check every destination before claiming any of them.
  for (const id of ids) {
    const container = backupContainer(id), prefix = `${id}/`
    await store.createContainer(account, container)
    if ((await store.list(account, container, prefix)).length || (container !== BACKUP_CONTAINER && (await store.list(account, container, backupBlobName(prefix))).length)) throw new Error("This backup already exists on this device")
  }
  const written = new Map<string, { container: string; etag: string }>()
  const put = async (id: string, name: string, value: unknown) => {
    const container = backupContainer(id)
    const previous = written.get(name)
    const data = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
    if (data.length > MAX_BACKUP_ARCHIVE_BYTES) throw new Error("Imported backup file exceeds the 32 MiB read limit")
    const blob = await store.put(account, container, name, data, "application/json", !previous, undefined, previous?.etag)
    written.set(name, { container, etag: blob.etag! })
  }
  const pending = new Set<Promise<void>>()
  let failure: unknown
  try {
    for (const id of ids) {
      await put(id, `${id}/.tenuvault-owner.json`, { Source: "TenuVault Desktop", TenantId: archive.tenantId, RunId: randomUUID() })
    }
    const manifests = new Map<string, any>()
    const checked = await visitArchive(archive.path, async (name, value) => {
      const id = name.split("/")[0]!
      if (!ids.includes(id)) throw new Error("The archive changed since review")
      if (name === `${id}/metadata.json`) { manifests.set(id, value); return }
      const task = put(id, backupBlobName(name), value).catch(error => { failure ??= error }).finally(() => pending.delete(task))
      pending.add(task)
      if (pending.size >= 16) await Promise.race(pending)
      if (failure) throw failure
    }, archive.source)
    await Promise.all(pending)
    if (failure) throw failure
    if (checked.digest !== archive.digest || checked.tenantId !== archive.tenantId || checked.backupId !== archive.backupId || checked.companionId !== archive.companionId) throw new Error("The archive changed since review")
    for (const id of ids) {
      const metadata = manifests.get(id)
      await put(id, `${id}/.tenuvault-owner.json`, { Source: "TenuVault Desktop", TenantId: archive.tenantId, RunId: metadata.RunId ?? randomUUID(), ...(metadata.CompanionBackup ? { CompanionBackup: metadata.CompanionBackup } : {}), ...(backupContainer(id) !== BACKUP_CONTAINER ? { LargeInventory: { version: 1 } } : {}) })
    }
    for (const id of ids) {
      const metadata = manifests.get(id)
      await put(id, `${id}/metadata.json`, { ...metadata, SourceTenantId: archive.tenantId, Import: { sha256: archive.digest, provenance: "User-reviewed tar; source identity is not cryptographically verified" } })
    }
  } catch (error) {
    await Promise.all(pending)
    // Manifests were published last, so retiring our writes in reverse order takes them out
    // first. A replacement or a file published by another writer stays where it is.
    const cleanup: string[] = []
    for (const [name, { container, etag }] of [...written].reverse()) {
      try { await store.delete(account, container, name, { despiteDamage: true, ifMatch: etag }) }
      catch (failure) {
        if (failure instanceof Error && failure.message !== name) cleanup.push(failure.message)
      }
    }
    if (cleanup.length) throw new Error(`Archive import failed. ${cleanup.join(" ")}`, { cause: error })
    throw error
  }
}
