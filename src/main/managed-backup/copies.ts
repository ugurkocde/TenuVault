import { statfsSync } from "node:fs"
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { LARGE_ARCHIVE_MAX, reviewEncryptedArchive } from "../backup/large-archive"
import type { CopyLocation, CopyStatus, RecoveryIndex } from "../../shared/managed-backup"
import { isBackupName, parseBackupName } from "../../shared/intune/backup-names"
import type { CopyIntent } from "../backup/engine"
import { activeCopyHolds, stagingHold, type StagingHold } from "../backup/copy-staging"
import { BACKUP_RUN_RECORD_FILE, MAX_BACKUP_ARCHIVE_TOTAL_BYTES } from "../../shared/constants"
import { isGuid, isSafeArchivePath } from "../../shared/security"
import { stageCopy } from "./stage"
import { copyableHalf } from "../../shared/backup-companion"
import { reviewArchive } from "../backup/archive"
import { publishJson, reviewJson } from "./json-copy"

const magic = Buffer.from("TVC1")
const headerBytes = magic.length + 32 + 12 + 12
const keyId = (master: Buffer) => createHash("sha256").update(master).digest().subarray(0, 12)
const envelopeKeyId = (data: Buffer) => data.subarray(48, headerBytes)
export const copyLimit = MAX_BACKUP_ARCHIVE_TOTAL_BYTES + headerBytes + 16
export interface CopyTarget {
  readonly id: string
  readonly format?: "json" | "encrypted"
  close?(): void
  /** Progress is cumulative for this object, in bytes. */
  putOnce(name: string, data: Buffer, onProgress?: (uploadedBytes: number) => void): Promise<void>
  read(name: string): Promise<Buffer>
}

function derive(master: Buffer, header: Buffer) {
  if (master.length !== 32) throw new Error("Invalid recovery key")
  return hkdfSync("sha256", master, header.subarray(4, 36), "TenuVault secondary v1", 32)
}

function seal(raw: Buffer, master: Buffer) {
  const header = Buffer.concat([magic, randomBytes(32), randomBytes(12), keyId(master)])
  const cipher = createCipheriv("aes-256-gcm", derive(master, header), header.subarray(36, 48))
  cipher.setAAD(header)
  return Buffer.concat([header, cipher.update(raw), cipher.final(), cipher.getAuthTag()])
}

async function ordinary(raw: Buffer, tenant: string) {
  const archive = await reviewArchive(raw)
  const metadata = JSON.parse(archive.files.get("metadata.json")!.toString())
  if (!isGuid(tenant) || archive.tenantId !== tenant.toLowerCase() || !copyableHalf(metadata)
    || metadata.CompanionBackup !== undefined || metadata.LargeItems !== undefined || metadata.RunStatus !== undefined) {
    throw new Error("Expected a complete ordinary backup for this tenant")
  }
  const content = [...archive.files.keys()].sort().map(name => [name, createHash("sha256").update(archive.files.get(name)!).digest("hex")])
  return { ...archive, contentDigest: createHash("sha256").update(JSON.stringify(content)).digest("hex") }
}

function unseal(data: Buffer, master: Buffer) {
  if (data.length > copyLimit || data.length <= headerBytes + 16 || !data.subarray(0, 4).equals(magic)) throw new Error("Invalid copy")
  const header = data.subarray(0, headerBytes)
  if (!envelopeKeyId(header).equals(keyId(master))) throw new Error("Use the recovery key for this copy")
  const decipher = createDecipheriv("aes-256-gcm", derive(master, header), header.subarray(36, 48))
  decipher.setAAD(header)
  decipher.setAuthTag(data.subarray(-16))
  return Buffer.concat([decipher.update(data.subarray(headerBytes, -16)), decipher.final()])
}

export async function recoverCopy(data: Buffer, master: Buffer, tenant: string, expectedBackupId: string) {
  const raw = unseal(data, master)
  const archive = await ordinary(raw, tenant)
  if (archive.backupId !== expectedBackupId) throw new Error("Unexpected backup identity")
  return archive
}

