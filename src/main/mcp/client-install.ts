import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { promisify } from "node:util"
import type { McpClientId, McpInstallResult, McpSelfTestResult } from "../../shared/ipc"
import { serializeWindowsOdrManifest } from "./odr-manifest"
import { createMcpbBundleBytes } from "./mcpb-bundle"
import {
  COPILOT_SERVER_DEFAULTS, mcpCopilotConfigPath, mcpCopilotSnippet,
  cursorCliOnly, mcpClaudeCodeConfigPath, mcpClaudeDesktopConfigPath, mcpCodexConfigPath, mcpCursorConfigPath,
  mcpCursorInstallDeeplink, mcpDetectClients, mcpDetectVsCodeFlavor, mcpDevinConfigPath, mcpExpectedServerEntry,
  mcpExpectedServerName, mcpFindGuiExecutable, mcpIsAllowedInstallDeeplink, mcpIsWindowsShellShim,
  mcpJoinForClientPlatform, mcpStdioJsonSnippet, mcpVsCodeConfigPath, mcpVsCodeInstallDeeplink,
  mcpVsCodeJsonSnippet, mcpWindsurfConfigPath, mcpWindowsOdrPath,
  type McpAppLocationGuard, type McpClientEnvironmentInputs,
} from "./client-detect"
import {
  mcpBackUpClientFile, mcpMergeJsonServerEntry, mcpMergeJsoncServerEntry, mcpRemoveJsonServerEntry, mcpRemoveJsoncServerEntry,
  mcpRemoveTomlServerEntry, mcpTomlSnippetForServer, mcpUpsertTomlServerEntry, mcpWriteClientFileAtomically,
  type McpClientFileWriteResult,
} from "./client-safe-write"

export interface McpExecFileOutcome {
  stdout: string
  stderr: string
}

/** Every external program runs through this shape: an argv array, never a shell string. */
export type McpExecFileRunner = (
  mcpExecFilePath: string, mcpExecArgList: string[], mcpExecTimeoutMs: number,
) => Promise<McpExecFileOutcome>

export const mcpDefaultExecFileRunner: McpExecFileRunner = async (mcpExecFilePath, mcpExecArgList, mcpExecTimeoutMs) => {
  const mcpExecOutcome = await promisify(execFile)(mcpExecFilePath, mcpExecArgList, {
    timeout: mcpExecTimeoutMs, maxBuffer: 1024 * 1024, windowsHide: true, encoding: "utf8",
  })
  return { stdout: mcpExecOutcome.stdout, stderr: mcpExecOutcome.stderr }
}

export interface McpClientInstallDeps {
  mcpInstallEnv: McpClientEnvironmentInputs
  mcpInstallExecFile: McpExecFileRunner
  mcpInstallOpenExternal: (mcpExternalUrl: string) => Promise<void>
  mcpInstallLocationGuard: McpAppLocationGuard
  /** In-memory listener details, never a URL supplied by a client or the renderer. */
  mcpInstallRuntime: () => { endpoint: string; token: string; protocolVersion: string } | null
  /** Where the generated ODR manifest is kept so the registration stays valid. */
  mcpInstallOdrManifestPath: string
  mcpInstallAppVersionText: string
  mcpInstallFetchImpl?: typeof fetch
  mcpInstallNowMs?: () => number
}

const MCP_CLIENT_LABELS: Record<McpClientId, string> = {
  "claude-desktop": "Claude Desktop",
  "claude-code": "Claude Code",
  codex: "Codex",
  "copilot-cli": "GitHub Copilot",
  vscode: "VS Code",
  cursor: "Cursor",
  devin: "Devin Desktop and CLI",
  windsurf: "Windsurf",
  "windows-odr": "Windows Agent Registry",
  other: "Other MCP clients",
}

export function mcpIsSupportedClientId(mcpClientCandidate: unknown): mcpClientCandidate is McpClientId {
  return typeof mcpClientCandidate === "string" && Object.hasOwn(MCP_CLIENT_LABELS, mcpClientCandidate)
}

function mcpBlockedResult(mcpBlockedClientId: McpClientId, mcpGuard: McpAppLocationGuard): McpInstallResult | null {
  if (!mcpGuard.blocked) return null
  return { clientId: mcpBlockedClientId, ok: false, method: "none", message: mcpGuard.message ?? "Move TenuVault into your Applications folder first." }
}

