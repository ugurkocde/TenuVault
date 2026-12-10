import { randomBytes } from "node:crypto"
import type { Item } from "../../shared/intune/registry"
import { RestoreSafetyError, guardRestoreItem, type RestoreActor } from "../../shared/intune/restore-guards"
import { restoreFingerprint, type GuardedRun, type GuardedStep } from "./guarded-run"

export type DirectoryAction = "create" | "update" | "profile" | "recycle" | "invite" | "member" | "owner" | "manager" | "license" | "gallery" | "consent" | "app-role" | "policy"
export interface DirectoryIntent {
  metadataNotices?: string[]
  action: DirectoryAction
  /** Immutable registration identity captured from the selected backup. */
  expectedAppId?: string
  clientAppId?: string
  resourceAppId?: string
  templateId?: string
  roleName?: string
  unresolved?: string
  principalId?: string
  /** A device principal is admitted only through its own "device member" contract. */
  principalType?: "device"
  /** Exact membership/ownership is selected for this resource, never the whole run. */
  exact?: boolean
}
export interface DirectoryReview {
  principal: { id: string; name: string; type: string } | null
  resource: { id: string; name: string; type: string }
  privilege: string
  scope: string
  approvals: string[]
  notices: string[]
  blocker?: string
  roleAssignable: boolean
  changes: Array<{ property: string; before: unknown; after: unknown }>
  /** The match an admin confirms for a re-registered device. Candidates carry only name, OS and registration date. */
  deviceMatch?: { status: string; via?: string; candidates: Array<{ id: string; displayName: string; operatingSystem: string | null; registrationDateTime: string | null }> }
}
export const RECYCLE_BIN_DAYS = 30
export const DIRECTORY_9A_BLOCKER = "Directory restore is staged. Live lab lifecycle and cleanup evidence are required before this operation is admitted."
export const NEVER_RESTORED = {
  "Application and service principal credentials": "Secrets and private keys were never backed up.",
  "Federated identity credentials": "Trust credentials must be established again by the owner.",
  "User passwords and authentication methods": "Sign-in credentials were never backed up. A recreated account needs sign-in setup in Entra.",
  "Dynamic group members": "Membership follows the restored rule and is not written directly.",
  "Microsoft first-party service principals": "Microsoft manages these service identities.",
  "Activated PIM instances": "An activation cannot be replayed as an assignment or eligibility.",
  "On-premises synchronized objects": "The source directory owns these objects, including formerly synced identities.",
  Devices: "Devices are created by device registration.",
  Domains: "Domain ownership and federation cannot be recovered by replaying a backup.",
} as const
const fail = (message: string): never => { throw new RestoreSafetyError(message) }
export function cloudObject(snapshot: Item): void {
  if ((snapshot.onPremisesSyncEnabled === true || snapshot.onPremisesSyncEnabled === false) || snapshot.onPremisesImmutableId || snapshot.onPremisesLastSyncDateTime) fail(NEVER_RESTORED["On-premises synchronized objects"])
}
const strings = (source: Item, fields: readonly string[]): Item => Object.fromEntries(fields.filter(key => source[key] !== undefined).map(key => {
  const value = source[key]
  if (value !== null && typeof value !== "string") fail("A directory property has an unsupported value.")
  return [key, value!]
}))
/** The password exists only in the final transport body, never in a step, preview or journal. */
export function disabledUserBody(body: Item): Item {
  return { ...body, accountEnabled: false, passwordProfile: { password: randomBytes(48).toString("base64url") + "aA1!", forceChangePasswordNextSignIn: true } }
}
const PROFILE_STRINGS = ["givenName", "surname", "jobTitle", "department", "companyName", "officeLocation", "mobilePhone", "faxNumber", "streetAddress", "city", "state", "postalCode", "country", "usageLocation", "preferredLanguage", "employeeId", "employeeType", "employeeHireDate"] as const
const PROFILE_LISTS = ["businessPhones", "otherMails"] as const
const PROFILE_GROUPS = { employeeOrgData: ["division", "costCenter"], onPremisesExtensionAttributes: Array.from({ length: 15 }, (_, index) => `extensionAttribute${index + 1}`) } as const
/** A later step of the same run must not fingerprint what a profile write changes, or that write would invalidate its own preview. */
export const withoutProfileFields = (user: Item): Item => Object.fromEntries(Object.entries(user).filter(([key]) => !(PROFILE_STRINGS as readonly string[]).includes(key) && !(PROFILE_LISTS as readonly string[]).includes(key) && !(key in PROFILE_GROUPS)))
/** Everything the profile read needs, including the fields that identify a synced or guest account. */
export const PROFILE_SELECT = ["id", "displayName", "userType", "onPremisesSyncEnabled", "onPremisesImmutableId", "onPremisesLastSyncDateTime", ...PROFILE_STRINGS, ...PROFILE_LISTS, ...Object.keys(PROFILE_GROUPS)].join(",")
const record = (value: unknown): value is Item => !!value && typeof value === "object" && !Array.isArray(value)
/** The closed profile subset of a user snapshot. Mail, aliases, identities, account state, manager, licenses and passwords are never part of it. */
export function profilePayload(source: Item): Item {
  cloudObject(source)
  if (source.userType === "Guest") fail("Guests must be restored through an invitation, not user creation.")
  const result: Item = {}
  for (const key of PROFILE_STRINGS) {
    if (source[key] == null) continue
    if (typeof source[key] !== "string") fail("A profile property has an unsupported value.")
    result[key] = source[key]
  }
  for (const key of PROFILE_LISTS) {
    if (source[key] == null) continue
    if (!Array.isArray(source[key]) || source[key].some(value => typeof value !== "string")) fail("A profile list must contain only text.")
    result[key] = source[key]
  }
  for (const [key, names] of Object.entries(PROFILE_GROUPS)) {
    const group = source[key]
    if (group == null) continue
    if (!record(group)) return fail("A profile property has an unsupported value.")
    const inner: Item = {}
    for (const name of names) {
      if (group[name] == null) continue
      if (typeof group[name] !== "string") fail("A profile property has an unsupported value.")
      inner[name] = group[name]
    }
    if (Object.keys(inner).length) result[key] = inner
  }
  return result
}
/** Only the profile properties that differ from the live user. Grouped properties keep only their differing members. */
export function profileDifference(desired: Item, live: Item | null): Item {
  const result: Item = {}
  for (const [key, value] of Object.entries(desired)) {
    if (record(value)) {
      const current = record(live?.[key]) ? live[key] as Item : {}
      const changed = Object.fromEntries(Object.entries(value).filter(([name, member]) => current[name] !== member))
      if (Object.keys(changed).length) result[key] = changed
    } else if (JSON.stringify(live?.[key] ?? null) !== JSON.stringify(value)) result[key] = value
  }
  return result
}
const profileSummary = (desired: Item): string => Object.entries(desired).map(([key, value]) => {
  if (!record(value)) return `${key} → ${Array.isArray(value) ? value.join(", ") : String(value)}`
  return key === "onPremisesExtensionAttributes" ? `${key} → ${Object.keys(value).join(", ")}` : `${key} → ${Object.entries(value).map(([name, member]) => `${name}: ${String(member)}`).join(", ")}`
}).join("; ")
export function directoryPayload(folder: string, action: "create" | "update", source: Item): Item {
  cloudObject(source)
  if (folder === "Users") {
    if (source.userType === "Guest") fail("Guests must be restored through an invitation, not user creation.")
    const input = action === "create" && !source.mailNickname && typeof source.userPrincipalName === "string" ? { ...source, mailNickname: source.userPrincipalName.split("@")[0]!.slice(0, 64) } : source
    const result = strings(input, ["displayName", "givenName", "surname", "jobTitle", "department", "officeLocation", "usageLocation", ...(action === "create" ? ["mailNickname", "userPrincipalName"] : [])])
    if (action === "create") {
      if (!["displayName", "mailNickname", "userPrincipalName"].every(key => typeof result[key] === "string" && result[key])) fail("User creation needs a name, alias and UPN.")
      result.accountEnabled = false
    } else if (source.accountEnabled !== undefined) {
      if (typeof source.accountEnabled !== "boolean") fail("The account state must be explicit.")
      result.accountEnabled = source.accountEnabled
    }
    return result
  }
  if (folder !== "Groups") fail("This is not a staged directory type.")
  if (!Array.isArray(source.groupTypes) || source.groupTypes.some(value => !["Unified", "DynamicMembership"].includes(String(value)))) fail("The group type could not be resolved.")
  const groupTypes = source.groupTypes as string[]
  const unified = groupTypes.includes("Unified")
  if (!unified && (source.mailEnabled !== false || source.securityEnabled !== true)) fail("Mail-enabled security and distribution groups cannot be restored through Graph.")
  const result = strings(source, ["displayName", "description", ...(action === "create" ? ["mailNickname"] : [])])
  if (groupTypes.includes("DynamicMembership")) {
    if (typeof source.membershipRule !== "string" || !source.membershipRule) fail("A dynamic group needs its rule.")
    result.membershipRule = source.membershipRule!
    const state = source.membershipRuleProcessingState ?? "Paused"
    if (state !== "On" && state !== "Paused") fail("The dynamic membership processing state is unsupported.")
    result.membershipRuleProcessingState = state
  }
  if (action === "create") {
    if (!result.displayName || !result.mailNickname) fail("Group creation needs a name and alias.")
    Object.assign(result, { groupTypes: source.groupTypes, mailEnabled: unified, securityEnabled: source.securityEnabled === true })
    if (source.isAssignableToRole === true) {
      if (groupTypes.includes("DynamicMembership") || source.securityEnabled !== true) fail("Role-assignable groups must be static security groups.")
      result.isAssignableToRole = true; result.visibility = "Private"
    }
  }
  return result
}
export const directoryApproval = (step: GuardedStep, run: Pick<GuardedRun, "id" | "tenant" | "actor" | "origin" | "source">, kind: string): string => restoreFingerprint({
  run: run.id, tenant: run.tenant, actor: { ...run.actor, recoveryAccountIds: [] }, origin: run.origin, source: run.source ?? null,
  step: { ...step, directoryApprovals: undefined }, kind,
} as unknown as Item)
export function approveDirectory(step: GuardedStep, run: GuardedRun, kind: string): void {
  step.directoryApprovals ??= {}
  step.directoryApprovals[kind] = directoryApproval(step, run, kind)
}
export function requireDirectoryApprovals(step: GuardedStep, run: GuardedRun | undefined, kinds: string[]): void {
  if (!run || kinds.some(kind => step.directoryApprovals?.[kind] !== directoryApproval(step, run, kind))) fail("Approve each directory relationship and security response separately from its current preview.")
}
export function directoryReview(step: GuardedStep, live: Item | null, principal: Item | null, actor: RestoreActor, excludedFromCA: boolean, usedByCA = false): DirectoryReview {
  const intent = step.directory ?? fail("A directory intent is required.")
  const resource = { id: step.targetId ?? step.sourceId, name: String(live?.displayName ?? step.desired.displayName ?? "Unresolved resource"), type: step.folder === "Users" ? "user" : "group" }
  const device = intent.principalType === "device" && intent.action === "member"
  const person = principal && typeof principal.id === "string" && typeof principal.displayName === "string" && typeof principal["@odata.type"] === "string"
    ? { id: principal.id, name: principal.displayName, type: principal["@odata.type"].replace("#microsoft.graph.", "") } : null
  const approvals = ["directory-item"], notices: string[] = []
  let blocker: string | undefined
  const relationship = ["member", "owner", "manager"].includes(intent.action)
  if (relationship && !person) blocker = "The principal no longer resolves to a name and type. This item is blocked."
  if (intent.action === "member" && Array.isArray(live?.groupTypes) && live.groupTypes.includes("DynamicMembership")) blocker = NEVER_RESTORED["Dynamic group members"]
  if (person && !["user", "group"].includes(person.type) && !(device && person.type === "device")) blocker = "This principal type needs its own verified permission contract."
  if (person && ["owner", "manager"].includes(intent.action) && person.type !== "user") blocker = "This relationship requires a user principal. Other types need a separate verified contract."
  const roleAssignable = live?.isAssignableToRole === true || step.desired.isAssignableToRole === true
  const privileged = roleAssignable || excludedFromCA
  if (roleAssignable) notices.push("This group can confer a directory role.")
  if (excludedFromCA) notices.push("This group is excluded from Conditional Access policies.")
  if ((["member", "owner", "manager"].includes(intent.action) && (privileged || step.desired.present === true || intent.action === "manager")) || step.desired.isAssignableToRole === true) approvals.push("privileged-relationship")
  if (excludedFromCA && intent.action === "update" && (step.desired.membershipRule !== undefined || step.desired.membershipRuleProcessingState !== undefined)) blocker = "Changing a Conditional Access excluded dynamic group cannot resolve its future beneficiaries. This rule restore is blocked."
  if ((intent.action === "update" && live?.membershipRuleProcessingState === "Paused" && step.desired.membershipRuleProcessingState === "On") || (intent.action === "update" && live?.accountEnabled === false && step.desired.accountEnabled === true) || (["member", "owner"].includes(intent.action) && step.desired.present === true) || (intent.action === "manager" && live?.principalId !== step.desired.principalId)) {
    approvals.push("security-response"); notices.push("The current state looks deliberate. This restore may undo a security response.")
  }
  if (["member", "owner"].includes(intent.action) && step.desired.present === false) {
    if (!intent.exact || !step.allowRemoval) blocker = "Removal requires exact membership or ownership for this group."
    approvals.push("exact-group")
  }
  if (intent.action === "recycle") {
    approvals.push("security-response", "recycle-relationships")
    notices.push("Recycle-bin restore keeps the ID and can recover previous relationships and account state. Review these as a possible reversal of a security response.")
    if (step.folder === "Users") {
      const deletedAt = typeof live?.deletedDateTime === "string" ? Date.parse(live.deletedDateTime) : NaN
      const left = Math.ceil((deletedAt + RECYCLE_BIN_DAYS * 86_400_000 - Date.now()) / 86_400_000)
      if (!Number.isFinite(deletedAt) || left <= 0) blocker ??= "This user is no longer in the recycle bin. It can only be recreated."
      else notices.push(`Deleted on ${new Date(deletedAt).toISOString().slice(0, 10)}. ${left} ${left === 1 ? "day" : "days"} left in the recycle bin.`)
      notices.push(typeof live?.accountEnabled === "boolean" ? `The account comes back ${live.accountEnabled ? "enabled" : "disabled"}.` : "The account state could not be read. Check it in Entra after the restore.")
    }
  }
  if (device && usedByCA) {
    approvals.push("ca-referenced-group")
    notices.push("Conditional Access policies use this group. Adding this device can change which policies apply to it.")
  }
  if (intent.action === "profile") notices.push(`Sets on the recreated user: ${profileSummary(step.desired)}. Mail, aliases, manager, licenses and sign-in are not restored.`)
  if (intent.action === "create") notices.push("Recreation gets a new ID. Review policy references to the old ID before activation.")
  if (step.folder === "Users" && intent.action === "create") notices.push("The user starts disabled. Set up sign-in and enable the account in Entra. The random password is never retained or shown.")
  const groupTypes = live?.groupTypes ?? step.desired.groupTypes
  if (step.folder === "Groups" && Array.isArray(groupTypes) && groupTypes.includes("Unified")) notices.push("Only the Microsoft 365 directory object is restored. Teams, SharePoint and mailbox content are not restored.")
  try {
    guardRestoreItem(actor, step.folder, step.targetId ?? step.sourceId, { complete: true, principals: person ? [person.id] : [], applications: [] }, false, ["identity-references"])
  } catch (error) { blocker = (error as Error).message }
  return { roleAssignable, changes: Object.entries(step.desired).filter(([key, value]) => JSON.stringify(live?.[key]) !== JSON.stringify(value)).map(([property, after]) => ({ property, before: live?.[property] ?? null, after })), principal: person, resource, privilege: intent.action, scope: `${actor.tenantId}/${resource.type}/${resource.id}`, approvals, notices, ...(blocker ? { blocker } : {}) }
}

