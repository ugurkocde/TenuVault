import { verifySnapshot } from "../../portal/lib/policies/backup-manifest"
import { assertDirectorySnapshot } from "../../shared/intune/entra-directory"
import type { Item } from "../../shared/intune/registry"
import { largeIndexes } from "../../shared/large-backup"
import { isGuid } from "../../shared/security"
import { relationshipIds, sortedRelationshipIds } from "../restore/device-groups"
import { readComparisonFile, readComparisonShard, type ComparisonReader } from "./large-page"

const DISPLAY_LIMIT = 100

/** Look up the selected object in the sorted inventory, then verify the saved snapshot against that entry. */
async function members(groupId: string, metadata: Record<string, unknown>, read: ComparisonReader) {
  const index = largeIndexes(metadata).Groups
  if (!index?.complete || !isGuid(groupId)) throw new Error("Choose a group in a complete inventory.")
  let low = 0, high = index.shards
  const key = groupId.toLowerCase()
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    const entries = await readComparisonShard(metadata, "Groups", index, mid, read)
    if (entries[0]!.id.toLowerCase() > key) { high = mid; continue }
    if (entries.at(-1)!.id.toLowerCase() < key) { low = mid + 1; continue }
    const entry = entries.find(item => item.id.toLowerCase() === key)
    if (!entry) break
    // Only readManifest can retain RedactedFolders on an authenticated service
    // response. The broker verifies the parent and aggregate before projecting IDs.
    const projected = Array.isArray(metadata.RedactedFolders) && metadata.RedactedFolders.includes("Groups")
    const snapshot = await readComparisonFile(read, `Groups/${entry.file}`, projected ? undefined : entry.sha256) as Item
    if (!projected) verifySnapshot(snapshot, entry)
    if (snapshot.id !== entry.id) throw new Error("Invalid inventory page")
    assertDirectorySnapshot("Groups", snapshot)
    const ids = projected ? sortedRelationshipIds : relationshipIds
    return ids(path => readComparisonFile(read, path), null, "Groups", entry.id, "members", snapshot.members as Item)
  }
  throw new Error("The group is missing from this inventory.")
}

/** Merge sorted member IDs, draining both generators to verify each fingerprint before returning anything. */
export async function compareGroupMembers(groupId: string, before: Record<string, unknown>, after: Record<string, unknown>, readBefore: ComparisonReader, readAfter: ComparisonReader) {
  const [older, newer] = await Promise.all([members(groupId, before, readBefore), members(groupId, after, readAfter)])
  let [left, right] = await Promise.all([older.next(), newer.next()])
  const added: string[] = [], removed: string[] = []
  let addedCount = 0, removedCount = 0
  while (!left.done || !right.done) {
    if (!right.done && (left.done || left.value.toLowerCase() > right.value.toLowerCase())) {
      if (++addedCount <= DISPLAY_LIMIT) added.push(right.value)
      right = await newer.next()
    } else if (!left.done && (right.done || left.value.toLowerCase() < right.value.toLowerCase())) {
      if (++removedCount <= DISPLAY_LIMIT) removed.push(left.value)
      left = await older.next()
    } else {
      left = await older.next()
      right = await newer.next()
    }
  }
  return { added, removed, addedCount, removedCount }
}
