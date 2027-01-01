import { enrollmentPolicy } from "../../shared/intune/entra-scope"
import { readObject } from "../../shared/intune/read"
import { typeForFolder, type Item } from "../../shared/intune/registry"
import { RestoreSafetyError } from "../../shared/intune/restore-guards"
import { restoreMatrixRow } from "../../shared/intune/restore-matrix"
import { isGuid, normalizeGuid } from "../../shared/security"
import { resolveObjectIds } from "./object-id-map"
import { safetyReader } from "./safety-reader"
import type { GuardedEntry, GuardedStep } from "./guarded-run"

const urls = ["complianceUrl", "discoveryUrl", "termsOfUseUrl"]
const registration = "isMdmEnrollmentDuringRegistrationDisabled"

export const keepUrls = "The service URLs differ from the backup. TenuVault keeps the current URLs."
export const keepRegistration = "The MDM enrollment setting for device registration differs from the backup. TenuVault keeps the current setting."
export function enrollmentNotices(snapshot: Item, live: Item): string[] {
  const differs = (key: string) => Object.hasOwn(snapshot, key) && snapshot[key] !== live[key]
  const notices = []
  if (urls.some(differs)) notices.push(keepUrls)
  if (differs(registration)) notices.push(keepRegistration)
  return notices
}

export const enrollmentOff = "Automatic enrollment is now off. Preview this policy again and confirm the restore to add the selected groups."
const enrollmentStillOff = "Automatic enrollment is currently off according to Microsoft Graph. The group change is unconfirmed. Check the enrollment scope and included groups in Microsoft Entra."
const enrollmentGroupUnconfirmed = "Automatic enrollment was off before TenuVault started adding groups and may still be off. The group change is unconfirmed. Check the current enrollment scope and included groups in Microsoft Entra."
const enrollmentGroupCheck = "The group change is unconfirmed. Check the enrollment scope and included groups in Microsoft Entra."
const enrollmentPauseUnconfirmed = "Automatic enrollment may be off. Microsoft Graph did not confirm the pause. Check the enrollment scope and included groups in Microsoft Entra."
export const enrollmentEarlier = "An earlier restore has an unanswered enrollment change. Automatic enrollment may be off. Check the scope and included groups in Microsoft Entra, then read back the saved outcome in Settings."
export const enrollmentFailureNotices = [enrollmentOff, enrollmentStillOff, enrollmentGroupUnconfirmed, enrollmentGroupCheck, enrollmentPauseUnconfirmed, enrollmentEarlier]

// An All → Selected restore pauses first. A retry from None starts with enrollment already off.
export function addsGroupsFromOff(before: Item | null | undefined, target?: Item): boolean {
  return (before?.appliesTo === "all" || before?.appliesTo === "none") && target?.appliesTo === "selected"
}

const root = "https://graph.microsoft.com/beta/"
const metadata = ["id", "displayName", "description", "isValid", "@odata.context", "@odata.type", "@odata.etag"]
const refuse = (message: string): never => { throw new RestoreSafetyError(message) }

function groupIds(item: Item): string[] {
  const ids = item.includedGroups
  if (!Array.isArray(ids) || !ids.every(isGuid) || (item.appliesTo === "selected") !== !!ids.length) {
    return refuse("Select at least one group for selected users. For all users or no users, leave the group list empty.")
  }
  return [...new Set(ids.map(normalizeGuid))].sort()
}

// The reviewed state includes the relationship. Only the planner can turn it into requests.
export function enrollmentPayload(folder: string, operation: GuardedStep["operation"], snapshot: Item): Item {
  const row = restoreMatrixRow(folder)
  if (!enrollmentPolicy(folder) || !row?.update || operation !== "update" || snapshot.isValid === false) return refuse("Choose an existing, valid enrollment policy to update.")
  const { appliesTo } = snapshot
  if (appliesTo !== "selected" && appliesTo !== "all" && appliesTo !== "none") return refuse("Unknown enrollment scope.")
  for (const key of Object.keys(snapshot)) {
    if (metadata.includes(key) || urls.includes(key) || key === registration || key === "appliesTo" || key === "includedGroups") continue
    return refuse("TenuVault cannot restore one of the enrollment settings.")
  }
  return { appliesTo, includedGroups: groupIds(snapshot) }
}

export async function resolveEnrollmentGroups(token: string, fetchImpl: typeof fetch, tenant: string, ids: string[]) {
  // Restrict getByIds to groups. A same-ID user or device must never verify a group.
  const resolved = await resolveObjectIds(async (method, path, body) => {
    const response = await fetchImpl(root + path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ids: body!.ids, types: ["group"] }), signal: AbortSignal.timeout(60_000) })
    const answer = await response.json() as Item
    if (!Array.isArray(answer.value) || answer.value.some(entry => (entry as Item)?.["@odata.type"] !== "#microsoft.graph.group")) return refuse("TenuVault could not verify the enrollment group.")
    return { status: response.status, body: answer }
  }, tenant, ids.map(id => ({ id, type: "group" })))
  return [...new Set(ids.map(id => {
    const result = resolved.get(id)
    return result && "targetId" in result ? result.targetId : refuse(`Enrollment group ${id} could not be verified. No changes were sent.`)
  }))].sort()
}