const partSize = 16 * 1024 * 1024
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")
const copyName = (destination: string, tenant: string, backup: string) => sha(JSON.stringify([destination, tenant.toLowerCase(), backup])) + ".tvc"
const indexMagic = Buffer.from("TVI1")
interface Index { tenant: string; backup: string; size: number; hashes: string[] }

// Read encrypted tar segments lazily. Neither verification nor import requires a plaintext temp file.
export async function reviewStoredCopy(target: CopyTarget, name: string, keys: Buffer[], tenant: string, backup: string) {
  if (!isGuid(tenant) || (backup && !isBackupName(backup))) throw new Error("Check the tenant and backup folder name")
  if (name.endsWith(".json")) {
    if (target.format !== "json" || !/^[a-f0-9]{64}\.json$/.test(name)) throw new Error("Invalid recovery object name")
    return reviewJson(target, name, tenant, backup)
  }
  return reviewCatalog(target, await target.read(name), keys, tenant, backup)
}

async function reviewCatalog(target: Pick<CopyTarget, "read">, data: Buffer, keys: Buffer[], tenant: string, backup: string) {
  const key = keys.find(k => envelopeKeyId(data).equals(keyId(k)))
  if (!key) throw new Error("Import the recovery key saved when this copy was made.")
  const raw = unseal(data, key)
  if (!raw.subarray(0, 4).equals(indexMagic)) {
    const archive = await ordinary(raw, tenant)
    if (backup && archive.backupId !== backup) throw new Error("Unexpected backup identity")
    return archive
  }
  const index: Index = JSON.parse(raw.subarray(4).toString())
  if (index.tenant !== tenant.toLowerCase() || !isBackupName(index.backup) || (backup && index.backup !== backup) || !Number.isSafeInteger(index.size)
    || index.size <= 0 || index.size > LARGE_ARCHIVE_MAX || !Array.isArray(index.hashes)
    || index.hashes.length !== Math.ceil(index.size / partSize) || index.hashes.some(hash => !/^[a-f0-9]{64}$/.test(hash))) throw new Error("Invalid recovery index")
  const archive = await reviewEncryptedArchive(() => {
    let cached = -1, plain: Buffer = Buffer.alloc(0)
    return {
      async stat() { return { size: index.size } },
      async close() { plain.fill(0) },
      async read(buffer, offset, length, position) {
        const part = Math.floor(position / partSize)
        if (cached !== part) {
          const hash = index.hashes[part]
          if (!hash) throw new Error("Missing recovery segment")
          const bytes = await target.read(hash + ".part")
          if (sha(bytes) !== hash) throw new Error("Recovery segment changed")
          plain = unseal(bytes, key)
          if (plain.length !== Math.min(partSize, index.size - part * partSize)) throw new Error("Incomplete recovery segment")
          cached = part
        }
        const start = position % partSize
        return { bytesRead: plain.copy(buffer, offset, start, start + length) }
      },
    }
  })
  if (archive.tenantId !== index.tenant || archive.backupId !== index.backup) throw new Error("Unexpected backup identity")
  return archive
}

export interface RecoveryPage extends RecoveryIndex {
  destinationId: string
  before?: number
}

// Only publish the fields needed to find and read a copy, including in service status.
export function recoveryLocation(location: CopyLocation): CopyLocation {
  if (location.kind === "folder") return { kind: "folder", root: location.root }
  const { bucket, region, owner, prefix, format } = location
  return { kind: "s3", bucket, region, owner, prefix, ...(format === "json" && { format }) }
}

export async function recoveryIndex(tenant: string, fetchPage: (before?: number) => Promise<RecoveryPage | undefined>) {
  const first = await fetchPage()
  if (!first?.entries.length) throw new Error("No verified copies available for this destination.")
  const entries = [...first.entries]
  let before = first.before
  while (before !== undefined) {
    const next = await fetchPage(before)
    if (!next || next.destinationId !== first.destinationId || (next.before !== undefined && next.before >= before)) {
      throw new Error("The destination changed. Save the recovery index again.")
    }
    entries.push(...next.entries)
    before = next.before
  }
  entries.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt))
  return JSON.stringify({ version: 1, tenant, destination: first.destination, entries }, null, 2)
}

