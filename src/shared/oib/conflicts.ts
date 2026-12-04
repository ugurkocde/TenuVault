import type { Item } from "../intune/registry"
import type { OibPolicy, OibPolicyConflict, OibReplacement } from "./types"

const idKey = (id: string) => id.toUpperCase()

/** Unique conflict pairs. A relationship is included if either manifest entry lists the other. */
export function conflictPairs(policies: OibPolicy[]): OibPolicyConflict[] {
  const names = new Map(policies.flatMap(policy => policy.oibId ? [[idKey(policy.oibId), { oibId: policy.oibId, name: policy.name }] as const] : []))
  const pairs = new Map<string, OibPolicyConflict>()
  for (const policy of policies) {
    if (!policy.oibId) continue
    const policyId = policy.oibId
    const first: OibReplacement = { oibId: policyId, name: policy.name }
    for (const conflict of policy.conflicts) {
      if (idKey(conflict.oibId) === idKey(policy.oibId)) continue
      const second = names.get(idKey(conflict.oibId)) ?? conflict
      const [left, right] = idKey(first.oibId) < idKey(second.oibId) ? [first, second] : [second, first]
      const key = `${idKey(left.oibId)}|${idKey(right.oibId)}`
      if (!pairs.has(key)) pairs.set(key, { first, second })
    }
  }
  return [...pairs.values()]
}

/** Conflict references that are missing a reciprocal declaration (or refer to an unknown OIBID). */
export function nonReciprocalConflicts(policies: OibPolicy[]): Array<{ oibId: string; conflictOibId: string }> {
  const byId = new Map(policies.flatMap(policy => policy.oibId ? [[idKey(policy.oibId), policy] as const] : []))
  return policies.flatMap(policy => !policy.oibId ? [] : policy.conflicts.flatMap(conflict => {
    const policyId = policy.oibId!
    const other = byId.get(idKey(conflict.oibId))
    return other?.conflicts.some(entry => idKey(entry.oibId) === idKey(policyId))
      ? []
      : [{ oibId: policyId, conflictOibId: conflict.oibId }]
  }))
}

/** Pairs for which both OIBIDs are known to be deployed. */
export function deployedConflictPairs(policies: OibPolicy[], deployedOibIds: Set<string>): OibPolicyConflict[] {
  const deployed = new Set([...deployedOibIds].map(idKey))
  return conflictPairs(policies).filter(pair => deployed.has(idKey(pair.first.oibId)) && deployed.has(idKey(pair.second.oibId)))
}

/** Pairs a deployment selection would introduce alongside another selected or deployed policy. */
export function selectionConflictPairs(policies: OibPolicy[], selectedOibIds: Set<string>, deployedOibIds: Set<string>): OibPolicyConflict[] {
  const selected = new Set([...selectedOibIds].map(idKey))
  const deployed = new Set([...deployedOibIds].map(idKey))
  return conflictPairs(policies).filter(pair => {
    const first = idKey(pair.first.oibId), second = idKey(pair.second.oibId)
    return (selected.has(first) || selected.has(second))
      && (selected.has(first) || deployed.has(first))
      && (selected.has(second) || deployed.has(second))
  })
}

function target(assignment: Item): Item {
  const value = assignment.target
  return value && typeof value === "object" && !Array.isArray(value) ? value as Item : {}
}

function targetKind(assignment: Item): string {
  const type = target(assignment)["@odata.type"]
  return typeof type === "string" ? type.replace("#microsoft.graph.", "") : ""
}

/** Conflicting OIB policy pairs and the include targets assigned to both policies. */
export function overlappingConflictAssignments(
  pairs: OibPolicyConflict[],
  assignmentsByOibId: Map<string, Item[]>,
): Array<{ conflict: OibPolicyConflict; targets: string[] }> {
  const assignments = new Map([...assignmentsByOibId].map(([id, list]) => [idKey(id), list]))
  return pairs.flatMap(conflict => {
    const first = assignments.get(idKey(conflict.first.oibId))
    const second = assignments.get(idKey(conflict.second.oibId))
    if (!first || !second) return []
    const targets = (list: Item[]) => new Set(list.flatMap(assignment => {
      const kind = targetKind(assignment)
      if (kind === "allUsersAssignmentTarget" || kind === "allLicensedUsersAssignmentTarget") return ["all-users"]
      if (kind === "allDevicesAssignmentTarget") return ["all-devices"]
      if (kind !== "groupAssignmentTarget") return []
      const groupId = target(assignment).groupId
      return typeof groupId === "string" && groupId ? [`group:${groupId.toLowerCase()}`] : []
    }))
    const firstTargets = targets(first)
    const overlap = [...targets(second)].filter(value => firstTargets.has(value))
    return overlap.length ? [{ conflict, targets: overlap }] : []
  })
}
