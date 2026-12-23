import { conditionalAccessGroups, directoryReadShape } from "../../../main/restore/directory-read-shape"
import { graphContinuation } from "../../../shared/graph-continuation"
import { createHash } from "node:crypto"
import { BACKUP_ASSIGNED_GROUPS_FILE, MAX_BACKUP_ARCHIVE_BYTES } from "../../../shared/constants"
import { readBytesCapped } from "../../../shared/capped-body"
import { groupKind, GROUP_CHECK_GUIDANCE, GROUP_WRITE_PERMISSION, hasGroupReadPermission, hasGroupWritePermission } from "../../../shared/group-access"
import {
  buildGroupCreatePayload, extractAssignmentGroupIds, groupCreateBlocker, isDynamicGroup, parseAssignedGroupsFile,
  type AssignedGroupMember, type AssignedGroupSnapshot, type MissingGroupMember, type MissingMemberReason, type AssignedGroupsFile, type GroupMatchCandidate,
  type GroupPreviewEntry, type GroupResolutionDecision, type GroupResolutionOutcome, type GroupRestorePreview,
} from "../../../shared/intune/assigned-groups"
import type { Item } from "../../../shared/intune/registry"
import { mapLimit } from "../../../shared/map-limit"
import { isGuid, normalizeGuid } from "../../../shared/security"
import type { GrantedPermissions } from "../../../shared/services/modules"
import { expandedEntraScope } from "../../../shared/intune/entra-scope"
import { resolveObjectIds, type ObjectIdResolution } from "../../../main/restore/object-id-map"
import { recordedGroupIds } from "../../../main/storage/restore-journal"
import type { GraphCall } from "./graph-restore"

const V1 = { version: "v1.0" } as const
const CONCURRENCY = 4
const writeWarning = `Recreating groups requires the delegated ${GROUP_WRITE_PERMISSION} permission. You can still remap assignments to existing groups.`

export async function readAssignedGroups(
  readBlob: (name: string) => Promise<Response>, backupId: string, metadata: Record<string, unknown> | null,
): Promise<AssignedGroupsFile | null> {
  const entry = metadata?.AssignedGroups as { file?: unknown; sha256?: unknown; count?: unknown } | null | undefined
  if (entry === undefined) return null
  if (entry?.file !== BACKUP_ASSIGNED_GROUPS_FILE) throw new Error("The backup manifest names an invalid assigned groups file.")
  const response = await readBlob(`${backupId}/${BACKUP_ASSIGNED_GROUPS_FILE}`)
  const bytes = response.ok ? await readBytesCapped(response, MAX_BACKUP_ARCHIVE_BYTES) : null
  if (!bytes) throw new Error("The backup's assigned groups file could not be read.")
  if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
    throw new Error("The assigned groups file does not match the backup manifest.")
  }
  let value: unknown
  try { value = JSON.parse(new TextDecoder().decode(bytes)) } catch { /* Report invalid group data below. */ }
  const parsed = parseAssignedGroupsFile(value)
  if (!parsed) throw new Error("The backup's assigned groups file is invalid.")
  if (Object.keys(parsed.groups).length !== entry.count) throw new Error("The assigned groups count does not match the backup manifest.")
  return parsed
}

const isItem = (value: unknown): value is Item => !!value && typeof value === "object" && !Array.isArray(value)

function dynamic(group: Item): boolean {
  return Array.isArray(group.groupTypes) && group.groupTypes.includes("DynamicMembership")
}

function groupMatches(value: Item["value"], name: string): GroupMatchCandidate[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((group): GroupMatchCandidate[] => {
    if (!isItem(group) || !isGuid(group.id) || typeof group.displayName !== "string" || group.displayName.toLowerCase() !== name.toLowerCase()) return []
    // Intune cannot assign a distribution list, so one with the same name is no match.
    const kind = groupKind(group.securityEnabled, group.groupTypes)
    if (kind === "other") return []
    return [{
      id: normalizeGuid(group.id),
      displayName: group.displayName,
      dynamic: dynamic(group),
      kind,
    }]
  })
}