// Include resumed segments in completion, but measure throughput only during writes.
function trackTransfer(target: CopyTarget) {
  const progress = { sentBytes: 0, totalBytes: 0, bytesPerSecond: 0 }
  let written = 0, writeMs = 0
  const put = async (object: string, bytes: Buffer) => {
    const start = performance.now(), before = progress.sentBytes
    const report = (sent: number) => {
      progress.sentBytes = before + sent
      progress.bytesPerSecond = Math.round((written + sent) * 1000 / Math.max(1, writeMs + performance.now() - start))
    }
    await target.putOnce(object, bytes, report)
    report(bytes.length)
    writeMs += performance.now() - start
    written += bytes.length
  }
  return { progress, put }
}

// All formats are staged as ciphertext. A restart retries from exactly the persisted bytes.
export class CopyQueue {
  private transfers = new Map<string, NonNullable<CopyStatus["progress"]>>()

  constructor(private db: DatabaseSync, options: { legacySingleDestination?: boolean } = {}) {
    db.function("capture_time", { deterministic: true }, backup => parseBackupName(String(backup))?.timestamp ?? null)
    db.exec(`PRAGMA auto_vacuum=FULL;
    CREATE TABLE IF NOT EXISTS staging_holds (
      job TEXT PRIMARY KEY, tenant TEXT NOT NULL, body BLOB NOT NULL,
      next_try INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS copies (
      destination TEXT NOT NULL, tenant TEXT NOT NULL, backup TEXT NOT NULL, digest TEXT NOT NULL,
      name TEXT NOT NULL UNIQUE, payload BLOB, attempts INTEGER NOT NULL DEFAULT 0,
      next_try INTEGER NOT NULL DEFAULT 0, verified_at INTEGER,
      PRIMARY KEY(destination, tenant, backup)
    );
    CREATE TABLE IF NOT EXISTS segments (
      batch TEXT NOT NULL, hash TEXT NOT NULL, payload BLOB NOT NULL, verified INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(batch,hash)
    )`)
    // Keep an existing service installation readable by its previous binary during rollback.
    // Explicit redeployment enables multiple destinations and preserves sealed jobs and retry clocks.
    const intents = `CREATE TABLE intents (
      destination TEXT NOT NULL, tenant TEXT NOT NULL, job TEXT NOT NULL, body BLOB NOT NULL,
      next_try INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(${options.legacySingleDestination ? "job" : "job, destination"})
    )`
    const schema = db.prepare("PRAGMA table_info(intents)").all()
    if (!schema.length) db.exec(intents)
    else if (!options.legacySingleDestination && !schema.some(column => column.name === "destination" && column.pk)) {
      db.exec("BEGIN IMMEDIATE")
      try {
        db.exec(`ALTER TABLE intents RENAME TO single_intents;
          ${intents};
          INSERT INTO intents SELECT destination,tenant,job,body,next_try,attempts FROM single_intents ORDER BY rowid;
          DROP TABLE single_intents; COMMIT`)
      } catch (error) { db.exec("ROLLBACK"); throw error }
    }
    // Older verified copies no longer have staged bytes. Leave their statistics unknown.
    const columns = db.prepare("PRAGMA table_info(copies)").all()
    for (const [name, type] of Object.entries({ uploaded_at: "INTEGER", size_bytes: "INTEGER", segment_count: "INTEGER", key_fingerprint: "TEXT" })) {
      if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE copies ADD COLUMN ${name} ${type}`)
    }
  }

  private reserve(bytes: number) {
    const file = this.db.location()
    if (!file) return
    const { bavail, bsize } = statfsSync(file)
    // Keep room for the primary, SQLite rollback records and service state.
    const reusable = Number(this.db.prepare("PRAGMA freelist_count").get()?.freelist_count) * Number(this.db.prepare("PRAGMA page_size").get()?.page_size)
    if (bavail * bsize + reusable < 512 * 1024 * 1024 + 2 * bytes) throw new Error("Insufficient space for secondary staging")
  }

  recordHold(intent: CopyIntent, master: Buffer) {
    if (intent.sharedHold) {
      const hold = seal(Buffer.from(JSON.stringify(stagingHold(intent))), master)
      this.db.prepare("INSERT OR IGNORE INTO staging_holds(job,tenant,body) VALUES(?,?,?)").run(intent.jobId, intent.tenantId, hold)
    }
  }

  prepare(destination: string, intent: CopyIntent, master: Buffer) {
    if (!isGuid(destination) || !isGuid(intent.tenantId) || !isBackupName(intent.backupId)) throw new Error("Invalid backup identity")
    this.recordHold(intent, master)
    const body = seal(Buffer.from(JSON.stringify({ intent, destination })), master)
    this.reserve(body.length)
    this.db.prepare("INSERT INTO intents(destination,tenant,job,body) VALUES(?,?,?,?)").run(destination, intent.tenantId, intent.jobId, body)
  }

  /** All destinations for this run must have staged or been discarded locally.
   * Keep the sealed release request across crashes, offline periods and removal of the final destination. */
  async releaseHolds(tenant: string, keys: () => Buffer[], publish: (hold: StagingHold) => Promise<void>, now = Date.now()) {
    const ready = this.db.prepare(`SELECT * FROM staging_holds h WHERE tenant=? AND next_try<=?
      AND NOT EXISTS (SELECT 1 FROM intents i WHERE i.job=h.job) ORDER BY next_try,rowid LIMIT 10`).all(tenant, now)
    // Filter the whole snapshot before awaiting any publish. A live job may enqueue intents while we wait.
    for (const row of ready.filter(row => !activeCopyHolds.has(String(row.job)))) {
      try {
        const sealed = Buffer.from(row.body as Uint8Array)
        const key = keys().find(k => envelopeKeyId(sealed).equals(keyId(k)))
        if (!key) throw new Error("Original recovery key required")
        const hold: StagingHold = JSON.parse(unseal(sealed, key).toString())
        if (hold.tenantId !== tenant || hold.jobId !== row.job || !hold.folders.every(isBackupName)) throw new Error("Invalid copy binding")
        await publish(hold)
        this.db.prepare("DELETE FROM staging_holds WHERE job=?").run(row.job)
      } catch {
        this.db.prepare("UPDATE staging_holds SET next_try=? WHERE job=?").run(now + 60_000, String(row.job))
      }
    }
  }

  cancelIntent(job: string) {
    this.db.prepare("DELETE FROM intents WHERE job=?").run(job)
  }

  waiting(tenant: string, except?: string, destination?: string) {
    return !!this.db.prepare("SELECT 1 FROM intents WHERE tenant=? AND job<>? AND (? IS NULL OR destination=?) LIMIT 1").get(tenant, except ?? "", destination ?? null, destination ?? null)
  }

  // The intent is durable before dispatch. On restart only a matching, complete commit may be staged.
  async materialize(destination: string, tenant: string, keys: Buffer[], source: (intent: CopyIntent) => (path: string) => Promise<Buffer>, now = Date.now(), signal?: AbortSignal) {
    const row = this.db.prepare("SELECT * FROM intents WHERE destination=? AND tenant=? AND attempts<24 AND next_try<=? ORDER BY next_try,rowid LIMIT 1").get(destination, tenant, now)
    if (!row) return false
    const job = String(row.job)
    try {
      const sealed = Buffer.from(row.body as Uint8Array)
      const key = keys.find(k => envelopeKeyId(sealed).equals(keyId(k)))
      if (!key) throw new Error("Original recovery key required")
      const record = JSON.parse(unseal(sealed, key).toString())
      const intent: CopyIntent = record.intent
      if (job !== intent.jobId || record.destination !== destination || intent.tenantId !== tenant || !isBackupName(intent.backupId)) throw new Error("Invalid copy binding")
      const readRaw = source(intent)
      const primary = JSON.parse(intent.manifest)
      const large = intent.companion ? JSON.parse(intent.companion) : undefined
      const read = (path: string) => {
        if (!isSafeArchivePath(path) || !(path.startsWith(intent.backupId + "/") || (large && path.startsWith(large.BackupFolder + "/")))) throw new Error("Invalid source path")
        signal?.throwIfAborted()
        return readRaw(path)
      }
      const verify = async (id: string, manifest: string, mixed: boolean) => {
        const bytes = await read(id + "/metadata.json")
        if (bytes.equals(Buffer.from(manifest))) return
        // An immutable Azure ordinary half keeps its early metadata and records success separately.
        if (!mixed) throw new Error("Commit not confirmed")
        const saved = JSON.parse(bytes.toString())
        const result = JSON.parse((await read(id + "/" + BACKUP_RUN_RECORD_FILE)).toString())
        for (const entry of [saved, result]) {
          if (entry.TenantId !== tenant || entry.RunId !== job || entry.BackupFolder !== id || entry.AuthMode !== intent.auth) throw new Error("Run record mismatch")
        }
        if (result.RunStatus !== "Success" || saved.CompanionBackup !== large.BackupFolder || !copyableHalf(saved)) throw new Error("Incomplete immutable run")
      }
      if (!copyableHalf(primary) || primary.RunId !== job || primary.TenantId !== tenant || primary.BackupFolder !== intent.backupId) throw new Error("Invalid source manifest")
      await verify(intent.backupId, intent.manifest, !!large)
      if (large) await verify(large.BackupFolder, intent.companion!, false)
      await stageCopy(this, tenant, intent.storageAccountName, destination, key)({ ...intent, read })
      this.db.prepare("DELETE FROM intents WHERE job=? AND destination=?").run(job, destination)
      return true
    } catch (error) {
      if (signal?.aborted) throw error
      this.db.prepare("UPDATE intents SET attempts=attempts+1,next_try=? WHERE job=? AND destination=?").run(now + Math.min(3600_000, 30_000 * 2 ** Number(row.attempts)), job, destination)
      throw error
    }
  }

  pendingDestinations(tenant: string) {
    return this.db.prepare(`SELECT destination FROM intents WHERE tenant=?
      UNION SELECT destination FROM copies WHERE tenant=? AND payload IS NOT NULL`).all(tenant, tenant).map(row => String(row.destination))
  }

  // Only verified catalogs are recoverable. Bound each page to fit the service pipe.
  recoveryPage(destinationId: string, tenant: string, location: CopyLocation, before = Number.MAX_SAFE_INTEGER): RecoveryPage {
    if (!Number.isSafeInteger(before) || before <= 0) throw new Error("Invalid recovery index position")
    const rows = this.db.prepare(`SELECT rowid,backup,name FROM copies WHERE tenant=? AND destination=?
      AND verified_at IS NOT NULL AND rowid<? ORDER BY rowid DESC LIMIT 501`).all(tenant, destinationId, before)
    const destination = recoveryLocation(location)
    const json = destination.kind === "s3" && destination.format === "json"
    return { destinationId, destination, before: rows.length > 500 ? Number(rows[499]!.rowid) : undefined,
      entries: rows.slice(0, 500).map(row => {
        const backupId = String(row.backup), catalog = String(row.name)
        const capturedAt = parseBackupName(backupId)?.timestamp
        if (!capturedAt || !(json ? /^[a-f0-9]{64}\.json$/ : /^[a-f0-9]{64}\.tvc$/).test(catalog)) throw new Error("Invalid recovery entry")
        return { backupId, capturedAt, catalog }
      }) }
  }

  status(destination: string, tenant: string) {
    const counts = this.db.prepare("SELECT COUNT(*) AS pending, SUM(attempts>0) AS failed FROM copies WHERE tenant=? AND destination=? AND payload IS NOT NULL").get(tenant, destination)!
    const last = this.db.prepare(`SELECT backup,name,verified_at,uploaded_at,size_bytes,segment_count,key_fingerprint,capture_time(backup) AS captured FROM copies
      WHERE tenant=? AND destination=? AND verified_at IS NOT NULL ORDER BY captured DESC,verified_at DESC LIMIT 1`).get(tenant, destination)
    const sources = this.db.prepare("SELECT SUM(attempts<24) AS pending, SUM(attempts>0 AND attempts<24) AS failed, SUM(attempts>=24) AS attention FROM intents WHERE tenant=? AND destination=?").get(tenant, destination)!
    const progress = this.transfers.get(destination + ":" + tenant)
    return { pending: Number(counts.pending) + Number(sources.pending), failed: Number(counts.failed) + Number(sources.failed),
      needsAttention: Number(sources.attention),
      ...(progress && { progress: { ...progress } }),
      ...(last?.uploaded_at != null && { lastUploaded: Number(last.uploaded_at), sizeBytes: Number(last.size_bytes),
        segmentCount: Number(last.segment_count) }),
      ...(last?.key_fingerprint != null && { keyFingerprint: String(last.key_fingerprint) }),
      ...(last ? { capturedAt: String(last.captured), lastVerified: Number(last.verified_at), lastBackup: String(last.backup), lastObject: String(last.name) } : {}) }
  }

  abandon(destination: string, tenant: string, standalone = true) {
    if (standalone) this.db.exec("BEGIN IMMEDIATE")
    try {
      this.db.prepare("DELETE FROM intents WHERE destination=? AND tenant=?").run(destination, tenant)
      this.db.prepare("DELETE FROM segments WHERE batch IN (SELECT name FROM copies WHERE destination=? AND tenant=? AND payload IS NOT NULL)").run(destination, tenant)
      this.db.prepare("DELETE FROM copies WHERE destination=? AND tenant=? AND payload IS NOT NULL").run(destination, tenant)
      if (standalone) this.db.exec("COMMIT")
    } catch (error) { if (standalone) this.db.exec("ROLLBACK"); throw error }
    // auto_vacuum returns the freed pages at commit, including a service-owned transaction.
  }

  retry(destination: string, tenant: string) {
    this.db.prepare("UPDATE intents SET next_try=0,attempts=0 WHERE destination=? AND tenant=?").run(destination, tenant)
    this.db.prepare("UPDATE copies SET next_try=0 WHERE destination=? AND tenant=? AND payload IS NOT NULL").run(destination, tenant)
  }

  private stage(destination: string, tenant: string, backup: string, digest: string, payload: Buffer, batch?: string) {
    const name = copyName(destination, tenant, backup)
    const inserted = this.db.prepare(`INSERT INTO copies(destination,tenant,backup,digest,name,payload)
      VALUES(?,?,?,?,?,?) ON CONFLICT(destination,tenant,backup) DO NOTHING`).run(destination, tenant, backup, digest, name, payload)
    if (!inserted.changes) {
      // Publication may have replaced the staging name with a JSON catalog name.
      const previous = this.db.prepare("SELECT name,digest FROM copies WHERE destination=? AND tenant=? AND backup=?").get(destination, tenant, backup)
      if (previous?.digest !== digest) throw new Error("Backup changed after staging")
      return String(previous.name)
    }
    if (batch) this.db.prepare("UPDATE segments SET batch=? WHERE batch=?").run(name, batch)
    return name
  }

  async enqueueLarge(destination: string, tenantId: string, backup: string, stream: AsyncIterable<Buffer>, key: Buffer) {
    if (!isGuid(destination) || !isGuid(tenantId) || !isBackupName(backup)) throw new Error("Invalid large copy request")
    const tenant = tenantId.toLowerCase(), batch = randomUUID()
    const hash = createHash("sha256")
    const index: Index = { tenant, backup, size: 0, hashes: [] }
    const block = Buffer.alloc(partSize)
    let filled = 0
    const flush = () => {
      const sealed = seal(block.subarray(0, filled), key)
      const digest = sha(sealed)
      this.reserve(sealed.length)
      this.db.prepare("INSERT INTO segments(batch,hash,payload) VALUES(?,?,?)").run(batch, digest, sealed)
      index.hashes.push(digest)
      filled = 0
    }
    try {
      for await (const chunk of stream) {
        index.size += chunk.length
        if (index.size > LARGE_ARCHIVE_MAX) throw new Error("Archive exceeds 32 GiB")
        hash.update(chunk)
        for (let offset = 0; offset < chunk.length;) {
          const n = chunk.copy(block, filled, offset)
          offset += n
          filled += n
          if (filled === partSize) flush()
        }
      }
      if (!index.size) throw new Error("Empty archive")
      if (filled) flush()
      const digest = hash.digest("hex")
      const payload = seal(Buffer.concat([indexMagic, Buffer.from(JSON.stringify(index))]), key)
      this.db.exec("BEGIN IMMEDIATE")
      try {
        const name = this.stage(destination, tenant, backup, digest, payload, batch)
        this.db.exec("COMMIT")
        return name
      } catch (error) { this.db.exec("ROLLBACK"); throw error }
    } finally {
      block.fill(0)
      this.db.prepare("DELETE FROM segments WHERE batch=?").run(batch)
    }
  }

  async enqueue(destination: string, tenant: string, zip: Buffer, master: Buffer) {
    if (!isGuid(destination) || zip.length > MAX_BACKUP_ARCHIVE_TOTAL_BYTES) throw new Error("Invalid copy request")
    const raw = Buffer.from(zip)
    const archive = await ordinary(raw, tenant)
    this.reserve(raw.length)
    return this.stage(destination, archive.tenantId, archive.backupId, archive.contentDigest, seal(raw, master))
  }

  private complete(name: string, catalog: string, uploadedAt: number, sizeBytes: number, segmentCount: number, fingerprint: string | null) {
    this.db.prepare(`UPDATE copies SET name=?,verified_at=?,uploaded_at=?,size_bytes=?,segment_count=?,key_fingerprint=?,payload=NULL
      WHERE name=? AND payload IS NOT NULL`).run(catalog, Date.now(), uploadedAt, sizeBytes, segmentCount, fingerprint, name)
    this.db.prepare("DELETE FROM segments WHERE batch=?").run(name)
    return catalog
  }

  private async deliverJson(target: CopyTarget, { progress, put }: ReturnType<typeof trackTransfer>,
    staged: { name: string; tenant: string; backup: string; digest: string; payload: Buffer }, keys: Buffer[], signal?: AbortSignal) {
    const { name, tenant, backup, digest, payload } = staged
    // Authenticate the full local archive before sending any readable data.
    const archive = await reviewCatalog({
      read: async object => {
        signal?.throwIfAborted()
        const row = this.db.prepare("SELECT payload FROM segments WHERE batch=? AND hash=?").get(name, object.slice(0, -".part".length))
        if (!row) throw new Error("Missing recovery segment")
        return Buffer.from(row.payload as Uint8Array)
      },
    }, payload, keys, tenant, backup)
    if (("contentDigest" in archive ? archive.contentDigest : archive.digest) !== digest) throw new Error("Backup changed after staging")
    const catalog = name.replace(/\.tvc$/, ".json")
    let segments = 0, uploadedAt: number | undefined
    await publishJson(archive, catalog, async (object, bytes) => {
      signal?.throwIfAborted()
      // The final byte count is only known once the streaming encoder reaches the catalog.
      if (object === catalog) progress.totalBytes = progress.sentBytes + bytes.length
      await put(object, bytes)
      if (object === catalog) uploadedAt = Date.now()
      else segments++
      if (!(await target.read(object)).equals(bytes)) throw new Error("Secondary copy verification failed")
    })
    if (uploadedAt === undefined) throw new Error("Missing recovery catalog")
    return this.complete(name, catalog, uploadedAt, progress.totalBytes, segments, null)
  }

  async deliverNext(target: CopyTarget, tenant: string, now = Date.now(), recoveryKey?: Buffer | Buffer[], signal?: AbortSignal) {
    if (!isGuid(tenant) || !isGuid(target.id)) throw new Error("Invalid copy target")
    const row = this.db.prepare(`SELECT name,payload,attempts,backup,digest FROM copies WHERE destination=? AND tenant=?
      AND payload IS NOT NULL AND next_try<=? ORDER BY next_try,rowid LIMIT 1`).get(target.id, tenant.toLowerCase(), now)
    if (!row) return null
    const name = String(row.name)
    const payload = Buffer.from(row.payload as Uint8Array)
    const transfer = target.id + ":" + tenant.toLowerCase()
    try {
      const tracking = trackTransfer(target)
      const { progress, put } = tracking
      this.transfers.set(transfer, progress)
      if (target.format === "json") {
        signal?.throwIfAborted()
        if (!recoveryKey) throw new Error("Original recovery key required")
        return await this.deliverJson(target, tracking, { name, tenant, backup: String(row.backup), digest: String(row.digest), payload },
          Array.isArray(recoveryKey) ? recoveryKey : [recoveryKey], signal)
      }
      // Each segment is independently resumable. Publish the encrypted catalog last.
      const segments = this.db.prepare("SELECT hash,verified,length(payload) AS bytes FROM segments WHERE batch=?").all(name)
      const segmentBytes = segments.reduce((sum, segment) => sum + Number(segment.bytes), 0)
      progress.totalBytes = segmentBytes + payload.length
      for (const { hash, verified } of segments) {
        signal?.throwIfAborted()
        const object = hash + ".part"
        // A replacement drive or bucket can be empty even after a successful read-back.
        if (verified) {
          const existing = await target.read(object).catch(() => undefined)
          if (existing) {
            if (sha(existing) !== hash) throw new Error("Secondary segment verification failed")
            progress.sentBytes += existing.length
            continue
          }
          signal?.throwIfAborted()
        }
        const part = this.db.prepare("SELECT payload FROM segments WHERE batch=? AND hash=?").get(name, String(hash))
        if (!part || sha(Buffer.from(part.payload as Uint8Array)) !== hash) throw new Error("Staged segment changed")
        await put(object, Buffer.from(part.payload as Uint8Array))
        if (sha(await target.read(object)) !== hash) throw new Error("Secondary segment verification failed")
        this.db.prepare("UPDATE segments SET verified=1 WHERE batch=? AND hash=?").run(name, String(hash))
      }
      signal?.throwIfAborted()
      await put(name, payload)
      const uploadedAt = Date.now()
      const stored = await target.read(name)
      if (!payload.equals(stored)) {
        // A rebuilt queue may seal identical content with a new salt.
        if (!recoveryKey) throw new Error("Secondary copy verification failed")
        const previous = await reviewCatalog(target, stored, Array.isArray(recoveryKey) ? recoveryKey : [recoveryKey], tenant, String(row.backup))
        if (("contentDigest" in previous ? previous.contentDigest : previous.digest) !== row.digest) {
          throw new Error("Secondary copy verification failed")
        }
      }
      // A rebuilt queue can reuse a catalog sealed with an older recovery key.
      const fingerprint = envelopeKeyId(stored).toString("hex").slice(0, 12).toUpperCase().replace(/(.{4})(?!$)/g, "$1-")
      return this.complete(name, name, uploadedAt, stored.length + segmentBytes, segments.length, fingerprint)
    } catch (error) {
      if (signal?.aborted) throw error
      const delay = Math.min(3600_000, 30_000 * 2 ** Number(row.attempts))
      this.db.prepare("UPDATE copies SET attempts=attempts+1,next_try=? WHERE name=? AND payload IS NOT NULL").run(now + delay, name)
      throw error
    } finally { this.transfers.delete(transfer) }
  }
}
