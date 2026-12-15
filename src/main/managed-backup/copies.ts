import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { completeHalf } from "../../shared/backup-companion"
import { MAX_BACKUP_ARCHIVE_TOTAL_BYTES } from "../../shared/constants"
import { isGuid } from "../../shared/security"
import { reviewArchive } from "../backup/archive"

const magic = Buffer.from("TVC1")
const headerBytes = magic.length + 32 + 12 + 12
const keyId = (master: Buffer) => createHash("sha256").update(master).digest().subarray(0, 12)
export const copyLimit = MAX_BACKUP_ARCHIVE_TOTAL_BYTES + headerBytes + 16
export interface CopyTarget {
  readonly id: string
  putOnce(name: string, data: Buffer): Promise<void>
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
  if (!isGuid(tenant) || archive.tenantId !== tenant.toLowerCase() || !completeHalf(metadata)
    || metadata.CompanionBackup !== undefined || metadata.LargeItems !== undefined || metadata.RunStatus !== undefined) {
    throw new Error("Expected a complete ordinary backup for this tenant")
  }
  const content = [...archive.files.keys()].sort().map(name => [name, createHash("sha256").update(archive.files.get(name)!).digest("hex")])
  return { ...archive, contentDigest: createHash("sha256").update(JSON.stringify(content)).digest("hex") }
}

export async function recoverCopy(data: Buffer, master: Buffer, tenant: string, expectedBackupId: string) {
  if (data.length > copyLimit || data.length <= headerBytes + 16 || !data.subarray(0, 4).equals(magic)) throw new Error("Invalid copy")
  const header = data.subarray(0, headerBytes)
  if (!header.subarray(48).equals(keyId(master))) throw new Error("Use the recovery key for this copy")
  const decipher = createDecipheriv("aes-256-gcm", derive(master, header), header.subarray(36, 48))
  decipher.setAAD(header)
  decipher.setAuthTag(data.subarray(-16))
  const raw = Buffer.concat([decipher.update(data.subarray(headerBytes, -16)), decipher.final()])
  const archive = await ordinary(raw, tenant)
  if (archive.backupId !== expectedBackupId) throw new Error("Unexpected backup identity")
  return archive
}

// Stage ciphertext before attempting delivery. A restart retries exactly the persisted bytes.
export class CopyQueue {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS copies (
      destination TEXT NOT NULL, tenant TEXT NOT NULL, backup TEXT NOT NULL, digest TEXT NOT NULL,
      name TEXT NOT NULL UNIQUE, payload BLOB, attempts INTEGER NOT NULL DEFAULT 0,
      next_try INTEGER NOT NULL DEFAULT 0, verified_at INTEGER,
      PRIMARY KEY(destination, tenant, backup)
    )`)
  }

  async enqueue(destination: string, tenant: string, zip: Buffer, master: Buffer) {
    if (!isGuid(destination) || zip.length > MAX_BACKUP_ARCHIVE_TOTAL_BYTES) throw new Error("Invalid copy request")
    const raw = Buffer.from(zip)
    const archive = await ordinary(raw, tenant)
    const name = createHash("sha256").update(JSON.stringify([destination, archive.tenantId, archive.backupId])).digest("hex") + ".tvc"
    const result = this.db.prepare(`INSERT INTO copies(destination,tenant,backup,digest,name,payload)
      VALUES (?,?,?,?,?,?) ON CONFLICT(destination,tenant,backup) DO NOTHING`)
      .run(destination, archive.tenantId, archive.backupId, archive.contentDigest, name, seal(raw, master))
    if (!result.changes && this.db.prepare("SELECT digest FROM copies WHERE name=?").get(name)?.digest !== archive.contentDigest) {
      throw new Error("The backup changed after staging")
    }
    return name
  }

  async deliverNext(target: CopyTarget, tenant: string, now = Date.now(), recoveryKey?: Buffer) {
    if (!isGuid(tenant) || !isGuid(target.id)) throw new Error("Invalid copy target")
    const row = this.db.prepare(`SELECT name,payload,attempts,backup,digest FROM copies WHERE destination=? AND tenant=?
      AND payload IS NOT NULL AND next_try<=? ORDER BY next_try,rowid LIMIT 1`).get(target.id, tenant.toLowerCase(), now)
    if (!row) return null
    const name = String(row.name)
    const payload = Buffer.from(row.payload as Uint8Array)
    try {
      await target.putOnce(name, payload)
      const stored = await target.read(name)
      if (!payload.equals(stored)) {
        // A rebuilt queue may seal identical content with a new salt.
        if (!recoveryKey || (await recoverCopy(stored, recoveryKey, tenant, String(row.backup))).contentDigest !== row.digest) {
          throw new Error("Secondary copy verification failed")
        }
      }
      this.db.prepare("UPDATE copies SET verified_at=?,payload=NULL WHERE name=? AND payload IS NOT NULL").run(Date.now(), name)
      return name
    } catch (error) {
      const delay = Math.min(3600_000, 30_000 * 2 ** Number(row.attempts))
      this.db.prepare("UPDATE copies SET attempts=attempts+1,next_try=? WHERE name=? AND payload IS NOT NULL").run(now + delay, name)
      throw error
    }
  }
}
