import type { Item } from "../intune/registry"
import type { OibPlatform } from "./types"

/**
 * Assignments for OpenIntuneBaseline policies: which groups (and assignment filter) each policy
 * gets when it is deployed, or when the assignments of a deployed policy are managed.
 *
 * OIB marks every policy as device or user targeted: the PolicyManifest scope, or the " - D - " /
 * " - U - " part of the policy name for packs without a manifest. Device groups go to device
 * policies and user groups to user policies; policies without a marker follow `unmarked`.
 * Intune only honours an exclusion of the same kind as the include (user groups excluded from
 * policies assigned to user groups, device groups from policies assigned to device groups), so
 * device and user exclusions are separate lists and each goes with its own scope.
 * Targets are Entra groups, plus Intune's built-in All devices (with device groups) and All users
 * (with user groups), which are not Entra groups and have no object ID. Pure, so the renderer and
 * the main process build the same list.
 */

export type OibScope = "device" | "user"
export type UnmarkedChoice = "both" | "device" | "user" | "none"
export type FilterMode = "include" | "exclude"

export interface OibGroupRef {
  id: string
  /** Display name when the group could be read; shown only, never trusted by the main process. */
  name?: string
}

export interface OibFilterChoice {
  id: string
  mode: FilterMode
  name?: string
}

export interface OibAssignmentSpec {
  deviceGroups: OibGroupRef[]
  userGroups: OibGroupRef[]
  /** Excluded from policies that get device groups. */
  excludeDeviceGroups: OibGroupRef[]
  /** Excluded from policies that get user groups. */
  excludeUserGroups: OibGroupRef[]
  /** Intune's built-in All devices target, sent where device groups go. Missing in specs of earlier versions. */
  allDevices?: boolean
  /** Intune's built-in All users target, sent where user groups go. Missing in specs of earlier versions. */
  allUsers?: boolean
  /** Where policies without a device or user marker go. */
  unmarked: UnmarkedChoice
  /** The filter for the include targets of policies of each filter platform (see filterPlatformFor). */
  filters: Partial<Record<FilterPlatform, OibFilterChoice>>
}

/** Assignment filter platforms (the Graph `platform` of an assignmentFilter) OIB policies use. */
export const FILTER_PLATFORMS = ["windows10AndLater", "macOS", "iOS", "androidForWork", "iOSMobileApplicationManagement", "androidMobileApplicationManagement"] as const
export type FilterPlatform = (typeof FILTER_PLATFORMS)[number]

export const FILTER_PLATFORM_LABELS: Record<FilterPlatform, string> = {
  windows10AndLater: "Windows",
  macOS: "macOS",
  iOS: "iOS/iPadOS",
  androidForWork: "Android Enterprise",
  iOSMobileApplicationManagement: "iOS/iPadOS apps",
  androidMobileApplicationManagement: "Android apps",
}

/** Groups per list, and groups across the three lists. */
export const MAX_GROUPS_PER_LIST = 25
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const emptySpec = (): OibAssignmentSpec => ({ deviceGroups: [], userGroups: [], excludeDeviceGroups: [], excludeUserGroups: [], unmarked: "both", filters: {} })

/** Whether the spec includes anything of a kind: its groups or the built-in target of that kind. */
export const includesKind = (spec: OibAssignmentSpec, kind: OibScope): boolean =>
  kind === "device" ? spec.deviceGroups.length > 0 || !!spec.allDevices : spec.userGroups.length > 0 || !!spec.allUsers

/** Whether the spec assigns anything: policies stay unassigned without an include. */
export const assignsAnything = (spec: OibAssignmentSpec | undefined): boolean => !!spec && (includesKind(spec, "device") || includesKind(spec, "user"))

/** The built-in targets, by their Graph type. Graph reads All users back as allLicensedUsersAssignmentTarget. */
export const ALL_DEVICES_TARGET = "allDevicesAssignmentTarget"
export const ALL_USERS_TARGET = "allLicensedUsersAssignmentTarget"
export const BUILT_IN_TARGET_NAMES = { "all-devices": "All devices", "all-users": "All users" } as const

