import { recordedCoverage } from "../../shared/backup-outcomes"
import { copyableHalf } from "../../shared/backup-companion"
import { DIRECTORY_SCHEMAS, directoryObjectId, assertDirectorySnapshot, assertDirectoryDefinition } from "../../shared/intune/entra-directory"
import { comparableSnapshot } from "../../shared/intune/compare"
import { createHash } from "node:crypto"
import { LARGE_SHARD_ITEMS, indexPath, largeIndexes, readIndexShard, relationPath, safeLargeId, type LargeEntry, type LargeIndex } from "../../shared/large-backup"
import { snapshotHash } from "../../portal/lib/policies/backup-manifest"
import { typeForFolder, type Item } from "../../shared/intune/registry"

export class BackupFingerprintMismatch extends Error {}

export const LARGE_ENTRY_MAX = 8 * 1024 * 1024

/** The same completeness and count checks apply to archive transfers and local recovery. */
export function checkedLargeInventory(metadata: Record<string, any>, requireLarge = true, purpose: "archive" | "secondary" = "archive") {
  const indexes = largeIndexes(metadata)
  if (!metadata.Items || typeof metadata.Items !== "object" || Array.isArray(metadata.Items) || !metadata.ItemCounts || typeof metadata.ItemCounts !== "object") throw new Error("Invalid backup inventory")
  const legacy = Object.keys(metadata.Items).length
  const counts: Record<string, number> = {}
  for (const key of Object.keys(metadata.Items)) {
    const folder = key.split("/")[0]!
    if (!typeForFolder(folder) || typeForFolder(folder)?.volume === "large" || indexes[folder]) throw new Error("Invalid legacy inventory folder")
    counts[folder] = (counts[folder] ?? 0) + 1
  }
  for (const [folder, index] of Object.entries(indexes)) counts[folder] = index.count
  const policies = Object.entries(counts).reduce((sum, [folder, count]) => sum + (typeForFolder(folder)?.inventory ? 0 : count), 0)
  if (metadata.ItemCounts.TotalPolicies !== policies || Object.entries(metadata.ItemCounts).some(([folder, count]) => folder !== "TotalPolicies" && count !== (counts[folder] ?? 0)) || Object.entries(counts).some(([folder, count]) => metadata.ItemCounts[folder] !== count)) throw new Error("Invalid backup counts")
  const eligible = purpose === "secondary" ? copyableHalf(metadata) : recordedCoverage(metadata) === "Complete"
  if ((requireLarge && !Object.keys(indexes).length) || legacy > 60_000 || metadata.Status !== "Success" || metadata.Failures !== 0 || !eligible) throw new Error("Only complete large backups can be exported or imported")
  for (const [folder, index] of Object.entries(indexes)) if (!index.complete || !typeForFolder(folder) || metadata.ItemCounts?.[folder] !== index.count) throw new Error("Invalid large backup counts")
  const count = legacy + Object.values(indexes).reduce((sum, index) => sum + index.count, 0)
  return { indexes, count }
}

interface LargeObjectVerification {
  reuse(folder: string, entry: LargeEntry): boolean
  verified(folder: string, entry: LargeEntry): void
}

export type JsonFileReader = (name: string) => Promise<any>
export async function* indexedEntries(folder: string, index: LargeIndex, read: JsonFileReader): AsyncGenerator<LargeEntry> {
  if (!index.complete) throw new Error("This large type was not read in full")
  let previous = ""
  for (let shard = 0; shard < index.shards; shard++) {
    const entries = readIndexShard(await read(indexPath(folder, shard)), Math.min(LARGE_SHARD_ITEMS, index.count - shard * LARGE_SHARD_ITEMS), previous)
    for (const entry of entries) { previous = entry.id; yield entry }
  }
}

