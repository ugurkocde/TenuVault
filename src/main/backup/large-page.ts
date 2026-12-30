import { serviceComparison } from "../../shared/redaction"
import { sameSnapshot } from "../../shared/intune/compare"
import { redactMcpPayload } from "../mcp/redactor"
import { createHash } from "node:crypto"
import { indexPath, LARGE_SEARCH_MATCHES, LARGE_SHARD_ITEMS, largeIndexes, readIndexShard, type LargeEntry, type LargeIndex } from "../../shared/large-backup"
import { typeForFolder, type Json } from "../../shared/intune/registry"
import type { JsonFileReader } from "./large-files"

/** One shard per large folder, with its total explicitly separate from the visible policies. */
export async function largeContents(metadata: Record<string, any>, backupId: string, page: number, read: JsonFileReader) {
  if (!Number.isSafeInteger(page) || page < 0 || page > 500) throw new Error("Invalid inventory page")
  const groups = []
  const indexes = largeIndexes(metadata)
  for (const [folder, index] of Object.entries(indexes)) {
    const type = typeForFolder(folder)
    if (!type) throw new Error("Unknown inventory folder")
    const entries = index.complete && page < index.shards ? readIndexShard(await read(indexPath(folder, page)), Math.min(LARGE_SHARD_ITEMS, index.count - page * LARGE_SHARD_ITEMS)) : []
    groups.push({ folder, label: type.label, area: type.area, limitation: type.limitation ?? "This inventory cannot be restored.", count: index.count, policies: entries.map(entry => ({ name: entry.file, path: `${backupId}/${folder}/${entry.file}`, size: 0, type: folder, displayName: entry.displayName || entry.id })) })
  }
  // Existing configuration remains on its current preview path; its inventory is already bounded by metadata.
  const legacy = new Map<string, typeof groups[number]>()
  for (const [key, item] of Object.entries(metadata.Items ?? {}) as Array<[string, { file: string }]>) {
    const [folder, id] = key.split("/")
    const type = typeForFolder(folder!)
    if (!type || indexes[folder!] || !id || !/^[^/\\]+\.json$/.test(item.file)) throw new Error("Invalid backup inventory")
    let group = legacy.get(folder!)
    if (!group) { group = { folder: folder!, label: type.label, area: type.area, limitation: type.limitation ?? "", count: 0, policies: [] }; legacy.set(folder!, group) }
    group.count++; group.policies.push({ name: item.file, path: `${backupId}/${folder}/${item.file}`, size: 0, type: folder!, displayName: item.file.replace(/\.json$/, "") })
  }
  return { backupId, content: { groups: [...legacy.values(), ...groups], metadata }, totalPolicies: Object.entries(metadata.ItemCounts ?? {}).reduce<number>((sum, [folder, count]) => sum + (folder !== "TotalPolicies" && typeof count === "number" ? count : 0), 0), largePage: page, hasMore: Object.values(indexes).some(index => index.complete && page + 1 < index.shards) }
}

/** A search answers after this many shards or matches, so one request stays bounded; `next` continues it. */
const SEARCH_SHARDS = 48
const SEARCH_READS = 8

/** One folder of a large inventory: a single shard, or the objects matching a search from that shard on. */
export async function browseLargeFolder(metadata: Record<string, any>, folder: string, page: number, search: string, read: JsonFileReader) {
  const indexes = largeIndexes(metadata)
  const index = Object.hasOwn(indexes, folder) ? indexes[folder] : undefined
  if (!index?.complete) throw new Error("Invalid large inventory")
  if (!Number.isSafeInteger(page) || page < 0 || page >= Math.max(1, index.shards)) throw new Error("Invalid inventory page")
  const shard = async (at: number) => readIndexShard(await read(indexPath(folder, at)), Math.min(LARGE_SHARD_ITEMS, index.count - at * LARGE_SHARD_ITEMS))
  const words = search.toLowerCase().split(/\s+/).filter(Boolean)
  const items: Array<{ id: string; name?: string }> = []
  let at = page
  const end = Math.min(index.shards, page + (words.length ? SEARCH_SHARDS : 1))
  while (at < end && items.length < LARGE_SEARCH_MATCHES) {
    const batch = await Promise.all(Array.from({ length: Math.min(words.length ? SEARCH_READS : 1, end - at) }, (_, offset) => shard(at + offset)))
    for (const entries of batch) {
      if (words.length && items.length >= LARGE_SEARCH_MATCHES) break
      at++
      for (const entry of entries) {
        const text = `${entry.displayName ?? ""} ${entry.id}`.toLowerCase()
        if (words.every(word => text.includes(word))) items.push({ id: entry.id, ...(entry.displayName ? { name: entry.displayName } : {}) })
      }
    }
  }
  return { folder, count: index.count, items, next: at < index.shards ? at : null }
}

