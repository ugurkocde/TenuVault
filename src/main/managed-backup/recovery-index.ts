import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { isGuid } from "../../shared/security"
import { parseBackupName } from "../../shared/intune/backup-names"
import type { CopyLocation, RecoveryIndex } from "../../shared/managed-backup"
import { checkedS3 } from "./desktop"

const limit = 16 * 1024 * 1024
const invalid = "Invalid recovery index"

// An index is untrusted. Never let a folder named in it grant filesystem access.
export function parseRecoveryIndex(text: string, tenant: string): RecoveryIndex {
  if (Buffer.byteLength(text) > limit) throw new Error(invalid)
  let index: { version?: unknown; tenant?: unknown; destination?: CopyLocation; entries?: unknown[] }
  try { index = JSON.parse(text) } catch { throw new Error(invalid) }
  if (index?.version !== 1 || !isGuid(index.tenant) || !Array.isArray(index.entries) || !index.entries.length ||
      index.entries.length > 100_000) throw new Error(invalid)
  if (index.tenant.toLowerCase() !== tenant.toLowerCase()) throw new Error("The recovery index belongs to a different tenant.")
  const source = index.destination
  let destination: CopyLocation
  if (source?.kind === "s3") {
    const { bucket, region, owner, prefix, format } = source
    destination = checkedS3({ kind: "s3", bucket, region, owner, prefix, format })
  } else if (source?.kind === "folder" && typeof source.root === "string" && source.root.length > 0 && source.root.length <= 32768) {
    destination = { kind: "folder", root: source.root }
  } else throw new Error(invalid)
  const json = destination.kind === "s3" && destination.format === "json"
  const catalogs = new Set<string>(), backups = new Set<string>()
  const entries = index.entries.map((entry: unknown) => {
    const { backupId, capturedAt, catalog } = (entry ?? {}) as Record<string, unknown>
    const parsed = typeof backupId === "string" && parseBackupName(backupId)
    if (!parsed || backups.has(parsed.name) || capturedAt !== parsed.timestamp || typeof catalog !== "string" ||
        !(json ? /^[a-f0-9]{64}\.json$/ : /^[a-f0-9]{64}\.tvc$/).test(catalog) || catalogs.has(catalog)) throw new Error(invalid)
    catalogs.add(catalog)
    backups.add(parsed.name)
    return { backupId: parsed.name, capturedAt: parsed.timestamp, catalog }
  })
  return { destination, entries: entries.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt)) }
}

export async function readRecoveryIndex(path: string, tenant: string, expected?: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > limit) throw new Error(invalid)
    const buffer = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== info.size || (expected !== undefined && !buffer.subarray(0, offset).equals(Buffer.from(expected)))) throw new Error(invalid)
    return parseRecoveryIndex(buffer.toString("utf8", 0, offset), tenant)
  } finally { await file.close() }
}
