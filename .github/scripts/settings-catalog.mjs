/**
 * Builds the slim Settings Catalog that TenuVault reads for friendly setting names: every setting
 * definition in Microsoft Graph beta deviceManagement/configurationSettings, reduced to its display
 * name, choice option labels, description and category, plus the category tree from
 * deviceManagement/configurationCategories. Writes a gzipped catalog and a meta file the app checks
 * to find and verify it (src/main/settings-catalog).
 *
 *   node .github/scripts/settings-catalog.mjs <output directory> [--stats]
 *
 * Signs in to an app registration with only the DeviceManagementConfiguration.Read.All application
 * permission: SETTINGS_CATALOG_TENANT_ID, SETTINGS_CATALOG_CLIENT_ID and either
 * SETTINGS_CATALOG_CLIENT_SECRET or, in GitHub Actions with `id-token: write`, a federated credential.
 * --stats prints the download size and the size of the catalog with and without descriptions.
 */

import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { gzipSync } from "node:zlib"

/** Bumped only for changes older apps cannot read; each format has its own folder. */
export const FORMAT = 1
export const LOCALE = "en-US"
export const CATALOG_FILE = "catalog.json.gz"
export const META_FILE = "meta.json"
export const GRAPH = "https://graph.microsoft.com/beta"
/** Graph's name for a top-level group collection, such as a macOS payload (src/shared/intune/drift-format.ts). */
export const GENERIC_GROUP_NAME = "Top Level Setting Group Collection"
const MAX_ATTEMPTS = 6

const text = (value) => typeof value === "string" ? value.trim() : ""
/** Text with its line endings, indentation and runs of spaces and blank lines tidied. */
export const tidy = (value) => text(value).replace(/\r\n?/g, "\n").replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ")
const byKey = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0
const sorted = (entries) => Object.fromEntries([...entries].sort(byKey))
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The name the app shows for a definition, read the way src/portal/lib/drift/setting-names.ts reads it from Graph. */
export function settingName(definition) {
  const name = text(definition?.displayName)
  if (name !== GENERIC_GROUP_NAME) return name
  const keywords = Array.isArray(definition.keywords) ? definition.keywords : []
  return keywords.map(text).find(Boolean) ?? ""
}

export function optionLabels(definition) {
  const labels = {}
  for (const option of Array.isArray(definition?.options) ? definition.options : []) {
    const itemId = text(option?.itemId)
    const label = text(option?.displayName)
    if (itemId && label) labels[itemId] = label
  }
  return labels
}

/**
 * The catalog: categories by ID ({ n: name, p: parent ID }) and settings by definition ID
 * ({ n: name, d: description, c: category ID, o: option labels by item ID }), each field present
 * only when it has a value. Settings and categories are sorted by ID so the same Graph data always
 * gives the same bytes; options keep the order Graph lists them in, which is the order Intune
 * shows. Only categories that settings use, and their ancestors, are kept.
 */
export function slimCatalog(definitions, categories, locale = LOCALE) {
  const known = new Map()
  for (const category of categories) {
    const id = text(category?.id)
    const name = text(category?.displayName)
    if (id && name) known.set(id, { name, parent: text(category.parentCategoryId) })
  }
  const kept = new Map()
  const keep = (start) => {
    for (let id = start; id && known.has(id) && !kept.has(id);) {
      const { name, parent } = known.get(id)
      kept.set(id, parent && parent !== id && known.has(parent) ? { n: name, p: parent } : { n: name })
      id = parent
    }
  }

  const settings = new Map()
  for (const definition of definitions) {
    const id = text(definition?.id)
    if (!id) continue
    const entry = {}
    const name = settingName(definition)
    if (name) entry.n = name
    const description = tidy(definition.description)
    if (description && description !== name) entry.d = description
    const category = text(definition.categoryId)
    if (known.has(category)) {
      entry.c = category
      keep(category)
    }
    const options = optionLabels(definition)
    if (Object.keys(options).length) entry.o = options
    if (entry.n || entry.o) settings.set(id, entry)
  }
  return { format: FORMAT, locale, categories: sorted(kept), settings: sorted(settings) }
}