/** Comparisons verify the original file bytes, including any whitespace, before parsing JSON. */
export type ComparisonReader = (name: string) => Promise<Uint8Array>

export async function readComparisonFile(read: ComparisonReader, path: string, sha256?: string): Promise<unknown> {
  const bytes = await read(path)
  if (sha256 !== undefined && createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error("This backup file does not match its recorded fingerprint.")
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) }
  catch { throw new Error("Invalid inventory page") }
}

export async function readComparisonShard(metadata: Record<string, unknown>, folder: string, index: LargeIndex, shard: number, read: ComparisonReader) {
  const path = indexPath(folder, shard)
  const hashes = metadata.LargeIndexHashes
  // Older manifests may omit the map. A declared map must cover every shard we use.
  let sha256: string | undefined
  // The broker verifies source bytes and replaces fingerprints on projected shards.
  const projected = Array.isArray(metadata.RedactedFolders) && metadata.RedactedFolders.includes(folder)
  if (hashes !== undefined && !projected) {
    if (!hashes || typeof hashes !== "object" || Array.isArray(hashes) || !Object.hasOwn(hashes, path)) throw new Error("Invalid inventory shard")
    const hash = (hashes as Record<string, unknown>)[path]
    if (typeof hash !== "string") throw new Error("Invalid inventory shard")
    sha256 = hash
  }
  return readIndexShard(await readComparisonFile(read, path, sha256), Math.min(LARGE_SHARD_ITEMS, index.count - shard * LARGE_SHARD_ITEMS))
}

/** Merge two sorted inventories in bounded windows. A cursor is scoped to one folder and pair. */
export async function compareLargePage(folder: string, before: Record<string, any>, after: Record<string, any>, positions: [number, number], readBefore: ComparisonReader, readAfter: ComparisonReader) {
  const metadata = [before, after]
  const indexes = metadata.map(side => largeIndexes(side)[folder])
  if (indexes.some(index => !index?.complete)) throw new Error("Both backups must completely cover this inventory")
  const readers = [readBefore, readAfter]
  const caches: Array<{ shard: number; entries: ReturnType<typeof readIndexShard> } | undefined> = []
  const pos = [...positions] as [number, number]
  for (let side = 0; side < 2; side++) if (!Number.isSafeInteger(pos[side]) || pos[side]! < 0 || pos[side]! > indexes[side]!.count) throw new Error("Invalid comparison cursor")
  const peek = async (side: number) => {
    const at = pos[side]!, index = indexes[side]!
    if (at >= index.count) return null
    const shard = Math.floor(at / LARGE_SHARD_ITEMS)
    if (caches[side]?.shard !== shard) caches[side] = { shard, entries: await readComparisonShard(metadata[side]!, folder, index, shard, readers[side]!) }
    return caches[side]!.entries[at % LARGE_SHARD_ITEMS]!
  }
  const changes: Array<{ id: string; name?: string; change: "added" | "modified" | "removed" }> = []
  const changed = (entry: LargeEntry, change: "added" | "modified" | "removed") => changes.push({ id: entry.id, ...(entry.displayName ? { name: entry.displayName } : {}), change })
  const projected = [before, after].some(record => Array.isArray(record.RedactedFolders) && record.RedactedFolders.includes(folder))
  let examined = 0, unchanged = 0, skipped = 0
  while (examined < LARGE_SHARD_ITEMS && changes.length < 200) {
    const [left, right] = await Promise.all([peek(0), peek(1)])
    if (!left && !right) break
    examined++
    if (!left || (right && right.id.toLowerCase() < left.id.toLowerCase())) { changed(right!, "added"); pos[1]++ }
    else if (!right || left.id.toLowerCase() < right.id.toLowerCase()) { changed(left, "removed"); pos[0]++ }
    else {
      if (left.hash === right.hash) unchanged++
      else if (!projected) changed(right, "modified")
      else {
        const snapshots = await Promise.all([readComparisonFile(readBefore, folder + "/" + left.file), readComparisonFile(readAfter, folder + "/" + right.file)])
        const [a, b] = serviceComparison(true, ...snapshots)
        if (sameSnapshot(redactMcpPayload(a) as Json, redactMcpPayload(b) as Json)) skipped++
        else changed(right, "modified")
      }
      pos[0]++
      pos[1]++
    }
  }
  return { changes, examined, unchanged, ...(skipped ? { notCompared: skipped } : {}), next: pos[0] < indexes[0]!.count || pos[1] < indexes[1]!.count ? pos : null }
}
