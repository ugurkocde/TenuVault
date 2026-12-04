import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { existsSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import { catalogNames, CHECK_INTERVAL, loadSettingsCatalog, resetSettingsCatalog, RETRY_INTERVAL, setSettingsCatalogDir, setSettingsCatalogSource, settingsCatalogSettled } from "../src/main/settings-catalog/catalog"
import { labelsOnly, resolveSettingNames } from "../src/main/settings-catalog/names"
import { catalogFiles, tempDir, writeCatalog, type CatalogContent } from "./settings-catalog-fixture"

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

/** A published catalog served over https; `files` can be changed between requests. */
function served(files: { meta: unknown; gzip: Uint8Array } | { status: number }) {
  const state = { files }
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if ("status" in state.files) return new Response(null, { status: state.files.status })
    if (url === `${URL_ROOT}v1/en-US/meta.json`) return Response.json(state.files.meta)
    if (url === `${URL_ROOT}v1/en-US/catalog.json.gz`) return new Response(state.files.gzip as BodyInit)
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal("fetch", fetch)
  return { fetch, state }
}

/** Requests made to the catalog URLs, by file. */
const requested = (fetch: { mock: { calls: unknown[][] } }) => fetch.mock.calls.map(([url]) => String(url).replace(`${URL_ROOT}v1/en-US/`, ""))

beforeEach(() => {
  resetSettingsCatalog()
  report.mockReset()
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
})
afterEach(async () => {
  await settingsCatalogSettled()
  resetSettingsCatalog()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe("Settings Catalog loader", () => {
  it("reads names, descriptions, category paths and options in Intune's order", async () => {
    const source = dir()
    const cache = dir()
    writeCatalog(source, CONTENT)
    setSettingsCatalogDir(cache)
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
    // The catalog read from the source is saved for the next start.
    expect(existsSync(join(cache, "v1", "en-US", "catalog.json.gz"))).toBe(true)
  })

  it("answers from the saved catalog without a source and downloads nothing", async () => {
    const { fetch } = served({ status: 500 })
    const cache = dir()
    writeCatalog(cache, CONTENT)
    setSettingsCatalogDir(cache)
    expect((await catalogNames([CLOUD]))!.names.settings).toEqual({ [CLOUD]: "Allow Cloud Protection" })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("has no names without a saved catalog or a source", async () => {
    const { fetch } = served({ status: 500 })
    setSettingsCatalogDir(dir())
    expect(await catalogNames([CLOUD])).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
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

  it("downloads the published catalog, saves it and asks again only once a day", async () => {
    const files = catalogFiles(CONTENT)
    const { fetch, state } = served(files)
    const cache = dir()
    setSettingsCatalogDir(cache)
    setSettingsCatalogSource(URL_ROOT)
    const start = Date.now()
    expect((await catalogNames([CLOUD]))!.names.settings[CLOUD]).toBe("Allow Cloud Protection")
    expect(requested(fetch)).toEqual(["meta.json", "catalog.json.gz"])
    expect(existsSync(join(cache, "v1", "en-US", "meta.json"))).toBe(true)

    await loadSettingsCatalog()
    expect(fetch).toHaveBeenCalledTimes(2)

    // A day later the saved catalog answers at once and the description is checked in the background.
    const day = start + CHECK_INTERVAL + 60_000
    const now = vi.spyOn(Date, "now").mockReturnValue(day)
    expect(await loadSettingsCatalog()).not.toBeNull()
    await settingsCatalogSettled()
    expect(requested(fetch).slice(2)).toEqual(["meta.json"])

    // A newer catalog replaces the one in use once it is downloaded.
    state.files = catalogFiles({ settings: { [CLOUD]: { n: "Allow cloud protection (renamed)" } } }, "2026-09-08T00:00:00.000Z")
    now.mockReturnValue(day + CHECK_INTERVAL)
    expect((await catalogNames([CLOUD]))!.names.settings[CLOUD]).toBe("Allow Cloud Protection")
    await settingsCatalogSettled()
    expect(await catalogNames([CLOUD])).toMatchObject({ names: { settings: { [CLOUD]: "Allow cloud protection (renamed)" } }, generatedAt: "2026-09-08T00:00:00.000Z" })
    expect(requested(fetch).slice(3)).toEqual(["meta.json", "catalog.json.gz"])

    // The next start reads the newer catalog from disk.
    resetSettingsCatalog()
    setSettingsCatalogDir(cache)
    expect((await catalogNames([CLOUD]))!.names.settings[CLOUD]).toBe("Allow cloud protection (renamed)")
  })

  it("keeps the saved catalog when GitHub fails and asks again after an hour, not before", async () => {
    const { fetch } = served({ status: 404 })
    const cache = dir()
    writeCatalog(cache, CONTENT)
    // Checked two days ago: the next read asks the source.
    const old = new Date(Date.now() - 2 * CHECK_INTERVAL)
    utimesSync(join(cache, "v1", "en-US", "meta.json"), old, old)
    setSettingsCatalogDir(cache)
    setSettingsCatalogSource(URL_ROOT)
    const start = Date.now()
    expect((await catalogNames([CLOUD]))!.names.settings[CLOUD]).toBe("Allow Cloud Protection")
    await settingsCatalogSettled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("GitHub returned 404."))
    expect(fetch).toHaveBeenCalledTimes(1)

    const now = vi.spyOn(Date, "now").mockReturnValue(start + RETRY_INTERVAL - 1000)
    await loadSettingsCatalog()
    expect(fetch).toHaveBeenCalledTimes(1)

    now.mockReturnValue(start + RETRY_INTERVAL + 1000)
    expect((await catalogNames([CLOUD]))!.names.settings[CLOUD]).toBe("Allow Cloud Protection")
    await settingsCatalogSettled()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it("waits for the first download at most the given time", async () => {
    let release: (response: Response) => void = () => undefined
    const fetch = vi.fn(() => new Promise<Response>((resolve) => { release = resolve }))
    vi.stubGlobal("fetch", fetch)
    setSettingsCatalogSource(URL_ROOT)
    const started = Date.now()
    expect(await loadSettingsCatalog(30)).toBeNull()
    expect(Date.now() - started).toBeLessThan(5000)
    expect(fetch).toHaveBeenCalledTimes(1)
    release(new Response(null, { status: 503 }))
    await settingsCatalogSettled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("GitHub returned 503."))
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
