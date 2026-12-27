import { expect, it } from "vitest"
import { buildFeatureManifest, featureManifestSchema } from "../src/shared/feature-manifest"
import { COVERAGE_ROWS, type CoverageRow } from "../src/shared/intune/coverage-catalog"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { featurePdf } from "../src/shared/pdf/features"
import { FEATURE_PLAN } from "../src/shared/plans"
import { moduleForFolder } from "../src/shared/services/modules"

const date = "2026-12-23"
const manifest = buildFeatureManifest("0.7.0", date)
const row: CoverageRow = { id: "included", area: "Apps", section: "Policy", feature: "Included", folders: [], status: "full", note: "Private note" }

// The PDF kit writes uncompressed Helvetica text operators.
const text = (pdf: Uint8Array) => [...Buffer.from(pdf).toString("latin1").matchAll(/\((.*)\) Tj/g)].map(m => m[1]!.replace(/\\([()\\])/g, "$1")).join(" ")

it("keeps unique slugs across the entire catalog and all plans even when labels change", () => {
  const ids = [...COVERAGE_ROWS, ...manifest.features].map(r => r.id)
  expect(new Set(ids).size).toBe(ids.length)
  for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
  expect(buildFeatureManifest("0.7.0", date, [{ ...row, feature: "Renamed" }]).coverage[0]?.id).toBe(row.id)
  expect(() => buildFeatureManifest("0.7.0", date, [{ ...row, id: "full-restore" }])).toThrow(/Duplicate id/)
})

it("omits every note and every excluded feature from both public files", () => {
  const all = buildFeatureManifest("999.0.0", date)
  const full = COVERAGE_ROWS.filter(r => r.status === "full")
  expect(all.coverage.map(r => r.id)).toEqual(full.map(r => r.id))
  for (const output of [JSON.stringify(all), text(featurePdf(all))]) {
    expect(output).toContain("Security baselines")
    for (const { status, feature, note } of COVERAGE_ROWS) {
      if (status !== "full") expect(output).not.toContain(feature)
      if (note) expect(output).not.toContain(note)
    }
  }
})

it("compares first releases numerically and rejects malformed versions and duplicate slugs", () => {
  const current = { ...row, since: "0.9.0" }
  expect(buildFeatureManifest("0.9.0", date, [current, { ...row, since: "0.10.0" }]).coverage)
    .toMatchObject([{ since: "0.9.0", backup: true, compare: true, restore: true }])
  expect(() => buildFeatureManifest("0.7.0", date, [{ ...row, since: "0.x" }])).toThrow()
  expect(() => buildFeatureManifest("0.7.0", date, [row, { ...row, feature: "Included!" }])).toThrow(/Duplicate id/)
  expect(featureManifestSchema.safeParse({ ...manifest, releasedAt: "2026-02-31" }).success).toBe(false)
})

it("counts the release registry by service, including Conditional Access in Entra ID", () => {
  const modules = INTUNE_TYPES.map(type => moduleForFolder(type.folder)!.module.id)
  expect(manifest.coverage).toHaveLength(39)
  expect(manifest.coverage).toContainEqual(expect.objectContaining({ id: "automatic-enrollment", since: "0.7.0", backup: true, compare: true, restore: true }))
  expect(buildFeatureManifest("0.6.9", date).coverage.some(row => row.id === "automatic-enrollment")).toBe(false)
  expect(manifest.counts).toEqual({
    coverageFeatures: manifest.coverage.length,
    backedUpIntuneObjectTypes: modules.filter(id => id === "intune").length,
    backedUpEntraObjectTypes: modules.filter(id => id === "entra" || id === "conditionalAccess").length,
  })
  expect(INTUNE_TYPES.some(t => t.folder === "Users")).toBe(false)
})

it("names every gated feature and uses its lowest plan", () => {
  expect(manifest.features.find(f => f.id === "framework-assessments")?.name).not.toMatch(/NIS2|DORA|CIS Benchmarks/)
  expect(manifest.features).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "regulatory-assessments", plan: "pro" }),
    expect.objectContaining({ id: "documentation-comparison", plan: "pro" }),
    expect.objectContaining({ id: "scheduled-documentation", plan: "pro" }),
    expect.objectContaining({ id: "period-evidence", plan: "msp" }),
  ]))
  expect(manifest.features.filter(f => f.plan === "community").map(f => f.id)).toEqual([
    "manual-backup", "weekly-schedule", "backup-history", "single-restore", "compare-backups", "baseline-deployment",
    "tenant-documentation", "framework-assessments", "imported-policies", "app-backup", "backup-export", "report-export", "local-encryption",
  ])
  expect(manifest.features.filter(f => f.plan !== "community")).toEqual(Object.entries(FEATURE_PLAN).map(([key, plan]) => ({
    id: key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`), name: expect.stringMatching(/\S/), plan,
  })))
})

it("reproduces both files and repeats headings on each page", () => {
  const again = buildFeatureManifest("0.7.0", date)
  expect(JSON.stringify(again)).toBe(JSON.stringify(manifest))
  const pdf = featurePdf(again)
  expect(Buffer.from(pdf).equals(featurePdf(manifest))).toBe(true)
  const content = text(pdf)
  expect(content).toMatch(/Community .* Pro .* Enterprise /)
  expect(content).not.toMatch(/Manage \/ |Overview \/ /)
  const pages = content.split("TenuVault features").slice(1)
  expect(pages.length).toBeGreaterThan(2)
  pages.forEach((page, index) => {
    expect(page).toContain(`v0.7.0   /   ${date}`)
    expect(page).toContain(`Page ${index + 1}`)
    if (page.includes("Intune coverage")) expect(page).toMatch(/(Endpoint security|Devices|Apps|Tenant administration) Backup Compare Restore/)
  })
})