function mcpFileWriteResult(
  mcpResultClientId: McpClientId, mcpWriteOutcome: McpClientFileWriteResult, mcpFallbackSnippet: string,
  mcpSuccessMessage: string,
): McpInstallResult {
  if (mcpWriteOutcome.ok) {
    return {
      clientId: mcpResultClientId, ok: true, method: "config", message: mcpSuccessMessage,
      configPath: mcpWriteOutcome.filePath, backupPath: mcpWriteOutcome.backupPath,
    }
  }
  return {
    clientId: mcpResultClientId, ok: false,
    method: mcpWriteOutcome.reason === "unparseable" ? "snippet" : "none",
    message: `${mcpWriteOutcome.message} File: ${mcpWriteOutcome.filePath}`,
    configPath: mcpWriteOutcome.filePath,
    ...(mcpWriteOutcome.reason === "unparseable" ? { snippet: mcpFallbackSnippet } : {}),
  }
}

// -- Best-effort "client app is running" probe --------------------------------

const MCP_CLIENT_PROCESS_NAMES: Partial<Record<McpClientId, { posixName: string; windowsImage: string }>> = {
  "claude-desktop": { posixName: "Claude", windowsImage: "Claude.exe" },
  vscode: { posixName: "Code", windowsImage: "Code.exe" },
  cursor: { posixName: "Cursor", windowsImage: "Cursor.exe" },
  windsurf: { posixName: "Windsurf", windowsImage: "Windsurf.exe" },
}

export async function mcpIsClientProcessRunning(
  mcpInstallDeps: McpClientInstallDeps, mcpProbeClientId: McpClientId,
): Promise<boolean | null> {
  const mcpProcessNames = MCP_CLIENT_PROCESS_NAMES[mcpProbeClientId]
  if (mcpProcessNames === undefined) return null
  const mcpEnvInputs = mcpInstallDeps.mcpInstallEnv
  try {
    if (mcpEnvInputs.mcpClientPlatformName === "win32") {
      const mcpTasklistPath = mcpJoinForClientPlatform("win32", mcpEnvInputs.mcpClientEnvVars.SystemRoot ?? "C:\\Windows", "System32", "tasklist.exe")
      const mcpTasklistOutcome = await mcpInstallDeps.mcpInstallExecFile(
        mcpTasklistPath, ["/FI", `IMAGENAME eq ${mcpProcessNames.windowsImage}`, "/NH"], 10_000)
      return mcpTasklistOutcome.stdout.toLowerCase().includes(mcpProcessNames.windowsImage.toLowerCase())
    }
    const mcpPgrepPath = "/usr/bin/pgrep"
    await mcpInstallDeps.mcpInstallExecFile(mcpPgrepPath, ["-x", mcpProcessNames.posixName], 10_000)
    return true
  } catch (mcpProbeError) {
    // pgrep exits 1 when nothing matches; anything else means "unknown".
    const mcpProbeExitCode = (mcpProbeError as { code?: unknown })?.code
    return mcpProbeExitCode === 1 ? false : null
  }
}

// Check the target file even for CLI/deeplink setup. A native installer may
// otherwise replace an unreadable or unrelated entry before we can fall back.
function prepareClient(deps: McpClientInstallDeps, id: McpClientId, remove: boolean): McpInstallResult | null {
  const card = mcpDetectClients(deps.mcpInstallEnv).find(client => client.id === id)
  if (!card?.configPath) return null
  const { configPath, copySnippet: snippet } = card
  if (card.configParseError) {
    return { clientId: id, ok: false, method: "snippet", configPath, snippet,
      message: `Cannot safely edit ${configPath}. Check its format and any existing entry with the same name.` }
  }
  if (remove && !card.canUninstall) return { clientId: id, ok: true, method: "none", message: "There is no TenuVault entry to remove." }
  if (["codex", "claude-code", "vscode", "cursor"].includes(id)) {
    try {
      mcpBackUpClientFile(configPath)
    } catch {
      return { clientId: id, ok: false, method: "none", configPath, message: "Could not back up the client configuration. Check file permissions." }
    }
  }
  return null
}

// -- Install --------------------------------------------------------------------

export interface McpClientInstallOptions {
  /** Repair writes config files directly instead of opening an editor deeplink. */
  mcpFileOnly?: boolean
}