/** The resolver keys results by lower-case source ID. A member without a result is treated as unverified. */
function resolutionFor(results: Map<string, ObjectIdResolution>, member: AssignedGroupMember): ObjectIdResolution | undefined {
  return results.get(isGuid(member.id) ? normalizeGuid(member.id) : String(member.id).toLowerCase())
}

/** Lab only. Says what to recover first for a member that is not in the tenant. Never throws. */
async function missingReason(graph: GraphCall, member: AssignedGroupMember): Promise<MissingMemberReason> {
  if (member.type === "device") return "device"
  if (member.type !== "user") return "gone"
  if (!isGuid(member.id)) return "recreate"
  try {
    const deleted = await graph("GET", `directory/deletedItems/${encodeURIComponent(normalizeGuid(member.id))}?$select=id`, undefined, { version: "beta" })
    if (deleted.status === 200) return "recycle"
    return deleted.status === 404 ? "recreate" : "unknown"
  } catch {
    return "unknown"
  }
}

async function checkMembers(graph: GraphCall, members: AssignedGroupMember[], tenant?: string): Promise<Pick<GroupPreviewEntry, "memberCheckStatus" | "existingMemberCount" | "missingMembers" | "remappedMembers">> {
  let results: Map<string, ObjectIdResolution>
  try {
    results = await resolveObjectIds(graph, tenant, members)
  } catch {
    return { memberCheckStatus: "unverified" }
  }
  let existingMemberCount = 0
  const remappedMembers: NonNullable<GroupPreviewEntry["remappedMembers"]> = []
  const missingMembers: MissingGroupMember[] = []
  for (const member of members) {
    const resolution = resolutionFor(results, member)
    if (!resolution || ("unresolved" in resolution && resolution.unresolved === "unverified")) return { memberCheckStatus: "unverified" }
    if ("unresolved" in resolution) missingMembers.push(member)
    else if (resolution.via === "same") existingMemberCount++
    else remappedMembers.push({ ...member, targetId: resolution.targetId })
  }
  if (expandedEntraScope && missingMembers.length) {
    const reasons = await mapLimit(missingMembers, CONCURRENCY, member => missingReason(graph, member))
    missingMembers.forEach((member, index) => { member.reason = reasons[index] })
  }
  return { memberCheckStatus: "checked", existingMemberCount, missingMembers, ...(remappedMembers.length ? { remappedMembers } : {}) }
}

const caUnknown = "Conditional Access group targeting could not be verified. Check Policy.Read.All and review again."
const caExcluded = "This group is excluded from Conditional Access. Membership restoration is blocked."

async function* membershipRows(graph: GraphCall, path: string) {
  const root = "https://graph.microsoft.com/v1.0/"
  const start = root + path
  const seen = new Set<string>()
  let next: string | undefined = start
  let expected: number | undefined
  const received = new Set<string>()
  try {
    while (next !== undefined) {
      if (seen.size >= 10000) throw new Error()
      const url = graphContinuation(start, next, seen)
      const response = await graph("GET", url.slice(root.length), undefined, V1)
      if (response.status !== 200 || response.body.error) throw new Error()
      const page = directoryReadShape(response.body, new URL(url))
      const count = page["@odata.count"]
      if (count !== undefined) {
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || (expected !== undefined && count !== expected)) throw new Error()
        expected = count
      }
      if (page["@odata.deltaLink"] !== undefined) throw new Error()
      for (const row of page.value as Item[]) {
        if (!isGuid(row.id)) throw new Error()
        const id = normalizeGuid(row.id)
        if (received.has(id)) throw new Error()
        received.add(id)
        yield row
      }
      next = page["@odata.nextLink"] as string | undefined
      if (expected !== undefined && (received.size > expected || (!next && received.size !== expected))) throw new Error()
    }
  } catch { throw new Error(caUnknown) }
}