/** Whether a policy is device or user targeted, from the manifest scope or the OIB name marker. */
export function oibScope(policy: { scope?: string; name: string }): OibScope | undefined {
  const scope = policy.scope?.trim().toLowerCase()
  if (scope === "device") return "device"
  if (scope === "user") return "user"
  const marker = / - ([DU]) - /.exec(policy.name)?.[1]
  return marker === "D" ? "device" : marker === "U" ? "user" : undefined
}

/** App protection types whose policy set assignments Intune reports as direct (Microsoft Learn, policy sets known issues). */
export const REPORTS_SET_AS_DIRECT: ReadonlySet<string> = new Set(["AppProtectionIOS", "AppProtectionAndroid"])

/**
 * Types that take no All users or All devices target. Microsoft Learn: MAM does not support the
 * virtual groups for any policy type (policy sets, known issues), and Windows feature, quality and
 * driver update profiles are assigned to device groups.
 */
const NO_BUILT_IN_TARGET_FOLDERS = new Set(["AppProtectionIOS", "AppProtectionAndroid", "DriverUpdateProfiles", "FeatureUpdateProfiles", "QualityUpdateProfiles"])
export const takesBuiltInTargets = (folder: string | undefined): boolean => !folder || !NO_BUILT_IN_TARGET_FOLDERS.has(folder)

/** Types whose assignments take no filter (Microsoft Learn: Windows update profiles). */
const NO_FILTER_FOLDERS = new Set(["DriverUpdateProfiles", "FeatureUpdateProfiles", "QualityUpdateProfiles"])
const FOLDER_FILTER_PLATFORM: Record<string, FilterPlatform> = {
  AppProtectionIOS: "iOSMobileApplicationManagement",
  AppProtectionAndroid: "androidMobileApplicationManagement",
}
const PLATFORM_FILTER_PLATFORM: Record<OibPlatform, FilterPlatform | undefined> = {
  windows: "windows10AndLater",
  win365: "windows10AndLater",
  macos: "macOS",
  ios: "iOS",
  android: "androidForWork",
  // BYOD holds app protection only; those folders name their own filter platform.
  byod: undefined,
}

/** The assignment filter platform a policy's filter must have, or undefined when the type takes no filter. */
export function filterPlatformFor(folder: string, platform: OibPlatform): FilterPlatform | undefined {
  if (NO_FILTER_FOLDERS.has(folder)) return undefined
  return FOLDER_FILTER_PLATFORM[folder] ?? PLATFORM_FILTER_PLATFORM[platform]
}

/** The filter platform of a platform's device policies, for telling which policies of it take no filter. */
export const platformFilterPlatform = (platform: OibPlatform): FilterPlatform | undefined => PLATFORM_FILTER_PLATFORM[platform]

/** Managed device filters for device policies, managed app filters for app protection. */
export const filterManagementType = (platform: FilterPlatform): "devices" | "apps" => platform.endsWith("MobileApplicationManagement") ? "apps" : "devices"

export class AssignmentSpecError extends Error {}

function groups(value: unknown, label: string): OibGroupRef[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new AssignmentSpecError(`The ${label} list is invalid.`)
  if (value.length > MAX_GROUPS_PER_LIST) throw new AssignmentSpecError(`Choose at most ${MAX_GROUPS_PER_LIST} ${label}.`)
  const seen = new Set<string>()
  return value.map((entry) => {
    const id = typeof entry === "string" ? entry : entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string" ? (entry as { id: string }).id : ""
    if (!GUID.test(id.trim())) throw new AssignmentSpecError(`Each of the ${label} must be an Entra group object ID.`)
    const normalized = id.trim().toLowerCase()
    if (seen.has(normalized)) throw new AssignmentSpecError(`A group is listed twice in the ${label}.`)
    seen.add(normalized)
    const name = entry && typeof entry === "object" ? (entry as { name?: unknown }).name : undefined
    return { id: normalized, ...(typeof name === "string" && name ? { name: name.slice(0, 256) } : {}) }
  })
}