export async function mcpInstallClient(
  mcpInstallDeps: McpClientInstallDeps, mcpTargetClientId: McpClientId,
  mcpInstallOptions: McpClientInstallOptions = {},
): Promise<McpInstallResult> {
  const mcpBlocked = mcpBlockedResult(mcpTargetClientId, mcpInstallDeps.mcpInstallLocationGuard)
  if (mcpBlocked !== null) return mcpBlocked
  const unsafe = prepareClient(mcpInstallDeps, mcpTargetClientId, false)
  if (unsafe) return unsafe
  const mcpEnvInputs = mcpInstallDeps.mcpInstallEnv
  const mcpServerName = mcpExpectedServerName(mcpEnvInputs)
  const mcpExpectedEntry = mcpExpectedServerEntry(mcpEnvInputs)
  const mcpStdioSnippet = mcpStdioJsonSnippet(mcpServerName, mcpExpectedEntry)

  switch (mcpTargetClientId) {
    case "claude-desktop": {
      const mcpConfigPath = mcpClaudeDesktopConfigPath(mcpEnvInputs)
      if (mcpConfigPath === null) {
        return { clientId: mcpTargetClientId, ok: false, method: "none", message: "Claude Desktop is not available on this system." }
      }
      const mcpWriteOutcome = mcpMergeJsonServerEntry({
        filePath: mcpConfigPath, topLevelKey: "mcpServers", serverName: mcpServerName, entry: mcpExpectedEntry,
      })
      const mcpInstallOutcome = mcpFileWriteResult(mcpTargetClientId, mcpWriteOutcome, mcpStdioSnippet,
        "TenuVault was added to Claude Desktop.")
      if (mcpInstallOutcome.ok) {
        const mcpClaudeRunning = await mcpIsClientProcessRunning(mcpInstallDeps, mcpTargetClientId)
        if (mcpClaudeRunning === true) {
          mcpInstallOutcome.restartNeeded = true
          mcpInstallOutcome.message = "TenuVault was added to Claude Desktop. Claude Desktop is running, so quit it fully and open it again."
        }
      }
      return mcpInstallOutcome
    }
    case "claude-code": {
      return mcpInstallViaCliOrFile(mcpInstallDeps, mcpTargetClientId, "claude",
        ["mcp", "add", "--scope", "user", mcpServerName, "--", mcpExpectedEntry.command, ...mcpExpectedEntry.args],
        () => mcpMergeJsonServerEntry({
          filePath: mcpClaudeCodeConfigPath(mcpEnvInputs), topLevelKey: "mcpServers",
          serverName: mcpServerName, entry: mcpExpectedEntry,
        }), mcpStdioSnippet, mcpInstallOptions)
    }
    case "codex": {
      return mcpInstallViaCliOrFile(mcpInstallDeps, mcpTargetClientId, "codex",
        ["mcp", "add", mcpServerName, "--", mcpExpectedEntry.command, ...mcpExpectedEntry.args],
        () => mcpUpsertTomlServerEntry({
          filePath: mcpCodexConfigPath(mcpEnvInputs), serverName: mcpServerName, entry: mcpExpectedEntry,
        }), mcpTomlSnippetForServer(mcpServerName, mcpExpectedEntry), mcpInstallOptions)
    }
    case "copilot-cli":
      // Edit the user file directly. This preserves JSONC comments, works with
      // Windows npm shims, and never starts an interactive Copilot session.
      return mcpFileWriteResult(mcpTargetClientId, mcpMergeJsoncServerEntry({
        filePath: mcpCopilotConfigPath(mcpEnvInputs), topLevelKey: "mcpServers",
        serverName: mcpServerName, entry: mcpExpectedEntry, defaults: COPILOT_SERVER_DEFAULTS,
      }), mcpCopilotSnippet(mcpServerName, mcpExpectedEntry), "Added to Copilot Global. Start a new Copilot session or run /mcp reload in the CLI.")
    case "vscode": {
      const mcpVsCodeFlavor = mcpDetectVsCodeFlavor(mcpEnvInputs)
      const mcpConfigPath = mcpVsCodeConfigPath(mcpEnvInputs, mcpVsCodeFlavor)
      const mcpFileInstall = () => mcpFileWriteResult(mcpTargetClientId,
        mcpMergeJsoncServerEntry({ filePath: mcpConfigPath, topLevelKey: "servers", serverName: mcpServerName, entry: mcpExpectedEntry, defaults: { type: "stdio" } }),
        mcpVsCodeJsonSnippet(mcpServerName, mcpExpectedEntry), "TenuVault was added to VS Code.")
      if (mcpInstallOptions.mcpFileOnly) return mcpFileInstall()
      const mcpDeeplinkUrl = mcpVsCodeInstallDeeplink(mcpVsCodeFlavor, mcpServerName, mcpExpectedEntry)
      const mcpDeeplinkOutcome = await mcpOpenInstallDeeplink(mcpInstallDeps, mcpTargetClientId, mcpDeeplinkUrl,
        "Finish adding TenuVault in VS Code. VS Code shows the settings before it saves them.")
      return mcpDeeplinkOutcome ?? mcpFileInstall()
    }
    case "cursor": {
      const mcpConfigPath = mcpCursorConfigPath(mcpEnvInputs)
      const mcpFileInstall = () => mcpFileWriteResult(mcpTargetClientId,
        mcpMergeJsonServerEntry({ filePath: mcpConfigPath, topLevelKey: "mcpServers", serverName: mcpServerName, entry: mcpExpectedEntry }),
        mcpStdioSnippet, "TenuVault was added to Cursor.")
      if (mcpInstallOptions.mcpFileOnly || cursorCliOnly(mcpEnvInputs)) return mcpFileInstall()
      const mcpDeeplinkUrl = mcpCursorInstallDeeplink(mcpServerName, mcpExpectedEntry)
      const mcpDeeplinkOutcome = await mcpOpenInstallDeeplink(mcpInstallDeps, mcpTargetClientId, mcpDeeplinkUrl,
        "Finish adding TenuVault in Cursor. Cursor shows the settings before it saves them.")
      return mcpDeeplinkOutcome ?? mcpFileInstall()
    }
    case "devin":
      return mcpFileWriteResult(mcpTargetClientId, mcpMergeJsonServerEntry({
        filePath: mcpDevinConfigPath(mcpEnvInputs), topLevelKey: "mcpServers", serverName: mcpServerName, entry: mcpExpectedEntry,
      }), mcpStdioSnippet, "Added to Devin Local. Refresh MCPs under This computer.")
    case "windsurf": {
      const mcpWriteOutcome = mcpMergeJsonServerEntry({
        filePath: mcpWindsurfConfigPath(mcpEnvInputs), topLevelKey: "mcpServers",
        serverName: mcpServerName, entry: mcpExpectedEntry,
      })
      const mcpInstallOutcome = mcpFileWriteResult(mcpTargetClientId, mcpWriteOutcome, mcpStdioSnippet,
        "TenuVault was added to Windsurf. Refresh the MCP list in Windsurf to use it.")
      if (mcpInstallOutcome.ok) mcpInstallOutcome.refreshNeeded = true
      return mcpInstallOutcome
    }
    case "windows-odr":
      return mcpInstallWindowsOdr(mcpInstallDeps)
    case "other":
      return {
        clientId: mcpTargetClientId, ok: true, method: "snippet",
        message: "Copy these settings into your MCP client.", snippet: mcpStdioSnippet,
      }
  }
}

