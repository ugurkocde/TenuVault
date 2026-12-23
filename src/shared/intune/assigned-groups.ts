import { supportedProfile } from "./apple-enrollment"
import { BACKUP_FORMAT_VERSION } from "../constants"
import { isGuid, normalizeGuid } from "../security"
import type { Item } from "./registry"

export type AssignedGroupMemberType = "user" | "device" | "group" | "other"
export type AssignedGroupMember = { id: string; type: AssignedGroupMemberType }

export type AssignedGroupSnapshot = {
  id: string
  displayName: string
  description: string | null
  mailNickname: string | null
  securityEnabled: boolean
  mailEnabled: boolean
  groupTypes: string[]
  membershipRule?: string | null
  membershipRuleProcessingState?: string | null
  onPremisesSyncEnabled?: boolean | null
  members?: AssignedGroupMember[]
  membersIncomplete?: boolean
}

export type AssignedGroupsFile = {
  version: 2
  capturedAt: string
  groups: Record<string, AssignedGroupSnapshot>
  warnings?: string[]
}

export type GroupMatchCandidate = {
  id: string
  displayName: string
  dynamic: boolean
  kind: "security" | "microsoft365" | "other"
}

/** Why a member is missing from the tenant (lab only). Says what to recover before the group is restored. */
export type MissingMemberReason = "recycle" | "recreate" | "device" | "gone" | "unknown"
export type MissingGroupMember = AssignedGroupMember & { reason?: MissingMemberReason }

export const MISSING_MEMBER_REASON_TEXT: Record<MissingMemberReason, string> = {
  recycle: "In the Entra recycle bin. Restore the user first.",
  recreate: "Deleted. Recreate the user from this backup first.",
  device: "Not matched yet. Confirm the re-registered device first.",
  gone: "No longer in the tenant.",
  unknown: "Could not be checked.",
}

export const IDENTITY_FIRST_MESSAGE = "Finish or discard the unfinished user and device restores first, so group members come back under their restored IDs."
export const IDENTITY_CHECK_FAILED_MESSAGE = "Unfinished identity restores could not be checked. Nothing was changed."

export type GroupPreviewStatus = "exists" | "remap" | "recreate" | "cannot-recreate" | "missing-no-snapshot"

export type GroupPreviewEntry = {
  sourceGroupId: string
  status: GroupPreviewStatus
  displayName?: string
  liveDisplayName?: string
  caReferencedGroupId?: string
  isDynamic?: boolean
  canRecreate?: boolean
  blocker?: string
  matches?: GroupMatchCandidate[]
  snapshot?: AssignedGroupSnapshot
  existingMemberCount?: number
  missingMembers?: MissingGroupMember[]
  remappedMembers?: Array<AssignedGroupMember & { targetId: string }>
  memberCheckStatus?: "checked" | "unverified"
}

export type GroupRestorePreview = {
  groups: GroupPreviewEntry[]
  canReadGroups: boolean
  canWriteGroups: boolean
  readPermissionWarning?: string
  writePermissionWarning?: string
  identityWarning?: string
  hasBackupSnapshots: boolean
}

export type GroupResolutionDecision =
  | { sourceGroupId: string; action: "remap"; targetGroupId: string }
  | { sourceGroupId: string; action: "recreate"; approval?: { kind: "ca-referenced-group"; targetGroupId: string } }
  | { sourceGroupId: string; action: "skip" }

