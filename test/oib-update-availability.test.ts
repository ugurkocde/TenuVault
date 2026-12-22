import { expect, it } from "vitest"
import { availableBaselineUpdate, availablePolicyUpdate } from "../src/renderer/components/oib/update-availability"
import type { OibComparison, OibPublishedRelease, OibVersions } from "../src/shared/oib/types"

const previous = { platform: "windows", tag: "windows-v3.0", commit: "a".repeat(40), releaseDate: "2026-01-01" } as OibPublishedRelease
const latest = { platform: "windows", tag: "windows-v4.0", commit: "b".repeat(40), releaseDate: "2026-02-01" } as OibPublishedRelease
const versions = { releases: [latest, previous] } as OibVersions
const deployed = { id: "policy", name: "Test policy", folder: "ConfigurationPolicies" }
const comparison = (commit: string, match: OibComparison["matches"][number]) => ({ commit, matches: [match] }) as OibComparison

it("offers the latest release for deployed policies and excludes missing policies or accepted versions", () => {
  const match = { source: "policy", status: "current" as const, tenant: deployed, legacy: [] }
  expect(availablePolicyUpdate(versions, "windows", comparison(previous.commit, match))).toBe(latest)
  expect(availablePolicyUpdate(versions, "windows", comparison(latest.commit, { ...match, status: "outdated" }))).toBe(latest)
  expect(availablePolicyUpdate(versions, "windows", comparison(latest.commit, match))).toBeNull()
  expect(availablePolicyUpdate(versions, "windows", comparison(previous.commit, { ...match, status: "missing", tenant: undefined }))).toBeNull()
  expect(availablePolicyUpdate(versions, "windows", comparison(latest.commit, {
    ...match, status: "outdated", accepted: { id: "accepted", reason: "", owner: "", acceptedAt: "2026-01-15" },
  }))).toBeNull()
})

it("offers a newer release against the base commit of a custom baseline", () => {
  const base = { platform: "windows" as const, commit: previous.commit, reference: "OpenIntuneBaseline Windows v3.0" }
  expect(availableBaselineUpdate(versions, base)).toBe(latest)
  expect(availableBaselineUpdate(versions, { ...base, commit: latest.commit })).toBeNull()
  expect(availableBaselineUpdate(versions, { ...base, commit: "c".repeat(40), reference: "OpenIntuneBaseline Windows v5.0" })).toBeNull()
  expect(availableBaselineUpdate(versions, { ...base, platform: null })).toBeNull()
})
