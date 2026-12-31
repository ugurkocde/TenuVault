import { comparable, rootMatches, type Finding, type Observation } from "./policies"

export const CIS_SELECT_REPLACEMENTS = "Select the differing policies to update. Other policies will keep their values."
export const CIS_ASSIGNMENT_NOTICE = "CIS compares Settings Catalog values, including those in unassigned policies. Device coverage and enforcement are not measured."
export const CIS_ASSIGNMENT_NOTES = {
  excludedGroup: "One policy excludes the groups targeted by the other. Check for an intentional exception before replacing values.",
  sharedTarget: "Different values target the same audience. Check the assignments in Intune before making changes.",
  unassigned: "The conflicting values include unassigned policies. Check which values should be assigned.",
  unknown: "The assignment evidence cannot establish whether the different values reach the same devices. Check groups, exclusions and filters.",
}
export type CisAssignmentState = keyof typeof CIS_ASSIGNMENT_NOTES

export interface CisAssignmentReview {
  settingId: string
  policyName: string
  state: CisAssignmentState
  policies: Array<Pick<Observation, "policyName" | "policyId" | "targeting"> & { matches: boolean }>
}

type Scope = { included: Set<string>; excluded: Set<string> }
function scopeOf({ targeting }: Observation): Scope | null {
  if (!targeting || targeting.state === "unavailable") return null
  const included = new Set<string>()
  const excluded = new Set<string>()
  for (const target of targeting.targets) {
    if (target.filterId || (target.filterMode && target.filterMode !== "none")) return null
    if (target.kind === "allDevices" || target.kind === "allUsers") included.add(target.kind)
    else if (target.kind === "group" && target.groupId) included.add(target.groupId.toLowerCase())
    else if (target.kind === "exclusion" && target.groupId) excluded.add(target.groupId.toLowerCase())
    else return null
  }
  if (targeting.state === "unassigned") return targeting.targets.length ? null : { included, excluded }
  if (!included.size || [...included].some(id => excluded.has(id))) return null
  return { included, excluded }
}

/**
 * Describe only what the saved targets show. Distinct groups can share members, and even an
 * explicit exclusion cannot prove the effective scope of an Intune policy on a device.
 * Keep configuration and recommendation scoring independent of these observations.
 */
export function cisAssignmentReview(finding: Finding): CisAssignmentReview | null {
  if (finding.status !== "Different" || finding.observed.length < 2) return null
  const rows = finding.observed.map(o => {
    const matches = rootMatches(finding.recommended, o.value)
    return { ...o, value: matches ? "" : JSON.stringify(comparable(o.value)), scope: scopeOf(o), matches }
  })
  if (new Set(rows.map(row => row.value)).size < 2) return null
  const review = (state: CisAssignmentState): CisAssignmentReview => ({
    settingId: finding.settingId, policyName: finding.policyName, state,
    policies: rows.map(({ policyId, policyName, targeting, matches }) => ({ policyId, policyName, targeting, matches })),
  })
  if (rows.some(row => !row.scope)) return review("unknown")
  const assigned = rows.filter(row => row.scope!.included.size)
  if (new Set(assigned.map(row => row.value)).size < 2) return review("unassigned")
  // Check direct overlap in one pass so a setting shared by many group policies is cheap.
  // Distinct group IDs can overlap, so their mere difference never resolves a conflict.
  const valuesByTarget = new Map<string, string>()
  for (const row of assigned) {
    if (row.scope!.excluded.size) continue
    for (const id of row.scope!.included) {
      if (valuesByTarget.has(id) && valuesByTarget.get(id) !== row.value) return review("sharedTarget")
      valuesByTarget.set(id, row.value)
    }
  }
  // An explicit exclusion must account for every conflicting pair. Stop at the first gap.
  const excludedBy = (a: Scope, b: Scope) => a.included.size <= b.excluded.size && [...a.included].every(id => b.excluded.has(id))
  for (let i = 0; i < assigned.length; i++) {
    const left = assigned[i]!
    for (let j = i + 1; j < assigned.length; j++) {
      const right = assigned[j]!
      if (left.value === right.value) continue
      if (!excludedBy(left.scope!, right.scope!) && !excludedBy(right.scope!, left.scope!)) return review("unknown")
    }
  }
  return review("excludedGroup")
}

/** Multiple observations require explicit policy selection. A matching policy is never a candidate. */
export function replacementCandidates(finding: Finding): Observation[] {
  return finding.status === "Different" && finding.observed.length > 1
    ? finding.observed.filter(item => !rootMatches(finding.recommended, item.value))
    : []
}
