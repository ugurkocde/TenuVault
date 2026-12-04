import { createHash } from "node:crypto"
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { gunzip } from "node:zlib"
import { readBytesCapped } from "../../shared/capped-body"
import type { SettingNames } from "../../shared/intune/drift"
import { GENERIC_GROUP_NAME } from "../../shared/intune/drift-format"

/**
 * Display names, descriptions, categories and option labels of every Settings Catalog setting,
 * published by the Settings Catalog workflow (.github/workflows/settings-catalog.yml) to the
 * settings-catalog branch. Microsoft's catalog is the same in every tenant, so the app reads it
 * once from GitHub instead of asking Graph for each setting, and needs no sign-in to show names.
 *
 * The catalog is kept on disk and checked for a newer version at most once a day. Names only make
 * lists easier to read, so every failure falls back quietly: callers ask Graph for what is missing
 * or derive names from the setting IDs.
 */

export const SETTINGS_CATALOG_URL = "https://raw.githubusercontent.com/ugurkocde/TenuVault/settings-catalog/"
export const CATALOG_FORMAT = 1
export const CATALOG_LOCALE = "en-US"
const CATALOG_FILE = "catalog.json.gz"
const META_FILE = "meta.json"
const MAX_META_BYTES = 16_384
/** The compressed catalog is about 2 MB; the caps leave room for growth without trusting the server. */
const MAX_CATALOG_BYTES = 16_000_000
const MAX_JSON_BYTES = 128_000_000
export const CHECK_INTERVAL = 24 * 60 * 60_000
export const RETRY_INTERVAL = 60 * 60_000
const DOWNLOAD_TIMEOUT = 60_000
/** How long a lookup waits for the first download before answering without the catalog. */
export const FIRST_LOAD_WAIT = 10_000
const SHA256 = /^[0-9a-f]{64}$/

interface CatalogSetting { n?: string; d?: string; c?: string; o?: Record<string, string> }
interface CatalogFile {
  format: number
  locale: string
  categories: Record<string, { n: string; p?: string }>
  settings: Record<string, CatalogSetting>
}
export interface CatalogMeta {
  format: number
  locale: string
  generatedAt: string
  file: string
  sha256: string
  size: number
  settings: number
  categories: number
}
interface Loaded { meta: CatalogMeta; catalog: CatalogFile }

let cacheDir: string | null = null
let source: string | null = null
let current: Loaded | null = null
let diskRead: Promise<void> | null = null
let refreshing: { promise: Promise<void>; deadline: number } | null = null
/** When the published catalog was last read or confirmed unchanged; 0 when never. */
let checkedAt = 0
let failedAt = 0

/** Where the downloaded catalog is kept; null keeps it in memory only. */
export function setSettingsCatalogDir(dir: string | null): void {
  cacheDir = dir
}

/**
 * Where the catalog is published: an http(s) URL of the branch root, or a local folder holding
 * the same layout (a catalog built with .github/scripts/settings-catalog.mjs). Until it is set,
 * only a catalog already saved on disk is read and nothing is downloaded.
 */
export function setSettingsCatalogSource(value: string | null | undefined): void {
  source = value?.trim() || null
}

/** Forgets the catalog held in memory, where it is kept and where it is published. For tests. */
export function resetSettingsCatalog(): void {
  cacheDir = null
  source = null
  current = null
  diskRead = null
  refreshing = null
  checkedAt = 0
  failedAt = 0
}

/** Settles once the check for a newer catalog in progress, if any, has finished. For tests. */
export async function settingsCatalogSettled(): Promise<void> {
  await refreshing?.promise
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const folder = (root: string) => join(root, `v${CATALOG_FORMAT}`, CATALOG_LOCALE)
const remote = (value: string) => /^https?:\/\//i.test(value)
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

function parseMeta(value: unknown): CatalogMeta | null {
  if (!isRecord(value)) return null
  const { format, locale, generatedAt, file, sha256, size, settings, categories } = value
  if (format !== CATALOG_FORMAT || locale !== CATALOG_LOCALE || file !== CATALOG_FILE) return null
  if (typeof sha256 !== "string" || !SHA256.test(sha256) || typeof generatedAt !== "string") return null
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > MAX_CATALOG_BYTES) return null
  return { format, locale, generatedAt, file, sha256, size, settings: typeof settings === "number" ? settings : 0, categories: typeof categories === "number" ? categories : 0 }
}