export function catalogMeta(gzip, catalog, generatedAt) {
  return {
    format: catalog.format,
    locale: catalog.locale,
    generatedAt,
    file: CATALOG_FILE,
    sha256: createHash("sha256").update(gzip).digest("hex"),
    size: gzip.length,
    settings: Object.keys(catalog.settings).length,
    categories: Object.keys(catalog.categories).length,
  }
}

const README = `# Settings Catalog names

Generated by the Settings Catalog workflow (.github/workflows/settings-catalog.yml on the default
branch) from Microsoft Graph. Each run replaces this branch with a single commit. Do not edit.

TenuVault downloads \`v<format>/<locale>/meta.json\`, then the catalog file it names, and checks the
catalog's SHA-256 against the meta file.
`

/** Writes v<format>/<locale>/catalog.json.gz, its meta.json and a README; returns the meta. */
export function writeCatalog(dir, catalog, generatedAt) {
  const gzip = gzipSync(JSON.stringify(catalog), { level: 9 })
  const meta = catalogMeta(gzip, catalog, generatedAt)
  const folder = join(dir, `v${catalog.format}`, catalog.locale)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, CATALOG_FILE), gzip)
  writeFileSync(join(folder, META_FILE), `${JSON.stringify(meta, null, 2)}\n`)
  writeFileSync(join(dir, "README.md"), README)
  return meta
}

function retryDelay(res, attempt) {
  const seconds = Number(res?.headers.get("retry-after"))
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) * 1000 : 2 ** attempt * 1000
}

async function graphGet(url, { token, fetchImpl, sleep }) {
  for (let attempt = 1; ; attempt++) {
    let res
    try {
      res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, accept: "application/json", "accept-language": LOCALE } })
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) throw error
      await sleep(retryDelay(null, attempt))
      continue
    }
    if (res.ok) return res
    if ((res.status === 429 || res.status >= 500) && attempt < MAX_ATTEMPTS) {
      await res.body?.cancel()
      await sleep(retryDelay(res, attempt))
      continue
    }
    const detail = (await res.text().catch(() => "")).slice(0, 300)
    throw new Error(`GET ${new URL(url).pathname} answered HTTP ${res.status}: ${detail}`)
  }
}

/** Every item of a Graph collection, following @odata.nextLink (only to Graph, which gets the token). */
export async function graphCollection(path, { token, fetchImpl = fetch, sleep = defaultSleep }) {
  const items = []
  let bytes = 0
  let pages = 0
  for (let url = `${GRAPH}/${path}`; url;) {
    const body = await (await graphGet(url, { token, fetchImpl, sleep })).text()
    bytes += Buffer.byteLength(body)
    pages++
    const page = JSON.parse(body)
    if (!Array.isArray(page.value)) throw new Error(`${path} returned no value array`)
    for (const item of page.value) items.push(item)
    const next = page["@odata.nextLink"]
    if (next != null && (typeof next !== "string" || !next.startsWith(`${GRAPH}/`))) throw new Error(`${path} returned an unexpected next page link`)
    url = next ?? ""
  }
  return { items, bytes, pages }
}

async function githubIdToken(env, fetchImpl) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL)
  url.searchParams.set("audience", "api://AzureADTokenExchange")
  const res = await fetchImpl(url, { headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || typeof body.value !== "string") throw new Error(`GitHub gave no ID token (HTTP ${res.status})`)
  return body.value
}

