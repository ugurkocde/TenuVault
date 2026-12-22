import { cleanAssignment, COMMON_READ_ONLY, itemName, restoreCapability, type IntuneType, type Item, type Json, type Step } from "./registry"
import { isGraphId } from "../security"
import { DRILL_PREFIX } from "./drill"

/**
 * Turns a backed-up snapshot into the Graph requests that recreate it.
 *
 * Pure, so restore, tests and the lab verification CLI build the same requests. Step paths and
 * body `@odata.bind` references may contain `{id}`, the ID Graph returns for the created object.
 */

export interface RestorePlan {
  create: { method: "POST"; path: string; body: Item }
  /** Requests that complete the object, such as ADMX values or targeted apps. */
  steps: Step[]
  /** Requests that restore assignments; empty unless requested. */
  assignments: Step[]
}

export interface PlanOptions {
  /** Prepended to the name so a copy is recognisable, for example "[Restored]". */
  prefix?: string
  includeAssignments?: boolean
}

/** The name prefix of a copy restored in the same tenant, unless the admin chooses another. */
export const RESTORED_COPY_PREFIX = "[Restored]"
export const MAX_COPY_PREFIX_LENGTH = 40

/**
 * Why a copy name prefix the admin typed cannot be used, or null when it can. A prefix is required
 * so a copy stays recognisable next to the object it was restored from.
 */
export function copyPrefixProblem(prefix: unknown): string | null {
  // Blank characters alone would leave the copy looking like the original. Some of them count as letters or symbols.
  if (typeof prefix !== "string" || !/[\p{L}\p{N}\p{P}\p{S}]/u.test(prefix.replace(/[\u115f\u1160\u2800\u3164\uffa0]/g, ""))) return "Enter a prefix so the copies can be told apart from the current items."
  if (prefix !== prefix.trim()) return "Remove the spaces at the start or end of the prefix."
  if (prefix.length > MAX_COPY_PREFIX_LENGTH) return `Use at most ${MAX_COPY_PREFIX_LENGTH} characters for the prefix.`
  // Copies of a drill are deleted afterwards, so no other copy may look like one.
  if (prefix.replace(/[\p{C}\p{Z}]/gu, "").toLowerCase().startsWith(DRILL_PREFIX.toLowerCase())) return "This prefix is reserved for recovery drills. Choose another one."
  // Format characters include text direction overrides, which garble the name.
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(prefix)) return "The prefix cannot contain line breaks or control characters."
  return null
}

export class NotRestorableError extends Error {}

const SINGLETON = "This is a tenant-wide setting, not a policy. Restore replaces it in place in the same tenant; it cannot be created as a copy or copied to another tenant."
const NOT_WRITTEN = "TenuVault backs this type up and compares it, and never writes it to a tenant."

/** What a request does to a tenant: create an object, change or delete an existing one, or set its assignments. */
export type WriteOperation = "create" | "update" | "delete" | "assign"

/**
 * Why a type's restore capability does not allow a write, or undefined when it does. A type that
 * declares no capability allows none. Everything that can change a tenant asks here before it sends
 * a request: restore, revert, change sets with their rollback, Sync, baselines and the copy to
 * another tenant. A type is never written because it merely looks like the others.
 */
export function writeBlocker(type: Pick<IntuneType, "restore" | "limitation" | "restoreSafety" | "inPlaceOnly">, operation: WriteOperation): string | undefined {
  const capability = restoreCapability(type)
  if (capability === "none") return type.limitation ?? NOT_WRITTEN
  if (capability === "metadata") return type.limitation ?? "This type is backed up for reference only."
  if (type.restoreSafety === "identity") return "This type requires a signed-in admin and the journaled restore safety checks before it can be written."
  // A tenant-wide setting always exists: it is replaced in place, never created or deleted.
  if (capability === "singleton" && (operation === "create" || operation === "delete")) return type.inPlaceOnly ?? SINGLETON
  return undefined
}

/** Why a snapshot cannot be recreated, or undefined when it can. */
export function restoreBlocker(type: IntuneType, snapshot: Item): string | undefined {
  return writeBlocker(type, "create") ?? type.restorable?.(snapshot)
}