/** Sorted ID streams permit a merge difference without retaining a 50,000-member collection. */
export async function* relationshipDifference(saved: AsyncIterable<string>, current: AsyncIterable<string>, exact = false): AsyncGenerator<{ id: string; present: boolean }> {
  async function* checked(input: AsyncIterable<string>) {
    let previous = ""
    for await (const id of input) {
      if (id <= previous) fail("Relationship ID streams must be sorted and unique.")
      previous = id; yield id
    }
  }
  const a = checked(saved)[Symbol.asyncIterator](), b = checked(current)[Symbol.asyncIterator]()
  try {
    let left = await a.next(), right = await b.next()
    while (!left.done || !right.done) {
      if (right.done || (!left.done && left.value < right.value)) { yield { id: left.value!, present: true }; left = await a.next() }
      else if (left.done || right.value < left.value) { if (exact) yield { id: right.value, present: false }; right = await b.next() }
      else { left = await a.next(); right = await b.next() }
    }
  } finally { await Promise.allSettled([a.return(undefined), b.return(undefined)]) }
}
export async function previewDirectoryPage<T>(rows: AsyncIterable<T>, limit = 50): Promise<T[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail("A directory preview page must contain 1 to 100 rows.")
  const page: T[] = []
  for await (const row of rows) { page.push(row); if (page.length === limit) break }
  return page
}
