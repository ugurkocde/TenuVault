import type { AppAssignmentCheck } from "../../shared/app-sources/types"
import { sourceTenant } from "../app-sources/store"
import { assignmentReader, AssignmentReadError, assignmentId as id, assignmentText as text } from "./assignment-graph"
import { readAssignmentMacSerial, readAssignmentUser, type AssignmentUserIdentity } from "./assignment-device"
import { assignmentGroupMemberships, assignmentUserContext } from "./assignment-users"

export interface AssignmentObservation {
  id: string
  intent: string
  type: string
  groupId: string | null
  filterId: string | null
  filterMode: string
}
export interface AssignmentFacts {
  deviceKnown: boolean
  memberships: Map<string, string> | null
  user?: { label: string; memberships: Map<string, string> | null }
  mac?: boolean
  groups: Map<string, { name: string; hidden: boolean }>
  filters: Map<string, { name: string; rule: string }>
  warnings: string[]
}
const explainIntent = (intent: string) => ({ required: "Required", available: "Available", availableWithoutEnrollment: "Available without enrollment", uninstall: "Uninstall" })[intent] ?? "Unknown intent"
const install = (intent: string) => intent === "required" || intent === "available"
const result = (appId: string, status: AppAssignmentCheck["status"], summary: string): AppAssignmentCheck => ({ appId, status, summary, checkedAt: new Date().toISOString(), steps: [], notes: [], warnings: [], assignments: [], userContext: null })

type Membership = boolean | null | undefined
function groupMembership(groups: Map<string, string> | null, groupId: string, visible: boolean): boolean | null {
  // Hidden or unreadable groups must not turn an absent membership into a definite negative.
  return groups?.has(groupId) ? true : groups && visible ? false : null
}

