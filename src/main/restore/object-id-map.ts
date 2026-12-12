import type { GraphCall } from "../../portal/lib/policies/graph-restore"
import type { AssignedGroupMember, AssignedGroupMemberType } from "../../shared/intune/assigned-groups"
import { isGuid, normalizeGuid } from "../../shared/security"
import type { KeyValueStore } from "../storage/secure-store"
import { recordedGroupIds } from "../storage/restore-journal"
import { directoryMappingKey } from "./directory-object-state"

/**
 * Read-only answer to "which live object is this saved directory object ID now, in this tenant?".
 * It never writes the mapping store, the restore journal or Graph, and never guesses: anything it
 * could not verify is reported as unresolved instead of falling back to the saved ID.
 */
export type ObjectIdResolution =
  | { sourceId: string; type: AssignedGroupMemberType; targetId: string; via: "same" | "mapped" | "journal" }
  | { sourceId: string; type: AssignedGroupMemberType; unresolved: "missing" | "unverified" | "stale-mapping" }

const BATCH_SIZE = 1000
const FOLDERS: Partial<Record<AssignedGroupMemberType, string>> = { user: "Users", group: "Groups", device: "EntraDevices" }
let mappingStore: KeyValueStore | undefined

export function setObjectIdMapStore(store: KeyValueStore): void { mappingStore = store }

/** Splits IDs into getByIds batches. `failed` IDs could not be verified either way. */
async function liveIds(graph: GraphCall, ids: readonly string[]): Promise<{ live: Set<string>; failed: Set<string> }> {
  const live = new Set<string>(), failed = new Set<string>()
  for (let start = 0; start < ids.length; start += BATCH_SIZE) {
    const batch = ids.slice(start, start + BATCH_SIZE)
    try {
      const response = await graph("POST", "directoryObjects/getByIds", { ids: batch, types: ["user", "device", "group"] }, { version: "v1.0" })
      const value = response.body?.value
      if (response.status !== 200 || !Array.isArray(value)) throw new Error("unverified")
      const found: string[] = []
      for (const entry of value) {
        const id = (entry as { id?: unknown } | null)?.id
        if (!isGuid(id)) throw new Error("unverified")
        found.push(normalizeGuid(id))
      }
      const wanted = new Set(batch)
      for (const id of found) if (wanted.has(id)) live.add(id)
    } catch {
      for (const id of batch) failed.add(id)
    }
  }
  return { live, failed }
}

export async function resolveObjectIds(graph: GraphCall, tenant: string | undefined, members: readonly AssignedGroupMember[]): Promise<Map<string, ObjectIdResolution>> {
  const results = new Map<string, ObjectIdResolution>()
  const types = new Map<string, AssignedGroupMemberType>()
  for (const member of members) {
    if (!isGuid(member.id)) continue
    const id = normalizeGuid(member.id)
    if (!types.has(id)) types.set(id, member.type)
  }
  const unresolved = (sourceId: string, reason: "missing" | "unverified" | "stale-mapping") => {
    results.set(sourceId, { sourceId, type: types.get(sourceId)!, unresolved: reason })
  }
  // Source IDs that are not GUIDs can never be live directory objects.
  for (const member of members) if (!isGuid(member.id)) results.set(String(member.id).toLowerCase(), { sourceId: String(member.id), type: member.type, unresolved: "missing" })

  const first = await liveIds(graph, [...types.keys()])
  const pending: string[] = []
  for (const [sourceId, type] of types) {
    if (first.failed.has(sourceId)) unresolved(sourceId, "unverified")
    else if (first.live.has(sourceId)) results.set(sourceId, { sourceId, type, targetId: sourceId, via: "same" })
    else pending.push(sourceId)
  }

  let journal: ReturnType<typeof recordedGroupIds> | undefined
  const candidates = new Map<string, { targetId: string; via: "mapped" | "journal" }>()
  for (const sourceId of pending) {
    const type = types.get(sourceId)!, folder = FOLDERS[type]
    try {
      const stored = folder && tenant && mappingStore ? mappingStore.get(directoryMappingKey(tenant, folder, sourceId)) : null
      if (stored !== null && isGuid(stored)) { candidates.set(sourceId, { targetId: normalizeGuid(stored), via: "mapped" }); continue }
      if (type === "group") journal ??= recordedGroupIds(tenant)
      const recorded = type === "group" ? journal?.(sourceId)[0] : undefined
      if (recorded) candidates.set(sourceId, { targetId: recorded, via: "journal" })
      else unresolved(sourceId, "missing")
    } catch {
      unresolved(sourceId, "unverified")
    }
  }

  const targets = [...new Set([...candidates.values()].map(candidate => candidate.targetId))]
  const second = await liveIds(graph, targets)
  for (const [sourceId, { targetId, via }] of candidates) {
    if (second.failed.has(targetId)) unresolved(sourceId, "unverified")
    else if (second.live.has(targetId)) results.set(sourceId, { sourceId, type: types.get(sourceId)!, targetId, via })
    else unresolved(sourceId, "stale-mapping")
  }
  return results
}