async function membershipTargeting(graph: GraphCall) {
  const included = new Set<string>(), excluded = new Set<string>()
  for await (const policy of membershipRows(graph, "identity/conditionalAccess/policies?$select=id,conditions")) {
    const groups = conditionalAccessGroups(policy)
    for (const id of groups.included) included.add(id)
    for (const id of groups.excluded) excluded.add(id)
  }
  return async (target: string) => {
    if (excluded.has(target)) return "excluded"
    let referenced = included.has(target)
    if (included.size || excluded.size) {
      // A member added here also joins every parent group. Exclusions take precedence.
      for await (const parent of membershipRows(graph, `groups/${target}/transitiveMemberOf?$select=id`)) {
        if (!isGuid(parent.id)) throw new Error(caUnknown)
        const id = normalizeGuid(parent.id)
        if (excluded.has(id)) return "excluded"
        if (included.has(id)) referenced = true
      }
    }
    return referenced ? "included" : "clear"
  }
}

export async function previewAssignedGroups(
  graph: GraphCall, snapshots: readonly Item[], assignedGroups: AssignedGroupsFile | null, granted?: GrantedPermissions, tenant?: string,
): Promise<GroupRestorePreview> {
  const ids = [...new Set(snapshots.flatMap(extractAssignmentGroupIds))].sort()
  const preview: GroupRestorePreview = {
    groups: [], canReadGroups: hasGroupReadPermission(granted) !== false, canWriteGroups: hasGroupWritePermission(granted) !== false,
    hasBackupSnapshots: Boolean(assignedGroups),
  }
  if (!ids.length) return preview
  const refused = () => {
    preview.canReadGroups = false
    preview.readPermissionWarning = GROUP_CHECK_GUIDANCE
    return undefined
  }
  if (!preview.canReadGroups) {
    refused()
    return preview
  }

  let targeting: ReturnType<typeof membershipTargeting> | undefined
  let incomplete = false
  const groups = await mapLimit(ids, CONCURRENCY, async (sourceGroupId): Promise<GroupPreviewEntry | undefined> => {
    if (!preview.canReadGroups) return
    try {
      const current = await graph("GET", `groups/${encodeURIComponent(sourceGroupId)}?$select=id,displayName,groupTypes`, undefined, V1)
      if (current.status === 403) return refused()
      if (current.status === 200 && isGuid(current.body.id) && normalizeGuid(current.body.id) === sourceGroupId) {
        const name = typeof current.body.displayName === "string" ? current.body.displayName : undefined
        return { sourceGroupId, status: "exists", displayName: name, liveDisplayName: name, isDynamic: dynamic(current.body), snapshot: assignedGroups?.groups[sourceGroupId] }
      }
      if (current.status !== 404) {
        incomplete = true
        return
      }
      const snapshot = assignedGroups?.groups[sourceGroupId]
      if (!snapshot) return { sourceGroupId, status: "missing-no-snapshot" }
      const filter = encodeURIComponent(`displayName eq '${snapshot.displayName.replace(/'/g, "''")}'`)
      const matchesResponse = await graph("GET", `groups?$filter=${filter}&$select=id,displayName,groupTypes,securityEnabled,mailEnabled&$top=10`, undefined, V1)
      if (matchesResponse.status === 403) return refused()
      if (matchesResponse.status !== 200 || !Array.isArray(matchesResponse.body.value)) {
        incomplete = true
        return
      }
      const matches = groupMatches(matchesResponse.body.value, snapshot.displayName)
      let blocker = groupCreateBlocker(snapshot)
      const isDynamic = isDynamicGroup(snapshot)
      let caReferencedGroupId: string | undefined
      if (!blocker && !isDynamic && snapshot.members?.length) {
        const earlier = await previouslyCreated(graph, sourceGroupId, snapshot.displayName, tenant)
        if (earlier === "unknown") blocker = "Could not verify an earlier group creation."
        else try {
          const check = await (targeting ??= membershipTargeting(graph))
          if (earlier) {
            const status = await check(earlier)
            if (status === "excluded") blocker = caExcluded
            else if (status === "included") caReferencedGroupId = earlier
          }
        } catch { blocker = caUnknown }
      }
      const canRecreate = !blocker
      const memberCheck = (canRecreate || matches.length > 0) && !isDynamic && snapshot.members?.length
        ? await checkMembers(graph, snapshot.members, tenant)
        : {}
      const status = matches.length > 0 ? "remap" : canRecreate ? "recreate" : "cannot-recreate"
      return { sourceGroupId, status, displayName: snapshot.displayName, snapshot, matches, isDynamic, canRecreate, blocker, caReferencedGroupId, ...memberCheck }
    } catch {
      incomplete = true
    }
  })
  if (!preview.canReadGroups) return preview
  preview.groups = groups.filter(entry => entry !== undefined)
  if (incomplete) preview.readPermissionWarning = "Microsoft Graph could not finish checking some assigned groups. Their original assignment IDs will be kept."
  if (!preview.canWriteGroups && preview.groups.some(group => group.canRecreate)) preview.writePermissionWarning = writeWarning
  return preview
}