/** Checks a spec from the renderer; throws AssignmentSpecError with a message the admin can act on. */
export function parseSpec(value: unknown): OibAssignmentSpec {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AssignmentSpecError("The assignments are invalid.")
  const input = value as Record<string, unknown>
  const deviceGroups = groups(input.deviceGroups, "device groups")
  const userGroups = groups(input.userGroups, "user groups")
  const excludeDeviceGroups = groups(input.excludeDeviceGroups, "excluded device groups")
  const excludeUserGroups = groups(input.excludeUserGroups, "excluded user groups")
  const excluded = new Set([...excludeDeviceGroups, ...excludeUserGroups].map((group) => group.id))
  if ([...deviceGroups, ...userGroups].some((group) => excluded.has(group.id))) throw new AssignmentSpecError("A group cannot be both included and excluded.")
  for (const key of ["allDevices", "allUsers"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "boolean") throw new AssignmentSpecError(`Choose whether to assign ${key === "allDevices" ? "All devices" : "All users"}.`)
  }
  const unmarked = input.unmarked === undefined ? "both" : input.unmarked
  if (unmarked !== "both" && unmarked !== "device" && unmarked !== "user" && unmarked !== "none") throw new AssignmentSpecError("Choose where policies without a device or user marker go.")
  const filters: OibAssignmentSpec["filters"] = {}
  if (input.filters !== undefined) {
    if (!input.filters || typeof input.filters !== "object" || Array.isArray(input.filters)) throw new AssignmentSpecError("The assignment filters are invalid.")
    for (const [platform, choice] of Object.entries(input.filters as Record<string, unknown>)) {
      if (choice == null) continue
      if (!(FILTER_PLATFORMS as readonly string[]).includes(platform)) throw new AssignmentSpecError("Unknown assignment filter platform.")
      const entry = choice as Record<string, unknown>
      if (typeof entry.id !== "string" || !GUID.test(entry.id) || (entry.mode !== "include" && entry.mode !== "exclude")) throw new AssignmentSpecError("Choose an assignment filter and whether it includes or excludes devices.")
      filters[platform as FilterPlatform] = { id: entry.id.toLowerCase(), mode: entry.mode, ...(typeof entry.name === "string" && entry.name ? { name: entry.name.slice(0, 256) } : {}) }
    }
  }
  return { deviceGroups, userGroups, excludeDeviceGroups, excludeUserGroups, ...(input.allDevices === true ? { allDevices: true } : {}), ...(input.allUsers === true ? { allUsers: true } : {}), unmarked, filters }
}

/** Every group the spec names, once. */
export const specGroupIds = (spec: OibAssignmentSpec): string[] => [...new Set([...spec.deviceGroups, ...spec.userGroups, ...spec.excludeDeviceGroups, ...spec.excludeUserGroups].map((group) => group.id))]

/** Which kinds of group a policy of this scope gets: its own, or for unmarked policies the admin's choice. */
const kindsFor = (scope: OibScope | undefined, spec: OibAssignmentSpec): OibScope[] => {
  const choice: UnmarkedChoice = scope ?? spec.unmarked
  return choice === "both" ? ["device", "user"] : choice === "none" ? [] : [choice]
}

const unique = (list: OibGroupRef[]) => {
  const seen = new Set<string>()
  return list.filter((group) => !seen.has(group.id) && seen.add(group.id))
}

/** The built-in targets a policy of this scope gets, by Graph type, where its type takes them (see takesBuiltInTargets). */
export function builtInTargetsFor(scope: OibScope | undefined, spec: OibAssignmentSpec, folder?: string): string[] {
  if (!takesBuiltInTargets(folder)) return []
  const kinds = kindsFor(scope, spec)
  return [...(kinds.includes("device") && spec.allDevices ? [ALL_DEVICES_TARGET] : []), ...(kinds.includes("user") && spec.allUsers ? [ALL_USERS_TARGET] : [])]
}

