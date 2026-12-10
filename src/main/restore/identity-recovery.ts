import type { GraphCall } from "../../portal/lib/policies/graph-restore"
import type { AssignedGroupMemberType } from "../../shared/intune/assigned-groups"
import { IDENTITY_RECOVERY_CAP, RECOVERY_FOLDERS, UNVERIFIED_DETAIL, type IdentityRecovery, type RecoveryItem, type RecoveryList } from "../../shared/intune/identity-recovery"
import { graphContinuation } from "../../shared/graph-continuation"
import { LARGE_SHARD_ITEMS, indexPath, largeIndexes, readIndexShard, type LargeEntry } from "../../shared/large-backup"
import { isGuid, normalizeGuid } from "../../shared/security"
import { RECYCLE_BIN_DAYS } from "./directory-9a"
import { resolveObjectIds, type ObjectIdResolution } from "./object-id-map"

export interface InventoryEntry { id: string; name: string }
const TYPES: Record<RecoveryList, AssignedGroupMemberType> = { users: "user", groups: "group", devices: "device" }
const ROOT = "https://graph.microsoft.com/v1.0/"
const DAY = 86_400_000

/** Reads each folder's index up to the cap. Entries are the backup's own record of what existed. */
export async function readRecoveryInventory(metadata: Record<string, unknown> | null, read: (name: string) => Promise<unknown>): Promise<{ inventory: Record<RecoveryList, InventoryEntry[]>; truncated: boolean }> {
  const indexes = largeIndexes(metadata), inventory: Record<RecoveryList, InventoryEntry[]> = { users: [], groups: [], devices: [] }
  let truncated = false
  for (const list of Object.keys(RECOVERY_FOLDERS) as RecoveryList[]) {
    const folder = RECOVERY_FOLDERS[list], index = indexes[folder]
    if (!index) continue
    // An index that was not read in full is not an inventory; say so rather than show part of it.
    if (!index.complete) { truncated = true; continue }
    let previous = ""
    for (let shard = 0; shard < index.shards && inventory[list].length < IDENTITY_RECOVERY_CAP; shard++) {
      const entries: LargeEntry[] = readIndexShard(await read(indexPath(folder, shard)), Math.min(LARGE_SHARD_ITEMS, index.count - shard * LARGE_SHARD_ITEMS), previous)
      for (const entry of entries) { previous = entry.id; if (inventory[list].length < IDENTITY_RECOVERY_CAP) inventory[list].push({ id: entry.id, name: entry.displayName || entry.id }) }
    }
    if (index.count > IDENTITY_RECOVERY_CAP) truncated = true
  }
  return { inventory, truncated }
}

/** Deleted objects of one type with their deletion time, or null when the listing could not be read in full. */
async function deletedObjects(graph: GraphCall, type: "user" | "group"): Promise<Map<string, string | null> | null> {
  const start = `${ROOT}directory/deletedItems/microsoft.graph.${type}?$select=id,deletedDateTime&$top=999`
  const found = new Map<string, string | null>(), seen = new Set<string>()
  try {
    let next: string | undefined = start
    while (next) {
      const response = await graph("GET", graphContinuation(start, next, seen).slice(ROOT.length), undefined, { version: "v1.0" })
      const value = response.body?.value
      if (response.status !== 200 || !Array.isArray(value)) return null
      for (const entry of value as Array<{ id?: unknown; deletedDateTime?: unknown } | null>) {
        if (!isGuid(entry?.id)) return null
        found.set(normalizeGuid(entry.id), typeof entry.deletedDateTime === "string" ? entry.deletedDateTime : null)
      }
      const link = response.body["@odata.nextLink"]
      if (link !== undefined && typeof link !== "string") return null
      next = link as string | undefined
    }
    return found
  } catch { return null }
}

/** What can be brought back for each saved object. Only reads: getByIds, saved mappings and the deleted-items listings. */
export async function identityRecovery(graph: GraphCall, tenant: string, inventory: Record<RecoveryList, InventoryEntry[]>, truncated: boolean, now = Date.now()): Promise<IdentityRecovery> {
  const members = (Object.keys(TYPES) as RecoveryList[]).flatMap(list => inventory[list].filter(entry => isGuid(entry.id)).map(entry => ({ id: entry.id, type: TYPES[list] })))
  let resolved: Map<string, ObjectIdResolution> | null = null
  try { resolved = await resolveObjectIds(graph, tenant, members) } catch { /* Every item stays unverified. */ }
  const deleted: Partial<Record<"user" | "group", Promise<Map<string, string | null> | null>>> = {}
  const deletedOf = (type: "user" | "group") => deleted[type] ??= deletedObjects(graph, type)

  const classify = async (list: RecoveryList, { id, name }: InventoryEntry): Promise<RecoveryItem> => {
    const unverified: RecoveryItem = { sourceId: id, name, status: "unverified", detail: UNVERIFIED_DETAIL }
    const resolution = isGuid(id) ? resolved?.get(normalizeGuid(id)) : undefined
    if (!resolution || ("unresolved" in resolution && resolution.unresolved === "unverified")) return unverified
    if ("targetId" in resolution) {
      if (resolution.via === "same") return { sourceId: id, name, status: "live" }
      return list === "devices"
        ? { sourceId: id, name, status: "mapped", detail: "Matched", action: "Review groups" }
        : { sourceId: id, name, status: "mapped", detail: `Recreated as ${resolution.targetId}`, action: "Review memberships" }
    }
    // Missing, or a saved mapping whose target is gone.
    const detail = resolution.unresolved === "stale-mapping" ? "The saved new ID is no longer live" : undefined
    if (list === "devices") return { sourceId: id, name, status: "match", ...(detail ? { detail } : {}), action: "Confirm device" }
    const found = await deletedOf(TYPES[list] as "user" | "group")
    if (!found) return unverified
    const key = normalizeGuid(id)
    if (found.has(key)) {
      const at = Date.parse(found.get(key) ?? "")
      if (!Number.isFinite(at)) return unverified
      const left = Math.ceil((at + RECYCLE_BIN_DAYS * DAY - now) / DAY)
      if (left > 0) return { sourceId: id, name, status: "recycle", detail: `${left} ${left === 1 ? "day" : "days"} left`, action: "Restore" }
    }
    return { sourceId: id, name, status: "recreate", ...(detail ? { detail } : {}), action: "Recreate" }
  }
  const result: IdentityRecovery = { users: [], groups: [], devices: [], truncated }
  for (const list of Object.keys(TYPES) as RecoveryList[]) for (const entry of inventory[list]) result[list].push(await classify(list, entry))
  return result
}