/** Assignment evidence is guidance, never proof of content-service authorization. */
export function evaluateAssignments(appId: string, rows: AssignmentObservation[], facts: AssignmentFacts): AppAssignmentCheck {
  const output = result(appId, "review", "Review this app's targeting before backup.")
  output.warnings.push(...facts.warnings)
  if (facts.mac) output.warnings.push("Device targeting was not checked on macOS.")
  else if (!facts.deviceKnown && facts.user) output.warnings.push("Device targeting was not checked because this PC's enrollment could not be confirmed.")
  const userLabel = facts.user?.label
  const states = rows.map(row => {
    const exclusion = row.type === "exclusionGroupAssignmentTarget"
    let device: Membership, user: Membership
    let targetNamed = false
    let target = "Unrecognized assignment target", detail = "Review this target in Intune."
    if (row.type === "allDevicesAssignmentTarget") {
      target = "All devices"
      device = facts.deviceKnown ? true : undefined
      detail = facts.deviceKnown ? "Includes this enrolled PC." : "Device targeting was not checked."
    } else if (row.type === "allLicensedUsersAssignmentTarget") {
      target = "All users"
      user = facts.user ? true : undefined
      detail = facts.user ? `Targets ${facts.user.label} if licensed for Intune.` : "An Intune user could not be identified for this device."
    } else if (["groupAssignmentTarget", "exclusionGroupAssignmentTarget"].includes(row.type) && row.groupId) {
      const group = facts.groups.get(row.groupId)
      const name = group?.name || facts.memberships?.get(row.groupId) || facts.user?.memberships?.get(row.groupId)
      target = name || `Group ${row.groupId}`
      targetNamed = !!name
      const visible = Boolean(group && !group.hidden)
      device = facts.deviceKnown ? groupMembership(facts.memberships, row.groupId, visible) : undefined
      user = facts.user ? groupMembership(facts.user.memberships, row.groupId, visible) : undefined
      const member = device === true && user === true ? `This PC and ${userLabel}` : device === true ? "This PC" : user === true ? userLabel : null
      if (member) detail = `${member} ${device === true && user === true ? "belong" : "belongs"} to this ${exclusion ? "exclusion " : ""}group (including nested membership).`
      else if ((device === false || user === false) && device !== null && user !== null) detail = "The checked context has no reported membership in this group."
      else detail = "Group membership could not be confirmed."
    } else {
      device = facts.deviceKnown ? null : undefined
      user = facts.user ? null : undefined
    }
    const checked = device !== undefined || user !== undefined
    const matched = device === true || user === true
    const nonmember = checked && !matched && device !== null && user !== null
    const filtered = Boolean(row.filterId) || row.filterMode !== "none"
    const filterInfo = row.filterId ? facts.filters.get(row.filterId) : null
    const filter = filtered ? { name: filterInfo?.name || (row.filterId ? `Filter ${row.filterId}` : "Unresolved filter"), mode: row.filterMode, rule: filterInfo?.rule || null } : null
    if (filter && !nonmember) {
      detail += " Intune filter evaluation still needs review."
      output.steps.push(row.filterMode === "include" ? `Check include filter “${filter.name}”: this PC must match its rule.` : row.filterMode === "exclude" ? `Check exclude filter “${filter.name}”: this PC must not match its rule.` : `Review the unresolved filter on “${target}” in Intune.`)
    }
    output.assignments.push({ id: row.id, intent: explainIntent(row.intent), target, ...(targetNamed && { targetNamed }), match: nonmember ? "not-member" : !matched || filtered ? "unknown" : exclusion ? "excluded" : "included", detail, filter })
    return { row, target, device, user, checked, matched, nonmember, exclusion, filtered }
  })
  if (!facts.deviceKnown && !facts.user) {
    output.status = "unavailable"
    output.summary = facts.mac ? "No Intune user could be identified for this Mac." : "This PC's device and user targeting could not be checked."
    output.steps.unshift("Check this device's Intune enrollment in the selected tenant, then recheck assignments.")
    return output
  }
  const conflicts = states.filter(s => s.row.intent === "uninstall" && s.checked && !s.nonmember)
  const effective = (subject: "device" | "user") => {
    const relevant = states.filter(s => s[subject] === true || s[subject] === null)
    if (relevant.some(s => s[subject] === null || s.filtered || !["required", "available", "uninstall"].includes(s.row.intent))) return false
    return relevant.some(s => install(s.row.intent) && !s.exclusion && !relevant.some(other => other.row.intent === s.row.intent && other.exclusion))
  }
  const deviceIncluded = effective("device"), userIncluded = effective("user")
  const excluded = states.filter(s => install(s.row.intent) && s.exclusion && s.matched && !s.filtered)
  if ((deviceIncluded || userIncluded) && !conflicts.length) {
    output.status = deviceIncluded ? "device-targeted" : "user-targeted"
    output.summary = userIncluded ? deviceIncluded ? `App assignments include this PC and ${userLabel}.` : `Assigned to ${userLabel} on this PC. Backup will work.` : "A device assignment includes this PC."
    if (userIncluded) output.notes.push("You are signed in as an administrator only to read Intune, so your own account does not need this assignment.")
    if (deviceIncluded) output.steps.unshift("You can start backup.")
  } else if (excluded.length) {
    const deviceExcluded = excluded.some(s => s.device === true), userExcluded = excluded.some(s => s.user === true)
    output.summary = deviceExcluded && userExcluded ? `This PC and ${userLabel} match app exclusions.` : `${deviceExcluded ? "This PC" : userLabel} matches an app exclusion.`
    for (const s of excluded) output.steps.unshift(`Review the ${explainIntent(s.row.intent)} exclusion for “${s.target}”. Another include assignment of the same type and intent will not override it.`)
  } else if (!rows.length) {
    output.summary = "No assignments were found for this app."
    if (facts.deviceKnown) output.steps.unshift("In Intune, assign the app as Required to a dedicated device group containing this PC.")
  } else if (states.every(s => s.nonmember)) {
    output.summary = facts.user ? "No assignment matched the checked context." : "No device assignment was found for this PC."
    output.steps.unshift("Review the intended device and user groups in Intune.")
  }
  if (conflicts.length) {
    output.summary = "Review the app's install and uninstall targeting."
    for (const s of conflicts) output.steps.unshift(`Review the Uninstall assignment to “${s.target}” and any competing install intent before changing targeting.`)
  }
  if (output.status === "review" && facts.deviceKnown) output.steps.push("After any intended targeting change, sync this PC with Intune, allow membership changes to propagate, then select Recheck assignments.")
  if (states.some(s => s.row.filterId || s.row.filterMode !== "none")) output.warnings.push("Filter rules are shown for review. TenuVault does not reproduce Intune's filter evaluation.")
  output.steps = [...new Set(output.steps)]
  output.warnings = [...new Set(output.warnings)]
  return output
}

