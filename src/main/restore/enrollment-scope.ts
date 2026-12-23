import { expandedEntraScope } from "../../shared/intune/entra-scope"
import { readObject } from "../../shared/intune/read"
import { typeForFolder, type Item } from "../../shared/intune/registry"
import { RestoreSafetyError, writableSnapshot } from "../../shared/intune/restore-guards"
import { restoreMatrixRow } from "../../shared/intune/restore-matrix"
import { isGuid, normalizeGuid } from "../../shared/security"
import { resolveObjectIds } from "./object-id-map"
import { safetyReader } from "./safety-reader"
import type { GuardedStep } from "./guarded-run"

export const enrollmentPolicy = (folder: string) => folder === "MdmEnrollmentPolicies" || folder === "MamEnrollmentPolicies"
const root = "https://graph.microsoft.com/beta/"
const metadata = ["id", "displayName", "description", "isValid", "@odata.context", "@odata.type", "@odata.etag"]
const refuse = (message: string): never => { throw new RestoreSafetyError(message) }

function groupIds(item: Item): string[] {
  const ids = item.includedGroups
  if (!Array.isArray(ids) || !ids.every(isGuid) || (item.appliesTo === "selected") !== !!ids.length) {
    return refuse("Enrollment needs a complete group list, nonempty for selected and empty for none or all.")
  }
  return [...new Set(ids.map(normalizeGuid))].sort()
}

// The reviewed state includes the relationship. Only the planner can turn it into requests.
export function enrollmentPayload(folder: string, operation: GuardedStep["operation"], snapshot: Item): Item {
  const row = restoreMatrixRow(folder)
  if (!expandedEntraScope || !enrollmentPolicy(folder) || !row?.update) return refuse(row?.reason ?? "Enrollment restore requires a lab build.")
  if (operation !== "update" || snapshot.isValid === false) return refuse("Only valid existing enrollment policies can be updated in place.")
  const { appliesTo } = snapshot
  if (appliesTo !== "selected" && appliesTo !== "all" && appliesTo !== "none") return refuse("Unknown enrollment scope.")
  const desired: Item = { appliesTo, includedGroups: groupIds(snapshot) }
  for (const [key, value] of Object.entries(snapshot)) {
    if (metadata.includes(key) || Object.hasOwn(desired, key)) continue
    if (!row.update.properties.includes(key) || (key.endsWith("Url") ? typeof value !== "string" && value !== null : typeof value !== "boolean")) return refuse("An enrollment property needs a reviewed request builder.")
    desired[key] = value
  }
  return desired
}

export async function resolveEnrollmentGroups(token: string, fetchImpl: typeof fetch, tenant: string, ids: string[]) {
  // Restrict getByIds to groups. A same-ID user or device must never verify a group.
  const resolved = await resolveObjectIds(async (method, path, body) => {
    const response = await fetchImpl(root + path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ids: body!.ids, types: ["group"] }), signal: AbortSignal.timeout(60_000) })
    const answer = await response.json() as Item
    if (!Array.isArray(answer.value) || answer.value.some(entry => (entry as Item)?.["@odata.type"] !== "#microsoft.graph.group")) return refuse("Unverified enrollment group.")
    return { status: response.status, body: answer }
  }, tenant, ids.map(id => ({ id, type: "group" })))
  return [...new Set(ids.map(id => {
    const result = resolved.get(id)
    return result && "targetId" in result ? result.targetId : refuse(`Enrollment group ${id} could not be verified. No changes were sent.`)
  }))].sort()
}