export type GroupResolutionOutcome = {
  sourceGroupId: string
  displayName?: string
  action: "reused" | "remapped" | "recreated" | "skipped" | "failed"
  targetGroupId?: string
  addedMembers?: number
  remappedMembers?: number
  missingMembers?: AssignedGroupMember[]
  warnings?: string[]
  error?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string")
const nullableString = (value: unknown): value is string | null => value === null || typeof value === "string"
const memberTypes = new Set<unknown>(["user", "device", "group", "other"])
const builtInTargets = new Set([
  "#microsoft.graph.alldevicesassignmenttarget",
  "#microsoft.graph.alllicensedusersassignmenttarget",
  "#microsoft.graph.allusersassignmenttarget",
])

export function isDynamicGroup(group: Pick<AssignedGroupSnapshot, "groupTypes">): boolean {
  return group.groupTypes.includes("DynamicMembership")
}

/** An empty assigned group is complete only if the members list was actually read. */
export function hasCompleteMembership(group: AssignedGroupSnapshot): boolean {
  if (group.membersIncomplete) return false
  return isDynamicGroup(group) ? Boolean(group.membershipRule?.trim()) : Array.isArray(group.members)
}

export function memberTypeFromOData(odataType: unknown): AssignedGroupMemberType {
  switch (typeof odataType === "string" ? odataType.toLowerCase() : undefined) {
    case "#microsoft.graph.user": return "user"
    case "#microsoft.graph.device": return "device"
    case "#microsoft.graph.group": return "group"
    default: return "other"
  }
}

export function extractAssignmentGroupIds(snapshot: unknown): string[] {
  if (!isRecord(snapshot)) return []
  const ids = new Set<string>()
  for (const profile of Array.isArray(snapshot.enrollmentProfiles) ? snapshot.enrollmentProfiles : []) {
    if (!isRecord(profile) || !supportedProfile(profile as Item) || !Array.isArray(profile.enrollmentTimeAzureAdGroupIds)) continue
    for (const id of profile.enrollmentTimeAzureAdGroupIds) if (isGuid(id)) ids.add(normalizeGuid(id))
  }
  for (const assignment of Array.isArray(snapshot.assignments) ? snapshot.assignments : []) {
    if (!isRecord(assignment) || !isRecord(assignment.target)) continue
    const target = assignment.target
    if (typeof target["@odata.type"] === "string" && builtInTargets.has(target["@odata.type"].toLowerCase())) continue
    if (isGuid(target.groupId)) ids.add(normalizeGuid(target.groupId))
  }
  return [...ids].sort()
}

export function groupCreateBlocker(snapshot: AssignedGroupSnapshot): string | undefined {
  if (snapshot.onPremisesSyncEnabled === true) return "This group is synced from on-premises and must be restored at its source."
  if (!snapshot.groupTypes.includes("Unified") && (!snapshot.securityEnabled || snapshot.mailEnabled)) {
    return "Microsoft Graph cannot create distribution or mail-enabled security groups."
  }
  if (isDynamicGroup(snapshot) && !snapshot.membershipRule?.trim()) return "The backup has no dynamic membership rule."
  if (!snapshot.displayName.trim()) return "The backup has no group display name."
}

export function sanitizeMailNickname(snapshot: AssignedGroupSnapshot, suffix = ""): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, "")
  const nickname = snapshot.mailNickname && /^[A-Za-z0-9._-]+$/.test(snapshot.mailNickname)
    ? snapshot.mailNickname
    : clean(snapshot.displayName) || `group-${snapshot.id.slice(0, 8)}`
  const safeSuffix = clean(suffix).slice(0, 63)
  return nickname.slice(0, 64 - safeSuffix.length) + safeSuffix
}

export function buildGroupCreatePayload(snapshot: AssignedGroupSnapshot, mailNicknameSuffix?: string): Item {
  const blocker = groupCreateBlocker(snapshot)
  if (blocker) throw new Error(blocker)
  return {
    displayName: snapshot.displayName,
    ...(typeof snapshot.description === "string" ? { description: snapshot.description } : {}),
    mailNickname: sanitizeMailNickname(snapshot, mailNicknameSuffix),
    securityEnabled: snapshot.securityEnabled,
    mailEnabled: snapshot.mailEnabled,
    groupTypes: snapshot.groupTypes,
    ...(isDynamicGroup(snapshot) ? {
      membershipRule: snapshot.membershipRule!,
      membershipRuleProcessingState: snapshot.membershipRuleProcessingState === "Paused" ? "Paused" : "On",
    } : {}),
  }
}