const groupPath = (id: string) => `groups/${encodeURIComponent(id)}?$select=id,displayName,securityEnabled,groupTypes`
const succeeded = (status: number) => status >= 200 && status < 300

function graphError(body: Item): Item | undefined {
  return isItem(body.error) ? body.error : undefined
}

function nicknameConflict(body: Item): boolean {
  const error = graphError(body)
  const detail = [error?.message, error?.details && JSON.stringify(error.details)].join(" ")
  return /mailNickname/i.test(detail) && /already exist|conflict|duplicate|not unique/i.test(detail)
}

/** A freshly created group can take several seconds to replicate. Its members share 15 s of backoff, measured as elapsed time. */
const REPLICATION_BACKOFF_MS = [1000, 2000, 4000, 8000] as const
const replicationWarning = "Some members could not be added while Entra was still replicating the new group. Run the restore again to retry."
let replicationWait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))
/** Tests replace the wait so retries do not sleep. Call with no argument to restore the real timer. */
export function setGroupReplicationWait(wait?: (ms: number) => Promise<void>): void {
  replicationWait = wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
}

function notYetReplicated(status: number, body: Item): boolean {
  if (status === 404) return true
  const error = status === 400 ? graphError(body) : undefined
  return /source resource object or one of the objects being referenced don't exist/i.test(String(error?.message ?? ""))
}

async function restoreMembers(graph: GraphCall, groupId: string, snapshot: AssignedGroupSnapshot, selected: ReadonlyMap<string, string>, tenant?: string): Promise<Pick<GroupResolutionOutcome, "addedMembers" | "remappedMembers" | "missingMembers" | "warnings">> {
  const warnings = new Set<string>()
  if (snapshot.membersIncomplete) warnings.add("The backup captured only part of the original membership.")
  let addedMembers = 0, remappedMembers = 0
  const missingMembers: AssignedGroupMember[] = []
  const members = snapshot.members ?? []
  // How long the group has been given to replicate. Members that wait at the same time count once.
  let waitedMs = 0
  if (!isDynamicGroup(snapshot) && members.length) {
    // Members restored under a new ID are added by that ID. An ID that could not be verified is never written.
    let resolved: Map<string, ObjectIdResolution> | undefined
    try { resolved = await resolveObjectIds(graph, tenant, members, selected) } catch { /* Every member is reported as unverified below. */ }
    const path = `groups/${encodeURIComponent(groupId)}/members/$ref`
    const results = await mapLimit(members, CONCURRENCY, async member => {
      const resolution = resolved && resolutionFor(resolved, member)
      if (!resolution || ("unresolved" in resolution && resolution.unresolved === "unverified")) {
        warnings.add("Some members could not be verified and were not added. Check Entra before retrying.")
        return "missing"
      }
      if ("unresolved" in resolution) return "missing"
      try {
        const payload = { "@odata.id": `https://graph.microsoft.com/v1.0/directoryObjects/${resolution.targetId}` }
        let elapsedMs = waitedMs
        let response = await graph("POST", path, payload, V1)
        for (const delay of REPLICATION_BACKOFF_MS) {
          if (!notYetReplicated(response.status, response.body) || elapsedMs + delay > 15_000) break
          await replicationWait(delay)
          elapsedMs += delay
          waitedMs = Math.max(waitedMs, elapsedMs)
          response = await graph("POST", path, payload, V1)
        }
        const added = resolution.via === "same" ? "added" : "remapped"
        if (succeeded(response.status)) return added
        const error = response.status === 400 ? graphError(response.body) : undefined
        if (/added object references already exist/i.test(String(error?.message ?? ""))) return added
        if (notYetReplicated(response.status, response.body)) {
          warnings.add(replicationWarning)
          return "missing"
        }
        if (error?.code === "Request_ResourceNotFound") return "missing"
        warnings.add(response.status === 403
          ? "Microsoft Graph refused some membership changes. Check Group.ReadWrite.All or GroupMember.ReadWrite.All and the permissions for the member type."
          : `Microsoft Graph could not add some group members (HTTP ${response.status}).`)
      } catch {
        warnings.add("Some group member additions could not be confirmed.")
      }
    })
    for (const [index, result] of results.entries()) {
      if (result === "added" || result === "remapped") addedMembers++
      if (result === "remapped") remappedMembers++
      if (result === "missing") missingMembers.push(members[index]!)
    }
  }
  return { addedMembers, remappedMembers, missingMembers, warnings: [...warnings].sort() }
}