const MAC_PASSWORD_RESET = "Macs that get this policy make every local account, including LAPS and Platform SSO accounts, set a new password at the next sign-in. Tell those users before you restore it."
const WINDOWS_PASSWORD_RESET = "Windows devices that get this policy can make local accounts, such as a local administrator, set a new password at the next sign-in, even when the current one meets the rules. Tell those users before you restore it."
const PASSWORD_REQUIRED: Record<string, string> = {
  "#microsoft.graph.macOSCompliancePolicy": MAC_PASSWORD_RESET,
  "#microsoft.graph.macOSGeneralDeviceConfiguration": MAC_PASSWORD_RESET,
  "#microsoft.graph.windows10CompliancePolicy": WINDOWS_PASSWORD_RESET,
  "#microsoft.graph.windows10GeneralConfiguration": WINDOWS_PASSWORD_RESET,
}
/** Settings catalog choices that force a password change: macOS Change At Next Auth = True, and Windows DeviceLock DevicePasswordEnabled = Enabled (0). */
const PASSWORD_RESET_CHOICES: Record<string, string> = {
  "com.apple.mobiledevice.passwordpolicy_changeatnextauth_true": MAC_PASSWORD_RESET,
  "device_vendor_msft_policy_config_devicelock_devicepasswordenabled_0": WINDOWS_PASSWORD_RESET,
}

/**
 * Why writing this snapshot to devices makes users set a new local password, or undefined. macOS compliance and
 * device restrictions password settings expire existing passwords; on Windows, a changed password requirement
 * prompts local accounts even when their password complies.
 */
export function passwordResetWarning(snapshot: unknown): string | undefined {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return undefined
  const item = snapshot as Item
  const type = item["@odata.type"]
  if (typeof type === "string" && Object.hasOwn(PASSWORD_REQUIRED, type)) return item.passwordRequired === true ? PASSWORD_REQUIRED[type] : undefined
  if (!Array.isArray(item.settings)) return undefined
  const pending: Json[] = [item.settings]
  while (pending.length) {
    const value = pending.pop()
    if (typeof value === "string" && Object.hasOwn(PASSWORD_RESET_CHOICES, value)) return PASSWORD_RESET_CHOICES[value]
    if (value && typeof value === "object") pending.push(...Object.values(value))
  }
  return undefined
}

/** Separate creation from replacement; defaults can only be updated in place. */
export function restoreCapabilities(type: IntuneType, snapshot: Item, current: Item = snapshot): { blocker?: string; replaceBlocker?: string } {
  let blocker = restoreBlocker(type, snapshot)
  let replaceBlocker: string | undefined
  if (!blocker) {
    try { buildRestorePlan(type, snapshot) } catch (error) { blocker = error instanceof Error ? error.message : String(error) }
  }
  try {
    if (typeof snapshot.id !== "string" || !snapshot.id) throw new Error("The snapshot has no original object ID.")
    buildUpdatePlan(type, snapshot, snapshot.id, { current })
  } catch (error) { replaceBlocker = error instanceof Error ? error.message : String(error) }
  return { blocker, replaceBlocker }
}

/** Graph refuses a name over the type's limit, such as a [Restored] copy of a long authentication strength name. */
function fitName(type: IntuneType, payload: Item): void {
  const nameKey = type.nameKey in payload ? type.nameKey : "displayName"
  if (type.maxNameLength && typeof payload[nameKey] === "string" && (payload[nameKey] as string).length > type.maxNameLength) {
    payload[nameKey] = (payload[nameKey] as string).slice(0, type.maxNameLength).trimEnd()
  }
}

export function buildRestorePlan(type: IntuneType, snapshot: Item, options: PlanOptions = {}): RestorePlan {
  const blocker = restoreBlocker(type, snapshot)
  if (blocker) throw new NotRestorableError(blocker)

  const payload = cleanPayload(type, snapshot)
  // An inventory record is identified by what its name holds, such as a device identifier: a copy keeps it.
  if (options.prefix && !type.inventory) {
    // The name is cut at the end. A prefix that takes most of it would make copies of different items look the same.
    const longest = type.maxNameLength ? Math.floor(type.maxNameLength / 2) : undefined
    if (longest !== undefined && options.prefix.length > longest) {
      throw new NotRestorableError(`Use a prefix of at most ${longest} characters for this item type, because its names are limited to ${type.maxNameLength} characters.`)
    }
    const key = type.nameKey in payload ? type.nameKey : "displayName"
    payload[key] = `${options.prefix} ${itemName(type, snapshot)}`
  }
  fitName(type, payload)

  const collection = (step: Step): Step => ({ ...step, path: step.path.replace("{collection}", type.path) })
  const steps = (type.after?.(snapshot) ?? []).map(collection)
  const content = steps.filter((step) => step.kind === "content")
  const extraAssignments = steps.filter((step) => step.kind === "assignments")

  return {
    create: { method: "POST", path: type.createPath?.(snapshot) ?? type.path, body: payload },
    steps: content,
    assignments: options.includeAssignments ? [...assignmentSteps(type, snapshot), ...extraAssignments] : [],
  }
}

