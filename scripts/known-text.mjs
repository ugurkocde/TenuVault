// Collects English text that shared code and the main process write and the interface shows with
// uiKnown(): errors, progress, type names and labels. See docs/localization.md.
import { parse } from "@babel/parser"
import { helpParts } from "../src/shared/localize.ts"
import { buildSync } from "esbuild"
import { readFileSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
// CIS certification and licensed content, exported data files, messages sent in English, the answers of the MCP
// server and lab builds keep their English text. say() marks text of these files that is translated anyway.
const excluded = /report-html|report-pdf|drill-pdf|^src\/shared\/(feature-manifest|pdf\/features)\.ts$|compliance\/export|cis-(certification|sample|internal)|main\/(mcp\/(?!client-|action|pending-actions)|cli)|notifications\/(envelope|card|email|teams|audit)|directory-9b|app-metadata-(access|removal)|(^|\/)lab|-lab\b|lab-folder/i
/** Explanations and results of framework comparisons. Titles of official controls are not collected. */
const compliance = /^src\/shared\/compliance\/(?!frameworks\/)/
const displayed = /^(title|label|name|displayName|description|message|detail|reason|summary|text|hint|note|error|warning|action|heading|body|status|progressMessage|consequence|impact|why|fix|remedy|limitation|scope|area|group|category|short|long|help|steps?|noun|subtitle|notice|statement)$/
const reporting = /^(fail|refuse|refused|reject|update|report|progress|onProgress|notify|notice|warn|problem|block|note)\w*$|\.(update|progress|report|notice|warn)$/i
const comparing = /^console|\.(includes|startsWith|endsWith|test|match|set|append|setHeader|replace|execFile|split)$/
const VALUE = "\ue000"
const LABEL = "\ue001"
const MESSAGE = "\ue002"
/** Values that are names of the product: types, services, areas and plan features. Every other value can be a name an admin chose. */
const productLabel = /\b(type|area|module|pack|read|progress|candidate)\??\.label\b|\btypeForFolder\(.*\)!?\??\.label\b|\b(useT|t)ypeLabel\b|\bfolderLabel\(|\w*TypeName\(|\bFEATURE_NAMES\[|\bsettingsPage\b|\bSERVICES_PAGE\b|^context\.service$|\bKIND_LABEL\[|^(types|kinds|policyType|because|leftOut|refusedApp)$/
/** Parts of a sentence kept in a variable of this name are collected as they are and count as product labels. */
const sentencePart = /^(because|leftOut|refusedApp|statusText|referenceText|conditionText|KIND_LABEL|KIND_PLURAL)$/
/**
 * Values that are another message of the app or of a service it calls, such as an error. A known one is translated too.
 * What an admin wrote, such as a reason or a note, is not one of them.
 */
const appMessage = /\b(\w*[eE]rror\w*|\w*Message|messageOf|message|brief|refreshIssue|skipReason|describeStatus|describeMissing|\w*Notice|\w*Guidance|\w*Summary|\w*Help)\(|\.(error|errors|message|exception|progressMessage|failure|notice|statusText|roles)\b|^(granted|check|report\.manifest)\.detail\b|^(why|file|problem|older)\.reason\b|^(labels|(absentIncludes|missingReferences)\.join\(", "\))$|^(error|message|failure|refusal|reason|recovery|guidance|hint|saveError|shown|unreadableReason)\b|[bB]lockers\b|_(MESSAGE|REASON|NOTICE|HINT|NOTE|UNAVAILABLE)$/
let code = ""

/** The literal alternatives of an expression, or null when it is not made of literals only. */
function alternatives(node) {
  if (node.type === "StringLiteral") return [node.value]
  if (node.type === "TemplateLiteral") return variants(node)
  if (node.type !== "ConditionalExpression") return null
  const yes = alternatives(node.consequent), no = alternatives(node.alternate)
  return yes && no ? [...yes, ...no] : null
}

/**
 * `${n} item${n === 1 ? "" : "s"}` becomes two complete texts, so that each can be translated. The same
 * condition twice in a sentence takes the same side, so "1 files is" is not one of them.
 */
function variants(node) {
  let texts = [{ text: "", sides: {} }]
  node.quasis.forEach((quasi, index) => {
    texts = texts.map(({ text, sides }) => ({ text: text + quasi.value.cooked, sides }))
    const expression = node.expressions[index]
    if (!expression) return
    const conditional = expression.type === "ConditionalExpression"
    const yes = conditional && alternatives(expression.consequent), no = conditional && alternatives(expression.alternate)
    if (yes && no && texts.length * (yes.length + no.length) <= 12) {
      const test = code.slice(expression.test.start, expression.test.end)
      texts = texts.flatMap(({ text, sides }) => [[true, yes], [false, no]]
        .filter(([side]) => (sides[test] ?? side) === side)
        .flatMap(([side, options]) => options.map((option) => ({ text: text + option, sides: { ...sides, [test]: side } }))))
    } else texts = texts.map(({ text, sides }) => ({ text: text + markOf(code.slice(expression.start, expression.end)), sides }))
  })
  return texts.map(({ text }) => text)
}

/** Values are numbered. A product label becomes {{label1}}, a message {{message1}} and anything else {{1}}. */
function numbered(text) {
  let index = 0
  return text.replace(/[\ue000-\ue002]/g, (mark) => `{{${mark === LABEL ? "label" : mark === MESSAGE ? "message" : ""}${++index}}}`)
}
const VALUES = /{{(label|message)?(\d+)}}/g
const plain = (text) => text.replace(VALUES, "{{$2}}")

/** The same text from two places keeps the kind of a value only where both agree. */
function collect(found, text, file) {
  const key = plain(text)
  const before = found.get(key)
  if (!before) return found.set(key, { file, kinds: [...text.matchAll(VALUES)].map((value) => value[1] ?? "") })
  const kinds = [...text.matchAll(VALUES)].map((value) => value[1] ?? "")
  before.kinds = before.kinds && before.kinds.map((kind, index) => kind === kinds[index] ? kind : "")
}
const markOf = (expression) => productLabel.test(expression) ? LABEL : appMessage.test(expression) ? MESSAGE : VALUE

/**
 * A sentence can always reach a screen, whatever call it is written in, so it counts without a known context.
 * Shorter texts, such as a label, only count where the context shows that they are displayed.
 */
const isSentence = (text) => (text.match(/\b[a-z]{2,}\b/g)?.length ?? 0) >= 4 && !/^(INSERT|UPDATE|DELETE|SELECT|CREATE|ALTER|PRAGMA|WITH) |\\[.d(]|\(\.\+|\b(ne|eq) '/.test(text)
/** The local server answers its own clients, and the log of a run without a window is a file. */
const internal = /storage\/blob-emulator|backup\/headless-run/

function isText(marked, file, kind) {
  const text = plain(marked)
  // Too little to tell a type from any other word: "Scheduled backup".
  if (/^\{\{1\}\} (backup|restore)$/.test(text)) return false
  const letters = text.replace(/{{\d+}}/g, "").replace(/[^A-Za-z]/g, "").length
  if (!/^(["\u201c']?[A-Z{]|1 |macOS |iOS )/.test(text) || !/[A-Za-z]{3}/.test(text) || letters < (!text.includes("{{") ? 3 : marked.includes("{{label") ? 6 : 8)) return false
  if (/[<>\n\u2014]|\$\w|https?:|^[A-Z][\w.]+\.(All|Read|ReadWrite)|^[A-Z]\w*[A-Z.]\w*$|\bLab\b/.test(text)) return false
  if (/^{{1}}[^A-Za-z]*{{2}}|^[A-Z]+_|\w=\w|;\s*$|^{{1}}[:.]/.test(text) && !/^{{1}}: \w+ \w+/.test(text)) return false
  if (kind === "list" && !/[a-z)}]\.$/.test(text)) return false
  if (/\s/.test(text)) return !text.endsWith("/")
  return kind !== "other" && /^src\/(shared\/(intune|services|plans|oib|frameworks|compliance\/(?!frameworks))|portal\/components)/.test(file) && /^[A-Z][a-z]+$/.test(text)
}

/** Labels and areas of every backup type and the permission packs in a release build. Helpers build them, so the lists are evaluated. */
function typeLabels() {
  const { outputFiles } = buildSync({
    stdin: { contents: 'export { INTUNE_TYPES } from "./src/shared/intune/registry"; export { MODULES } from "./src/shared/services/modules"', resolveDir: root, loader: "ts" },
    bundle: true, write: false, format: "cjs", platform: "node", logLevel: "error", tsconfig: resolve(root, "tsconfig.json"),
    define: { __TV_LAB_BUILD__: "false", __TV_LAB_EXPANDED_ENTRA__: "false", __TV_LAB_PRIVILEGED_RESTORE__: "false" },
  })
  const module = { exports: {} }
  new Function("module", "exports", "require", outputFiles[0].text)(module, module.exports, createRequire(import.meta.url))
  const packs = module.exports.MODULES.flatMap((service) => [`${service.label} backup`, `${service.label} restore`])
  return [...module.exports.INTUNE_TYPES.flatMap((type) => [type.label, type.area]).filter(Boolean), ...packs]
}

/** All texts an expression can give. */
function parts(node) {
  if (node.type === "MemberExpression") return parts(node.object)
  if (node.type === "ObjectExpression") return node.properties.flatMap((property) => parts(property.value))
  if (node.type === "ConditionalExpression") return [...parts(node.consequent), ...parts(node.alternate)]
  return (alternatives(node) ?? []).filter((text) => /[a-z]{3}/.test(text))
}

const native = /(^|\.)(dialog\.show\w+|nativeText|noticeText|notifyAndOpen|savePrivateExport)$|^page$/
const nativeOption = /^(title|message|detail|body|buttons|buttonLabel|checkboxLabel|filters|name)$/

/** Every text a dialog, notification or the tray shows. nativeText() translates line by line, so lines are collected. */
function nativeTexts(node) {
  if (!node || typeof node.type !== "string") return []
  if (node.type === "StringLiteral") return node.value.split("\n")
  if (node.type === "TemplateLiteral") return [...variants(node).flatMap((text) => text.split("\n")), ...node.expressions.filter((expression) => !alternatives(expression)).flatMap(nativeTexts)]
  if (node.type === "ObjectProperty") return nativeOption.test(node.key.name ?? "") ? nativeTexts(node.value) : []
  if (node.type === "ConditionalExpression") return [...nativeTexts(node.consequent), ...nativeTexts(node.alternate)]
  if (node.type === "LogicalExpression") return [...nativeTexts(node.left), ...nativeTexts(node.right)]
  if (node.type === "ArrayExpression") return node.elements.flatMap(nativeTexts)
  if (node.type === "ObjectExpression") return node.properties.flatMap(nativeTexts)
  if (node.type === "SpreadElement") return nativeTexts(node.argument)
  // Joined with +, the parts would be collected but never the text that is shown.
  if (node.type === "BinaryExpression" && node.operator === "+") throw new Error(`Write this text of a dialog or notification as one template: ${code.slice(node.start, node.end).slice(0, 120)}`)
  if (node.type === "CallExpression" && /^(map|join|filter)$/.test(node.callee.property?.name ?? "")) return nativeTexts(node.callee.object)
  return []
}
const isNativeText = (marked, text = plain(marked)) => !/^([a-z]+|Text)$/.test(text) && /[A-Za-z]{2}/.test(text.replace(/{{\d+}}/g, "")) && !/\bLab\b|^\w+:\/\/|^SHA-256/.test(text)

export function knownTexts() {
  const found = new Map()
  const scan = (file) => {
    const visit = (node, kind) => {
      if (!node || typeof node.type !== "string") return
      if (/^(TS|Import|ExportAll)/.test(node.type) && !/^TS(As|NonNull|Satisfies)/.test(node.type)) return
      let next = kind
      if (node.type === "NewExpression") next = /Error$/.test(node.callee.name ?? "") ? "error" : null
      else if (node.type === "CallExpression") {
        const name = code.slice(node.callee.start, node.callee.end)
        if (file.startsWith("src/main/") && native.test(name)) {
          for (const text of node.arguments.flatMap(nativeTexts).map(numbered).map((line) => line.trim())) if (isNativeText(text)) collect(found, text, file)
        }
        if (comparing.test(name) || /^(log\??\.?|\w+Log|logger\.\w+)$/.test(name)) return
        // A line of the technical log, which stays English. With a level it is also a notice in the result.
        if (name === "this.write" && node.arguments.length < 3) return
        next = name === "super" || reporting.test(name) ? "call" : null
      } else if (/Property$/.test(node.type) && file.startsWith("src/shared/compliance/frameworks/") && /^(title|name|label|family|theme|id|ref|requirement|statement|version|publisher)$/.test(node.key?.name ?? "")) return
      else if (/Property$/.test(node.type)) return visit(node.value, displayed.test(node.key?.name ?? node.key?.value ?? "") ? "property" : "other")
      // job.progressMessage = `Backing up ${type.label}`
      else if (node.type === "AssignmentExpression" && node.left.type === "MemberExpression") return visit(node.right, displayed.test(node.left.property.name ?? "") ? "property" : null)
      else if (node.type === "ReturnStatement" || (node.type === "ArrowFunctionExpression" && node.body.type !== "BlockStatement")) next = "return"
      else if (node.type === "VariableDeclarator") {
        const value = /^TS(As|Satisfies)/.test(node.init?.type ?? "") ? node.init.expression : node.init
        if (sentencePart.test(node.id.name ?? "") && value) for (const text of parts(value).map(numbered)) collect(found, text, file)
        const type = value?.type ?? ""
        if (/Literal$|^(Array|Object)Expression$/.test(type)) next = "constant"
        else if (type === "ConditionalExpression") next = "return"
      } else if (node.type === "BinaryExpression" && /^[!=]==?$/.test(node.operator)) return [node.left, node.right].forEach((side) => side.type !== "StringLiteral" && visit(side, null))
      else if (/Function/.test(node.type)) next = null
      if (node.type === "CallExpression" && node.callee.name === "say" && node.arguments[0]?.type === "StringLiteral") {
        if (!found.has(node.arguments[0].value)) found.set(node.arguments[0].value, { file, kinds: null })
        node.arguments.slice(1).forEach((argument) => visit(argument, null))
        return
      }
      // The words settingValueText() writes itself.
      if (node.type === "CallExpression" && node.callee.name === "own") {
        for (const text of parts(node.arguments[0]).map(numbered)) collect(found, text, file)
        return
      }
      // Reasons and notes collected in a list are whole sentences.
      if (node.type === "CallExpression" && /\.push$/.test(code.slice(node.callee.start, node.callee.end))) next = "list"
      if (excluded.test(file)) next = null
      else if (compliance.test(file) && !next) next = "content"
      const texts = node.type === "StringLiteral" ? [node.value] : node.type === "TemplateLiteral" ? variants(node).map(numbered) : []
      // A framework note mixes explanations with attribution lines that stay English, so its sentences are matched one by one.
      if (next && file.startsWith("src/shared/compliance/frameworks/")) texts.push(...texts.flatMap((text) => text.split(/(?<=[.!?]) (?=\p{Lu}|\{\{)/u).filter((part) => part !== text).map((part) => { let index = 0; return part.replace(/{{\d+}}/g, () => `{{${++index}}}`) })))
      for (const text of texts) if ((next || (!excluded.test(file) && !internal.test(file) && isSentence(text))) && isText(text, file, next ?? "sentence")) collect(found, text, file)
      if (node.type === "StringLiteral") return
      for (const key in node) {
        if (/^(loc|start|end|extra|\w*Comments|key)$/.test(key)) continue
        const value = node[key]
        const inner = node.type === "TemplateLiteral" ? null : next
        if (Array.isArray(value)) value.forEach((child) => visit(child, inner))
        else if (value && typeof value === "object") visit(value, inner)
      }
    }
    code = readFileSync(resolve(root, file), "utf8")
    visit(parse(code, { sourceType: "module", plugins: ["typescript"] }).program, null)
  }
  for (const dir of ["src/shared", "src/main", "src/portal/app/api", "src/portal/lib"]) {
    for (const entry of readdirSync(resolve(root, dir), { recursive: true }).sort()) {
      const file = `${dir}/${entry.replaceAll("\\", "/")}`
      if (/\.ts$/.test(file) && !file.endsWith(".d.ts")) scan(file)
    }
  }
  scan("src/portal/components/backup/types.ts")
  for (const file of readdirSync(resolve(root, "resources")).filter((name) => name.endsWith(".ps1")).sort()) {
    const header = /^<#[\s\S]*?#>/.exec(readFileSync(resolve(root, "resources", file), "utf8"))?.[0] ?? ""
    for (const part of helpParts(header)) if ("text" in part) collect(found, part.text, "resources/scripts")
  }
  for (const text of typeLabels()) collect(found, text, "src/shared/intune/registry.ts")
  return new Map([...found].map(([text, { file, kinds }]) => [kinds ? text.replace(VALUES, (value, _, index) => `{{${kinds[index - 1] ?? ""}${index}}}`) : text, file]))
}

const words = (text) => text.replace(/{{(label|message)?\d+}}/g, " ").replace(/['’]/g, "").replace(/[^A-Za-z0-9]+/g, " ").trim().toLowerCase().split(" ").filter(Boolean)
const camel = (list) => list.map((word, index) => index ? word[0].toUpperCase() + word.slice(1) : word).join("")

/** Updates the "known" section and keeps the keys of texts that did not change. */
export function updateKnown(english) {
  const { known = {}, ...interfaceTexts } = english
  const keys = new Map(Object.entries(known).flatMap(([group, texts]) => Object.entries(texts).map(([name, text]) => [text, [group, name]])))
  const shown = new Set(Object.values(interfaceTexts).flatMap((section) => Object.values(section)))
  const result = {}
  const pending = []
  for (const [text, file] of knownTexts()) {
    if (shown.has(text)) continue
    const key = keys.get(text)
    if (key) (result[key[0]] ??= {})[key[1]] = text
    else pending.push([text, file])
  }
  for (const [text, file] of pending) {
    const path = file.split("/")
    const area = path[0] === "resources" ? "scripts" : path[1] === "portal" ? "backupApi" : path[2] === "features" ? path[3] : path[2] === "index.ts" ? "app" : path[2]
    const texts = result[camel(area.replace(/\.ts$/, "").split("-"))] ??= {}
    const list = words(text)
    let length = 5
    while (length < list.length && camel(list.slice(0, length)) in texts) length++
    const base = camel(list.slice(0, length)) || "text"
    let name = base
    for (let index = 2; name in texts; index++) name = `${base}${index}`
    texts[name] = text
  }
  const sort = (node) => Object.fromEntries(Object.entries(node).sort(([a], [b]) => a < b ? -1 : 1).map(([key, value]) => [key, typeof value === "string" ? value : sort(value)]))
  return sort({ ...interfaceTexts, known: result })
}
