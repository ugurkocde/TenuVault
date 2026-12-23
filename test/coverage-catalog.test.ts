import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { COVERAGE_ROWS } from "../src/shared/intune/coverage-catalog"
import { INTUNE_TYPES, restoreCapability, typeForFolder } from "../src/shared/intune/registry"
import { moduleForFolder } from "../src/shared/services/modules"

const intuneFolders = INTUNE_TYPES.filter((type) => moduleForFolder(type.folder)?.module.id === "intune").map((type) => type.folder)

describe("Intune admin center coverage table", () => {
  it("names only registry types, and every Intune type at least once", () => {
    expect(intuneFolders).toHaveLength(65)
    expect(INTUNE_TYPES).toHaveLength(78)
    const named = new Set(COVERAGE_ROWS.flatMap((row) => row.folders))
    for (const folder of named) expect(typeForFolder(folder), folder).toBeDefined()
    const enrollment = ["MdmEnrollmentPolicies", "MamEnrollmentPolicies"]
    expect(COVERAGE_ROWS.find(row => row.id === "automatic-enrollment")?.folders).toEqual(enrollment)
    for (const folder of enrollment) expect(moduleForFolder(folder)?.module.id).toBe("entra")
    expect(named).toEqual(new Set([...intuneFolders, ...enrollment]))
  })

  it("says not backed up only for features without a type, and a reason for everything not fully covered", () => {
    for (const row of COVERAGE_ROWS) {
      expect(row.folders.length === 0, row.feature).toBe(row.status === "none")
      if (row.status !== "full") expect(row.note.trim(), row.feature).not.toBe("")
      expect(`${row.feature} ${row.note}`, row.feature).not.toContain("\u2014")
    }
  })

  it("agrees with the restore capability of the types it names", () => {
    for (const row of COVERAGE_ROWS) {
      const capabilities = row.folders.map((folder) => restoreCapability(typeForFolder(folder)!))
      if (row.status === "full") expect(capabilities.every((capability) => capability === "create" || capability === "singleton"), row.feature).toBe(true)
      if (row.feature === "Apple automated device enrollment tokens") {
        expect(row.status).toBe("reference")
        expect(row.folders).toEqual(["AppleAutomatedEnrollment"])
        expect(capabilities).toEqual(["singleton"])
      } else if (row.status === "reference") expect(capabilities.every((capability) => capability === "metadata" || capability === "none"), row.feature).toBe(true)
    }
  })

  it("is rendered by the docs page, one table per area", () => {
    const page = readFileSync(new URL("../docs-site/src/content/docs/backups/admin-center-coverage.mdx", import.meta.url), "utf8")
    for (const area of new Set(COVERAGE_ROWS.map((row) => row.area))) expect(page).toContain(`<CoverageTable area="${area}" />`)
  })
})