/** The catalog from its compressed bytes, when they are the ones the meta describes. */
async function parseCatalog(meta: CatalogMeta, gzip: Uint8Array): Promise<CatalogFile> {
  if (gzip.byteLength !== meta.size) throw new Error("The catalog size does not match its description.")
  if (createHash("sha256").update(gzip).digest("hex") !== meta.sha256) throw new Error("The catalog checksum does not match its description.")
  const json: unknown = JSON.parse((await promisify(gunzip)(gzip, { maxOutputLength: MAX_JSON_BYTES })).toString("utf8"))
  if (!isRecord(json) || json.format !== CATALOG_FORMAT || json.locale !== CATALOG_LOCALE || !isRecord(json.settings) || !isRecord(json.categories)) throw new Error("The catalog has an unexpected shape.")
  return json as unknown as CatalogFile
}

async function readCache(): Promise<void> {
  if (!cacheDir) return
  const dir = folder(cacheDir)
  try {
    const metaPath = join(dir, META_FILE)
    const meta = parseMeta(JSON.parse(await readFile(metaPath, "utf8")))
    if (!meta) return
    const catalog = await parseCatalog(meta, await readFile(join(dir, CATALOG_FILE)))
    current = { meta, catalog }
    // The meta file is touched on every check, so its time says when the source was last asked.
    checkedAt = (await stat(metaPath)).mtimeMs
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[settings-catalog] The saved catalog could not be read: ${message(error)}`)
  }
}

async function download(url: string, maxBytes: number): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`GitHub returned ${response.status}.`)
  }
  const bytes = await readBytesCapped(response, maxBytes)
  if (!bytes) throw new Error("The download is larger than expected.")
  return bytes
}

/** The published meta and a reader for its catalog, from GitHub or a local folder. */
async function published(root: string): Promise<{ meta: CatalogMeta; gzip: () => Promise<Uint8Array> }> {
  const read = remote(root)
    ? (file: string, max: number) => download(`${root.replace(/\/?$/, "/")}v${CATALOG_FORMAT}/${CATALOG_LOCALE}/${file}`, max)
    : async (file: string, max: number) => {
      const bytes = await readFile(join(folder(root), file))
      if (bytes.byteLength > max) throw new Error("The file is larger than expected.")
      return bytes
    }
  const meta = parseMeta(JSON.parse(new TextDecoder().decode(await read(META_FILE, MAX_META_BYTES))))
  if (!meta) throw new Error("The catalog description is not one this version reads.")
  return { meta, gzip: () => read(CATALOG_FILE, MAX_CATALOG_BYTES) }
}

/** Replaces a file in one step, so a crash never leaves half a catalog. */
async function replace(path: string, data: Uint8Array | string): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`
  try {
    await writeFile(temp, data)
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

async function save(meta: CatalogMeta, gzip: Uint8Array): Promise<void> {
  if (!cacheDir) return
  const dir = folder(cacheDir)
  await mkdir(dir, { recursive: true })
  // The catalog first: a meta that is written always describes the catalog next to it.
  await replace(join(dir, CATALOG_FILE), gzip)
  await replace(join(dir, META_FILE), `${JSON.stringify(meta, null, 2)}\n`)
}

async function touchMeta(): Promise<void> {
  if (!cacheDir) return
  const now = new Date()
  await utimes(join(folder(cacheDir), META_FILE), now, now).catch(() => undefined)
}

async function refresh(root: string): Promise<void> {
  try {
    const { meta, gzip } = await published(root)
    if (current?.meta.sha256 === meta.sha256) {
      await touchMeta()
    } else {
      const bytes = await gzip()
      const catalog = await parseCatalog(meta, bytes)
      current = { meta, catalog }
      await save(meta, bytes).catch((error: unknown) => console.warn(`[settings-catalog] The catalog could not be saved: ${message(error)}`))
    }
    checkedAt = Date.now()
    failedAt = 0
  } catch (error) {
    failedAt = Date.now()
    console.warn(`[settings-catalog] The Settings Catalog names could not be updated: ${message(error)}`)
  }
}

/**
 * The catalog when one is available. A saved catalog answers at once and a newer one is fetched
 * in the background; without one the first download is awaited for at most `wait` milliseconds.
 */
export async function loadSettingsCatalog(wait = FIRST_LOAD_WAIT): Promise<Loaded | null> {
  diskRead ??= readCache()
  await diskRead
  const now = Date.now()
  if (source && !refreshing && now - checkedAt >= CHECK_INTERVAL && now - failedAt >= RETRY_INTERVAL) {
    const promise = refresh(source).finally(() => { refreshing = null })
    refreshing = { promise, deadline: now + wait }
  }
  if (current || !refreshing) return current
  const remaining = refreshing.deadline - now
  if (remaining > 0) {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([refreshing.promise, new Promise((resolve) => { timer = setTimeout(resolve, remaining) })])
    clearTimeout(timer)
  }
  return current
}

/** The category path of a setting, outermost first, such as "Defender › Scan". */
function categoryPath(catalog: CatalogFile, id: string | undefined): string | undefined {
  const parts: string[] = []
  const seen = new Set<string>()
  for (let at = id; at && !seen.has(at) && parts.length < 12 && Object.hasOwn(catalog.categories, at);) {
    seen.add(at)
    const category = catalog.categories[at]
    if (!isRecord(category)) break
    if (typeof category.n === "string" && category.n) parts.unshift(category.n)
    at = typeof category.p === "string" ? category.p : undefined
  }
  return parts.length ? parts.join(" › ") : undefined
}

/** What the catalog says about some settings, and the ones it does not hold. */
export interface CatalogNames {
  names: SettingNames
  /** IDs the catalog does not hold, such as settings newer than the published catalog. */
  missing: string[]
  generatedAt: string
}

/**
 * Names, descriptions, categories and options of the given setting definitions, or null when no
 * catalog is available. A setting the catalog holds without a name (some Office ADMX children) is
 * not missing: Graph has no name for it either.
 */
export async function catalogNames(ids: Iterable<string>, wait?: number): Promise<CatalogNames | null> {
  const loaded = await loadSettingsCatalog(wait)
  if (!loaded) return null
  const { catalog } = loaded
  const settings: Record<string, string> = {}
  const options: Record<string, string> = {}
  const descriptions: Record<string, string> = {}
  const categories: Record<string, string> = {}
  const choices: Record<string, string[]> = {}
  const missing: string[] = []
  for (const id of new Set(ids)) {
    const entry = Object.hasOwn(catalog.settings, id) ? catalog.settings[id] : undefined
    if (!isRecord(entry)) { missing.push(id); continue }
    if (typeof entry.n === "string" && entry.n && entry.n !== GENERIC_GROUP_NAME) settings[id] = entry.n
    if (typeof entry.d === "string" && entry.d) descriptions[id] = entry.d
    const category = categoryPath(catalog, typeof entry.c === "string" ? entry.c : undefined)
    if (category) categories[id] = category
    if (isRecord(entry.o)) {
      const labelled = Object.entries(entry.o).filter((pair): pair is [string, string] => typeof pair[1] === "string" && pair[1] !== "")
      for (const [option, label] of labelled) options[option] = label
      if (labelled.length) choices[id] = labelled.map(([option]) => option)
    }
  }
  return { names: { settings, options, descriptions, categories, choices }, missing, generatedAt: loaded.meta.generatedAt }
}
