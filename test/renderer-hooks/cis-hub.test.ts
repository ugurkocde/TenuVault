import { expect, it } from "vitest"
import { hubRows } from "../../src/renderer/features/cis-hub/CisHome"
import type { CisTrendPoint } from "../../src/shared/frameworks/cis-trend"

it("keeps the newest measured run per version and Level without treating a listed Level as measured", () => {
  const point: CisTrendPoint = {
    benchmark: "sample", version: "2.0.0", runId: "a", assessedAt: "2026-01-01",
    levels: [{ level: 1, passRate: 0, adjustedPassRate: null, assessedSettings: 1, present: 0, excepted: 0, changeFromPrevious: null, adjustedChangeFromPrevious: null }],
  }
  const rows = hubRows([{ id: "sample", name: "Sample", version: point.version, levels: [1, 2] }], [
    point, { ...point, runId: "b" },
    { ...point, runId: "c", levels: point.levels.map(item => ({ ...item, measured: false })) },
    { ...point, version: "3.0.0", runId: "d" },
  ])
  expect(rows.map(row => row.last?.runId)).toEqual(["b", undefined])
  expect(rows[0]?.result?.passRate).toBe(0)
})

it("keeps an unassigned match open without changing its configuration result", async () => {
  const { openFinding } = await import("../../src/renderer/features/cis-hub/CisFindingRow")
  const finding = { status: "Present", observed: [{ targeting: { state: "unassigned", targets: [] } }] }
  expect(openFinding(finding as never)).toBe(true)
  expect(openFinding({ ...finding, observed: [{ targeting: { targets: [{ kind: "exclusion", groupId: "x" }] } }] } as never)).toBe(true)
  expect(openFinding({ ...finding, observed: [{ targeting: { targets: [{ kind: "group", groupId: "x" }] } }] } as never)).toBe(false)
  expect(finding.status).toBe("Present")
})
