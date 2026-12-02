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
 * is updated by ID. Updating an assignment restores its backed-up members, scope groups and scope
 * tags, which can remove members added to it since. Assignments added since the backup are kept,
 * including assignments with the same name as a backed-up assignment but a different ID.
 */

export const BUILT_IN_ROLE_PROPERTIES = ["displayName"]

export const BUILT_IN_ROLE_CREATE = "Built-in Intune roles always exist and cannot be created. Restore puts their backed-up assignments back in place."

export const BUILT_IN_ROLE_PREVIEW =
  "Restore recreates missing assignments and puts the backed-up members, scope groups and scope tags back on existing assignments. This can remove members added to those assignments since the backup. Assignments added since the backup are kept, including ones created with the same name as a backed-up assignment."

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

const differs = (wanted: Item, live: Item) => WRITABLE.some((key) => wanted[key] !== undefined && comparable(key, wanted[key]) !== comparable(key, live[key]))

/** Name matches can only confirm a previous restore or flag a conflict. */
function nameCounterpart(wanted: Item, available: Set<Item>): Item | undefined {
  const name = text(wanted.displayName).toLowerCase()
  if (!name) return undefined
  const named = [...available].filter((entry) => text(entry.displayName).toLowerCase() === name)
  return named.find((entry) => !differs(wanted, entry)) ?? named[0]
}

function plan(snapshot: Item, current: Item) {
  const live = list(current.roleAssignments)
  const wanted = list(snapshot.roleAssignments)
  const ids = new Set(wanted.map((entry) => text(entry.id)).filter(Boolean))
  const available = new Set(live.filter((entry) => !ids.has(text(entry.id))))
  return wanted.map((assignment) => {
    const id = text(assignment.id)
    const exact = id ? live.find((entry) => text(entry.id) === id) : undefined
    if (exact) return { wanted: assignment, live: exact, sameId: true }

    const named = nameCounterpart(assignment, available)
    if (named) available.delete(named)
    return { wanted: assignment, live: named, sameId: false }
  })
}

/**
 * The requests that put the backed-up assignments back on a built-in role. A changed assignment is
 * updated in place; a missing one is created on the role, whose ID replaces {id}.
 */
export function builtInRoleUpdate(snapshot: Item, current: Item): Step[] {
  if (!Array.isArray(current.roleAssignments)) throw new Error("The current assignments of this built-in role could not be read, so they cannot be restored.")
  return plan(snapshot, current).flatMap(({ wanted, live, sameId }): Step[] => {
    if (!live) {
      return [{
        method: "POST",
        path: "deviceManagement/roleAssignments",
        body: { ...body(wanted), "roleDefinition@odata.bind": "https://graph.microsoft.com/beta/deviceManagement/roleDefinitions('{id}')" },
        kind: "content",
      }]
    }
    if (!sameId || !differs(wanted, live)) return []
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
  return plan(snapshot, current).flatMap(({ wanted, live, sameId }): ReviewChange[] => {
    const label = `Assignment ${text(wanted.displayName) || "without a name"}`
    if (!live) return [{ label, from: "Not assigned", to: describe(wanted), restored: true, warning: "Gives the members in the backup this role again." }]
    if (!differs(wanted, live)) return []
    return [{
      label, from: describe(live), to: describe(wanted), restored: sameId,
      ...(!sameId && { warning: "An assignment with this name was created since the backup. TenuVault leaves it as it is; review it in Intune." }),
    }]
  })
}
