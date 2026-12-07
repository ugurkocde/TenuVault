import { describe, expect, it } from "vitest"
import { categoryBaselineSearch, selectCategoryBaselines } from "../src/shared/intune/category-baselines"
import type { BackupReadMetadata } from "../src/shared/intune/backup-read-coverage"

const compliance = "CompliancePolicies"
const configuration = "DeviceConfigurations"
const snapshot = (...folders: string[]): BackupReadMetadata => ({ Status: "Success", Scope: { Included: folders } })

describe("category baselines", () => {
  it("uses daily compliance and the older weekly backup for other categories", () => {
    const daily = { id: "daily", metadata: snapshot(compliance) }
    const weekly = { id: "weekly", metadata: snapshot(compliance, configuration) }
    expect(selectCategoryBaselines(weekly.metadata, [daily, weekly])).toEqual(new Map([[compliance, "daily"], [configuration, "weekly"]]))
    expect(selectCategoryBaselines(daily.metadata, [weekly])).toEqual(new Map([[compliance, "weekly"]]))
  })

  it("uses legacy coverage and skips failed or excluded categories", () => {
    const search = categoryBaselineSearch(snapshot(compliance, configuration, "Apps"))
    search.add({ id: "failed", metadata: { ...snapshot(compliance, "Apps"), FailedTypes: [compliance], Scope: { Included: [compliance, "Apps"], Excluded: ["Apps"] } } })
    search.add({ id: "legacy", metadata: { Status: "Success", Scope: { Excluded: ["Apps"] } } })
    expect(search.baselines).toEqual(new Map([[compliance, "legacy"], [configuration, "legacy"]]))
    expect(search.unknownTypes).toEqual(["Apps"])
  })

  it("requires a complete inventory index and accepts an empty completed capture", () => {
    const inventory = (complete: boolean) => ({
      ...snapshot(configuration),
      LargeItems: { [configuration]: { version: 1, count: 0, shards: 0, complete } },
    })
    expect(selectCategoryBaselines(inventory(true), [
      { id: "partial", metadata: inventory(false) }, { id: "complete", metadata: inventory(true) },
    ])).toEqual(new Map([[configuration, "complete"]]))
    expect(selectCategoryBaselines(inventory(false), [{ id: "complete", metadata: inventory(true) }])).toEqual(new Map())
  })
})