function parseRows(raw: Record<string, unknown>[]): AssignmentObservation[] {
  const seen = new Set<string>()
  return raw.map(row => {
    const key = text(row.id, 256), intent = text(row.intent, 50), target = row.target
    if (!key || seen.has(key) || !intent || !target || typeof target !== "object" || Array.isArray(target)) throw new AssignmentReadError(null)
    seen.add(key)
    const t = target as Record<string, unknown>
    const type = text(t["@odata.type"]), filterId = id(t.deviceAndAppManagementAssignmentFilterId)
    return { id: key, intent, type: type.startsWith("#microsoft.graph.") ? type.slice(17) : "unknown", groupId: id(t.groupId), filterId, filterMode: t.deviceAndAppManagementAssignmentFilterId && !filterId ? "unknown" : text(t.deviceAndAppManagementAssignmentFilterType, 50) || (filterId ? "unknown" : "none") }
  })
}

async function inBatches<T>(values: string[], action: (value: string) => Promise<T>): Promise<void> {
  for (let start = 0; start < values.length; start += 4) await Promise.all(values.slice(start, start + 4).map(action))
}

interface AssignmentCheckOptions {
  platform?: string
  device: () => Promise<string>
  user?: () => Promise<AssignmentUserIdentity | null>
  macSerial?: () => Promise<string | null>
  selection?: string
  fetch?: typeof fetch
}

