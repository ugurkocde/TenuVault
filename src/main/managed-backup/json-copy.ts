import { createHash } from "node:crypto"
import { isUtf8 } from "node:buffer"
import JSZip from "jszip"
import { reviewArchive, type ReviewedArchive } from "../backup/archive"
import { archiveRecords, LARGE_ARCHIVE_MAX, reviewEncryptedArchive, visitArchiveFiles, type ArchiveSource, type ReviewedLargeArchive } from "../backup/large-archive"
import { copyableHalf } from "../../shared/backup-companion"
import { MAX_BACKUP_ARCHIVE_BYTES, MAX_BACKUP_ARCHIVE_FILES, MAX_BACKUP_ARCHIVE_TOTAL_BYTES } from "../../shared/constants"
import { isBackupName } from "../../shared/intune/backup-names"
import { isGuid, isSafeArchivePath } from "../../shared/security"
import type { CopyTarget } from "./copies"

const batchSize = 8 * 1024 * 1024
const batchFiles = 4096
const catalogLimit = 2 * 1024 * 1024
const hashPattern = /^[a-f0-9]{64}$/
const namePattern = /^[a-f0-9]{64}\.json$/
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
type Archive = ReviewedArchive | ReviewedLargeArchive
interface Catalog {
  version: 1
  kind: "ordinary" | "large"
  tenant: string
  backup: string
  size: number
  digest: string
  chunks: { hash: string; bytes: number }[]
}

function parse(bytes: Buffer) {
  if (isUtf8(bytes)) {
    try { return JSON.parse(bytes.toString()) } catch { /* No policy content in errors. */ }
  }
  throw new Error("Invalid JSON copy")
}

// Include the capture identity even in unchanged batches. Reusing an object
// from an older backup could let its lifecycle policy expire a new copy early.
const batchHeader = (tenant: string, backup: string) => `{"tenant":${JSON.stringify(tenant)},"backup":${JSON.stringify(backup)},"files":[\n`
const content = ',"content":\n'
// Byte lengths preserve whitespace in group snapshots, audit files and other hashed records.
function descriptor(name: string, bytes: number) {
  return Buffer.from(JSON.stringify({ name, bytes }))
}

export async function publishJson(archive: Archive, catalog: string, put: (name: string, bytes: Buffer) => Promise<void>): Promise<void> {
  if (!namePattern.test(catalog)) throw new Error("Invalid recovery object name")
  const chunks: Catalog["chunks"] = []
  const parts: Buffer[] = []
  const digest = createHash("sha256")
  const start = batchHeader(archive.tenantId, archive.backupId)
  let buffered = 0, count = 0, size = 0
  const flush = async () => {
    if (!count) return
    parts.push(Buffer.from("}\n]}\n"))
    const bytes = Buffer.concat(parts)
    const hash = sha(bytes)
    await put(hash + ".json", bytes)
    chunks.push({ hash, bytes: bytes.length })
    parts.length = buffered = count = 0
  }
  const add = async (name: string, body: Buffer) => {
    parse(body)
    const header = descriptor(name, body.length)
    if (header.length > 4096) throw new Error("Invalid JSON copy")
    const bytes = header.length + body.length + content.length + '{"file":'.length + 3
    if (count === batchFiles || buffered + bytes + start.length + 5 > batchSize) await flush()
    parts.push(Buffer.from((count ? "},\n" : start) + '{"file":'), header, Buffer.from(content), body)
    buffered += bytes
    count++
  }
  if ("files" in archive) {
    for (const [name, body] of archive.files) {
      size += body.length
      digest.update(descriptor(name, body.length)).update(body)
      await add(name, body)
    }
  } else {
    await visitArchiveFiles(archive, async (name, body, archiveSize) => {
      size = archiveSize
      await add(name, body)
    })
  }
  await flush()
  const data: Catalog = {
    version: 1, tenant: archive.tenantId, backup: archive.backupId, size, chunks,
    kind: "files" in archive ? "ordinary" : "large", digest: "files" in archive ? digest.digest("hex") : archive.digest,
  }
  const bytes = Buffer.from(JSON.stringify(data, null, 2))
  checkedCatalog(bytes, archive.tenantId, archive.backupId)
  await put(catalog, bytes)
}

