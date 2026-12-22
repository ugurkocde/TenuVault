import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import { catalogNames, loadSettingsCatalog, resetSettingsCatalog, setSettingsCatalogSource } from "../src/main/settings-catalog/catalog"
import { labelsOnly, resolveSettingNames } from "../src/main/settings-catalog/names"
import { tempDir, writeCatalog, type CatalogContent } from "./settings-catalog-fixture"

const report = vi.hoisted(() => vi.fn())
vi.mock("../src/portal/lib/drift/setting-names", async (original) => ({ ...await original<object>(), readSettingNamesReport: report }))

const CLOUD = "device_vendor_msft_policy_config_defender_allowcloudprotection"
const LEVEL = "device_vendor_msft_policy_config_defender_cloudblocklevel"
const CONTENT: CatalogContent = {
  categories: { root: { n: "Microsoft Defender Antivirus" }, cloud: { n: "Cloud", p: "root" }, loop: { n: "Loop", p: "loop" } },
  settings: {
    [CLOUD]: { n: "Allow Cloud Protection", d: "Turns on cloud-delivered protection.", c: "cloud", o: { [`${CLOUD}_0`]: "Not allowed", [`${CLOUD}_1`]: "Allowed" } },
    // Options keep Intune's order, not sorted.
    [LEVEL]: { n: "Cloud Block Level", c: "loop", o: { [`${LEVEL}_2`]: "High", [`${LEVEL}_0`]: "Default" } },
    group: { n: "Top Level Setting Group Collection", c: "missing" },
    unnamed: { o: { unnamed_1: "On", unnamed_0: "" } },
  },
}
const URL_ROOT = "https://catalog.example.test/branch/"

const dirs: string[] = []
const dir = () => { const path = tempDir(); dirs.push(path); return path }
let warn: MockInstance<typeof console.warn>