/** Whether a policy of this scope gets an include of the kind: a group, or the built-in target where its type takes it. */
const includesKindFor = (spec: OibAssignmentSpec, kind: OibScope, folder?: string) =>
  (kind === "device" ? spec.deviceGroups.length > 0 : spec.userGroups.length > 0) || (takesBuiltInTargets(folder) && (kind === "device" ? !!spec.allDevices : !!spec.allUsers))

/** The exclusions that go with the includes a policy of this scope gets, of the same kind. */
export function excludesFor(scope: OibScope | undefined, spec: OibAssignmentSpec, folder?: string): OibGroupRef[] {
  const kinds = kindsFor(scope, spec)
  return unique([...(kinds.includes("device") && includesKindFor(spec, "device", folder) ? spec.excludeDeviceGroups : []), ...(kinds.includes("user") && includesKindFor(spec, "user", folder) ? spec.excludeUserGroups : [])])
}

/** The include groups a policy of this scope gets. */
export function includesFor(scope: OibScope | undefined, spec: OibAssignmentSpec): OibGroupRef[] {
  const kinds = kindsFor(scope, spec)
  return unique([...(kinds.includes("device") ? spec.deviceGroups : []), ...(kinds.includes("user") ? spec.userGroups : [])])
}

export interface PolicyAssignments {
  /** The assignments to write, in Graph's shape. Empty when the policy stays unassigned. */
  assignments: Item[]
  include: number
  exclude: number
  filter?: OibFilterChoice
  /** What was left out, in words: unsupported exclusions or filters. */
  notes: string[]
  /**
   * True when the policy gets nothing only because its type takes no All users or All devices: a
   * replace must leave it alone instead of removing its assignments.
   */
  builtInOnlyUnsupported?: true
}

/** The assignments one policy gets from the spec. */
export function assignmentsFor(policy: { folder: string; scope?: OibScope; typeLabel?: string; exclusionsUnsupported?: boolean }, platform: OibPlatform, spec: OibAssignmentSpec): PolicyAssignments {
  const includes = includesFor(policy.scope, spec)
  const builtIn = builtInTargetsFor(policy.scope, spec, policy.folder)
  const notes: string[] = []
  const skippedBuiltIn = takesBuiltInTargets(policy.folder) ? [] : builtInTargetsFor(policy.scope, spec).map((type) => type === ALL_DEVICES_TARGET ? "All devices" : "All users")
  if (skippedBuiltIn.length) notes.push(`${skippedBuiltIn.join(" and ")} ${skippedBuiltIn.length === 1 ? "was" : "were"} left out: ${policy.typeLabel ?? "this policy type"} does not support ${skippedBuiltIn.length === 1 ? "it" : "them"}.`)
  if (!includes.length && !builtIn.length) return { assignments: [], include: 0, exclude: 0, notes, ...(skippedBuiltIn.length ? { builtInOnlyUnsupported: true as const } : {}) }
  const filterPlatform = filterPlatformFor(policy.folder, platform)
  const chosenFilters = Object.values(spec.filters).filter(Boolean)
  const filter = filterPlatform ? spec.filters[filterPlatform] : undefined
  if (!filterPlatform && chosenFilters.length) notes.push(`Assigned without a filter: ${policy.typeLabel ?? "this policy type"} does not support assignment filters.`)
  const wanted = excludesFor(policy.scope, spec, policy.folder)
  const excludes = policy.exclusionsUnsupported ? [] : wanted
  if (policy.exclusionsUnsupported && wanted.length) notes.push(`Excluded groups were left out: ${policy.typeLabel ?? "this policy type"} does not support exclusions.`)
  const filterFields: Item = filter ? { deviceAndAppManagementAssignmentFilterId: filter.id, deviceAndAppManagementAssignmentFilterType: filter.mode } : {}
  const assignments: Item[] = [
    ...builtIn.map((type): Item => ({ target: { "@odata.type": `#microsoft.graph.${type}`, ...filterFields } })),
    ...includes.map((group): Item => ({ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: group.id, ...(filter ? { deviceAndAppManagementAssignmentFilterId: filter.id, deviceAndAppManagementAssignmentFilterType: filter.mode } : {}) } })),
    ...excludes.map((group): Item => ({ target: { "@odata.type": "#microsoft.graph.exclusionGroupAssignmentTarget", groupId: group.id } })),
  ]
  return { assignments, include: builtIn.length + includes.length, exclude: excludes.length, ...(filter ? { filter } : {}), notes }
}