/** An app-only Graph token: client secret, or a GitHub Actions federated credential when no secret is set. */
export async function acquireToken(env, fetchImpl = fetch) {
  const tenant = text(env.SETTINGS_CATALOG_TENANT_ID)
  const client = text(env.SETTINGS_CATALOG_CLIENT_ID)
  if (!tenant || !client) throw new Error("Set SETTINGS_CATALOG_TENANT_ID and SETTINGS_CATALOG_CLIENT_ID.")
  if (!/^[A-Za-z0-9.-]+$/.test(tenant)) throw new Error("SETTINGS_CATALOG_TENANT_ID must be a tenant ID or domain.")
  const form = new URLSearchParams({ client_id: client, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" })
  if (env.SETTINGS_CATALOG_CLIENT_SECRET) {
    form.set("client_secret", env.SETTINGS_CATALOG_CLIENT_SECRET)
  } else if (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    form.set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer")
    form.set("client_assertion", await githubIdToken(env, fetchImpl))
  } else {
    throw new Error("Set SETTINGS_CATALOG_CLIENT_SECRET, or run in GitHub Actions with id-token: write and a federated credential.")
  }
  const res = await fetchImpl(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, { method: "POST", body: form })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || typeof body.access_token !== "string") {
    const reason = [body.error, text(body.error_description).split(/\r?\n/)[0]].filter(Boolean).join(": ")
    throw new Error(`Sign-in failed with HTTP ${res.status}${reason ? ` (${reason})` : ""}`)
  }
  return body.access_token
}

export async function buildCatalog({ token, fetchImpl = fetch, sleep = defaultSleep, log = () => {} }) {
  const categories = await graphCollection("deviceManagement/configurationCategories", { token, fetchImpl, sleep })
  log(`Read ${categories.items.length} categories.`)
  const definitions = await graphCollection("deviceManagement/configurationSettings", { token, fetchImpl, sleep })
  log(`Read ${definitions.items.length} setting definitions in ${definitions.pages} pages.`)
  return { catalog: slimCatalog(definitions.items, categories.items), graphBytes: categories.bytes + definitions.bytes }
}

export function catalogStats(catalog, graphBytes) {
  const size = (value) => {
    const json = JSON.stringify(value)
    return { json: Buffer.byteLength(json), gzip: gzipSync(json, { level: 9 }).length }
  }
  const settings = Object.values(catalog.settings)
  const without = (fields) => ({ ...catalog, settings: Object.fromEntries(Object.entries(catalog.settings).map(([id, entry]) => [id, Object.fromEntries(Object.entries(entry).filter(([key]) => !fields.includes(key)))])) })
  return {
    graphBytes,
    settings: settings.length,
    named: settings.filter((entry) => entry.n).length,
    described: settings.filter((entry) => entry.d).length,
    options: settings.reduce((sum, entry) => sum + Object.keys(entry.o ?? {}).length, 0),
    categories: Object.keys(catalog.categories).length,
    full: size(catalog),
    withoutDescriptions: size(without(["d"])),
    namesOnly: size({ ...without(["d", "c"]), categories: {} }),
  }
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`

export function formatStats(stats) {
  return [
    `Graph download: ${mb(stats.graphBytes)}`,
    `Settings: ${stats.settings} (${stats.named} named, ${stats.described} with a description), ${stats.options} option labels, ${stats.categories} categories`,
    ...[["Full catalog", stats.full], ["Without descriptions", stats.withoutDescriptions], ["Names and options only", stats.namesOnly]]
      .map(([label, size]) => `${label}: ${mb(size.json)} JSON, ${mb(size.gzip)} gzipped`),
  ].join("\n")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const out = args.find((arg) => !arg.startsWith("--"))
  if (!out) throw new Error("Usage: node .github/scripts/settings-catalog.mjs <output directory> [--stats]")
  const token = await acquireToken(process.env)
  const { catalog, graphBytes } = await buildCatalog({ token, log: console.log })
  const meta = writeCatalog(out, catalog, new Date().toISOString())
  console.log(`Wrote ${meta.settings} settings and ${meta.categories} categories: ${meta.size} bytes, SHA-256 ${meta.sha256}.`)
  if (args.includes("--stats")) console.log(formatStats(catalogStats(catalog, graphBytes)))
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `sha256=${meta.sha256}\n`)
}