beforeEach(() => {
  resetSettingsCatalog()
  report.mockReset()
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
})
afterEach(() => {
  resetSettingsCatalog()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe("Settings Catalog loader", () => {
  it("reads names, descriptions, category paths and options in Intune's order", async () => {
    const source = dir()
    writeCatalog(source, CONTENT)
    setSettingsCatalogSource(source)
    const result = await catalogNames([CLOUD, LEVEL, "group", "unnamed", "newer", CLOUD])
    expect(result).toEqual({
      names: {
        settings: { [CLOUD]: "Allow Cloud Protection", [LEVEL]: "Cloud Block Level" },
        options: { [`${CLOUD}_0`]: "Not allowed", [`${CLOUD}_1`]: "Allowed", [`${LEVEL}_2`]: "High", [`${LEVEL}_0`]: "Default", unnamed_1: "On" },
        descriptions: { [CLOUD]: "Turns on cloud-delivered protection." },
        // A category that names itself as its parent ends the path instead of looping.
        categories: { [CLOUD]: "Microsoft Defender Antivirus › Cloud", [LEVEL]: "Loop" },
        choices: { [CLOUD]: [`${CLOUD}_0`, `${CLOUD}_1`], [LEVEL]: [`${LEVEL}_2`, `${LEVEL}_0`], unnamed: ["unnamed_1"] },
      },
      missing: ["newer"],
      generatedAt: "2026-09-01T00:00:00.000Z",
    })
  })

  it("uses the same in-memory load after files change", async () => {
    const source = dir()
    const { dir: folder } = writeCatalog(source, CONTENT)
    setSettingsCatalogSource(source)
    const loading = loadSettingsCatalog()
    expect(loadSettingsCatalog()).toBe(loading)
    expect(await loading).not.toBeNull()
    rmSync(folder, { recursive: true })
    expect((await catalogNames([CLOUD]))?.names.settings[CLOUD]).toBe("Allow Cloud Protection")
  })

  it("rejects a remote source without fetching it", async () => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    setSettingsCatalogSource(URL_ROOT)
    expect(await catalogNames([CLOUD])).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it("falls back quietly when the bundled catalog is missing", async () => {
    setSettingsCatalogSource(dir())
    expect(await loadSettingsCatalog()).toBeNull()
    expect(warn).not.toHaveBeenCalled()
  })

  it.each([
    ["checksum", (meta: Record<string, unknown>) => ({ ...meta, sha256: "0".repeat(64) }), "checksum does not match"],
    ["size", (meta: Record<string, unknown>) => ({ ...meta, size: (meta.size as number) + 1 }), "size does not match"],
  ])("rejects a catalog whose %s does not match its description", async (_what, change, error) => {
    const source = dir()
    const { dir: folder, meta } = writeCatalog(source, CONTENT)
    writeFileSync(join(folder, "meta.json"), JSON.stringify(change(meta)))
    setSettingsCatalogSource(source)
    expect(await loadSettingsCatalog()).toBeNull()
    expect(String(warn.mock.calls[0]?.[0])).toContain(error)
  })

  it("rejects a description of another format or a catalog above the size limit", async () => {
    const source = dir()
    const { dir: folder, meta } = writeCatalog(source, CONTENT)
    for (const changed of [{ ...meta, format: 2 }, { ...meta, size: 64_000_000 }]) {
      resetSettingsCatalog()
      writeFileSync(join(folder, "meta.json"), JSON.stringify(changed))
      setSettingsCatalogSource(source)
      expect(await loadSettingsCatalog()).toBeNull()
    }
    expect(warn).toHaveBeenCalledTimes(2)
  })

})

describe("resolveSettingNames", () => {
  const graph = { get: vi.fn() } as unknown as GraphCall

  beforeEach(() => {
    const source = dir()
    writeCatalog(source, CONTENT)
    setSettingsCatalogSource(source)
  })

  it("needs no Graph call when the catalog names every setting", async () => {
    const factory = vi.fn(async () => graph)
    const { names, failed } = await resolveSettingNames([CLOUD, LEVEL], factory)
    expect(failed).toBe(false)
    expect(names).toMatchObject({ settings: { [CLOUD]: "Allow Cloud Protection" }, descriptions: { [CLOUD]: "Turns on cloud-delivered protection." } })
    expect(factory).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
  })

  it("asks Graph only for settings the catalog does not hold, and keeps the catalog's names", async () => {
    report.mockResolvedValue({ names: { settings: { newer: "Newer setting", [CLOUD]: "Graph name" }, options: { newer_1: "On" } }, failed: false, verifiedIds: [] })
    const factory = vi.fn(async () => graph)
    const { names, failed } = await resolveSettingNames([CLOUD, "newer"], factory)
    expect(report).toHaveBeenCalledWith(["newer"], graph, undefined)
    expect(failed).toBe(false)
    expect(names.settings).toEqual({ [CLOUD]: "Allow Cloud Protection", newer: "Newer setting" })
    expect(names.options).toMatchObject({ newer_1: "On", [`${CLOUD}_1`]: "Allowed" })
    expect(names.categories).toEqual({ [CLOUD]: "Microsoft Defender Antivirus › Cloud" })
  })

  it("reports a failed Graph lookup, and rethrows when it was cancelled", async () => {
    report.mockRejectedValue(new Error("Graph is down"))
    expect(await resolveSettingNames([CLOUD, "newer"], async () => graph)).toMatchObject({ failed: true, names: { settings: { [CLOUD]: "Allow Cloud Protection" } } })
    report.mockResolvedValue({ names: { settings: {}, options: {} }, failed: true, verifiedIds: [] })
    expect((await resolveSettingNames(["newer"], async () => graph)).failed).toBe(true)
    const controller = new AbortController()
    controller.abort()
    report.mockRejectedValue(new Error("aborted"))
    await expect(resolveSettingNames(["newer"], async () => graph, controller.signal)).rejects.toThrow("aborted")
  })

  it("without Graph, fails only when no catalog could be read", async () => {
    expect(await resolveSettingNames([CLOUD, "newer"])).toMatchObject({ failed: false, names: { settings: { [CLOUD]: "Allow Cloud Protection" } } })
    resetSettingsCatalog()
    expect(await resolveSettingNames([CLOUD])).toEqual({ names: { settings: {}, options: {} }, failed: true })
    expect(await resolveSettingNames([])).toEqual({ names: { settings: {}, options: {} }, failed: false })
  })

  it("keeps only names and option labels for saved results", async () => {
    const { names } = await resolveSettingNames([CLOUD])
    expect(labelsOnly(names)).toEqual({ settings: { [CLOUD]: "Allow Cloud Protection" }, options: { [`${CLOUD}_0`]: "Not allowed", [`${CLOUD}_1`]: "Allowed" } })
  })
})