const targetOf = (assignment: Item): Item => (assignment.target && typeof assignment.target === "object" && !Array.isArray(assignment.target) ? (assignment.target as Item) : {})
const kindOf = (assignment: Item) => String(targetOf(assignment)["@odata.type"] ?? "").replace("#microsoft.graph.", "")
export const groupOf = (assignment: Item) => (typeof targetOf(assignment).groupId === "string" ? (targetOf(assignment).groupId as string).toLowerCase() : "")

/**
 * What an assignment targets: its group ID, or "all-devices" / "all-users" for the built-in targets,
 * which have no group ID. Empty for anything else.
 */
export const targetOfAssignment = (assignment: Item): string => {
  const kind = kindOf(assignment)
  if (kind === "allDevicesAssignmentTarget") return "all-devices"
  if (kind === "allLicensedUsersAssignmentTarget" || kind === "allUsersAssignmentTarget") return "all-users"
  return groupOf(assignment)
}

/** Direct assignments only: assignments that come from a policy set are managed by the set. */
export const directAssignments = (assignments: unknown): Item[] =>
  (Array.isArray(assignments) ? (assignments as Item[]) : []).filter((entry) => entry && typeof entry === "object" && (typeof entry.source !== "string" || entry.source === "direct"))

/** An assignment as /assign takes it: only the target (and intent where the type has one). */
export function writableAssignment(assignment: Item): Item {
  const target = targetOf(assignment)
  const clean: Item = {}
  for (const [key, value] of Object.entries(target)) if (!key.includes("@odata.") || key === "@odata.type") clean[key] = value
  // Graph reports "no filter" as type none with a null ID; sending that back is accepted but noisy.
  if (clean.deviceAndAppManagementAssignmentFilterType === "none" || !clean.deviceAndAppManagementAssignmentFilterId) {
    delete clean.deviceAndAppManagementAssignmentFilterId
    delete clean.deviceAndAppManagementAssignmentFilterType
  }
  return { ...(typeof assignment.intent === "string" ? { intent: assignment.intent } : {}), target: clean }
}

/**
 * Adds the spec's assignments to the current ones. A group (or All users / All devices) that is
 * already a target keeps one entry: the new one, which takes the new filter, or keeps its current filter when no filter was
 * chosen. A group the spec includes but the policy excludes (or the other way round) keeps both
 * entries; Intune lets the exclusion win.
 */
