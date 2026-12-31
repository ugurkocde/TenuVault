import { createHash } from "node:crypto"
import { parseAssignedGroupsFile, isDynamicGroup } from "../../shared/intune/assigned-groups"
import { LARGE_SHARD_ITEMS, indexPath, largeIndexes, readIndexShard, relationPath } from "../../shared/large-backup"
import type { Item } from "../../shared/intune/registry"
import { RestoreSafetyError } from "../../shared/intune/restore-guards"
import { isGuid, normalizeGuid } from "../../shared/security"
import { BACKUP_ASSIGNED_GROUPS_FILE } from "../../shared/constants"
import type { GuardedStep } from "./guarded-run"
import type { GraphCall } from "../../portal/lib/policies/graph-restore"

const fail = (message: string): never => { throw new RestoreSafetyError(message) }
/** Group inventory scans stay bounded however large the backup is. */
export const DEVICE_SCAN_MAX_GROUPS = 300
export const DEVICE_SCAN_MAX_READS = 900
export const DEVICE_GROUP_ROWS = 50

/** A saved group's sorted member or owner IDs, authenticated against the declaration in its snapshot.
 * A null backup means the reader is already scoped to a verified backup. */
export async function* relationshipIds(read: (path: string) => Promise<unknown>, backup: string | null, folder: string, sourceId: string, kind: "members" | "owners", declaration: Item | undefined): AsyncGenerator<string> {
  const hash = createHash("sha256")
  for await (const id of sortedRelationshipIds(read, backup, folder, sourceId, kind, declaration)) {
    hash.update(JSON.stringify(id) + "\n")
    yield id
  }
  if (hash.digest("hex") !== declaration!.hash) fail("The saved relationship fingerprint did not match.")
}

// Structural validation for already authenticated broker projections. Restore
// callers always use relationshipIds above, which also verifies the source hash.
export async function* sortedRelationshipIds(read: (path: string) => Promise<unknown>, backup: string | null, folder: string, sourceId: string, kind: "members" | "owners", declaration: Item | undefined): AsyncGenerator<string> {
  if (declaration?.format !== "sorted-id-shards-v1" || declaration.complete !== true || !Number.isSafeInteger(declaration.count) || Number(declaration.count) < 0 || Number(declaration.count) > 500_000 || declaration.shards !== Math.ceil(Number(declaration.count) / LARGE_SHARD_ITEMS) || typeof declaration.hash !== "string") fail("The saved relationship inventory is incomplete.")
  let previous = ""
  for (let part = 0; part < Number(declaration!.shards); part++) {
    const ids = await read((backup === null ? "" : backup + "/") + relationPath(folder, sourceId, kind, part))
    if (!Array.isArray(ids) || ids.length !== Math.min(LARGE_SHARD_ITEMS, Number(declaration!.count) - part * LARGE_SHARD_ITEMS)) fail("Invalid relationship shard.")
    for (const id of ids as string[]) {
      if (!isGuid(id) || id.toLowerCase() <= previous) fail("Invalid relationship identity order.")
      previous = id.toLowerCase(); yield id
    }
  }
}

/**
 * The groups a saved device was in: device members in assigned-groups.json plus the member shards of the
 * Groups inventory. Both are optional, so older backups still review. `limited` means the scan could be incomplete.
 * Dynamic groups are never listed because their rule decides membership.
 */
export async function deviceGroupSources(read: (path: string) => Promise<unknown>, backup: string, deviceId: string): Promise<{ groupIds: string[]; limited: boolean }> {
  const device = normalizeGuid(deviceId), found = new Set<string>()
  let limited = false, reads = 0
  const bounded = async (path: string) => { if (++reads > DEVICE_SCAN_MAX_READS) throw new RestoreSafetyError("The group scan limit was reached."); return read(path) }
  const assigned = new Set<string>()
  try {
    const file = parseAssignedGroupsFile(await read(`${backup}/${BACKUP_ASSIGNED_GROUPS_FILE}`))
    if (!file) limited = true
    for (const group of Object.values(file?.groups ?? {})) {
      assigned.add(group.id)
      if (isDynamicGroup(group)) continue
      if (group.members?.some(member => member.type === "device" && member.id === device)) found.add(group.id)
      else if (group.membersIncomplete === true) limited = true
    }
  } catch { /* Backups without the file keep reviewing. */ }
  try {
    const metadata = await bounded(`${backup}/metadata.json`) as { LargeItems?: unknown } | null
    const index = largeIndexes(metadata as Record<string, unknown>).Groups
    let scanned = 0, previous = ""
    for (let part = 0; index && part < index.shards; part++) {
      const entries = readIndexShard(await bounded(`${backup}/${indexPath("Groups", part)}`), Math.min(LARGE_SHARD_ITEMS, index.count - part * LARGE_SHARD_ITEMS), previous)
      for (const entry of entries) {
        previous = entry.id
        if (!isGuid(entry.id) || assigned.has(normalizeGuid(entry.id))) continue
        if (++scanned > DEVICE_SCAN_MAX_GROUPS) throw new RestoreSafetyError("The group scan limit was reached.")
        try {
          const snapshot = await bounded(`${backup}/Groups/${entry.file}`) as Item
          const declaration = snapshot?.members as Item | undefined
          if (!snapshot || snapshot.id !== entry.id || !declaration || declaration.count === 0 || (Array.isArray(snapshot.groupTypes) && snapshot.groupTypes.includes("DynamicMembership"))) continue
          for await (const id of relationshipIds(bounded, backup, "Groups", entry.id, "members", declaration)) if (id.toLowerCase() === device) { found.add(normalizeGuid(entry.id)); break }
        } catch (error) {
          if (error instanceof RestoreSafetyError && error.message === "The group scan limit was reached.") throw error
          limited = true
        }
      }
    }
  } catch { limited = true }
  return { groupIds: [...found].sort(), limited }
}

/** An add of the matched device to one group. The group target is the live group after any recreation. */
export function deviceMemberStep(groupId: string, targetGroupId: string, deviceTargetId: string): GuardedStep {
  return {
    key: `Groups:${groupId}:member:${deviceTargetId}`, folder: "Groups", sourceId: groupId, targetId: targetGroupId, operation: "update",
    directory: { action: "member", principalId: deviceTargetId, principalType: "device" }, desired: { principalId: deviceTargetId, present: true },
    properties: ["principalId", "present"], requires: [], preview: "",
  }
}

export const UNRESOLVED_GROUP: Record<"missing" | "unverified" | "stale-mapping", string> = {
  missing: "This group no longer exists and has not been recreated. Restore the group first, then review this device again.",
  unverified: "The group could not be verified. Nothing was changed.",
  "stale-mapping": "The saved mapping for this group points to a group that no longer exists. Resolve it first.",
}

/** The only Graph call device review makes through a GraphCall: a read-only ID lookup, never a write. */
export const lookupGraph = (token: string, fetchImpl: typeof fetch): GraphCall => async (method, path, body, options) => {
  if (method !== "POST" || path !== "directoryObjects/getByIds") throw new RestoreSafetyError("Device review only looks up directory objects.")
  const response = await fetchImpl(`https://graph.microsoft.com/${options?.version ?? "v1.0"}/${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) })
  return { status: response.status, body: await response.json().catch(() => ({})) as Item }
}
