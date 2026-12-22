import { randomUUID } from "node:crypto"
import {
  closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs"
import { dirname } from "node:path"
import { applyEdits, createScanner, modify, parseTree, type Node, type ParseError } from "jsonc-parser"
import { parseTOML, type AST } from "toml-eslint-parser"
import { restrictWindowsFile } from "./runtime-file"

export interface McpClientServerEntry {
  command: string
  args: string[]
}

export type McpClientFileWriteResult =
  | { ok: true; filePath: string; backupPath: string | null }
  | { ok: false; filePath: string; reason: "unparseable" | "write_failed"; message: string }

export interface McpClientEntryReadResult {
  exists: boolean
  parseOk: boolean
  entry: McpClientServerEntry | null
}

type ServerKey = { filePath: string; serverName: string }
type JsonKey = ServerKey & {
  topLevelKey: string
  /** Defaults for a new server only. Repair never widens the user's tool allowlist. */
  defaults?: { type: "local" | "stdio"; tools?: string[]; timeout?: number }
}
type Install = { entry: McpClientServerEntry }
type ParsedFile = {
  entry: McpClientServerEntry | null
  edit: (entry: McpClientServerEntry | null) => string
}
type Parser = (text: string) => ParsedFile

export function mcpBackupPathForClientFile(filePath: string): string {
  return `${filePath}.tenuvault.bak`
}

// Both the replacement and the backup may contain secrets for unrelated servers.
// Apply the DACL before writing any bytes, including to a temporary file.
export function writeOwnerOnly(path: string, bytes: Buffer): void {
  const temp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temp, "wx", 0o600)
  try {
    try {
      if (process.platform === "win32") restrictWindowsFile(temp)
      else fchmodSync(fd, 0o600)
      writeFileSync(fd, bytes)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function readFile(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return null
  // Do not block main on a pipe, follow a symlink, or replace a managed link.
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error("Unsupported config file.")
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
}

export function mcpBackUpClientFile(path: string): string | null {
  const text = readFile(path)
  if (text === null) return null
  const backupPath = mcpBackupPathForClientFile(path)
  writeOwnerOnly(backupPath, Buffer.from(text))
  return backupPath
}

export function mcpWriteClientFileAtomically(path: string, text: string, expected?: string | null): string | null {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  if (expected !== undefined && readFile(path) !== expected) throw new Error("Config changed during setup.")
  const backupPath = mcpBackUpClientFile(path)
  writeOwnerOnly(path, Buffer.from(text))
  return backupPath
}

function assertSafe(condition: unknown): asserts condition {
  if (!condition) throw new Error("Cannot safely edit this client configuration.")
}

function checkOwnership(serverName: string, entry: McpClientServerEntry | null): void {
  if (!entry || !["tenuvault", "tenuvault-lab"].includes(serverName)) return
  // A URL or a different command under the same name is a manual configuration.
  assertSafe(/(?:^|[\\/])tenuvault-mcp(?:\.exe)?$/i.test(entry.command))
}

function readEntry({ filePath, serverName }: ServerKey, parse: Parser): McpClientEntryReadResult {
  try {
    const text = readFile(filePath)
    if (text === null) return { exists: false, parseOk: true, entry: null }
    const { entry } = parse(text.replace(/^\uFEFF/, ""))
    checkOwnership(serverName, entry)
    return { exists: true, parseOk: true, entry }
  } catch {
    return { exists: true, parseOk: false, entry: null }
  }
}

function editEntry({ filePath, serverName }: ServerKey, parse: Parser, entry: McpClientServerEntry | null): McpClientFileWriteResult {
  let original: string | null
  let next: string
  try {
    original = readFile(filePath)
    const bom = original?.startsWith("\uFEFF") ? "\uFEFF" : ""
    const current = parse(original?.slice(bom.length) ?? "")
    checkOwnership(serverName, current.entry)
    if (!current.entry && !entry) return { ok: true, filePath, backupPath: null }
    next = current.edit(entry)
    assertSafe(JSON.stringify(parse(next).entry) === JSON.stringify(entry))
    next = bom + next
    if (next === original) return { ok: true, filePath, backupPath: null }
  } catch {
    return {
      ok: false, filePath, reason: "unparseable",
      message: "TenuVault could not safely edit this file. Check its format and any existing entry with the same name.",
    }
  }
  try {
    return { ok: true, filePath, backupPath: mcpWriteClientFileAtomically(filePath, next, original) }
  } catch {
    return { ok: false, filePath, reason: "write_failed", message: "Could not save the client configuration. Check file permissions and retry." }
  }
}

// Work with syntax trees so we can detect ambiguous keys and leave comments,
// large numeric literals, unrelated client options and other servers intact.
function property(node: Node | undefined, key: string): Node | undefined {
  if (!node) return undefined
  assertSafe(node.type === "object")
  const matches = node.children?.filter(child => child.children?.[0]?.value === key) ?? []
  assertSafe(matches.length <= 1)
  return matches[0]?.children?.[1]
}

// jsonc-parser's default delete range can swallow comments belonging to
// adjacent servers. Remove only the property and one separator token.
function removeJsonProperty(source: string, value: Node): string {
  const prop = value.parent
  const siblings = prop?.parent?.children
  assertSafe(prop && siblings)
  const index = siblings.indexOf(prop)
  const edits = [{ offset: prop.offset, length: prop.length, content: "" }]
  const scanner = createScanner(source, true)
  scanner.setPosition(prop.offset + prop.length)
  scanner.scan()
  const atComma = () => source[scanner.getTokenOffset()] === ","
  if (!atComma() && index > 0) {
    const previous = siblings[index - 1]!
    scanner.setPosition(previous.offset + previous.length)
    scanner.scan()
    assertSafe(atComma())
  }
  if (atComma()) edits.push({ offset: scanner.getTokenOffset(), length: 1, content: "" })
  return applyEdits(source, edits)
}

function jsonParser({ topLevelKey, serverName, defaults }: JsonKey, comments: boolean): Parser {
  return text => {
    const source = text.trim() ? text : "{}\n"
    const errors: ParseError[] = []
    const root = parseTree(source, errors, { allowTrailingComma: comments, disallowComments: !comments })
    assertSafe(root && errors.length === 0)
    const server = property(property(root, topLevelKey), serverName)
    let entry: McpClientServerEntry | null = null
    if (server) {
      const command = property(server, "command")
      const args = property(server, "args")
      const type = property(server, "type")
      const transport = property(server, "transport")
      assertSafe(!transport || transport.value === "stdio")
      assertSafe(!type || type.value === "local" || type.value === "stdio")
      assertSafe(command?.type === "string" && !property(server, "url") && !property(server, "serverUrl"))
      assertSafe(!args || (args.type === "array" && args.children?.every(arg => arg.type === "string")))
      entry = { command: command.value, args: args?.children?.map(arg => arg.value) ?? [] }
    }
    return {
      entry,
      edit: next => {
        const path = [topLevelKey, serverName]
        const options = { formattingOptions: { tabSize: 2, insertSpaces: true, eol: source.includes("\r\n") ? "\r\n" : "\n" } }
        const set = (base: string, keys: string[], value: unknown) => applyEdits(base, modify(base, keys, value, options))
        if (!next && server) return removeJsonProperty(source, server)
        if (!next || !server) return set(source, path, next ? { ...defaults, ...next } : undefined)
        return set(set(source, [...path, "command"], next.command), [...path, "args"], next.args)
      },
    }
  }
}

function readJson(filePath: string, topLevelKey: string, serverName: string, comments: boolean) {
  const key = { filePath, topLevelKey, serverName }
  return readEntry(key, jsonParser(key, comments))
}

export function mcpReadJsonServerEntry(filePath: string, topLevelKey: string, serverName: string) {
  return readJson(filePath, topLevelKey, serverName, false)
}

export function mcpReadJsoncServerEntry(filePath: string, topLevelKey: string, serverName: string) {
  return readJson(filePath, topLevelKey, serverName, true)
}

export function mcpMergeJsonServerEntry(input: JsonKey & Install) {
  return editEntry(input, jsonParser(input, false), input.entry)
}

export function mcpMergeJsoncServerEntry(input: JsonKey & Install) {
  return editEntry(input, jsonParser(input, true), input.entry)
}

export function mcpRemoveJsonServerEntry(input: JsonKey) {
  return editEntry(input, jsonParser(input, false), null)
}

export function mcpRemoveJsoncServerEntry(input: JsonKey) {
  return editEntry(input, jsonParser(input, true), null)
}

export function mcpTomlBasicString(text: string): string {
  return JSON.stringify(text).replaceAll(String.fromCharCode(127), "\\u007f")
}

export function mcpTomlTableHeaderForServer(serverName: string): string {
  return `[mcp_servers.${serverName}]`
}

function tomlArgs(entry: McpClientServerEntry): string {
  return `[${entry.args.map(mcpTomlBasicString).join(", ")}]`
}

export function mcpTomlSnippetForServer(serverName: string, entry: McpClientServerEntry): string {
  return `${mcpTomlTableHeaderForServer(serverName)}\ncommand = ${mcpTomlBasicString(entry.command)}\nargs = ${tomlArgs(entry)}\n`
}

function keyParts(node: AST.TOMLKeyValue): string[] {
  return node.key.keys.map(key => key.type === "TOMLBare" ? key.name : key.value)
}

function tomlString(node: AST.TOMLContentNode | undefined): string {
  assertSafe(node?.type === "TOMLValue" && node.kind === "string")
  return node.value
}

function tomlParser(serverName: string): Parser {
  return source => {
    const tables: AST.TOMLTable[] = []
    for (const node of parseTOML(source, { tomlVersion: "1.0" }).body[0].body) {
      // Inline and dotted declarations require restructuring the user's file.
      // Offer manual setup instead. Never guess table boundaries from lines.
      if (node.type === "TOMLKeyValue") {
        const [root, child] = keyParts(node)
        assertSafe(root !== "mcp_servers" || (child !== undefined && child !== serverName))
      } else if (node.resolvedKey[0] === "mcp_servers") {
        const child = node.resolvedKey[1]
        assertSafe(typeof child !== "number")
        if (child === undefined) assertSafe(!node.body.some(pair => keyParts(pair)[0] === serverName))
        if (child === serverName) tables.push(node)
      }
    }
    const table = tables.find(node => node.resolvedKey.length === 2)
    const eol = source.includes("\r\n") ? "\r\n" : "\n"
    if (!table) {
      assertSafe(!tables.length)
      return {
        entry: null,
        edit: next => {
          assertSafe(next)
          const separator = !source || source.endsWith(eol + eol) ? "" : source.endsWith(eol) ? eol : eol + eol
          return source + separator + mcpTomlSnippetForServer(serverName, next).replaceAll("\n", eol)
        },
      }
    }
    const value = (name: string) => table.body.find(pair => pair.key.keys.length === 1 && keyParts(pair)[0] === name)?.value
    const command = value("command")
    const argsNode = value("args")
    const args = argsNode?.type === "TOMLArray" ? argsNode : undefined
    assertSafe(command && !value("url") && (!argsNode || args))
    return {
      entry: { command: tomlString(command), args: args?.elements.map(tomlString) ?? [] },
      edit: next => {
        const edits: { range: AST.Range; text: string }[] = []
        if (!next) {
          for (const { range } of tables) edits.push({ range, text: "" })
        } else {
          edits.push({ range: command.range, text: mcpTomlBasicString(next.command) })
          if (args) {
            if (JSON.stringify(args.elements.map(tomlString)) !== JSON.stringify(next.args)) {
              edits.push({ range: args.range, text: tomlArgs(next) })
            }
          } else {
            const start = table.body[0]!.range[0]
            edits.push({ range: [start, start], text: `args = ${tomlArgs(next)}${eol}` })
          }
        }
        let result = source
        for (const { range: [start, end], text } of edits.sort((a, b) => b.range[0] - a.range[0])) {
          result = result.slice(0, start) + text + result.slice(end)
        }
        return result
      },
    }
  }
}

export function mcpReadTomlServerEntry(filePath: string, serverName: string) {
  return readEntry({ filePath, serverName }, tomlParser(serverName))
}

export function mcpUpsertTomlServerEntry(input: ServerKey & Install) {
  return editEntry(input, tomlParser(input.serverName), input.entry)
}

export function mcpRemoveTomlServerEntry(input: ServerKey) {
  return editEntry(input, tomlParser(input.serverName), null)
}