/**
 * Requests that put an existing object back to the snapshot, keeping its ID and name.
 * Assignments are replaced as a whole when requested.
 */
export function buildUpdatePlan(type: IntuneType, snapshot: Item, id: string, options: PlanOptions & { current?: Item } = {}): Step[] {
  const blocked = writeBlocker(type, "update")
  if (blocked) throw new NotRestorableError(blocked)
  if (options.includeAssignments && (type.assign === "post" || type.folder === "RoleDefinitions")) {
    throw new NotRestorableError(`Assignment replacement is not supported for ${type.label}. Turn off Restore assignments and reconcile assignments in Intune.`)
  }
  const payload = cleanPayload(type, snapshot)
  fitName(type, payload)
  const collection = (step: Step): Step => ({ ...step, path: step.path.replace("{collection}", type.path) })
  const after = (type.after?.(snapshot) ?? []).map(collection)
  const content = type.update
    ? type.update(payload, snapshot, options.current ?? {}).map(collection)
    : [{ method: "PATCH", path: `${type.path}/{id}`, body: payload, kind: "content" } as Step, ...after.filter((step) => step.kind === "content")]
  // Additive assignment steps (such as new role assignments) would duplicate what already exists.
  const assignments = [...assignmentSteps(type, snapshot, true), ...after.filter((step) => step.kind === "assignments" && step.replacesAll)]
  const steps = [...content, ...(options.includeAssignments ? assignments : [])]
  return steps.map((step) => resolveStep(step, id))
}

function cleanPayload(type: IntuneType, snapshot: Item): Item {
  let payload = structuredClone(snapshot)
  for (const key of [...COMMON_READ_ONLY, ...(type.readOnly ?? [])]) delete payload[key]
  stripAnnotations(payload)
  if (type.prepare) payload = type.prepare(payload, snapshot)
  return payload
}

/** With `replace`, an empty list is sent too, so assignments added since the backup are removed. */
function assignmentSteps(type: IntuneType, snapshot: Item, replace = false): Step[] {
  const assignments = (Array.isArray(snapshot.assignments) ? (snapshot.assignments as Item[]) : [])
    // Assignments inherited from a policy set come back with the set; copying them would make them direct.
    .filter((assignment) => typeof assignment.source !== "string" || assignment.source === "direct")
    .map(cleanAssignment)
    .filter((assignment) => !(type.exclusionsUnsupported && isExclusion(assignment)))
  if (!type.assign || (!assignments.length && !replace)) return []
  if (type.assign === "post") {
    return assignments.map((body) => ({ method: "POST", path: `${type.path}/{id}/assignments`, body, kind: "assignments" }))
  }
  return [{ method: "POST", path: `${type.path}/{id}/assign`, body: { [type.assign.key]: assignments as Json }, kind: "assignments" }]
}

function isExclusion(assignment: Item): boolean {
  const target = assignment.target as Item | undefined
  return typeof target?.["@odata.type"] === "string" && target["@odata.type"].toLowerCase().includes("exclusion")
}

/**
 * Removes OData annotations such as @odata.context and settings@odata.nextLink, keeping @odata.type and binds,
 * and action annotations such as "#microsoft.graph.assign" that exports written by other tools include.
 */
function stripAnnotations(value: Json): void {
  if (Array.isArray(value)) {
    for (const entry of value) stripAnnotations(entry)
    return
  }
  if (!value || typeof value !== "object") return
  for (const key of Object.keys(value)) {
    if (key.startsWith("#") || (key.includes("@odata.") && key !== "@odata.type" && !key.endsWith("@odata.bind"))) delete value[key]
    else stripAnnotations(value[key] ?? null)
  }
}

/**
 * Replaces `{id}` with the created object's ID in the step's path (not its query) and in body
 * `@odata.bind` references to the new object. Other body text is never rewritten.
 */
export function resolveStep(step: Step, id: string): Step {
  if (!isGraphId(id)) throw new Error("Microsoft Graph returned an invalid object ID")
  const encoded = encodeURIComponent(id)
  const query = step.path.indexOf("?")
  const path = query < 0 ? step.path.replaceAll("{id}", encoded) : step.path.slice(0, query).replaceAll("{id}", encoded) + step.path.slice(query)
  const body = structuredClone(step.body)
  for (const [key, value] of Object.entries(body)) {
    if (key.endsWith("@odata.bind") && typeof value === "string") body[key] = value.replaceAll("{id}", encoded)
  }
  return { ...step, path, body }
}