function checkedCatalog(raw: Buffer, tenant: string, backup: string): Catalog {
  if (raw.length > catalogLimit) throw new Error("Oversized JSON catalog")
  const data: Catalog = parse(raw)
  const large = data?.kind === "large"
  if (data?.version !== 1 || (!large && data.kind !== "ordinary") || data.tenant !== tenant.toLowerCase()
    || !isBackupName(data.backup) || (backup && data.backup !== backup)
    || !Number.isSafeInteger(data.size) || data.size <= 0 || data.size > (large ? LARGE_ARCHIVE_MAX : MAX_BACKUP_ARCHIVE_TOTAL_BYTES)
    || typeof data.digest !== "string" || !hashPattern.test(data.digest)
    || !Array.isArray(data.chunks) || !data.chunks.length || data.chunks.length > (large ? 12_000 : 64)) throw new Error("Invalid JSON catalog")
  let total = 0
  for (const chunk of data.chunks) {
    if (typeof chunk?.hash !== "string" || !hashPattern.test(chunk.hash) || !Number.isSafeInteger(chunk.bytes)
      || chunk.bytes <= 0 || chunk.bytes > batchSize + MAX_BACKUP_ARCHIVE_BYTES + 4096) throw new Error("Invalid JSON catalog")
    total += chunk.bytes
  }
  if (total > (large ? data.size * 2 : 2 * MAX_BACKUP_ARCHIVE_TOTAL_BYTES)) throw new Error("Invalid JSON catalog")
  return data
}

async function* records(target: CopyTarget, catalog: Catalog) {
  for (const chunk of catalog.chunks) {
    const bytes = await target.read(chunk.hash + ".json")
    if (bytes.length !== chunk.bytes || sha(bytes) !== chunk.hash) throw new Error("JSON copy changed")
    let offset = 0
    const skip = (text: string) => {
      if (bytes.toString("utf8", offset, offset + text.length) !== text) throw new Error("Invalid JSON copy")
      offset += text.length
    }
    skip(batchHeader(catalog.tenant, catalog.backup))
    for (let count = 1; ; count++) {
      skip('{"file":')
      const end = bytes.indexOf(content, offset)
      if (end < 0 || end - offset > 4096 || count > batchFiles) throw new Error("Invalid JSON copy")
      const entry = parse(bytes.subarray(offset, end))
      if (typeof entry?.name !== "string" || !isSafeArchivePath(entry.name) || !Number.isSafeInteger(entry.bytes)
        || entry.bytes <= 0 || entry.bytes > MAX_BACKUP_ARCHIVE_BYTES) throw new Error("Invalid JSON copy")
      offset = end + content.length
      const body = bytes.subarray(offset, offset + entry.bytes)
      parse(body)
      offset += entry.bytes
      skip("}")
      yield { name: entry.name as string, body }
      if (offset + 4 === bytes.length) { skip("\n]}\n"); break }
      skip(",\n")
    }
  }
}

// TarReader reads sequentially. Every import pass starts a fresh verified batch
// stream and keeps only the current batch and one tar record in memory.
function source(target: CopyTarget, catalog: Catalog): ArchiveSource {
  const stream = archiveRecords(records(target, catalog))
  let pending: Buffer = Buffer.alloc(0), cursor = 0
  return {
    async stat() { return { size: catalog.size } },
    async read(buffer, offset, length, position) {
      if (position !== cursor) throw new Error("Unexpected archive position")
      if (!pending.length) {
        const part = await stream.next()
        if (part.done) throw new Error("Truncated archive")
        pending = part.value
      }
      const bytesRead = pending.copy(buffer, offset, 0, length)
      pending = pending.subarray(bytesRead)
      cursor += bytesRead
      return { bytesRead }
    },
    async close() { await stream.return(undefined) },
  }
}

export async function reviewJson(target: CopyTarget, name: string, tenant: string, backup: string): Promise<Archive> {
  if (!namePattern.test(name) || !isGuid(tenant) || (backup && !isBackupName(backup))) throw new Error("Invalid JSON copy")
  const catalog = checkedCatalog(await target.read(name), tenant, backup)
  if (catalog.kind === "large") {
    const archive = await reviewEncryptedArchive(() => source(target, catalog))
    if (archive.digest !== catalog.digest || archive.tenantId !== catalog.tenant || archive.backupId !== catalog.backup) throw new Error("JSON copy changed")
    return archive
  }
  const zip = new JSZip()
  const names = new Set(["tenuvault-manifest.json"])
  const digest = createHash("sha256")
  let size = 0
  for await (const { name, body } of records(target, catalog)) {
    size += body.length
    if (size > catalog.size || names.size >= MAX_BACKUP_ARCHIVE_FILES || names.has(name.toLowerCase())) throw new Error("Invalid JSON copy")
    names.add(name.toLowerCase())
    digest.update(descriptor(name, body.length)).update(body)
    zip.file(name, body, { createFolders: false })
  }
  if (size !== catalog.size || digest.digest("hex") !== catalog.digest) throw new Error("JSON copy changed")
  zip.file("tenuvault-manifest.json", JSON.stringify({ version: 1, sourceTenantId: catalog.tenant, backupId: catalog.backup }))
  const archive = await reviewArchive(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }))
  const metadata = parse(archive.files.get("metadata.json")!)
  if (!copyableHalf(metadata) || metadata.CompanionBackup !== undefined || metadata.LargeItems !== undefined || metadata.RunStatus !== undefined) {
    throw new Error("Expected a complete ordinary backup for this tenant")
  }
  return { ...archive, digest: catalog.digest }
}