async function mcpOpenInstallDeeplink(
  mcpInstallDeps: McpClientInstallDeps, mcpTargetClientId: McpClientId,
  mcpDeeplinkUrl: string, mcpDeeplinkMessage: string,
): Promise<McpInstallResult | null> {
  if (!mcpIsAllowedInstallDeeplink(mcpDeeplinkUrl)) return null
  try {
    await mcpInstallDeps.mcpInstallOpenExternal(mcpDeeplinkUrl)
    return { clientId: mcpTargetClientId, ok: true, method: "deeplink", message: mcpDeeplinkMessage }
  } catch {
    return null
  }
}

// A CLI can exit successfully after editing a different profile. Verify the
// same user entry that the setup screen will report before announcing success.
function verifyCliChange(deps: McpClientInstallDeps, id: McpClientId, remove: boolean): McpInstallResult {
  const card = mcpDetectClients(deps.mcpInstallEnv).find(client => client.id === id)
  const ok = !!card && !card.configParseError && (remove ? !card.canUninstall : card.status === "connected")
  const label = MCP_CLIENT_LABELS[id]
  return {
    clientId: id, ok, method: "cli",
    message: ok ? `TenuVault was ${remove ? "removed from" : "added to"} ${label}.`
      : `Could not verify the ${label} settings. Check the user profile and configuration path, then refresh Local MCP.`,
  }
}

async function mcpInstallViaCliOrFile(
  mcpInstallDeps: McpClientInstallDeps, mcpTargetClientId: McpClientId, mcpCliBaseName: string,
  mcpCliArgList: string[], mcpFileFallback: () => McpClientFileWriteResult, mcpFallbackSnippet: string,
  mcpInstallOptions: McpClientInstallOptions,
): Promise<McpInstallResult> {
  const mcpClientLabel = MCP_CLIENT_LABELS[mcpTargetClientId]
  if (!mcpInstallOptions.mcpFileOnly) {
    const mcpCliPath = mcpFindGuiExecutable(mcpInstallDeps.mcpInstallEnv, mcpCliBaseName, mcpInstallDeps.mcpInstallEnv.mcpClientPathExists)
    if (mcpCliPath !== null && !mcpIsWindowsShellShim(mcpCliPath)) {
      try {
        await mcpInstallDeps.mcpInstallExecFile(mcpCliPath, mcpCliArgList, 30_000)
        return verifyCliChange(mcpInstallDeps, mcpTargetClientId, false)
      } catch {
        // The CLI refused (for example the entry already exists); write the file instead.
      }
    }
  }
  return mcpFileWriteResult(mcpTargetClientId, mcpFileFallback(), mcpFallbackSnippet,
    `TenuVault was added to ${mcpClientLabel}.`)
}

