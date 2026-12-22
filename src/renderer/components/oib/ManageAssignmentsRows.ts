import { oibScope, type OibScope } from "../../../shared/oib/assignments"
import { rowKey, type MatchRow } from "./match-ui"

export type ScopeFilter = "all" | OibScope | "unmarked"

export const rowScope = (row: Pick<MatchRow, "policy">): OibScope | undefined => oibScope(row.policy)

export const policyDisplayName = (row: MatchRow) => row.match.tenant?.name ?? row.policy.name

export function shownAssignmentRows(rows: MatchRow[], scopeFilter: ScopeFilter, search = ""): MatchRow[] {
  const query = search.trim().toLowerCase()
  return rows.filter(row => (scopeFilter === "all" || (rowScope(row) ?? "unmarked") === scopeFilter)
    && policyDisplayName(row).toLowerCase().includes(query))
}

export function scopeFilterCounts(rows: MatchRow[]): Record<ScopeFilter, number> {
  const counts = { all: rows.length, device: 0, user: 0, unmarked: 0 }
  for (const row of rows) counts[rowScope(row) ?? "unmarked"]++
  return counts
}

export function availableScopeFilters(rows: MatchRow[]): ScopeFilter[] {
  const filters: ScopeFilter[] = ["all", "device", "user"]
  if (rows.some(row => rowScope(row) === undefined)) filters.push("unmarked")
  return filters
}

export const addShownRows = (selected: Set<string>, shown: MatchRow[]) => new Set([...selected, ...shown.map(rowKey)])

export function hiddenSelectedCount(selected: Set<string>, rows: MatchRow[], shown: MatchRow[]): number {
  const shownKeys = new Set(shown.map(rowKey))
  return rows.filter(row => {
    const key = rowKey(row)
    return selected.has(key) && !shownKeys.has(key)
  }).length
}