export function parseAssignedGroupSnapshot(value: unknown): AssignedGroupSnapshot | null {
  if (!isRecord(value)) return null
  const { id, displayName, description, mailNickname, securityEnabled, mailEnabled, groupTypes,
    membershipRule, membershipRuleProcessingState, onPremisesSyncEnabled, members, membersIncomplete } = value
  if (!isGuid(id) || typeof displayName !== "string" || !nullableString(description) || !nullableString(mailNickname)
    || typeof securityEnabled !== "boolean" || typeof mailEnabled !== "boolean" || !isStringList(groupTypes)
    || (membershipRule !== undefined && !nullableString(membershipRule))
    || (membershipRuleProcessingState !== undefined && !nullableString(membershipRuleProcessingState))
    || (onPremisesSyncEnabled != null && typeof onPremisesSyncEnabled !== "boolean")
    || (membersIncomplete !== undefined && typeof membersIncomplete !== "boolean")) return null

  let normalizedMembers: AssignedGroupMember[] | undefined
  if (members !== undefined) {
    if (!Array.isArray(members)) return null
    const byId = new Map<string, AssignedGroupMember>()
    for (const member of members) {
      if (!isRecord(member) || !isGuid(member.id) || !memberTypes.has(member.type)) return null
      const id = normalizeGuid(member.id)
      byId.set(id, { id, type: member.type as AssignedGroupMemberType })
    }
    normalizedMembers = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
  }
  return {
    id: normalizeGuid(id), displayName, description, mailNickname, securityEnabled, mailEnabled, groupTypes,
    ...(membershipRule !== undefined ? { membershipRule } : {}),
    ...(membershipRuleProcessingState !== undefined ? { membershipRuleProcessingState } : {}),
    ...(onPremisesSyncEnabled !== undefined ? { onPremisesSyncEnabled } : {}),
    ...(normalizedMembers !== undefined ? { members: normalizedMembers } : {}),
    ...(membersIncomplete !== undefined ? { membersIncomplete } : {}),
  }
}

export function parseAssignedGroupsFile(value: unknown): AssignedGroupsFile | null {
  if (!isRecord(value) || value.version !== BACKUP_FORMAT_VERSION || typeof value.capturedAt !== "string"
    || !Number.isFinite(Date.parse(value.capturedAt)) || !isRecord(value.groups)
    || (value.warnings !== undefined && !isStringList(value.warnings))) return null
  const groups: AssignedGroupsFile["groups"] = {}
  for (const [key, entry] of Object.entries(value.groups).sort(([a], [b]) => a.localeCompare(b))) {
    const group = parseAssignedGroupSnapshot(entry)
    if (!isGuid(key) || !group || group.id !== normalizeGuid(key) || groups[group.id]) return null
    groups[group.id] = group
  }
  return { version: BACKUP_FORMAT_VERSION, capturedAt: value.capturedAt, groups, ...(value.warnings ? { warnings: value.warnings } : {}) }
}

export function parseGroupResolutions(value: unknown): GroupResolutionDecision[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error("Group resolutions must be an array.")
  const seen = new Set<string>()
  return value.map(entry => {
    if (!isRecord(entry) || !isGuid(entry.sourceGroupId)) throw new Error("Each group resolution needs a valid source group ID.")
    const sourceGroupId = normalizeGuid(entry.sourceGroupId)
    if (seen.has(sourceGroupId)) throw new Error("Select only one resolution for each source group.")
    seen.add(sourceGroupId)
    if (entry.action === "remap") {
      if (!isGuid(entry.targetGroupId)) throw new Error("A remap needs a valid target group ID.")
      return { sourceGroupId, action: "remap", targetGroupId: normalizeGuid(entry.targetGroupId) }
    }
    if (entry.action === "recreate" && entry.approval !== undefined) {
      if (!isRecord(entry.approval) || entry.approval.kind !== "ca-referenced-group" || !isGuid(entry.approval.targetGroupId)) throw new Error("Review this group's Conditional Access usage.")
      return { sourceGroupId, action: "recreate", approval: { kind: "ca-referenced-group", targetGroupId: normalizeGuid(entry.approval.targetGroupId) } }
    }
    if (entry.action === "recreate" || entry.action === "skip") return { sourceGroupId, action: entry.action }
    throw new Error("Choose remap, recreate or skip for each group resolution.")
  })
}