// -- Uninstall --------------------------------------------------------------------

export async function mcpUninstallClient(
  mcpInstallDeps: McpClientInstallDeps, mcpTargetClientId: McpClientId,
): Promise<McpInstallResult> {
  const mcpBlocked = mcpBlockedResult(mcpTargetClientId, mcpInstallDeps.mcpInstallLocationGuard)
  if (mcpBlocked !== null) return mcpBlocked
  const unsafe = prepareClient(mcpInstallDeps, mcpTargetClientId, true)
  if (unsafe) return unsafe
  const mcpEnvInputs = mcpInstallDeps.mcpInstallEnv
  const mcpServerName = mcpExpectedServerName(mcpEnvInputs)
  const mcpExpectedEntry = mcpExpectedServerEntry(mcpEnvInputs)
  const mcpStdioSnippet = mcpStdioJsonSnippet(mcpServerName, mcpExpectedEntry)
  const mcpRemovedMessage = `TenuVault was removed from ${MCP_CLIENT_LABELS[mcpTargetClientId]}.`

  switch (mcpTargetClientId) {
    case "claude-desktop": {
      const mcpConfigPath = mcpClaudeDesktopConfigPath(mcpEnvInputs)
      if (mcpConfigPath === null) {
        return { clientId: mcpTargetClientId, ok: false, method: "none", message: "Claude Desktop is not available on this system." }
      }
      const mcpRemoveOutcome = mcpFileWriteResult(mcpTargetClientId,
        mcpRemoveJsonServerEntry({ filePath: mcpConfigPath, topLevelKey: "mcpServers", serverName: mcpServerName }),
        mcpStdioSnippet, mcpRemovedMessage)
      if (mcpRemoveOutcome.ok && await mcpIsClientProcessRunning(mcpInstallDeps, mcpTargetClientId) === true) {
        mcpRemoveOutcome.restartNeeded = true
        mcpRemoveOutcome.message = "TenuVault was removed from Claude Desktop. Claude Desktop is running, so quit it fully and open it again."
      }
      return mcpRemoveOutcome
    }
    case "claude-code":
      return mcpUninstallViaCliOrFile(mcpInstallDeps, mcpTargetClientId, "claude",
        ["mcp", "remove", "--scope", "user", mcpServerName],
        () => mcpRemoveJsonServerEntry({
          filePath: mcpClaudeCodeConfigPath(mcpEnvInputs), topLevelKey: "mcpServers", serverName: mcpServerName,
        }), mcpStdioSnippet)
    case "codex":
      return mcpUninstallViaCliOrFile(mcpInstallDeps, mcpTargetClientId, "codex",
        ["mcp", "remove", mcpServerName],
        () => mcpRemoveTomlServerEntry({ filePath: mcpCodexConfigPath(mcpEnvInputs), serverName: mcpServerName }),
        mcpTomlSnippetForServer(mcpServerName, mcpExpectedEntry))
    case "copilot-cli":
      return mcpFileWriteResult(mcpTargetClientId, mcpRemoveJsoncServerEntry({
        filePath: mcpCopilotConfigPath(mcpEnvInputs), topLevelKey: "mcpServers", serverName: mcpServerName,
      }), mcpCopilotSnippet(mcpServerName, mcpExpectedEntry), mcpRemovedMessage)
    case "vscode": {
      const mcpVsCodeFlavor = mcpDetectVsCodeFlavor(mcpEnvInputs)
      return mcpFileWriteResult(mcpTargetClientId,
        mcpRemoveJsoncServerEntry({
          filePath: mcpVsCodeConfigPath(mcpEnvInputs, mcpVsCodeFlavor), topLevelKey: "servers", serverName: mcpServerName,
        }), mcpVsCodeJsonSnippet(mcpServerName, mcpExpectedEntry), mcpRemovedMessage)
    }
    case "cursor":
      return mcpFileWriteResult(mcpTargetClientId,
        mcpRemoveJsonServerEntry({
          filePath: mcpCursorConfigPath(mcpEnvInputs), topLevelKey: "mcpServers", serverName: mcpServerName,
        }), mcpStdioSnippet, mcpRemovedMessage)
    case "devin":
      return mcpFileWriteResult(mcpTargetClientId, mcpRemoveJsonServerEntry({
        filePath: mcpDevinConfigPath(mcpEnvInputs), topLevelKey: "mcpServers", serverName: mcpServerName,
      }), mcpStdioSnippet, mcpRemovedMessage)
    case "windsurf":
      return mcpFileWriteResult(mcpTargetClientId,
        mcpRemoveJsonServerEntry({
          filePath: mcpWindsurfConfigPath(mcpEnvInputs), topLevelKey: "mcpServers", serverName: mcpServerName,
        }), mcpStdioSnippet, mcpRemovedMessage)
    case "windows-odr":
      return mcpUninstallWindowsOdr(mcpInstallDeps)
    case "other":
      return { clientId: mcpTargetClientId, ok: true, method: "none", message: "Nothing to remove. Delete the TenuVault entry in your client." }
  }
}