export async function checkAppAssignments(tenant: string, app: string, tokenForTenant: (tenant: string) => Promise<string>, options: AssignmentCheckOptions): Promise<AppAssignmentCheck> {
  const tenantId = sourceTenant(tenant), appId = sourceTenant(app)
  const platform = options.platform ?? process.platform
  if (platform !== "win32" && platform !== "darwin") return result(appId, "unsupported", "Check assignments on an Intune-enrolled Windows PC or Mac.")
  const mac = platform === "darwin"
  try {
    const token = await tokenForTenant(tenantId)
    if (!token) throw new AssignmentReadError(401)
    const graph = assignmentReader(token, options.fetch)
    const [raw, device, detected, serial] = await Promise.all([
      graph.list(`/beta/deviceAppManagement/mobileApps/${appId}/assignments?$select=id,intent,target`, 500),
      mac ? null : options.device().then(id).catch(() => null),
      mac ? null : (options.user ?? readAssignmentUser)().catch(() => null),
      mac ? (options.macSerial ?? readAssignmentMacSerial)().catch(() => null) : null,
    ])
    const rows = parseRows(raw), facts: AssignmentFacts = { deviceKnown: device !== null, mac, memberships: null, groups: new Map(), filters: new Map(), warnings: [] }
    const groupIds = [...new Set(rows.flatMap(row => row.groupId ? [row.groupId] : []))]
    const filterIds = [...new Set(rows.flatMap(row => row.filterId ? [row.filterId] : []))]
    const [context] = await Promise.all([
      (async () => {
        const detectedId = id(detected?.id)
        let interactiveUser = detected && detectedId ? { ...detected, id: detectedId } : null
        const lookup = device ? { field: "azureADDeviceId", value: device } as const
          : serial && /^[a-z0-9]{6,32}$/i.test(serial) ? { field: "serialNumber", value: serial } as const : null
        let selected = await assignmentUserContext(graph, tenantId, appId, interactiveUser, lookup, options.selection, facts.warnings)
        while (selected) {
          let memberships: Map<string, string> | null = null
          // Read even without group assignments: only the answer shows that the user still exists.
          try { memberships = await assignmentGroupMemberships(graph, `/beta/users/${selected.id}/transitiveMemberOf`) }
          catch (error) {
            if (error instanceof AssignmentReadError && error.status === 404) {
              if (interactiveUser && lookup) {
                interactiveUser = null
                facts.warnings.push("The Windows user was not found in this tenant. The Intune user of this device was checked instead, if there is one.")
                selected = await assignmentUserContext(graph, tenantId, appId, interactiveUser, lookup, options.selection, facts.warnings)
                continue
              }
              facts.warnings.push("The selected user could not be found in this tenant. User targeting was not checked.")
              break
            }
            if (groupIds.length || (interactiveUser && !device)) facts.warnings.push(error instanceof AssignmentReadError && error.status === 403
              ? "Microsoft denied user-group membership reads. Check delegated GroupMember.Read.All or User.Read.All on the existing app registration and the administrator's role."
              : "User-group membership could not be read completely. Missing results are not treated as non-membership.")
            if (interactiveUser && !device) break
          }
          facts.user = { label: selected.context.label, memberships }
          return selected.context
        }
        if (groupIds.length || rows.some(row => row.type === "allLicensedUsersAssignmentTarget")) facts.warnings.push("User targeting was not checked. An Intune user could not be confirmed for this device.")
        return null
      })(),
      (async () => {
        if (!device || !groupIds.length) return
        try {
          facts.memberships = await assignmentGroupMemberships(graph, `/beta/devices(deviceId='${device}')/transitiveMemberOf`)
        } catch (error) {
          facts.warnings.push(error instanceof AssignmentReadError && error.status === 403 ? "Microsoft denied device-group membership reads. Check delegated Device.Read.All on the existing app registration and the administrator's role. Grant consent if needed, reconnect Microsoft, then recheck." : "Device-group membership could not be read completely. Missing results are not treated as non-membership.")
        }
      })(),
      inBatches(groupIds.slice(0, 50), async groupId => {
        try {
          const group = await graph.get(`/beta/groups/${groupId}?$select=id,displayName,visibility`)
          if (id(group.id) === groupId && text(group.displayName) && Object.hasOwn(group, "visibility")) facts.groups.set(groupId, { name: text(group.displayName), hidden: group.visibility === "HiddenMembership" })
        } catch { /* Membership IDs may still establish a positive match. */ }
      }),
      inBatches(filterIds.slice(0, 50), async filterId => {
        try {
          const filter = await graph.get(`/beta/deviceManagement/assignmentFilters/${filterId}?$select=id,displayName,rule`)
          if (id(filter.id) === filterId) facts.filters.set(filterId, { name: text(filter.displayName), rule: text(filter.rule, 4096) })
        } catch { /* The unresolved filter remains an explicit review item. */ }
      }),
    ])
    if (groupIds.some(value => !facts.groups.has(value) && !facts.memberships?.get(value) && !facts.user?.memberships?.get(value))) facts.warnings.push("Some group names or visibility settings could not be read. IDs are shown instead. Group metadata requires delegated GroupMember.Read.All or a broader group-read permission.")
    if (filterIds.some(value => !facts.filters.has(value))) facts.warnings.push("Some filter details could not be read. Review them in Intune; filter reads require DeviceManagementConfiguration.Read.All or its read/write equivalent.")
    return { ...evaluateAssignments(appId, rows, facts), userContext: context }
  } catch (error) {
    const output = result(appId, "unavailable", error instanceof AssignmentReadError ? error.message : "The assignment check could not be completed. Reconnect Microsoft or retry.")
    output.steps.push("Review assignments in Intune or retry this check. An incomplete check does not mean the app is unassigned.")
    if (mac) output.warnings.push("Device targeting was not checked on macOS.")
    return output
  }
}