export function mergeAssignments(current: Item[], added: Item[], options: { keepExisting?: boolean } = {}): Item[] {
  // The built-in targets key by what they target, so All users read back under either Graph type is one entry.
  const key = (assignment: Item) => groupOf(assignment) ? `${kindOf(assignment)}|${groupOf(assignment)}` : targetOfAssignment(assignment)
  // Strictly additive: a group already targeted keeps its entry as it is (app protection, whose
  // policy set assignments Intune reports as direct, so an existing entry may belong to a set).
  if (options.keepExisting) {
    // A group already targeted in any way (included or excluded) is left alone: its entry may come from a policy set.
    const present = new Set(current.map(writableAssignment).map(targetOfAssignment).filter(Boolean))
    return [...current.map(writableAssignment), ...added.filter((assignment) => !targetOfAssignment(assignment) || !present.has(targetOfAssignment(assignment)))]
  }
  const existing = new Map(current.map(writableAssignment).filter(targetOfAssignment).map((assignment) => [key(assignment), assignment]))
  const merged = added.map((assignment) => {
    const before = existing.get(key(assignment))
    const filter = before ? targetOf(before).deviceAndAppManagementAssignmentFilterId : undefined
    // An entry that replaces an existing one keeps that entry's intent (device configurations).
    if (before && typeof before.intent === "string" && assignment.intent === undefined) assignment = { ...assignment, intent: before.intent }
    if (!before || !filter || targetOf(assignment).deviceAndAppManagementAssignmentFilterId) return assignment
    return { ...assignment, target: { ...targetOf(assignment), deviceAndAppManagementAssignmentFilterId: filter, deviceAndAppManagementAssignmentFilterType: targetOf(before).deviceAndAppManagementAssignmentFilterType ?? "include" } }
  })
  const replaced = new Set(added.filter(targetOfAssignment).map(key))
  return [...current.map(writableAssignment).filter((assignment) => !targetOfAssignment(assignment) || !replaced.has(key(assignment))), ...merged]
}

/** Whether two assignment lists target the same groups the same way, in any order. */
/**
 * One assignment as a comparable string: target fields in a fixed order, and a missing intent read
 * as "apply", Graph's default and what it reads device configuration assignments back with.
 */
export const assignmentKey = (assignment: Item): string => {
  const entry = writableAssignment(assignment)
  const target = targetOf(entry)
  // All users under either Graph type is the same target (see targetOfAssignment).
  const value = (k: string) => k === "@odata.type" && target[k] === "#microsoft.graph.allUsersAssignmentTarget" ? `#microsoft.graph.${ALL_USERS_TARGET}` : target[k]
  return JSON.stringify(Object.keys(target).sort().map((k) => [k, value(k)]).concat([["intent", entry.intent ?? "apply"]]))
}

export function sameAssignments(a: Item[], b: Item[]): boolean {
  const canonical = (list: Item[]) => list.map(assignmentKey).sort()
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
}

/** Groups one assignment list includes and excludes conflict on, for a note. */
export function conflictingGroups(list: Item[]): string[] {
  const included = new Set(list.filter((entry) => kindOf(entry) === "groupAssignmentTarget").map(groupOf))
  return [...new Set(list.filter((entry) => kindOf(entry) === "exclusionGroupAssignmentTarget").map(groupOf).filter((id) => included.has(id)))]
}

/** One assignment in words, for the review and result. */
export function describeAssignment(assignment: Item, names: Record<string, string> = {}, filters: Record<string, string> = {}): string {
  const target = targetOf(assignment)
  const kind = kindOf(assignment)
  const group = groupOf(assignment)
  const who = kind === "allDevicesAssignmentTarget" ? "All devices"
    : kind === "allLicensedUsersAssignmentTarget" || kind === "allUsersAssignmentTarget" ? "All users"
      : group ? names[group] ?? group : kind || "Unknown target"
  const filterId = typeof target.deviceAndAppManagementAssignmentFilterId === "string" ? target.deviceAndAppManagementAssignmentFilterId.toLowerCase() : ""
  const filterType = target.deviceAndAppManagementAssignmentFilterType
  const filter = filterId && (filterType === "include" || filterType === "exclude") ? `, filter ${filters[filterId] ?? filterId} (${filterType})` : ""
  return `${kind === "exclusionGroupAssignmentTarget" ? "Excluded: " : ""}${who}${filter}${assignment.intent === "remove" ? " (remove intent)" : ""}`
}

/** Groups an additive change leaves alone because the policy already targets them (see mergeAssignments keepExisting). */
export function alreadyTargeted(current: Item[], added: Item[]): string[] {
  const present = new Set(current.map(targetOfAssignment).filter(Boolean))
  return [...new Set(added.map(targetOfAssignment).filter((id) => id && present.has(id)))]
}