async function mcpUninstallViaCliOrFile(
  mcpInstallDeps: McpClientInstallDeps, mcpTargetClientId: McpClientId, mcpCliBaseName: string,
  mcpCliArgList: string[], mcpFileFallback: () => McpClientFileWriteResult, mcpFallbackSnippet: string,
): Promise<McpInstallResult> {
  const mcpClientLabel = MCP_CLIENT_LABELS[mcpTargetClientId]
  const mcpCliPath = mcpFindGuiExecutable(mcpInstallDeps.mcpInstallEnv, mcpCliBaseName, mcpInstallDeps.mcpInstallEnv.mcpClientPathExists)
  if (mcpCliPath !== null && !mcpIsWindowsShellShim(mcpCliPath)) {
    try {
      await mcpInstallDeps.mcpInstallExecFile(mcpCliPath, mcpCliArgList, 30_000)
      return verifyCliChange(mcpInstallDeps, mcpTargetClientId, true)
    } catch {
      // Fall back to editing the config file directly.
    }
  }
  return mcpFileWriteResult(mcpTargetClientId, mcpFileFallback(), mcpFallbackSnippet,
    `TenuVault was removed from ${mcpClientLabel}.`)
}

// -- Path-drift repair ------------------------------------------------------------

/** Rewrites every drifted file-backed entry to the current bridge path. */
export async function mcpRepairClientPaths(mcpInstallDeps: McpClientInstallDeps): Promise<McpInstallResult[]> {
  const mcpRepairResults: McpInstallResult[] = []
  for (const mcpDetectedCard of mcpDetectClients(mcpInstallDeps.mcpInstallEnv)) {
    if (mcpDetectedCard.status !== "needs_repair") continue
    mcpRepairResults.push(await mcpInstallClient(mcpInstallDeps, mcpDetectedCard.id, { mcpFileOnly: true }))
  }
  return mcpRepairResults
}

// -- Connection self-test -----------------------------------------------------------

export async function mcpRunBridgeSelfTest(mcpInstallDeps: McpClientInstallDeps): Promise<McpSelfTestResult> {
  const mcpNowMs = mcpInstallDeps.mcpInstallNowMs ?? Date.now
  const mcpSelfTestStartedAt = mcpNowMs()
  try {
    const mcpSelfTestOutcome = await mcpInstallDeps.mcpInstallExecFile(
      mcpInstallDeps.mcpInstallEnv.mcpClientBridgePath,
      ["--channel", mcpInstallDeps.mcpInstallEnv.mcpClientBridgeChannel, "--self-test"], 20_000)
    const mcpLatencyMatch = /self-test ok in (\d+) ms/.exec(mcpSelfTestOutcome.stdout)
    if (mcpLatencyMatch === null) {
      return { ok: false, latencyMs: null, error: "The connection test did not finish. Check that the MCP server is on." }
    }
    return { ok: true, latencyMs: Number(mcpLatencyMatch[1]) || mcpNowMs() - mcpSelfTestStartedAt, error: null }
  } catch (mcpSelfTestError) {
    const mcpSelfTestStderr = typeof (mcpSelfTestError as { stderr?: unknown })?.stderr === "string"
      ? (mcpSelfTestError as { stderr: string }).stderr : ""
    const mcpSelfTestFirstLine = mcpSelfTestStderr.split("\n").map(mcpLine => mcpLine.trim()).find(mcpLine => mcpLine !== "")
    return {
      ok: false, latencyMs: null,
      error: (mcpSelfTestFirstLine ?? "The connection test failed. Check that the MCP server is on.").slice(0, 300),
    }
  }
}

// -- Windows On-Device Agent Registry (Experimental) ------------------------------