type Change = { method: "PATCH" | "POST" | "DELETE"; suffix: string; expected: Item; body?: Item; label: string }
export function enrollmentProgress(changes: Change[], index: number, reason: string): string {
  const message = changes[index]!.label
  return `Enrollment change ${index + 1} of ${changes.length} (${message}), ${index} completed. ${reason}`
}

export function pendingEnrollmentNotice(sent: Item, live?: Item): string {
  if (sent.appliesTo === "none") return enrollmentPauseUnconfirmed
  if (live?.appliesTo === "none") return enrollmentStillOff
  // Only the first add starts with enrollment off. Later adds follow a confirmed selection.
  return !live && Array.isArray(sent.includedGroups) && sent.includedGroups.length === 1 ? enrollmentGroupUnconfirmed : enrollmentGroupCheck
}

// Older journals have the sent state but only a generic waiting message. Reconstruct the
// progress label from the plan without treating it as evidence that a write succeeded.
export function pendingEnrollmentProgress({ step, before, sent }: GuardedEntry) {
  if (!step.enrollmentSources || !before || !sent || !addsGroupsFromOff(before, step.desired)) return
  const { changes } = enrollmentPlan(step, before)
  const ids = groupIds(sent).join()
  const index = changes.findIndex(({ expected }) => expected.appliesTo === sent.appliesTo && (expected.includedGroups as string[]).join() === ids)
  return (live?: Item) => {
    const notice = pendingEnrollmentNotice(sent, live)
    return index < 0 ? notice : enrollmentProgress(changes, index, notice)
  }
}

export function enrollmentPlan(step: GuardedStep, current: Item) {
  const desired = enrollmentPayload(step.folder, step.operation, step.desired)
  const before = groupIds(current), after = groupIds(desired)
  const add = after.filter(id => !before.includes(id)), remove = before.filter(id => !after.includes(id))
  const pause = current.appliesTo === "all" && desired.appliesTo === "selected"
  if (remove.length && !step.allowRemoval) return refuse("Allow removal before replacing enrollment groups.")
  const changes: Change[] = []
  if (pause) changes.push({ method: "PATCH", suffix: "", body: { appliesTo: "none" }, label: "Turn off automatic enrollment", expected: { appliesTo: "none", includedGroups: [] } })
  if (desired.appliesTo === "selected") {
    const groups = new Set(before)
    for (const id of [...add, ...remove]) {
      const adding = !groups.has(id)
      if (adding) groups.add(id)
      else groups.delete(id)
      const expected = { appliesTo: "selected", includedGroups: [...groups].sort() }
      changes.push(adding
        ? { method: "POST", suffix: "/includedGroups/$ref", body: { "@odata.id": root + "groups/" + id }, label: `Add group ${id}`, expected }
        : { method: "DELETE", suffix: `/includedGroups/${id}/$ref`, label: `Remove group ${id}`, expected })
    }
  } else if (current.appliesTo !== desired.appliesTo) {
    changes.push({ method: "PATCH", suffix: "", body: { appliesTo: desired.appliesTo! }, label: desired.appliesTo === "all" ? "Enable enrollment for all users" : "Turn off automatic enrollment", expected: desired })
  }
  const warnings = [...(step.enrollmentNotices ?? [])]
  if (pause) warnings.push("For a moment, no new device can enroll automatically. TenuVault turns enrollment off before adding the selected groups so that no additional users can enroll.")
  else if (add.length || (desired.appliesTo === "all" && current.appliesTo !== "all")) warnings.push("Confirm that more users can enroll devices automatically.")
  if (desired.appliesTo !== "all" && (remove.length || current.appliesTo === "all")) warnings.push("New devices for users you remove from the scope will no longer enroll automatically.")
  return { changes, warnings, mixed: !!add.length && !!remove.length }
}

export async function readEnrollment(token: string, fetchImpl: typeof fetch, tenant: string, step: GuardedStep, target?: string) {
  if (!enrollmentPolicy(step.folder) || !isGuid(target) || target !== step.sourceId || step.operation !== "update") return refuse("The policy ID must match the original enrollment policy.")
  const reader = safetyReader(token, fetchImpl, "beta")
  const type = typeForFolder(step.folder)!
  const live = await readObject(type, target, { ...reader, detailVersion: "beta", get: async path => {
    const policy = await reader.getOptional(path)
    return policy ?? refuse("The enrollment policy does not exist in this tenant. TenuVault cannot recreate it.")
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
        if (!isGuid(member.id)) return refuse("TenuVault could not check who belongs to the enrollment groups.")
        if (before.includes(id)) oldUsers.add(normalizeGuid(member.id))
        if (after.includes(id)) newUsers.add(normalizeGuid(member.id))
      }
    }
    if ([...oldUsers].some(id => !newUsers.has(id)) && [...newUsers].some(id => !oldUsers.has(id))) return refuse("Adding groups first would temporarily let more users enroll than either policy allows.")
  }
  return { ...live, ...current }
}