type Change = { method: "PATCH" | "POST" | "DELETE"; suffix: string; expected: Item; body?: Item; label: string }
export function enrollmentPlan(step: GuardedStep, current: Item) {
  const desired = enrollmentPayload(step.folder, step.operation, step.desired)
  const before = groupIds(current), after = groupIds(desired)
  const add = after.filter(id => !before.includes(id)), remove = before.filter(id => !after.includes(id))
  if (current.appliesTo === "all" && desired.appliesTo === "selected") return refuse("A safe transition from all to selected is unverified. Review the live scope first.")
  if (remove.length && !step.allowRemoval) return refuse("Allow removal of collection entries to replace the current enrollment groups.")
  const changes: Change[] = []
  const properties = Object.fromEntries(Object.entries(desired).filter(([key, value]) => key !== "appliesTo" && key !== "includedGroups" && current[key] !== value))
  // Persist the expected state of each request, excluding read-only values such as a changing ETag.
  const base = { ...writableSnapshot(current, ["appliesTo", "includedGroups"]), ...properties }
  if (Object.keys(properties).length) changes.push({ method: "PATCH", suffix: "", body: properties, label: Object.keys(properties).join(", "), expected: base })
  if (desired.appliesTo === "selected") {
    const groups = new Set(before)
    for (const id of [...add, ...remove]) {
      const adding = !groups.has(id)
      if (adding) groups.add(id)
      else groups.delete(id)
      const expected = { ...base, appliesTo: "selected", includedGroups: [...groups].sort() }
      changes.push(adding
        ? { method: "POST", suffix: "/includedGroups/$ref", body: { "@odata.id": root + "groups/" + id }, label: "add " + id, expected }
        : { method: "DELETE", suffix: `/includedGroups/${id}/$ref`, label: "remove " + id, expected })
    }
  } else if (current.appliesTo !== desired.appliesTo) {
    changes.push({ method: "PATCH", suffix: "", body: { appliesTo: desired.appliesTo! }, label: "scope " + desired.appliesTo, expected: desired })
  }
  const warnings = []
  if (add.length || (desired.appliesTo === "all" && current.appliesTo !== "all")) warnings.push("Confirm that more users can enroll devices automatically.")
  if (desired.appliesTo !== "all" && (remove.length || current.appliesTo === "all")) warnings.push("New devices of users removed from the scope will no longer enroll automatically.")
  return { changes, warnings, mixed: !!add.length && !!remove.length }
}

export async function readEnrollment(token: string, fetchImpl: typeof fetch, tenant: string, step: GuardedStep, target?: string) {
  if (!expandedEntraScope || !enrollmentPolicy(step.folder) || !isGuid(target) || target !== step.sourceId || step.operation !== "update") return refuse("Restore the original enrollment policy ID in place only.")
  const reader = safetyReader(token, fetchImpl, "beta")
  const type = typeForFolder(step.folder)!
  const live = await readObject(type, target, { ...reader, detailVersion: "beta", get: async path => {
    const policy = await reader.getOptional(path)
    return policy ?? refuse("The enrollment policy does not exist in this tenant. It cannot be recreated.")
  } })
  const current = enrollmentPayload(step.folder, step.operation, live)
  const before = groupIds(current), after = groupIds(step.desired)
  const verified = await resolveEnrollmentGroups(token, fetchImpl, tenant, step.enrollmentSources ?? after)
  if (verified.join() !== after.join()) return refuse("Enrollment group mappings changed. Preview again.")
  const extras = before.filter(id => !after.includes(id))
  if ((await resolveEnrollmentGroups(token, fetchImpl, tenant, extras)).join() !== extras.join()) return refuse("A current enrollment group could not be verified.")
  if (enrollmentPlan(step, current).mixed) {
    // Add-first temporarily targets the union. Prove it reaches no more users than one endpoint.
    const oldUsers = new Set<string>(), newUsers = new Set<string>()
    for (const id of new Set([...before, ...after])) {
      for (const member of await reader.list(`groups/${id}/transitiveMembers?$select=id`)) {
        if (!isGuid(member.id)) return refuse("Cannot verify enrollment group membership.")
        if (before.includes(id)) oldUsers.add(normalizeGuid(member.id))
        if (after.includes(id)) newUsers.add(normalizeGuid(member.id))
      }
    }
    if ([...oldUsers].some(id => !newUsers.has(id)) && [...newUsers].some(id => !oldUsers.has(id))) return refuse("Adding groups first would temporarily widen enrollment beyond both scopes.")
  }
  return { ...live, ...current }
}