function mcpParseMcpHttpResponseText(mcpResponseText: string, mcpExpectedId: number): Record<string, unknown> | null {
  const mcpCandidateTexts: string[] = []
  for (const mcpResponseLine of mcpResponseText.split(/\r?\n/)) {
    const mcpDataMatch = /^data:\s*(.*)$/.exec(mcpResponseLine)
    if (mcpDataMatch) mcpCandidateTexts.push(mcpDataMatch[1]!)
  }
  if (mcpCandidateTexts.length === 0) mcpCandidateTexts.push(mcpResponseText)
  for (const mcpCandidateText of mcpCandidateTexts) {
    try {
      const mcpParsedMessage: unknown = JSON.parse(mcpCandidateText)
      if (mcpParsedMessage && typeof mcpParsedMessage === "object" &&
          (mcpParsedMessage as Record<string, unknown>).id === mcpExpectedId &&
          (mcpParsedMessage as Record<string, unknown>).result !== undefined) {
        return (mcpParsedMessage as Record<string, unknown>).result as Record<string, unknown>
      }
    } catch {
      // Try the next event payload.
    }
  }
  return null
}

/**
 * Captures the exact initialize and tools/list results from the running
 * server, which Windows validates the ODR manifest against. The runtime
 * bearer value is used for these two calls only and never returned or logged.
 */
