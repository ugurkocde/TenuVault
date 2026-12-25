// Checks the interface translations. --update collects texts of the main process and drops removed keys,
// --fill <language> asks a local LibreTranslate for missing texts.
// See docs/localization.md.
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { updateKnown } from "./known-text.mjs"
import { hardcodedText, uiFiles } from "./ui-text.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const locales = resolve(root, "src/renderer/locales")
const languages = ["de", "es", "fr", "nl", "tr"]
const read = (language) => JSON.parse(readFileSync(resolve(locales, `${language}.json`), "utf8"))

export function flatten(catalog, path = "") {
  return Object.entries(catalog).flatMap(([name, value]) => typeof value === "string" ? [[path + name, value]] : flatten(value, `${path}${name}.`))
}

function nest(entries) {
  const catalog = {}
  for (const [key, value] of entries) {
    const path = key.split(".")
    const name = path.pop()
    path.reduce((node, part) => node[part] ??= {}, catalog)[name] = value
  }
  return catalog
}

/** Placeholders and tags must be the same in every language. The singular may leave out the number. */
export function problem(key, source, text) {
  if (typeof text !== "string" || !text.trim()) return "is empty"
  const marks = (value) => [...new Set(value.match(/{{\w+}}|<\/?\w+>/g) ?? [])].filter((mark) => !(key.endsWith("_one") && mark === "{{count}}")).sort().join(" ")
  if (marks(source) !== marks(text)) return `needs exactly these placeholders and tags: ${marks(source) || "none"}`
  if (/[\u2013\u2014]/.test(text)) return "contains a long dash"
  if (/^\s|\s$/.test(text) && !/^\s|\s$/.test(source)) return "starts or ends with a space"
  return null
}

export function findProblems() {
  const problems = []
  const english = new Map(flatten(read("en")))
  const used = new Set()
  const literals = new Set()
  const states = new Set()
  const has = (key) => english.has(key) || english.has(`${key}_other`)
  for (const file of uiFiles()) {
    const code = readFileSync(resolve(root, file), "utf8")
    problems.push(...hardcodedText(code, file).map((entry) => `${entry.file}:${entry.line} hardcoded text: ${entry.text}`))
    // Job states stay English in the code and are shown with uiKnown().
    for (const [, text] of code.matchAll(/"([^"\\\n]+)".*i18n-ignore:/g)) states.add(text)
    for (const [, text] of code.matchAll(/ \? "([^"\n]+)" : "([^"\n]+)", \/\/ i18n-ignore:/g)) states.add(text)
    for (const [, text] of code.matchAll(/"(\w+(?:\.\w+)+)"/g)) literals.add(text)
    for (const [, call, id] of code.matchAll(/\b(?:ui|uiText|uiSource|uiEnglish)\(\s*"((?:[^"\\]|\\.)*)"|<UiText\s+id="([^"]*)"/g)) {
      const key = call ?? id
      if (has(key)) used.add(key)
      else problems.push(`${file} uses "${key}", which is not in en.json`)
    }
  }
  for (const key of english.keys()) {
    if (key.startsWith("known.")) continue
    const base = key.replace(/_(one|other)$/, "")
    if (![key, base].some((name) => used.has(name) || literals.has(name)) && !states.has(english.get(key))) problems.push(`en.json: "${key}" is not used`)
    const pair = key.endsWith("_one") ? key.replace(/_one$/, "_other") : null
    if (pair && !english.has(pair)) problems.push(`en.json: "${key}" has no plural`)
  }
  // A dialog, report or error text that is not collected yet would silently stay English.
  const current = new Map(flatten(updateKnown(read("en"))))
  for (const [key, text] of current) if (english.get(key) !== text) problems.push(`en.json: "${text.slice(0, 80)}" is not collected. Run npm run translate -- --update`)
  for (const key of english.keys()) if (!current.has(key)) problems.push(`en.json: "${key}" is no longer in the code. Run npm run translate -- --update`)
  for (const language of languages) {
    const texts = new Map(flatten(read(language)))
    for (const [key, text] of texts) {
      if (!english.has(key)) problems.push(`${language}.json: "${key}" is not in en.json`)
      else {
        const found = problem(key, english.get(key), text)
        if (found) problems.push(`${language}.json: "${key}" ${found}`)
      }
    }
    for (const key of english.keys()) if (!texts.has(key)) problems.push(`${language}.json: "${key}" is missing`)
  }
  return problems
}

const write = (language, catalog) => writeFileSync(resolve(locales, `${language}.json`), JSON.stringify(catalog, null, 2) + "\n")

function git(...args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).trim()
  } catch {
    return "" // The checkout, ref or language file may be missing.
  }
}

function update() {
  const base = git("merge-base", "HEAD", "origin/main") || "HEAD"
  const baseline = (language) => {
    const catalog = git("show", `${base}:src/renderer/locales/${language}.json`)
    return catalog ? new Map(flatten(JSON.parse(catalog))) : new Map()
  }
  const original = baseline("en")
  const before = new Map(flatten(read("en")))
  write("en", updateKnown(read("en")))
  const english = flatten(read("en"))
  for (const language of languages) {
    const texts = new Map(flatten(read(language)))
    const previous = baseline(language)
    const keep = english.filter(([key, source]) => {
      if (!texts.has(key)) return false
      if (key.startsWith("known.")) return before.get(key) === source
      return !original.has(key) || original.get(key) === source || previous.get(key) !== texts.get(key)
    })
    write(language, nest(keep.map(([key]) => [key, texts.get(key)])))
  }
}

async function fill(language) {
  const english = flatten(read("en"))
  const texts = new Map(flatten(read(language)))
  const missing = english.filter(([key]) => !texts.has(key))
  for (let offset = 0; offset < missing.length; offset += 24) {
    const batch = missing.slice(offset, offset + 24)
    // Loopback only. Catalog texts never contain tenant data.
    const response = await fetch("http://127.0.0.1:5055/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: batch.map(([, text]) => text), source: "en", target: language, format: "text" }),
      signal: AbortSignal.timeout(120000),
      redirect: "error",
    })
    if (!response.ok) throw new Error(`LibreTranslate returned HTTP ${response.status}`)
    const { translatedText } = await response.json()
    batch.forEach(([key, source], index) => { if (!problem(key, source, translatedText[index])) texts.set(key, translatedText[index]) })
  }
  write(language, nest(english.filter(([key]) => texts.has(key)).map(([key]) => [key, texts.get(key)])))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--update")) update()
  const flag = process.argv.indexOf("--fill")
  if (flag > 0) {
    const language = process.argv[flag + 1]
    if (!languages.includes(language)) throw new Error(`Use --fill with one of ${languages.join(", ")}`)
    await fill(language)
  }
  const total = flatten(read("en")).length
  for (const language of languages) console.log(`${language}: ${flatten(read(language)).length} of ${total} texts translated`)
  const problems = findProblems()
  for (const entry of problems.slice(0, 100)) console.error(entry)
  if (problems.length) {
    console.error(`${problems.length} problems`)
    process.exitCode = 1
  } else console.log("All interface texts are in the catalogs.")
}
