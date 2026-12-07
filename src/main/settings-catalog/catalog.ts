import { EXPLORER_PAGE_SIZE, settingScope, type ExplorerCatalogCategories, type ExplorerCatalogPage, type ExplorerSetting, type SettingScope } from "../../shared/intune/settings-explorer"
import { createHash } from "node:crypto"
import { open } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { gunzip } from "node:zlib"
import type { SettingNames } from "../../shared/intune/drift"
import { definitionLabel, GENERIC_GROUP_NAME } from "../../shared/intune/drift-format"

export const CATALOG_FORMAT = 1
export const CATALOG_LOCALE = "en-US"
const CATALOG_FILE = "catalog.json.gz"
const META_FILE = "meta.json"
const MAX_META_BYTES = 16_384
const MAX_CATALOG_BYTES = 16_000_000
const MAX_JSON_BYTES = 128_000_000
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

let source: string | null = null
let loadedCatalog: Promise<Loaded | null> | null = null

/** Configures the resource directory before the first lookup. */
export function setSettingsCatalogSource(value: string | null | undefined): void {
  const local = value?.trim()
  const next = local && !/^[a-z][a-z\d+.-]*:\/\//i.test(local) ? local : null
  if (next !== source) {
    source = next
    loadedCatalog = null
  }
}

export function resetSettingsCatalog(): void {
  source = null
  loadedCatalog = null
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const folder = (root: string) => join(root, `v${CATALOG_FORMAT}`, CATALOG_LOCALE)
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

async function readCapped(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, "r")
  try {
    const bytes = Buffer.alloc(limit + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length)
      if (!bytesRead) return bytes.subarray(0, length)
      length += bytesRead
    }
    throw new Error("The catalog file is larger than expected.")
  } finally {
    await file.close()
  }
}

async function readCatalog(root: string): Promise<Loaded | null> {
  const dir = folder(root)
  try {
    const meta = parseMeta(JSON.parse((await readCapped(join(dir, META_FILE), MAX_META_BYTES)).toString("utf8")))
    if (!meta) throw new Error("The catalog description is not one this version reads.")
    const gzip = await readCapped(join(dir, CATALOG_FILE), MAX_CATALOG_BYTES)
    return { meta, catalog: await parseCatalog(meta, gzip) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[settings-catalog] The bundled catalog could not be read: ${message(error)}`)
    return null
  }
}

/** All concurrent lookups share a single load for the lifetime of the app. */
export function loadSettingsCatalog(): Promise<Loaded | null> {
  return loadedCatalog ??= source ? readCatalog(source) : Promise.resolve(null)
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
export async function catalogNames(ids: Iterable<string>): Promise<CatalogNames | null> {
  const loaded = await loadSettingsCatalog()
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

interface SearchEntry {
  setting: ExplorerSetting
  name: string
  id: string
  path: string
  text: string
}

const searchIndex = new WeakMap<CatalogFile, { entries: SearchEntry[]; byId: Map<string, ExplorerSetting>; categories: string[] }>()

function indexOf(catalog: CatalogFile) {
  const cached = searchIndex.get(catalog)
  if (cached) return cached
  const paths = new Map<string, string>()
  const entries = Object.entries(catalog.settings).flatMap(([id, entry]): SearchEntry[] => {
    if (!isRecord(entry)) return []
    const categoryId = typeof entry.c === "string" ? entry.c : ""
    const category = paths.get(categoryId) ?? categoryPath(catalog, categoryId) ?? ""
    paths.set(categoryId, category)
    const name = typeof entry.n === "string" && entry.n && entry.n !== GENERIC_GROUP_NAME ? entry.n : definitionLabel(id)
    const description = typeof entry.d === "string" ? entry.d : ""
    const options = isRecord(entry.o) ? Object.values(entry.o).filter((label): label is string => typeof label === "string" && !!label) : []
    return [{
      setting: { id, name, category, description, options },
      name: name.toLowerCase().replace(/\s+/g, " ").trim(), id: id.toLowerCase(), path: category.toLowerCase(),
      text: [id, name, category, description].join("\n").toLowerCase(),
    }]
  }).sort((a, b) => a.setting.name.localeCompare(b.setting.name) || a.setting.id.localeCompare(b.setting.id))
  const index = {
    entries,
    byId: new Map(entries.map(({ setting }) => [setting.id, setting])),
    categories: [...new Set(entries.map(entry => entry.setting.category).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
  }
  searchIndex.set(catalog, index)
  return index
}

export async function settingsCatalogCategories(): Promise<ExplorerCatalogCategories> {
  const loaded = await loadSettingsCatalog()
  return loaded ? { available: true, categories: indexOf(loaded.catalog).categories } : { available: false, categories: [] }
}

export async function getSettingsCatalogEntry(id: string): Promise<ExplorerSetting | null> {
  const loaded = await loadSettingsCatalog()
  return loaded ? indexOf(loaded.catalog).byId.get(id) ?? null : null
}

function relevance(entry: SearchEntry, query: string, words: string[]): number {
  if (entry.name === query) return 0
  if (entry.name.startsWith(query)) return 1
  if (words.every(word => entry.name.includes(word))) return 2
  if (words.every(word => entry.id.includes(word))) return 3
  if (words.every(word => entry.path.includes(word))) return 4
  return 5
}

export interface CatalogFilter {
  scope?: SettingScope
  /** Only these setting IDs, such as the ones a saved tenant scan found configured. */
  ids?: ReadonlySet<string>
}

export async function searchSettingsCatalog(query: string, category: string, requestedPage: number, filter: CatalogFilter = {}): Promise<ExplorerCatalogPage> {
  const loaded = await loadSettingsCatalog()
  if (!loaded) return { available: false, entries: [], total: 0, page: 0 }
  const { entries } = indexOf(loaded.catalog)
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const normalized = words.join(" ")
  const filtered = entries.filter(entry => (!category || entry.setting.category === category) &&
    (!filter.scope || settingScope(entry.setting.id) === filter.scope) && (!filter.ids || filter.ids.has(entry.setting.id)) &&
    words.every(word => entry.text.includes(word)))
  const matches = normalized
    ? filtered.map(entry => ({ entry, rank: relevance(entry, normalized, words) })).sort((a, b) => a.rank - b.rank).map(({ entry }) => entry)
    : filtered
  const page = Math.max(0, Math.min(requestedPage, Math.ceil(matches.length / EXPLORER_PAGE_SIZE) - 1))
  const start = page * EXPLORER_PAGE_SIZE
  return { available: true, entries: matches.slice(start, start + EXPLORER_PAGE_SIZE).map(entry => entry.setting), total: matches.length, page }
}