export async function mcpCaptureOdrStaticResponses(
  mcpInstallDeps: Pick<McpClientInstallDeps, "mcpInstallRuntime" | "mcpInstallFetchImpl" | "mcpInstallAppVersionText">,
): Promise<{
  odrStaticInitializeResult: Record<string, unknown>
  odrStaticToolsList: Array<Record<string, unknown>>
}> {
  const runtime = mcpInstallDeps.mcpInstallRuntime()
  if (!runtime || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(runtime.endpoint)) {
    throw new Error("Turn on the local MCP server first, then register with Windows.")
  }
  const request = mcpInstallDeps.mcpInstallFetchImpl ?? fetch
  const headers: Record<string, string> = {
    authorization: `Bearer ${runtime.token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  }
  const post = async (message: Record<string, unknown>) => {
    const response = await request(runtime.endpoint, {
      method: "POST", headers: { ...headers }, redirect: "error", signal: AbortSignal.timeout(5_000),
      body: JSON.stringify(message),
    })
    if (!response.ok) throw new Error("The local MCP server did not accept the registration request.")
    return response
  }
  const response = await post({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: {
      protocolVersion: runtime.protocolVersion,
      capabilities: {},
      clientInfo: { name: "tenuvault-odr-capture", version: mcpInstallDeps.mcpInstallAppVersionText },
    },
  })
  const session = response.headers.get("mcp-session-id")
  if (!session) throw new Error("Could not start the local registration session.")
  headers["mcp-session-id"] = session
  headers["mcp-protocol-version"] = runtime.protocolVersion
  try {
    const initialize = mcpParseMcpHttpResponseText(await response.text(), 1)
    if (!initialize) throw new Error("Missing MCP initialization result.")
    await (await post({ jsonrpc: "2.0", method: "notifications/initialized" })).text()
    const result = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
    const tools = mcpParseMcpHttpResponseText(await result.text(), 2)?.tools
    if (!Array.isArray(tools) || !tools.length) throw new Error("Missing MCP tool list.")
    return { odrStaticInitializeResult: initialize, odrStaticToolsList: tools }
  } finally {
    await request(runtime.endpoint, {
      method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(3_000),
    }).catch(() => undefined)
  }
}

function mcpFirstExecErrorLine(mcpExecError: unknown): string {
  const mcpExecStderr = typeof (mcpExecError as { stderr?: unknown })?.stderr === "string"
    ? (mcpExecError as { stderr: string }).stderr : ""
  return (mcpExecStderr.split("\n").map(mcpLine => mcpLine.trim()).find(mcpLine => mcpLine !== "") ??
    "Windows did not accept the registration.").slice(0, 300)
}

async function mcpInstallWindowsOdr(mcpInstallDeps: McpClientInstallDeps): Promise<McpInstallResult> {
  const mcpOdrClientId: McpClientId = "windows-odr"
  if (mcpInstallDeps.mcpInstallEnv.mcpClientPlatformName !== "win32") {
    return { clientId: mcpOdrClientId, ok: false, method: "none", message: "The Windows Agent Registry is only available on Windows." }
  }
  const mcpOdrPath = mcpWindowsOdrPath(mcpInstallDeps.mcpInstallEnv)
  if (mcpOdrPath === null || mcpIsWindowsShellShim(mcpOdrPath)) {
    return { clientId: mcpOdrClientId, ok: false, method: "none", message: "odr.exe was not found. Registration needs the Windows 11 AI preview parts." }
  }
  try {
    const mcpOdrStaticResponses = await mcpCaptureOdrStaticResponses(mcpInstallDeps)
    const mcpOdrManifestText = serializeWindowsOdrManifest({
      odrAppVersionText: mcpInstallDeps.mcpInstallAppVersionText,
      odrBridgeChannel: mcpInstallDeps.mcpInstallEnv.mcpClientBridgeChannel,
      odrBridgeExecutablePath: mcpInstallDeps.mcpInstallEnv.mcpClientBridgePath,
      ...mcpOdrStaticResponses,
    })
    mcpWriteClientFileAtomically(mcpInstallDeps.mcpInstallOdrManifestPath, mcpOdrManifestText)
    await mcpInstallDeps.mcpInstallExecFile(mcpOdrPath, ["mcp", "add", mcpInstallDeps.mcpInstallOdrManifestPath], 30_000)
    return {
      clientId: mcpOdrClientId, ok: true, method: "odr",
      message: "TenuVault was registered with the Windows Agent Registry (Experimental).",
      configPath: mcpInstallDeps.mcpInstallOdrManifestPath,
    }
  } catch (mcpOdrError) {
    return {
      clientId: mcpOdrClientId, ok: false, method: "odr",
      message: mcpOdrError instanceof Error && mcpOdrError.message.startsWith("Turn on")
        ? mcpOdrError.message : mcpFirstExecErrorLine(mcpOdrError),
    }
  }
}

async function mcpUninstallWindowsOdr(mcpInstallDeps: McpClientInstallDeps): Promise<McpInstallResult> {
  const mcpOdrClientId: McpClientId = "windows-odr"
  if (mcpInstallDeps.mcpInstallEnv.mcpClientPlatformName !== "win32") {
    return { clientId: mcpOdrClientId, ok: false, method: "none", message: "The Windows Agent Registry is only available on Windows." }
  }
  const mcpOdrPath = mcpWindowsOdrPath(mcpInstallDeps.mcpInstallEnv)
  if (mcpOdrPath === null || mcpIsWindowsShellShim(mcpOdrPath)) {
    return { clientId: mcpOdrClientId, ok: false, method: "none", message: "odr.exe was not found. Registration needs the Windows 11 AI preview parts." }
  }
  try {
    await mcpInstallDeps.mcpInstallExecFile(
      mcpOdrPath, ["mcp", "remove", mcpExpectedServerName(mcpInstallDeps.mcpInstallEnv)], 30_000)
    return { clientId: mcpOdrClientId, ok: true, method: "odr", message: "TenuVault was removed from the Windows Agent Registry." }
  } catch (mcpOdrError) {
    return { clientId: mcpOdrClientId, ok: false, method: "odr", message: mcpFirstExecErrorLine(mcpOdrError) }
  }
}

/** Best-effort registration check; null when `odr.exe mcp list` cannot answer. */
export async function mcpProbeWindowsOdrRegistered(mcpInstallDeps: McpClientInstallDeps): Promise<boolean | null> {
  if (mcpInstallDeps.mcpInstallEnv.mcpClientPlatformName !== "win32") return null
  const mcpOdrPath = mcpWindowsOdrPath(mcpInstallDeps.mcpInstallEnv)
  if (mcpOdrPath === null || mcpIsWindowsShellShim(mcpOdrPath)) return null
  try {
    const mcpOdrListOutcome = await mcpInstallDeps.mcpInstallExecFile(mcpOdrPath, ["mcp", "list"], 15_000)
    return mcpOdrListOutcome.stdout.split(/[^A-Za-z0-9_-]+/).includes(mcpExpectedServerName(mcpInstallDeps.mcpInstallEnv))
  } catch {
    return null
  }
}

// -- Claude Desktop .mcpb export ---------------------------------------------------

export async function mcpBuildMcpbExport(mcpInstallDeps: McpClientInstallDeps): Promise<{ fileName: string; bytes: Buffer }> {
  const mcpBridgeBytes = readFileSync(mcpInstallDeps.mcpInstallEnv.mcpClientBridgePath)
  const mcpBundleBytes = await createMcpbBundleBytes({
    mcpbAppVersionText: mcpInstallDeps.mcpInstallAppVersionText,
    mcpbBridgeChannel: mcpInstallDeps.mcpInstallEnv.mcpClientBridgeChannel,
    mcpbTargetPlatformName: mcpInstallDeps.mcpInstallEnv.mcpClientPlatformName,
    mcpbBridgeBytes: mcpBridgeBytes,
  })
  return { fileName: `${mcpExpectedServerName(mcpInstallDeps.mcpInstallEnv)}.mcpb`, bytes: mcpBundleBytes }
}