/** Finds a live group an earlier run created for this source group. "unknown" means the read was inconclusive. */
async function previouslyCreated(graph: GraphCall, sourceGroupId: string, displayName: string, tenant?: string): Promise<string | "unknown" | undefined> {
  let candidates: string[]
  try { candidates = recordedGroupIds(tenant)(sourceGroupId) } catch { return "unknown" }
  for (const id of candidates) {
    const live = await graph("GET", groupPath(id), undefined, V1)
    if (live.status === 404) continue
    if (live.status !== 200 || !isGuid(live.body.id) || normalizeGuid(live.body.id) !== id) return "unknown"
    return live.body.displayName === displayName ? id : "unknown"
  }
  return undefined
}

export async function applyGroupResolutions(
  graph: GraphCall, resolutions: readonly GroupResolutionDecision[], assignedGroups: AssignedGroupsFile | null, granted?: GrantedPermissions, tenant?: string,
): Promise<{ mappings: Array<{ sourceId: string; targetId: string }>; results: GroupResolutionOutcome[]; warnings: string[] }> {
  const mappings: Array<{ sourceId: string; targetId: string }> = []
  const results: GroupResolutionOutcome[] = []
  const warnings = new Set<string>()
  let checkedTargetingAccess = false
  const memberships: Array<{ result: GroupResolutionOutcome; snapshot: AssignedGroupSnapshot; target: string; approved?: string }> = []
  for (const decision of resolutions) {
    const { sourceGroupId, action } = decision
    const snapshot = assignedGroups?.groups[sourceGroupId]
    const base = { sourceGroupId, displayName: snapshot?.displayName }
    const fail = (error: string) => results.push({ ...base, action: "failed", error })
    try {
      if (action === "skip") {
        results.push({ ...base, action: "skipped" })
        continue
      }
      const id = action === "remap" ? decision.targetGroupId : sourceGroupId
      const current = await graph("GET", groupPath(id), undefined, V1)
      if (current.status === 200 && isGuid(current.body.id) && normalizeGuid(current.body.id) === normalizeGuid(id)) {
        if (action === "remap" && groupKind(current.body.securityEnabled, current.body.groupTypes) === "other") {
          fail("The target Entra group is a distribution list. Intune can only assign security and Microsoft 365 groups.")
          continue
        }
        mappings.push({ sourceId: sourceGroupId, targetId: id })
        results.push({
          ...base, targetGroupId: id, action: action === "remap" ? "remapped" : "reused",
          displayName: typeof current.body.displayName === "string" ? current.body.displayName : base.displayName,
        })
        continue
      }
      if (action === "remap" || current.status !== 404) {
        fail(current.status === 403 ? GROUP_CHECK_GUIDANCE : `Could not verify the ${action === "remap" ? "target" : "original"} Entra group (HTTP ${current.status}).`)
        continue
      }
      if (!snapshot) {
        fail("The backup does not have a snapshot of this Entra group.")
        continue
      }
      // A group created by an earlier run keeps a journal record bound to its source ID. Reuse it
      // while it is live so a repeated or retried restore never creates a second group.
      const earlier = await previouslyCreated(graph, sourceGroupId, snapshot.displayName, tenant)
      if (earlier === "unknown") {
        fail("Could not confirm whether an earlier restore already recreated this Entra group. Check Entra before retrying.")
        continue
      }
      if (earlier) {
        mappings.push({ sourceId: sourceGroupId, targetId: earlier })
        // Members may have failed on the earlier run. Adding them again is safe: existing references count as added.
        const result: GroupResolutionOutcome = { ...base, targetGroupId: earlier, action: "reused" }
        results.push(result)
        memberships.push({ result, target: earlier, snapshot, approved: decision.approval?.targetGroupId })
        continue
      }
      if (hasGroupWritePermission(granted) === false) {
        warnings.add(writeWarning)
        fail(writeWarning)
        continue
      }
      // Do not create an empty group when this connection cannot check targeting.
      // Check the actual destination again immediately before restoring its members.
      if (!checkedTargetingAccess && !isDynamicGroup(snapshot) && snapshot.members?.length) {
        await membershipTargeting(graph)
        checkedTargetingAccess = true
      }
      const options = { ...V1, sourceId: sourceGroupId }
      let response = await graph("POST", "groups", buildGroupCreatePayload(snapshot), options)
      if (response.status === 400 && nicknameConflict(response.body)) {
        const suffix = createHash("sha256").update(sourceGroupId).digest("hex").slice(0, 8)
        response = await graph("POST", "groups", buildGroupCreatePayload(snapshot, `-${suffix}`), options)
      }
      if (!succeeded(response.status) || !isGuid(response.body.id)) {
        if (response.status === 403) warnings.add(writeWarning)
        fail(response.status === 403 ? writeWarning : succeeded(response.status)
          ? "Microsoft Graph did not return the new Entra group's ID. Check Entra before retrying."
          : `Microsoft Graph could not recreate the Entra group (HTTP ${response.status}).`)
        continue
      }
      const newId = normalizeGuid(response.body.id)
      mappings.push({ sourceId: sourceGroupId, targetId: newId })
      const result: GroupResolutionOutcome = { ...base, targetGroupId: newId, action: "recreated" }
      results.push(result)
      memberships.push({ result, target: newId, snapshot, approved: decision.approval?.targetGroupId })
    } catch (error) {
      fail(error instanceof Error ? error.message : "The Entra group resolution could not be completed.")
    }
  }
  // All child destinations now exist, including remaps. Resolve their IDs live
  // before adding members, independent of the order selected in the wizard.
  const selected = new Map(mappings.map(({ sourceId, targetId }) => [sourceId, targetId]))
  const failed = new Set(results.filter(r => r.action === "failed").map(r => r.sourceGroupId))
  for (const { result, snapshot, target, approved } of memberships) {
    try {
      if (!isDynamicGroup(snapshot) && snapshot.members?.length) {
        if (snapshot.members.some(member => isGuid(member.id) && failed.has(normalizeGuid(member.id)))) {
          throw new Error("A selected nested group could not be resolved. Review the group choices before retrying.")
        }
        const check = await membershipTargeting(graph)
        const status = await check(target)
        if (status === "excluded") throw new Error(caExcluded)
        if (status === "included" && approved !== target) throw new Error("Review and approve membership for this Conditional Access group first.")
      }
      const memberResults = await restoreMembers(graph, target, snapshot, selected, tenant)
      Object.assign(result, memberResults)
      for (const warning of memberResults.warnings ?? []) warnings.add(warning)
    } catch (error) {
      result.action = "failed"
      result.error = error instanceof Error ? error.message : caUnknown
    }
  }
  return { mappings, results, warnings: [...warnings] }
}
