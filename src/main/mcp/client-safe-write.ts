import { randomUUID } from "node:crypto"
import {
  closeSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs"
import { dirname } from "node:path"
import { applyEdits, modify, parse as mcpParseJsoncText, type ParseError } from "jsonc-parser"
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

export function mcpBackupPathForClientFile(mcpClientFilePath: string): string {
  return `${mcpClientFilePath}.tenuvault.bak`
}

/** Writes bytes so only the current OS user can read them (0600, or a current-user DACL on Windows). */
function mcpWriteOwnerOnlyFile(mcpOwnerOnlyPath: string, mcpOwnerOnlyBytes: Buffer): void {
  const mcpOwnerOnlyTempPath = `${mcpOwnerOnlyPath}.${randomUUID()}.tmp`
  const mcpOwnerOnlyFd = openSync(mcpOwnerOnlyTempPath, "wx", 0o600)
  try {
    try {
      if (process.platform === "win32") restrictWindowsFile(mcpOwnerOnlyTempPath)
      else fchmodSync(mcpOwnerOnlyFd, 0o600)
      writeFileSync(mcpOwnerOnlyFd, mcpOwnerOnlyBytes)
    } finally {
      closeSync(mcpOwnerOnlyFd)
    }
    renameSync(mcpOwnerOnlyTempPath, mcpOwnerOnlyPath)
  } finally {
    rmSync(mcpOwnerOnlyTempPath, { force: true })
  }
}

/**
 * Replaces a client config file atomically. When the file already exists its
 * current bytes are first copied to a single rolling `.tenuvault.bak` with
 * owner-only permissions, because the file may hold other servers' secrets.
 */
export function mcpWriteClientFileAtomically(mcpClientFilePath: string, mcpClientFileText: string): string | null {
  mkdirSync(dirname(mcpClientFilePath), { recursive: true })
  let mcpBackupPath: string | null = null
  if (existsSync(mcpClientFilePath)) {
    mcpBackupPath = mcpBackupPathForClientFile(mcpClientFilePath)
    mcpWriteOwnerOnlyFile(mcpBackupPath, readFileSync(mcpClientFilePath))
  }
  const mcpClientTempPath = `${mcpClientFilePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(mcpClientTempPath, mcpClientFileText, "utf8")
    renameSync(mcpClientTempPath, mcpClientFilePath)
  } finally {
    rmSync(mcpClientTempPath, { force: true })
  }
  return mcpBackupPath
}

function mcpReadClientFileText(mcpClientFilePath: string): string | null {
  if (!existsSync(mcpClientFilePath)) return null
  return readFileSync(mcpClientFilePath, "utf8")
}

function mcpEntryFromUnknownValue(mcpEntryCandidate: unknown): McpClientServerEntry | null {
  if (!mcpEntryCandidate || typeof mcpEntryCandidate !== "object" || Array.isArray(mcpEntryCandidate)) return null
  const mcpEntryRecord = mcpEntryCandidate as Record<string, unknown>
  if (typeof mcpEntryRecord.command !== "string") return null
  const mcpEntryArgs = Array.isArray(mcpEntryRecord.args)
    ? mcpEntryRecord.args.filter((mcpArgCandidate): mcpArgCandidate is string => typeof mcpArgCandidate === "string")
    : []
  return { command: mcpEntryRecord.command, args: mcpEntryArgs }
}

// -- Strict JSON files (Claude Desktop, Claude Code, Cursor, Windsurf) -----

function mcpParseJsonClientFile(mcpJsonFileText: string): Record<string, unknown> | null {
  if (mcpJsonFileText.trim() === "") return {}
  try {
    const mcpParsedJson: unknown = JSON.parse(mcpJsonFileText)
    if (!mcpParsedJson || typeof mcpParsedJson !== "object" || Array.isArray(mcpParsedJson)) return null
    return mcpParsedJson as Record<string, unknown>
  } catch {
    return null
  }
}

export function mcpReadJsonServerEntry(
  mcpJsonFilePath: string, mcpJsonTopLevelKey: string, mcpJsonServerName: string,
): McpClientEntryReadResult {
  const mcpJsonFileText = mcpReadClientFileText(mcpJsonFilePath)
  if (mcpJsonFileText === null) return { exists: false, parseOk: true, entry: null }
  const mcpParsedJson = mcpParseJsonClientFile(mcpJsonFileText)
  if (mcpParsedJson === null) return { exists: true, parseOk: false, entry: null }
  const mcpServersRecord = mcpParsedJson[mcpJsonTopLevelKey]
  if (!mcpServersRecord || typeof mcpServersRecord !== "object" || Array.isArray(mcpServersRecord)) {
    return { exists: true, parseOk: true, entry: null }
  }
  return { exists: true, parseOk: true, entry: mcpEntryFromUnknownValue((mcpServersRecord as Record<string, unknown>)[mcpJsonServerName]) }
}

export function mcpMergeJsonServerEntry(mcpJsonMergeInputs: {
  filePath: string
  topLevelKey: string
  serverName: string
  entry: McpClientServerEntry
}): McpClientFileWriteResult {
  const mcpJsonFileText = mcpReadClientFileText(mcpJsonMergeInputs.filePath)
  const mcpParsedJson = mcpJsonFileText === null ? {} : mcpParseJsonClientFile(mcpJsonFileText)
  if (mcpParsedJson === null) {
    return { ok: false, filePath: mcpJsonMergeInputs.filePath, reason: "unparseable", message: "The existing file is not valid JSON, so TenuVault left it unchanged." }
  }
  const mcpExistingServers = mcpParsedJson[mcpJsonMergeInputs.topLevelKey]
  const mcpServersRecord = mcpExistingServers && typeof mcpExistingServers === "object" && !Array.isArray(mcpExistingServers)
    ? { ...(mcpExistingServers as Record<string, unknown>) } : {}
  mcpServersRecord[mcpJsonMergeInputs.serverName] = { command: mcpJsonMergeInputs.entry.command, args: [...mcpJsonMergeInputs.entry.args] }
  mcpParsedJson[mcpJsonMergeInputs.topLevelKey] = mcpServersRecord
  try {
    const mcpBackupPath = mcpWriteClientFileAtomically(mcpJsonMergeInputs.filePath, `${JSON.stringify(mcpParsedJson, null, 2)}\n`)
    return { ok: true, filePath: mcpJsonMergeInputs.filePath, backupPath: mcpBackupPath }
  } catch {
    return { ok: false, filePath: mcpJsonMergeInputs.filePath, reason: "write_failed", message: "TenuVault could not write the client config file." }
  }
}

export function mcpRemoveJsonServerEntry(mcpJsonRemoveInputs: {
  filePath: string
  topLevelKey: string
  serverName: string
}): McpClientFileWriteResult {
  const mcpJsonFileText = mcpReadClientFileText(mcpJsonRemoveInputs.filePath)
  if (mcpJsonFileText === null) return { ok: true, filePath: mcpJsonRemoveInputs.filePath, backupPath: null }
  const mcpParsedJson = mcpParseJsonClientFile(mcpJsonFileText)
  if (mcpParsedJson === null) {
    return { ok: false, filePath: mcpJsonRemoveInputs.filePath, reason: "unparseable", message: "The existing file is not valid JSON, so TenuVault left it unchanged." }
  }
  const mcpExistingServers = mcpParsedJson[mcpJsonRemoveInputs.topLevelKey]
  if (mcpExistingServers && typeof mcpExistingServers === "object" && !Array.isArray(mcpExistingServers)) {
    const mcpServersRecord = { ...(mcpExistingServers as Record<string, unknown>) }
    if (!(mcpJsonRemoveInputs.serverName in mcpServersRecord)) {
      return { ok: true, filePath: mcpJsonRemoveInputs.filePath, backupPath: null }
    }
    delete mcpServersRecord[mcpJsonRemoveInputs.serverName]
    mcpParsedJson[mcpJsonRemoveInputs.topLevelKey] = mcpServersRecord
  } else {
    return { ok: true, filePath: mcpJsonRemoveInputs.filePath, backupPath: null }
  }
  try {
    const mcpBackupPath = mcpWriteClientFileAtomically(mcpJsonRemoveInputs.filePath, `${JSON.stringify(mcpParsedJson, null, 2)}\n`)
    return { ok: true, filePath: mcpJsonRemoveInputs.filePath, backupPath: mcpBackupPath }
  } catch {
    return { ok: false, filePath: mcpJsonRemoveInputs.filePath, reason: "write_failed", message: "TenuVault could not write the client config file." }
  }
}

// -- JSONC files (VS Code user mcp.json, top-level "servers") --------------

const MCP_JSONC_FORMATTING = { tabSize: 2, insertSpaces: true, eol: "\n" } as const

function mcpParseJsoncClientFile(mcpJsoncFileText: string): { value: Record<string, unknown> } | null {
  if (mcpJsoncFileText.trim() === "") return { value: {} }
  const mcpJsoncErrors: ParseError[] = []
  const mcpParsedJsonc: unknown = mcpParseJsoncText(mcpJsoncFileText, mcpJsoncErrors, {
    allowTrailingComma: true, disallowComments: false, allowEmptyContent: false,
  })
  if (mcpJsoncErrors.length > 0) return null
  if (!mcpParsedJsonc || typeof mcpParsedJsonc !== "object" || Array.isArray(mcpParsedJsonc)) return null
  return { value: mcpParsedJsonc as Record<string, unknown> }
}

export function mcpReadJsoncServerEntry(
  mcpJsoncFilePath: string, mcpJsoncTopLevelKey: string, mcpJsoncServerName: string,
): McpClientEntryReadResult {
  const mcpJsoncFileText = mcpReadClientFileText(mcpJsoncFilePath)
  if (mcpJsoncFileText === null) return { exists: false, parseOk: true, entry: null }
  const mcpParsedJsonc = mcpParseJsoncClientFile(mcpJsoncFileText)
  if (mcpParsedJsonc === null) return { exists: true, parseOk: false, entry: null }
  const mcpServersRecord = mcpParsedJsonc.value[mcpJsoncTopLevelKey]
  if (!mcpServersRecord || typeof mcpServersRecord !== "object" || Array.isArray(mcpServersRecord)) {
    return { exists: true, parseOk: true, entry: null }
  }
  return { exists: true, parseOk: true, entry: mcpEntryFromUnknownValue((mcpServersRecord as Record<string, unknown>)[mcpJsoncServerName]) }
}

export function mcpMergeJsoncServerEntry(mcpJsoncMergeInputs: {
  filePath: string
  topLevelKey: string
  serverName: string
  entry: McpClientServerEntry
}): McpClientFileWriteResult {
  const mcpJsoncFileText = mcpReadClientFileText(mcpJsoncMergeInputs.filePath)
  if (mcpJsoncFileText !== null && mcpParseJsoncClientFile(mcpJsoncFileText) === null) {
    return { ok: false, filePath: mcpJsoncMergeInputs.filePath, reason: "unparseable", message: "The existing file could not be read as JSONC, so TenuVault left it unchanged." }
  }
  const mcpJsoncBaseText = mcpJsoncFileText === null || mcpJsoncFileText.trim() === "" ? "{}\n" : mcpJsoncFileText
  const mcpJsoncEdits = modify(mcpJsoncBaseText, [mcpJsoncMergeInputs.topLevelKey, mcpJsoncMergeInputs.serverName],
    { command: mcpJsoncMergeInputs.entry.command, args: [...mcpJsoncMergeInputs.entry.args] },
    { formattingOptions: MCP_JSONC_FORMATTING })
  try {
    const mcpBackupPath = mcpWriteClientFileAtomically(mcpJsoncMergeInputs.filePath, applyEdits(mcpJsoncBaseText, mcpJsoncEdits))
    return { ok: true, filePath: mcpJsoncMergeInputs.filePath, backupPath: mcpBackupPath }
  } catch {
    return { ok: false, filePath: mcpJsoncMergeInputs.filePath, reason: "write_failed", message: "TenuVault could not write the client config file." }
  }
}

export function mcpRemoveJsoncServerEntry(mcpJsoncRemoveInputs: {
  filePath: string
  topLevelKey: string
  serverName: string
}): McpClientFileWriteResult {
  const mcpJsoncFileText = mcpReadClientFileText(mcpJsoncRemoveInputs.filePath)
  if (mcpJsoncFileText === null) return { ok: true, filePath: mcpJsoncRemoveInputs.filePath, backupPath: null }
  if (mcpParseJsoncClientFile(mcpJsoncFileText) === null) {
    return { ok: false, filePath: mcpJsoncRemoveInputs.filePath, reason: "unparseable", message: "The existing file could not be read as JSONC, so TenuVault left it unchanged." }
  }
  if (mcpReadJsoncServerEntry(mcpJsoncRemoveInputs.filePath, mcpJsoncRemoveInputs.topLevelKey, mcpJsoncRemoveInputs.serverName).entry === null) {
    return { ok: true, filePath: mcpJsoncRemoveInputs.filePath, backupPath: null }
  }
  const mcpJsoncEdits = modify(mcpJsoncFileText, [mcpJsoncRemoveInputs.topLevelKey, mcpJsoncRemoveInputs.serverName],
    undefined, { formattingOptions: MCP_JSONC_FORMATTING })
  try {
    const mcpBackupPath = mcpWriteClientFileAtomically(mcpJsoncRemoveInputs.filePath, applyEdits(mcpJsoncFileText, mcpJsoncEdits))
    return { ok: true, filePath: mcpJsoncRemoveInputs.filePath, backupPath: mcpBackupPath }
  } catch {
    return { ok: false, filePath: mcpJsoncRemoveInputs.filePath, reason: "write_failed", message: "TenuVault could not write the client config file." }
  }
}

// -- TOML files (Codex ~/.codex/config.toml, [mcp_servers.<name>]) ---------
// Targeted line edits only, so comments and unrelated tables stay untouched.

export function mcpTomlBasicString(mcpTomlRawText: string): string {
  const mcpTomlEscaped = mcpTomlRawText
    .replace(/\\/g, "\\\\").replace(/"/g, '\\"')
    .replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")
  return `"${mcpTomlEscaped}"`
}

export function mcpTomlTableHeaderForServer(mcpTomlServerName: string): string {
  return `[mcp_servers.${mcpTomlServerName}]`
}

export function mcpTomlSnippetForServer(mcpTomlServerName: string, mcpTomlEntry: McpClientServerEntry): string {
  const mcpTomlArgsText = mcpTomlEntry.args.map(mcpTomlBasicString).join(", ")
  return `${mcpTomlTableHeaderForServer(mcpTomlServerName)}\ncommand = ${mcpTomlBasicString(mcpTomlEntry.command)}\nargs = [${mcpTomlArgsText}]\n`
}

function mcpTomlNormalizedHeader(mcpTomlHeaderInner: string): string {
  return mcpTomlHeaderInner.split(".").map(mcpTomlKeyPart => mcpTomlKeyPart.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")).join(".")
}

interface McpTomlScanResult {
  valid: boolean
  lines: string[]
  /** Line index of the target table header, or -1. */
  targetHeader: number
  /** First line index after the target table body (next header or EOF). */
  targetEnd: number
}

function mcpScanTomlClientFile(mcpTomlFileText: string, mcpTomlServerName: string): McpTomlScanResult {
  const mcpTomlLines = mcpTomlFileText.split(/\r?\n/)
  const mcpTomlTargetKey = `mcp_servers.${mcpTomlServerName}`
  let mcpTomlHeaderIndex = -1
  let mcpTomlHeaderCount = 0
  let mcpTomlTargetEnd = mcpTomlLines.length
  for (let mcpTomlLineIndex = 0; mcpTomlLineIndex < mcpTomlLines.length; mcpTomlLineIndex++) {
    const mcpTomlTrimmedLine = mcpTomlLines[mcpTomlLineIndex]!.trim()
    if (!mcpTomlTrimmedLine.startsWith("[")) continue
    const mcpTomlArrayHeader = /^\[\[([^\]]+)\]\]\s*(?:#.*)?$/.exec(mcpTomlTrimmedLine)
    const mcpTomlTableHeader = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(mcpTomlTrimmedLine)
    if (!mcpTomlArrayHeader && !mcpTomlTableHeader) return { valid: false, lines: mcpTomlLines, targetHeader: -1, targetEnd: mcpTomlLines.length }
    // An array-of-tables or inline mcp_servers table conflicts with a plain table edit.
    if (mcpTomlArrayHeader && mcpTomlNormalizedHeader(mcpTomlArrayHeader[1]!) === mcpTomlTargetKey) {
      return { valid: false, lines: mcpTomlLines, targetHeader: -1, targetEnd: mcpTomlLines.length }
    }
    if (mcpTomlHeaderIndex >= 0 && mcpTomlLineIndex > mcpTomlHeaderIndex && mcpTomlTargetEnd === mcpTomlLines.length) {
      mcpTomlTargetEnd = mcpTomlLineIndex
    }
    if (mcpTomlTableHeader && mcpTomlNormalizedHeader(mcpTomlTableHeader[1]!) === mcpTomlTargetKey) {
      mcpTomlHeaderCount++
      mcpTomlHeaderIndex = mcpTomlLineIndex
      mcpTomlTargetEnd = mcpTomlLines.length
    }
  }
  if (mcpTomlHeaderCount > 1) return { valid: false, lines: mcpTomlLines, targetHeader: -1, targetEnd: mcpTomlLines.length }
  return { valid: true, lines: mcpTomlLines, targetHeader: mcpTomlHeaderIndex, targetEnd: mcpTomlTargetEnd }
}

function mcpParseTomlStringValue(mcpTomlValueText: string): string | null {
  const mcpTomlTrimmedValue = mcpTomlValueText.trim()
  if (mcpTomlTrimmedValue.startsWith("'") && mcpTomlTrimmedValue.endsWith("'") && mcpTomlTrimmedValue.length >= 2) {
    return mcpTomlTrimmedValue.slice(1, -1)
  }
  if (!mcpTomlTrimmedValue.startsWith('"')) return null
  try {
    const mcpTomlParsedValue: unknown = JSON.parse(mcpTomlTrimmedValue)
    return typeof mcpTomlParsedValue === "string" ? mcpTomlParsedValue : null
  } catch {
    return null
  }
}

function mcpParseTomlStringArray(mcpTomlValueText: string): string[] {
  const mcpTomlArrayItems: string[] = []
  const mcpTomlStringPattern = /"((?:\\.|[^"\\])*)"|'([^']*)'/g
  let mcpTomlStringMatch: RegExpExecArray | null
  while ((mcpTomlStringMatch = mcpTomlStringPattern.exec(mcpTomlValueText)) !== null) {
    if (mcpTomlStringMatch[2] !== undefined) mcpTomlArrayItems.push(mcpTomlStringMatch[2])
    else {
      const mcpTomlUnescaped = mcpParseTomlStringValue(`"${mcpTomlStringMatch[1]!}"`)
      if (mcpTomlUnescaped !== null) mcpTomlArrayItems.push(mcpTomlUnescaped)
    }
  }
  return mcpTomlArrayItems
}

export function mcpReadTomlServerEntry(mcpTomlFilePath: string, mcpTomlServerName: string): McpClientEntryReadResult {
  const mcpTomlFileText = mcpReadClientFileText(mcpTomlFilePath)
  if (mcpTomlFileText === null) return { exists: false, parseOk: true, entry: null }
  const mcpTomlScan = mcpScanTomlClientFile(mcpTomlFileText, mcpTomlServerName)
  if (!mcpTomlScan.valid) return { exists: true, parseOk: false, entry: null }
  if (mcpTomlScan.targetHeader < 0) return { exists: true, parseOk: true, entry: null }
  let mcpTomlCommand: string | null = null
  let mcpTomlArgs: string[] = []
  for (let mcpTomlLineIndex = mcpTomlScan.targetHeader + 1; mcpTomlLineIndex < mcpTomlScan.targetEnd; mcpTomlLineIndex++) {
    const mcpTomlLine = mcpTomlScan.lines[mcpTomlLineIndex]!
    const mcpTomlCommandMatch = /^\s*command\s*=\s*(.+?)\s*$/.exec(mcpTomlLine)
    if (mcpTomlCommandMatch) mcpTomlCommand = mcpParseTomlStringValue(mcpTomlCommandMatch[1]!.replace(/\s+#.*$/, ""))
    const mcpTomlArgsMatch = /^\s*args\s*=\s*(\[.*)$/.exec(mcpTomlLine)
    if (mcpTomlArgsMatch) {
      let mcpTomlArrayText = mcpTomlArgsMatch[1]!
      let mcpTomlArrayEndIndex = mcpTomlLineIndex
      while (!mcpTomlArrayText.includes("]") && mcpTomlArrayEndIndex + 1 < mcpTomlScan.targetEnd) {
        mcpTomlArrayEndIndex++
        mcpTomlArrayText += `\n${mcpTomlScan.lines[mcpTomlArrayEndIndex]!}`
      }
      mcpTomlArgs = mcpParseTomlStringArray(mcpTomlArrayText)
      mcpTomlLineIndex = mcpTomlArrayEndIndex
    }
  }
  if (mcpTomlCommand === null) return { exists: true, parseOk: true, entry: null }
  return { exists: true, parseOk: true, entry: { command: mcpTomlCommand, args: mcpTomlArgs } }
}

export function mcpUpsertTomlServerEntry(mcpTomlUpsertInputs: {
  filePath: string
  serverName: string
  entry: McpClientServerEntry
}): McpClientFileWriteResult {
  const mcpTomlFileText = mcpReadClientFileText(mcpTomlUpsertInputs.filePath)
  const mcpTomlSnippetText = mcpTomlSnippetForServer(mcpTomlUpsertInputs.serverName, mcpTomlUpsertInputs.entry)
  if (mcpTomlFileText === null) {
    try {
      const mcpBackupPath = mcpWriteClientFileAtomically(mcpTomlUpsertInputs.filePath, mcpTomlSnippetText)
      return { ok: true, filePath: mcpTomlUpsertInputs.filePath, backupPath: mcpBackupPath }
    } catch {
      return { ok: false, filePath: mcpTomlUpsertInputs.filePath, reason: "write_failed", message: "TenuVault could not write the client config file." }
    }
  }
  const mcpTomlScan = mcpScanTomlClientFile(mcpTomlFileText, mcpTomlUpsertInputs.serverName)
  if (!mcpTomlScan.valid) {
    return { ok: false, filePath: mcpTomlUpsertInputs.filePath, reason: "unparseable", message: "The existing TOML file could not be edited safely, so TenuVault left it unchanged." }
  }
  const mcpTomlCommandLine = `command = ${mcpTomlBasicString(mcpTomlUpsertInputs.entry.command)}`
  const mcpTomlArgsLine = `args = [${mcpTomlUpsertInputs.entry.args.map(mcpTomlBasicString).join(", ")}]`
  let mcpTomlNextText: string
  if (mcpTomlScan.targetHeader < 0) {
    const mcpTomlSeparator = mcpTomlFileText === "" || mcpTomlFileText.endsWith("\n\n") ? "" : mcpTomlFileText.endsWith("\n") ? "\n" : "\n\n"
    mcpTomlNextText = `${mcpTomlFileText}${mcpTomlSeparator}${mcpTomlSnippetText}`
  } else {
    const mcpTomlLines = [...mcpTomlScan.lines]
    let mcpTomlSawCommand = false
    let mcpTomlSawArgs = false
    for (let mcpTomlLineIndex = mcpTomlScan.targetHeader + 1; mcpTomlLineIndex < mcpTomlScan.targetEnd; mcpTomlLineIndex++) {
      if (/^\s*command\s*=/.test(mcpTomlLines[mcpTomlLineIndex]!)) { mcpTomlLines[mcpTomlLineIndex] = mcpTomlCommandLine; mcpTomlSawCommand = true }
    }
    for (let mcpTomlLineIndex = mcpTomlScan.targetHeader + 1; mcpTomlLineIndex < mcpTomlScan.targetEnd; mcpTomlLineIndex++) {
      if (/^\s*args\s*=/.test(mcpTomlLines[mcpTomlLineIndex]!)) {
        // Collapse a multi-line array into the single replacement line.
        let mcpTomlArrayEndIndex = mcpTomlLineIndex
        while (!mcpTomlLines[mcpTomlArrayEndIndex]!.includes("]") && mcpTomlArrayEndIndex + 1 < mcpTomlScan.targetEnd) mcpTomlArrayEndIndex++
        mcpTomlLines.splice(mcpTomlLineIndex, mcpTomlArrayEndIndex - mcpTomlLineIndex + 1, mcpTomlArgsLine)
        mcpTomlSawArgs = true
        break
      }
    }
    const mcpTomlMissingLines: string[] = []
    if (!mcpTomlSawCommand) mcpTomlMissingLines.push(mcpTomlCommandLine)
    if (!mcpTomlSawArgs) mcpTomlMissingLines.push(mcpTomlArgsLine)
    if (mcpTomlMissingLines.length > 0) {
      const mcpTomlRescan = mcpScanTomlClientFile(mcpTomlLines.join("\n"), mcpTomlUpsertInputs.serverName)
      mcpTomlLines.splice(mcpTomlRescan.targetEnd, 0, ...mcpTomlMissingLines)
    }
    mcpTomlNextText = mcpTomlLines.join("\n")
    if (!mcpTomlNextText.endsWith("\n")) mcpTomlNextText += "\n"
  }
  try {
    const mcpBackupPath = mcpWriteClientFileAtomically(mcpTomlUpsertInputs.filePath, mcpTomlNextText)
    return { ok: true, filePath: mcpTomlUpsertInputs.filePath, backupPath: mcpBackupPath }
  } catch {
    return { ok: false, filePath: mcpTomlUpsertInputs.filePath, reason: "write_failed", message: "TenuVault could not write the client config file." }
  }
}

export function mcpRemoveTomlServerEntry(mcpTomlRemoveInputs: {
  filePath: string
  serverName: string
}): McpClientFileWriteResult {
  const mcpTomlFileText = mcpReadClientFileText(mcpTomlRemoveInputs.filePath)
  if (mcpTomlFileText === null) return { ok: true, filePath: mcpTomlRemoveInputs.filePath, backupPath: null }
  const mcpTomlScan = mcpScanTomlClientFile(mcpTomlFileText, mcpTomlRemoveInputs.serverName)
  if (!mcpTomlScan.valid) {
    return { ok: false, filePath: mcpTomlRemoveInputs.filePath, reason: "unparseable", message: "The existing TOML file could not be edited safely, so TenuVault left it unchanged." }
  }
  if (mcpTomlScan.targetHeader < 0) return { ok: true, filePath: mcpTomlRemoveInputs.filePath, backupPath: null }
  const mcpTomlKeptLines = [
    ...mcpTomlScan.lines.slice(0, mcpTomlScan.targetHeader),
    ...mcpTomlScan.lines.slice(mcpTomlScan.targetEnd),
  ]
  let mcpTomlNextText = mcpTomlKeptLines.join("\n").replace(/\n{3,}/g, "\n\n")
  if (mcpTomlNextText !== "" && !mcpTomlNextText.endsWith("\n")) mcpTomlNextText += "\n"
  try {
    const mcpBackupPath = mcpWriteClientFileAtomically(mcpTomlRemoveInputs.filePath, mcpTomlNextText)
    return { ok: true, filePath: mcpTomlRemoveInputs.filePath, backupPath: mcpBackupPath }
  } catch {
    return { ok: false, filePath: mcpTomlRemoveInputs.filePath, reason: "write_failed", message: "TenuVault could not write the client config file." }
  }
}
