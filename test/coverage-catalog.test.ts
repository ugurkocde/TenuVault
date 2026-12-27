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

it("keeps the published backup and restore counts in sync with the registry", () => {
  const fullEntra = new Set(["NamedLocations", "AuthenticationStrengths"])
  const partialEntra = new Set(["ConditionalAccessPolicies", "Groups", "MdmEnrollmentPolicies", "MamEnrollmentPolicies"])
  const partialIntune = new Set<string>()
  const intune = { total: 0, full: 0, partial: 0, record: 0 }
  const entra = { ...intune }
  const total = { ...intune }

  for (const type of INTUNE_TYPES) {
    const service = moduleForFolder(type.folder)!.module.id === "intune" ? intune : entra
    const capability = restoreCapability(type)
    let level: "record" | "partial" | "full"
    if (capability === "metadata" || capability === "none") {
      level = "record"
    } else if (service === entra) {
      expect(fullEntra.has(type.folder) || partialEntra.has(type.folder), type.folder).toBe(true)
      level = partialEntra.has(type.folder) ? "partial" : "full"
    } else if (COVERAGE_ROWS.some(row => row.folders.includes(type.folder) && row.status !== "full")) {
      partialIntune.add(type.folder)
      level = "partial"
    } else {
      level = "full"
    }
    service[level]++
    service.total++
    total[level]++
    total.total++
  }

  expect(partialIntune).toEqual(new Set([
    "AppleAutomatedEnrollment", "Apps", "AutopilotDevices", "BuiltInRoleAssignments", "CloudPcAlertRules",
    "ConfigurationPolicies", "DerivedCredentials", "DeviceConfigurations", "FeatureUpdateProfiles",
    "RemoteHelpSettings", "WindowsInformationProtectionMdm",
  ]))
  expect(intune).toEqual({ total: 65, full: 41, partial: 11, record: 13 })
  expect(entra).toEqual({ total: 13, full: 2, partial: 4, record: 7 })
  expect(total).toEqual({ total: 78, full: 43, partial: 15, record: 20 })

  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
  const backups = "docs-site/src/content/docs/backups"
  const coverage = read(`${backups}/coverage.md`)
  const split = (counts: typeof total) => `${counts.full} are fully restorable, ${counts.partial} are partly covered and ${counts.record} are record only`
  const table = (counts: typeof total) => `| ${counts.total} | ${counts.full} | ${counts.partial} | ${counts.record} |`
  const intuneSummary = `${intune.total} Intune types in TenuVault 0.7, ${split(intune)}`
  expect(read("README.md")).toContain(intuneSummary)
  expect(read(`${backups}/intune.md`)).toContain(intuneSummary)
  expect(read(`${backups}/entra.md`)).toContain(`${entra.total} Entra ID types in TenuVault 0.7, ${split(entra)}`)
  expect(coverage).toContain(intuneSummary)
  expect(coverage).toContain(`${total.total} types. Of these, ${split(total)}`)
  expect(coverage).toContain(`[Intune](/backups/intune/) ${table(intune)}`)
  expect(coverage).toContain(`[Entra ID](/backups/entra/) ${table(entra)}`)
  expect(coverage).toContain(`| Total ${table(total)}`)
})
