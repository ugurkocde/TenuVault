import { describe, expect, it } from "vitest"
import { addShownRows, availableScopeFilters, hiddenSelectedCount, rowScope, scopeFilterCounts, shownAssignmentRows } from "../src/renderer/components/oib/ManageAssignmentsRows"
import { rowKey, type MatchRow } from "../src/renderer/components/oib/match-ui"

function row(name: string, scope?: string, tenantName?: string): MatchRow {
  const source = `${name}.json`
  const folder = "configurationPolicies"
  return {
    platform: "windows",
    policy: { source, name, scope, folder, policyType: "SettingsCatalog", previousVersions: [], replacements: [], conflicts: [],
      skuRequirements: "", licenseRequirements: "", status: "active" },
    match: { source, status: "current", legacy: [], tenant: tenantName ? { id: source, name: tenantName, folder } : undefined },
  }
}

describe("Manage Assignments rows", () => {
  const device = row("Windows - D - Firewall")
  const user = row("Windows - U - Firewall")
  const renamed = row("Windows - U - Browser", "User", "Browser restrictions")
  const unmarked = row("Firewall settings")
  const rows = [device, user, renamed, unmarked]

  it("searches the displayed policy name by case-insensitive substring", () => {
    expect(shownAssignmentRows(rows, "all", "  - U - ")).toEqual([user])
    expect(shownAssignmentRows(rows, "all", "- u -")).toEqual([user])
    expect(shownAssignmentRows(rows, "all", "  RESTRICTIONS  ")).toEqual([renamed])
    expect(shownAssignmentRows(rows, "all", "   ")).toEqual(rows)
  })

  it("derives scope from name markers and manifest scope", () => {
    expect(rowScope(device)).toBe("device")
    expect(rowScope(user)).toBe("user")
    expect(rowScope(row("Windows - U - Update", "Device"))).toBe("device")
    expect(rowScope(row("Browser", "User"))).toBe("user")
    expect(rowScope(unmarked)).toBeUndefined()
  })

  it("includes the unmarked chip only when there are unmarked rows", () => {
    expect(availableScopeFilters([])).toEqual(["all", "device", "user"])
    expect(availableScopeFilters([device, user])).toEqual(["all", "device", "user"])
    expect(availableScopeFilters(rows)).toEqual(["all", "device", "user", "unmarked"])
    expect(scopeFilterCounts(rows)).toEqual({ all: 4, device: 1, user: 2, unmarked: 1 })
  })

  it("combines scope and search", () => {
    expect(shownAssignmentRows(rows, "user", "firewall")).toEqual([user])
    expect(shownAssignmentRows(rows, "unmarked", "firewall")).toEqual([unmarked])
    expect(shownAssignmentRows(rows, "device", "browser")).toEqual([])
  })

  it("adds shown rows and counts selected policies hidden by filters", () => {
    const selected = new Set([rowKey(device), "stale key"])
    const shown = shownAssignmentRows(rows, "user", "firewall")
    const added = addShownRows(selected, shown)
    expect(selected.has(rowKey(user))).toBe(false)
    expect(added).toEqual(new Set([rowKey(device), rowKey(user), "stale key"]))
    expect(hiddenSelectedCount(added, rows, shown)).toBe(1)
    expect(hiddenSelectedCount(added, rows, rows)).toBe(0)
  })
})
