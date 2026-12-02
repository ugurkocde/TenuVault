import type { Item, Json, ReviewChange, Step } from "./registry"

/**
 * Assignments of the built-in Intune roles (Tenant administration > Roles), read from
 * deviceManagement/roleDefinitions/{id}/roleAssignments for every role with isBuiltIn true.
 *
 * Microsoft owns the built-in roles and changes their permissions, so a backup keeps only the role's
 * name and its assignments: who holds the role (members), the groups they manage (scope members and
 * resource scopes) and the scope tags. Custom roles keep their permissions and assignments under Intune
 * roles (RoleDefinitions).
 *
 * The roles always exist, so restore never creates one. Replacing a role puts its backed-up assignments
 * back: an assignment that is gone is created again, and one whose members, scopes or scope tags changed
 * is updated. Assignments added since the backup are kept, so a restore never takes a role away from
 * anyone; remove those in Intune.
 */

export const BUILT_IN_ROLE_PROPERTIES = ["displayName"]

export const BUILT_IN_ROLE_CREATE = "Built-in Intune roles always exist and cannot be created. Restore puts their backed-up assignments back in place."

export const BUILT_IN_ROLE_PREVIEW =
  "Restore recreates the assignments of this built-in role as they were in the backup, including members removed since. Assignments added since the backup are kept. Review who holds this role in Intune afterwards."

/** The properties of an assignment a restore writes, in the documented create and update body. */
const WRITABLE = ["displayName", "description", "members", "scopeMembers", "resourceScopes", "scopeType", "roleScopeTagIds"] as const
const UNORDERED = new Set<string>(["members", "scopeMembers", "resourceScopes", "roleScopeTagIds"])
const ASSIGNMENT_TYPE = "#microsoft.graph.deviceAndAppManagementRoleAssignment"

const list = (value: Json | undefined): Item[] => (Array.isArray(value) ? (value as Item[]).filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry)) : [])
const text = (value: Json | undefined): string => (typeof value === "string" ? value : "")
const comparable = (key: string, value: Json | undefined): string => {
  if (Array.isArray(value)) return JSON.stringify(UNORDERED.has(key) ? value.map(String).sort() : value)
  return JSON.stringify(value ?? (UNORDERED.has(key) ? [] : null))
}

function body(assignment: Item): Item {
  const result: Item = { "@odata.type": ASSIGNMENT_TYPE }
  for (const key of WRITABLE) {
    const value = assignment[key]
    if (value !== undefined) result[key] = value
  }
  if (result.description === null) result.description = ""
  return result
}

/** The live assignment that is the backed-up one: the same ID, or else the same name. */
function counterpart(assignment: Item, live: Item[], used: Set<Item>): Item | undefined {
  const id = text(assignment.id)
  const name = text(assignment.displayName).toLowerCase()
  const free = live.filter((entry) => !used.has(entry))
  return free.find((entry) => id && text(entry.id) === id) ?? free.find((entry) => name && text(entry.displayName).toLowerCase() === name)
}

const differs = (wanted: Item, live: Item) => WRITABLE.some((key) => wanted[key] !== undefined && comparable(key, wanted[key]) !== comparable(key, live[key]))

function plan(snapshot: Item, current: Item): Array<{ wanted: Item; live?: Item }> {
  const live = list(current.roleAssignments)
  const used = new Set<Item>()
  return list(snapshot.roleAssignments).map((wanted) => {
    const match = counterpart(wanted, live, used)
    if (match) used.add(match)
    return { wanted, live: match }
  })
}

/**
 * The requests that put the backed-up assignments back on a built-in role. A changed assignment is
 * updated in place; a missing one is created on the role, whose ID replaces {id}.
 */
export function builtInRoleUpdate(snapshot: Item, current: Item): Step[] {
  if (!Array.isArray(current.roleAssignments)) throw new Error("The current assignments of this built-in role could not be read, so they cannot be restored.")
  return plan(snapshot, current).flatMap(({ wanted, live }): Step[] => {
    if (!live) {
      return [{
        method: "POST",
        path: "deviceManagement/roleAssignments",
        body: { ...body(wanted), "roleDefinition@odata.bind": "https://graph.microsoft.com/beta/deviceManagement/roleDefinitions('{id}')" },
        kind: "content",
      }]
    }
    if (!differs(wanted, live)) return []
    return [{ method: "PATCH", path: `deviceManagement/roleAssignments/${encodeURIComponent(text(live.id))}`, body: body(wanted), kind: "content" }]
  })
}

const describe = (assignment: Item) => {
  const members = Array.isArray(assignment.members) ? assignment.members.length : 0
  const scopes = Array.isArray(assignment.resourceScopes) ? assignment.resourceScopes.length : 0
  const scope = text(assignment.scopeType) && text(assignment.scopeType) !== "resourceScope" ? text(assignment.scopeType) : `${scopes} scope ${scopes === 1 ? "group" : "groups"}`
  return `${members} member ${members === 1 ? "group" : "groups"}, ${scope}`
}

/** What restoring the role changes, assignment by assignment, for the restore review. */
export function builtInRoleChanges(snapshot: Item, current: Item): ReviewChange[] {
  return plan(snapshot, current).flatMap(({ wanted, live }): ReviewChange[] => {
    const label = `Assignment ${text(wanted.displayName) || "without a name"}`
    if (!live) return [{ label, from: "Not assigned", to: describe(wanted), restored: true, warning: "Gives the members in the backup this role again." }]
    if (!differs(wanted, live)) return []
    return [{ label, from: describe(live), to: describe(wanted), restored: true }]
  })
}