/** A canonical archive order validates every reference before admitting its bytes. */
export async function* largeFiles(metadata: Record<string, any>, read: JsonFileReader, relationship?: (shards: number) => void, verify?: (name: string, hash?: string) => void, objects?: LargeObjectVerification): AsyncGenerator<{ name: string; value: unknown }> {
  yield { name: "metadata.json", value: metadata }
  const legacyPaths = new Set<string>()
  for (const [identity, item] of Object.entries(metadata.Items ?? {}) as Array<[string, { file: string; hash: string; sha256?: string }]>) {
    const [folder, id, ...rest] = identity.split("/")
    if (!folder || !id || rest.length || !/^[A-Za-z0-9]+$/.test(folder) || !/^[^/\\]+\.json$/.test(item.file)) throw new Error("Invalid backup inventory")
    if (typeForFolder(folder)?.folder && Object.hasOwn(DIRECTORY_SCHEMAS, typeForFolder(folder)!.folder)) throw new Error("Large directory inventories require sharded archives")
    const name = `${folder}/${item.file}`, value = await read(name)
    if (legacyPaths.has(name.toLowerCase())) throw new Error("Duplicate archive path")
    legacyPaths.add(name.toLowerCase())
    if (value.id !== id || snapshotHash(value as Item) !== item.hash) throw new BackupFingerprintMismatch("Backup fingerprint mismatch")
    verify?.(name, item.sha256)
    yield { name, value }
  }
  for (const [folder, index] of Object.entries(largeIndexes(metadata)).sort(([a], [b]) => a < b ? -1 : 1)) {
    const canonical = typeForFolder(folder)?.folder
    if (canonical && Object.hasOwn(DIRECTORY_SCHEMAS, canonical) && canonical !== folder) throw new Error("Invalid directory inventory folder")
    if (!index.complete) throw new Error("The large backup is incomplete")
    let previous = ""
    for (let shard = 0; shard < index.shards; shard++) {
      const name = indexPath(folder, shard)
      const entries = readIndexShard(await read(name), Math.min(LARGE_SHARD_ITEMS, index.count - shard * LARGE_SHARD_ITEMS), previous)
      verify?.(name, metadata.LargeIndexHashes?.[name])
      yield { name, value: entries }
      for (const entry of entries) {
        if (folder in DIRECTORY_SCHEMAS && !directoryObjectId(folder, entry.id)) throw new Error("Invalid directory object ID")
        previous = entry.id
        if (objects?.reuse(folder, entry)) continue
        const name = `${folder}/${entry.file}`, value = await read(name)
        if (value.id !== entry.id || snapshotHash(value as Item) !== entry.hash) throw new BackupFingerprintMismatch("Backup fingerprint mismatch")
        assertDirectorySnapshot(folder, value as Item)
        verify?.(name, entry.sha256)
        yield { name, value }
        for (const [property, reference] of Object.entries(value) as Array<[string, any]>) {
          if (!reference || typeof reference !== "object" || Array.isArray(reference) || !["sorted-id-shards-v1", "sorted-object-shards-v1"].includes(reference.format)) continue
          if (!safeLargeId(property) || reference.complete !== true || typeof reference.hash !== "string" || !/^[a-f0-9]{64}$/.test(reference.hash) || !Number.isSafeInteger(reference.count) || reference.count < 0 || reference.count > 500_000 || !Number.isSafeInteger(reference.shards) || reference.shards !== Math.ceil(reference.count / LARGE_SHARD_ITEMS)) throw new Error("Invalid relationship inventory")
          relationship?.(reference.shards)
          const hash = createHash("sha256")
          let last = ""
          for (let part = 0; part < reference.shards; part++) {
            const child = relationPath(folder, entry.id, property, part), ids = await read(child)
            if (!Array.isArray(ids) || ids.length !== Math.min(LARGE_SHARD_ITEMS, reference.count - part * LARGE_SHARD_ITEMS)) throw new Error("Invalid relationship shard")
            for (const value of ids) {
              const id = reference.format === "sorted-id-shards-v1" ? value : value?.id
              if (reference.format === "sorted-object-shards-v1" && (!value || typeof value !== "object" || Array.isArray(value) || Buffer.byteLength(JSON.stringify(value)) > 8192)) throw new Error("Invalid sub-collection definition")
              if (folder in DIRECTORY_SCHEMAS && reference.format === "sorted-object-shards-v1") assertDirectoryDefinition(property, value as Item)
              if (!safeLargeId(id) || id.toLowerCase() <= last.toLowerCase()) throw new Error("Invalid relationship ID")
              hash.update(JSON.stringify(reference.format === "sorted-id-shards-v1" ? value : comparableSnapshot(value)) + "\n"); last = id
            }
            yield { name: child, value: ids }
          }
          if (hash.digest("hex") !== reference.hash) throw new BackupFingerprintMismatch("Relationship fingerprint mismatch")
        }
        objects?.verified(folder, entry)
      }
    }
  }
}
