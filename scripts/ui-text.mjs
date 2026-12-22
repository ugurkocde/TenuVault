// Finds English interface text that is not in the translation catalogs. See docs/localization.md.
import { parse } from "@babel/parser"
import { readFileSync, readdirSync } from "node:fs"
import { relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
// Server code, stored records and restore adapters shared with the main process keep English.
const excluded = /^src\/portal\/(app\/api|lib\/(audit|policies|storage))\/|^src\/renderer\/lib\/i18n\.tsx$/
const displayAttribute = /^(title|placeholder|label|description|alt|aria-(label|description|valuetext|roledescription)|heading|subtitle|message|body|text|hint|tooltip|caption|summary|\w*(Label|Text|Title|Description)|detail|note|action|reason|error|help|copy|prefix|suffix|noun)$/
const translator = /^(ui|uiText|uiSource|uiKnown|plural)$/
const hasWord = (text) => /[A-Za-z]{2}/.test(text)
const isProse = (text) => hasWord(text) && (/\s/.test(text.trim()) || /^[A-Z][a-z]+/.test(text.trim()))
const isSentence = (text) => /^[A-Z]/.test(text.trim()) && /\s/.test(text.trim()) && hasWord(text)

export function uiFiles() {
  return ["src/renderer", "src/portal"].flatMap((dir) => readdirSync(resolve(root, dir), { recursive: true })
    .map((file) => `${dir}/${file.replaceAll("\\", "/")}`))
    .filter((file) => /\.tsx?$/.test(file) && !file.endsWith(".d.ts") && !excluded.test(file)).sort()
}

export function hardcodedText(code, file = "file.tsx") {
  if (/i18n-ignore-file:/.test(code)) return []
  const lines = code.split("\n")
  const found = []
  const ast = parse(code, { sourceType: "module", plugins: ["typescript", ...(file.endsWith("x") ? ["jsx"] : [])] })
  const add = (node, text) => {
    const line = node.loc.start.line
    // "i18n-ignore: reason" on the same line or the line above keeps text that is data, not interface copy.
    if (/i18n-ignore:/.test(lines[line - 1]) || /i18n-ignore:/.test(lines[line - 2] ?? "")) return
    found.push({ file, line, text: text.replace(/\s+/g, " ").trim().slice(0, 160) })
  }
  const visit = (node, context) => {
    if (!node || typeof node.type !== "string") return
    if (/^(TS|ImportDeclaration|ExportAllDeclaration)/.test(node.type) && !/^TS(As|NonNull|Satisfies)/.test(node.type)) return
    let next = context
    if (/^(Optional)?CallExpression$/.test(node.type)) {
      if (translator.test(node.callee.name ?? "")) return node.arguments.slice(1).forEach((argument) => visit(argument, null))
      if (node.callee.object?.name === "console") return
      if (context !== "class") next = null
    }
    if (/Function/.test(node.type)) next = null
    if (node.type === "JSXText") return hasWord(node.value) ? add(node, node.value) : undefined
    if (node.type === "JSXElement" && node.openingElement.name.name === "UiText") {
      for (const attribute of node.openingElement.attributes) if (attribute.name?.name !== "text") visit(attribute.value, null)
      return
    }
    if (node.type === "JSXAttribute") {
      const name = typeof node.name.name === "string" ? node.name.name : ""
      next = displayAttribute.test(name) ? "display" : name === "className" ? "class" : "data"
    } else if (node.type === "JSXExpressionContainer" && (context === null || context === "child")) next = "child"
    else if (node.type === "JSXElement" || node.type === "JSXFragment") next = null
    if (node.type === "BinaryExpression" && /^[!=]==?$/.test(node.operator)) next = "data"
    const text = node.type === "StringLiteral" ? node.value
      : node.type === "TemplateLiteral" ? node.quasis.map((quasi) => quasi.value.cooked).join(" ") : null
    if (text !== null && next !== "class" && next !== "data"
      && (next === "display" || next === "child" ? isProse(text) : isSentence(text))) {
      add(node, node.type === "StringLiteral" ? text : code.slice(node.start, node.end))
    }
    for (const key in node) {
      if (/^(loc|start|end|extra|\w*Comments|typeAnnotation|type(Parameters|Arguments)|returnType)$/.test(key)) continue
      const value = node[key]
      if (Array.isArray(value)) value.forEach((child) => visit(child, next))
      else if (value && typeof value === "object") visit(value, next)
    }
  }
  visit(ast.program, null)
  return found
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const wanted = process.argv.slice(2).map((path) => relative(root, resolve(path)))
  const files = uiFiles().filter((file) => !wanted.length || wanted.some((path) => file === path || file.startsWith(`${path}/`)))
  const found = files.flatMap((file) => hardcodedText(readFileSync(resolve(root, file), "utf8"), file))
  for (const entry of found) console.log(`${entry.file}:${entry.line}  ${entry.text}`)
  console.log(`${found.length} hardcoded texts in ${files.length} files`)
  if (found.length) process.exitCode = 1
}
