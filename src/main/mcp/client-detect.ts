import { accessSync, constants as mcpFsConstants, existsSync, readdirSync, statSync } from "node:fs"
import { posix, win32 } from "node:path"
import type { McpClientCard, McpClientId, McpClientStatus } from "../../shared/ipc"
import { mcpBridgeChannelArguments, mcpServerNameForBridgeChannel, type McpBridgeChannelName } from "./bridge-path"
import {
  mcpReadJsonServerEntry, mcpReadJsoncServerEntry, mcpReadTomlServerEntry, mcpTomlSnippetForServer,
  type McpClientEntryReadResult, type McpClientServerEntry,
} from "./client-safe-write"

export interface McpClientEnvironmentInputs {
  mcpClientPlatformName: NodeJS.Platform
  mcpClientHomeDir: string
  mcpClientEnvVars: Record<string, string | undefined>
  /** Test seam for app-bundle paths outside the home dir; defaults to the real file system. */
  mcpClientPathExists?: (mcpCandidatePath: string) => boolean
  mcpClientListDir?: (mcpDirPath: string) => string[]
  mcpClientBridgeChannel: McpBridgeChannelName
  mcpClientBridgePath: string
}

export function mcpJoinForClientPlatform(
  mcpClientPlatformName: NodeJS.Platform, ...mcpPathParts: string[]
): string {
  return mcpClientPlatformName === "win32" ? win32.join(...mcpPathParts) : posix.join(...mcpPathParts)
}

function mcpClientPathExists(mcpEnvInputs: McpClientEnvironmentInputs, mcpCandidatePath: string): boolean {
  return (mcpEnvInputs.mcpClientPathExists ?? existsSync)(mcpCandidatePath)
}

function mcpClientJoin(mcpEnvInputs: McpClientEnvironmentInputs, ...mcpPathParts: string[]): string {
  return mcpJoinForClientPlatform(mcpEnvInputs.mcpClientPlatformName, ...mcpPathParts)
}

export function mcpExpectedServerEntry(mcpEnvInputs: McpClientEnvironmentInputs): McpClientServerEntry {
  return { command: mcpEnvInputs.mcpClientBridgePath, args: mcpBridgeChannelArguments(mcpEnvInputs.mcpClientBridgeChannel) }
}

export function mcpExpectedServerName(mcpEnvInputs: McpClientEnvironmentInputs): string {
  return mcpServerNameForBridgeChannel(mcpEnvInputs.mcpClientBridgeChannel)
}

/**
 * Directories a GUI app must search itself, because macOS and Windows GUI
 * processes do not inherit the login-shell PATH.
 */
export function mcpGuiSearchDirs(mcpEnvInputs: McpClientEnvironmentInputs): string[] {
  const mcpHomeDir = mcpEnvInputs.mcpClientHomeDir
  const mcpPathDirs = (mcpEnvInputs.mcpClientEnvVars.PATH ?? "")
    .split(mcpEnvInputs.mcpClientPlatformName === "win32" ? ";" : ":").filter(dir =>
      mcpEnvInputs.mcpClientPlatformName === "win32" ? /^[a-z]:[\\/]/i.test(dir) : posix.isAbsolute(dir))
  if (mcpEnvInputs.mcpClientPlatformName === "win32") {
    const mcpAppDataDir = mcpEnvInputs.mcpClientEnvVars.APPDATA ?? mcpClientJoin(mcpEnvInputs, mcpHomeDir, "AppData", "Roaming")
    const mcpLocalAppDataDir = mcpEnvInputs.mcpClientEnvVars.LOCALAPPDATA ?? mcpClientJoin(mcpEnvInputs, mcpHomeDir, "AppData", "Local")
    const mcpSystemDir = mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientEnvVars.SystemRoot ?? "C:\\Windows", "System32")
    return [
      mcpClientJoin(mcpEnvInputs, mcpAppDataDir, "npm"),
      mcpClientJoin(mcpEnvInputs, mcpLocalAppDataDir, "Programs", "nodejs"),
      mcpClientJoin(mcpEnvInputs, mcpHomeDir, ".local", "bin"),
      mcpClientJoin(mcpEnvInputs, mcpHomeDir, ".volta", "bin"),
      mcpSystemDir,
      ...mcpPathDirs,
    ]
  }
  return [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/local/bin",
    mcpClientJoin(mcpEnvInputs, mcpHomeDir, ".local", "bin"),
    mcpClientJoin(mcpEnvInputs, mcpHomeDir, "bin"),
    mcpClientJoin(mcpEnvInputs, mcpHomeDir, ".npm-global", "bin"),
    mcpClientJoin(mcpEnvInputs, mcpHomeDir, ".volta", "bin"),
    mcpClientJoin(mcpEnvInputs, mcpHomeDir, ".bun", "bin"),
    "/usr/bin",
    "/bin",
    ...mcpPathDirs,
  ]
}

function mcpIsExecutableFile(mcpCandidatePath: string): boolean {
  try {
    accessSync(mcpCandidatePath, process.platform === "win32" ? mcpFsConstants.F_OK : mcpFsConstants.X_OK)
    return statSync(mcpCandidatePath).isFile()
  } catch {
    return false
  }
}

/** Finds a CLI by name in GUI-safe locations. Returns the absolute path or null. */
export function mcpFindGuiExecutable(
  mcpEnvInputs: McpClientEnvironmentInputs, mcpExecutableBaseName: string,
  mcpExecutableCheck: (mcpCandidatePath: string) => boolean = mcpIsExecutableFile,
): string | null {
  const mcpCandidateNames = mcpEnvInputs.mcpClientPlatformName === "win32"
    ? [`${mcpExecutableBaseName}.exe`, `${mcpExecutableBaseName}.cmd`, `${mcpExecutableBaseName}.bat`, mcpExecutableBaseName]
    : [mcpExecutableBaseName]
  for (const mcpSearchDir of mcpGuiSearchDirs(mcpEnvInputs)) {
    for (const mcpCandidateName of mcpCandidateNames) {
      const mcpCandidatePath = mcpClientJoin(mcpEnvInputs, mcpSearchDir, mcpCandidateName)
      if (mcpExecutableCheck(mcpCandidatePath)) return mcpCandidatePath
    }
  }
  return null
}

/** Windows `.cmd`/`.bat` shims cannot run through execFile without a shell, so callers use file fallback. */
export function mcpIsWindowsShellShim(mcpExecutablePath: string): boolean {
  return /\.(cmd|bat)$/i.test(mcpExecutablePath)
}

/** Probes run without a button click, so never resolve them via PATH or npm. */
export function mcpWindowsOdrPath(env: McpClientEnvironmentInputs): string | null {
  if (env.mcpClientPlatformName !== "win32") return null
  const path = win32.join(env.mcpClientEnvVars.SystemRoot ?? "C:\\Windows", "System32", "odr.exe")
  return mcpClientPathExists(env, path) ? path : null
}

// -- Config paths ------------------------------------------------------------

export function mcpClaudeDesktopConfigPath(mcpEnvInputs: McpClientEnvironmentInputs): string | null {
  if (mcpEnvInputs.mcpClientPlatformName === "darwin") {
    return mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json")
  }
  if (mcpEnvInputs.mcpClientPlatformName === "win32") {
    const mcpMsixConfigPath = mcpClaudeDesktopMsixConfigPath(mcpEnvInputs)
    if (mcpMsixConfigPath !== null) return mcpMsixConfigPath
    const mcpAppDataDir = mcpEnvInputs.mcpClientEnvVars.APPDATA ?? mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, "AppData", "Roaming")
    return mcpClientJoin(mcpEnvInputs, mcpAppDataDir, "Claude", "claude_desktop_config.json")
  }
  return null
}

/** Microsoft Store (MSIX) Claude keeps its config under its package-family folder. */
export function mcpClaudeDesktopMsixConfigPath(mcpEnvInputs: McpClientEnvironmentInputs): string | null {
  if (mcpEnvInputs.mcpClientPlatformName !== "win32") return null
  const mcpLocalAppDataDir = mcpEnvInputs.mcpClientEnvVars.LOCALAPPDATA ?? mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, "AppData", "Local")
  const mcpPackagesDir = mcpClientJoin(mcpEnvInputs, mcpLocalAppDataDir, "Packages")
  let mcpPackageNames: string[]
  try {
    mcpPackageNames = (mcpEnvInputs.mcpClientListDir ?? readdirSync)(mcpPackagesDir)
  } catch {
    return null
  }
  const mcpClaudePackage = mcpPackageNames.find(mcpPackageName => /^Claude_[^\\/:*?"<>|]+$/i.test(mcpPackageName))
  if (mcpClaudePackage === undefined) return null
  return mcpClientJoin(mcpEnvInputs, mcpPackagesDir, mcpClaudePackage, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json")
}

export function mcpClaudeCodeConfigPath(mcpEnvInputs: McpClientEnvironmentInputs): string {
  return mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientEnvVars.CLAUDE_CONFIG_DIR || mcpEnvInputs.mcpClientHomeDir, ".claude.json")
}

export function mcpCodexConfigPath(mcpEnvInputs: McpClientEnvironmentInputs): string {
  const home = mcpEnvInputs.mcpClientEnvVars.CODEX_HOME || mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, ".codex")
  return mcpClientJoin(mcpEnvInputs, home, "config.toml")
}

export function mcpCopilotConfigPath(env: McpClientEnvironmentInputs): string {
  const home = env.mcpClientEnvVars.COPILOT_HOME || mcpClientJoin(env, env.mcpClientHomeDir, ".copilot")
  return mcpClientJoin(env, home, "mcp-config.json")
}

export const COPILOT_SERVER_DEFAULTS = { type: "stdio" as const, tools: ["*"], timeout: 120_000 }

export function mcpCopilotSnippet(name: string, entry: McpClientServerEntry): string {
  return JSON.stringify({ mcpServers: { [name]: { ...COPILOT_SERVER_DEFAULTS, ...entry } } }, null, 2) + "\n"
}

export type McpVsCodeFlavorName = "stable" | "insiders"

export function mcpVsCodeUserDir(mcpEnvInputs: McpClientEnvironmentInputs, mcpVsCodeFlavor: McpVsCodeFlavorName): string {
  const mcpVsCodeDirName = mcpVsCodeFlavor === "insiders" ? "Code - Insiders" : "Code"
  if (mcpEnvInputs.mcpClientPlatformName === "darwin") {
    return mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, "Library", "Application Support", mcpVsCodeDirName, "User")
  }
  if (mcpEnvInputs.mcpClientPlatformName === "win32") {
    const mcpAppDataDir = mcpEnvInputs.mcpClientEnvVars.APPDATA ?? mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, "AppData", "Roaming")
    return mcpClientJoin(mcpEnvInputs, mcpAppDataDir, mcpVsCodeDirName, "User")
  }
  return mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, ".config", mcpVsCodeDirName, "User")
}

export function mcpVsCodeConfigPath(mcpEnvInputs: McpClientEnvironmentInputs, mcpVsCodeFlavor: McpVsCodeFlavorName): string {
  return mcpClientJoin(mcpEnvInputs, mcpVsCodeUserDir(mcpEnvInputs, mcpVsCodeFlavor), "mcp.json")
}

export function mcpCursorConfigPath(mcpEnvInputs: McpClientEnvironmentInputs): string {
  return mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, ".cursor", "mcp.json")
}

export function mcpWindsurfConfigPath(mcpEnvInputs: McpClientEnvironmentInputs): string {
  return mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, ".codeium", "windsurf", "mcp_config.json")
}

export function mcpDevinConfigPath(env: McpClientEnvironmentInputs): string {
  const root = env.mcpClientPlatformName === "win32"
    ? env.mcpClientEnvVars.APPDATA || mcpClientJoin(env, env.mcpClientHomeDir, "AppData", "Roaming")
    : env.mcpClientEnvVars.XDG_CONFIG_HOME || mcpClientJoin(env, env.mcpClientHomeDir, ".config")
  return mcpClientJoin(env, root, "devin", "mcp_config.json")
}

// -- Translocation / read-only image guard (macOS) ---------------------------

export interface McpAppLocationGuard {
  blocked: boolean
  message: string | null
}

const MCP_TRANSLOCATION_MESSAGE =
  "Move TenuVault into your Applications folder first. While TenuVault runs from a disk image, client settings would point at a temporary copy."

export function mcpAppTranslocationGuard(mcpGuardInputs: {
  mcpGuardPlatformName: NodeJS.Platform
  mcpGuardExecPath: string
  mcpGuardBridgePath: string
  mcpGuardPathWritable?: (mcpCandidatePath: string) => boolean
}): McpAppLocationGuard {
  if (mcpGuardInputs.mcpGuardPlatformName !== "darwin") return { blocked: false, message: null }
  const mcpGuardExecPath = mcpGuardInputs.mcpGuardExecPath
  if (mcpGuardExecPath.includes("/AppTranslocation/") || mcpGuardExecPath.startsWith("/private/var/folders/")) {
    return { blocked: true, message: MCP_TRANSLOCATION_MESSAGE }
  }
  const mcpGuardWritable = mcpGuardInputs.mcpGuardPathWritable ?? ((mcpCandidatePath: string) => {
    try {
      accessSync(mcpCandidatePath, mcpFsConstants.W_OK)
      return true
    } catch {
      return false
    }
  })
  const mcpGuardBridgeDir = posix.dirname(mcpGuardInputs.mcpGuardBridgePath)
  if (mcpGuardExecPath.startsWith("/Volumes/") && !mcpGuardWritable(mcpGuardBridgeDir)) return { blocked: true, message: MCP_TRANSLOCATION_MESSAGE }
  return { blocked: false, message: null }
}

// -- Deeplinks (built in main only, never accepted from the renderer) -------

export function mcpVsCodeInstallDeeplink(
  mcpVsCodeFlavor: McpVsCodeFlavorName, mcpDeeplinkServerName: string, mcpDeeplinkEntry: McpClientServerEntry,
): string {
  const mcpDeeplinkScheme = mcpVsCodeFlavor === "insiders" ? "vscode-insiders" : "vscode"
  const mcpDeeplinkPayload = encodeURIComponent(JSON.stringify({
    name: mcpDeeplinkServerName, command: mcpDeeplinkEntry.command, args: [...mcpDeeplinkEntry.args],
  }))
  return `${mcpDeeplinkScheme}:mcp/install?${mcpDeeplinkPayload}`
}

export function mcpCursorInstallDeeplink(mcpDeeplinkServerName: string, mcpDeeplinkEntry: McpClientServerEntry): string {
  const mcpDeeplinkConfig = Buffer.from(JSON.stringify({
    command: mcpDeeplinkEntry.command, args: [...mcpDeeplinkEntry.args],
  }), "utf8").toString("base64")
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(mcpDeeplinkServerName)}&config=${encodeURIComponent(mcpDeeplinkConfig)}`
}

/** Exact scheme/host/path allowlist for MCP install deeplinks. Generic external links stay restricted elsewhere. */
export function mcpIsAllowedInstallDeeplink(mcpDeeplinkUrlText: string): boolean {
  let mcpDeeplinkUrl: URL
  try {
    mcpDeeplinkUrl = new URL(mcpDeeplinkUrlText)
  } catch {
    return false
  }
  if ((mcpDeeplinkUrl.protocol === "vscode:" || mcpDeeplinkUrl.protocol === "vscode-insiders:") &&
      mcpDeeplinkUrl.host === "" && mcpDeeplinkUrl.pathname === "mcp/install") return true
  if (mcpDeeplinkUrl.protocol === "cursor:" && mcpDeeplinkUrl.host === "anysphere.cursor-deeplink" &&
      mcpDeeplinkUrl.pathname === "/mcp/install") return true
  return false
}

// -- Copyable snippets (never contain a token) -------------------------------

export function mcpStdioJsonSnippet(mcpSnippetServerName: string, mcpSnippetEntry: McpClientServerEntry): string {
  return `${JSON.stringify({
    mcpServers: { [mcpSnippetServerName]: { command: mcpSnippetEntry.command, args: [...mcpSnippetEntry.args] } },
  }, null, 2)}\n`
}

export function mcpVsCodeJsonSnippet(mcpSnippetServerName: string, mcpSnippetEntry: McpClientServerEntry): string {
  return `${JSON.stringify({
    servers: { [mcpSnippetServerName]: { type: "stdio", command: mcpSnippetEntry.command, args: [...mcpSnippetEntry.args] } },
  }, null, 2)}\n`
}

/** HTTP snippet for Advanced mode. The token is a placeholder; Copy Token is the only way to get it. */
export function mcpHttpEndpointSnippet(mcpHttpEndpointText: string): string {
  return `URL: ${mcpHttpEndpointText}\nAuthorization: Bearer <token>\n`
}

function quoteCommandPath(path: string): string {
  // Literal quoting works in POSIX shells and PowerShell. Use PowerShell's
  // doubled apostrophe on Windows, where backslashes must stay literal.
  if (/^[A-Za-z]:[\\/]/.test(path)) return "'" + path.replaceAll("'", "''") + "'"
  return "'" + path.replaceAll("'", "'\"'\"'") + "'"
}

export function mcpClaudeCodeAddCommandText(
  mcpCliServerName: string, mcpCliEntry: McpClientServerEntry,
): string {
  return `claude mcp add --scope user ${mcpCliServerName} -- ${quoteCommandPath(mcpCliEntry.command)} ${mcpCliEntry.args.join(" ")}`
}

export function mcpCodexAddCommandText(mcpCliServerName: string, mcpCliEntry: McpClientServerEntry): string {
  return `codex mcp add ${mcpCliServerName} -- ${quoteCommandPath(mcpCliEntry.command)} ${mcpCliEntry.args.join(" ")}`
}

// -- Installed-entry comparison and path drift -------------------------------

export function mcpClientCommandsMatch(
  mcpClientPlatformName: NodeJS.Platform, mcpInstalledCommand: string, mcpExpectedCommand: string,
): boolean {
  if (mcpClientPlatformName === "win32") {
    return mcpInstalledCommand.toLowerCase() === mcpExpectedCommand.toLowerCase()
  }
  return mcpInstalledCommand === mcpExpectedCommand
}

export function mcpStatusForEntryRead(
  mcpEnvInputs: McpClientEnvironmentInputs, mcpEntryRead: McpClientEntryReadResult, mcpClientPresent: boolean,
): McpClientStatus {
  const mcpExpectedEntry = mcpExpectedServerEntry(mcpEnvInputs)
  if (mcpEntryRead.entry !== null) {
    const mcpCommandMatches = mcpClientCommandsMatch(mcpEnvInputs.mcpClientPlatformName, mcpEntryRead.entry.command, mcpExpectedEntry.command)
    const mcpArgsMatch = mcpEntryRead.entry.args.length === mcpExpectedEntry.args.length &&
      mcpEntryRead.entry.args.every((mcpInstalledArg, mcpArgIndex) => mcpInstalledArg === mcpExpectedEntry.args[mcpArgIndex])
    return mcpCommandMatches && mcpArgsMatch ? "connected" : "needs_repair"
  }
  if (mcpEntryRead.exists && !mcpEntryRead.parseOk) return mcpClientPresent ? "detected" : "not_detected"
  return mcpClientPresent ? "detected" : "not_detected"
}

// -- Detection ----------------------------------------------------------------

function mcpDarwinAppPresent(mcpEnvInputs: McpClientEnvironmentInputs, mcpAppBundleName: string): boolean {
  if (mcpEnvInputs.mcpClientPlatformName !== "darwin") return false
  return mcpClientPathExists(mcpEnvInputs, `/Applications/${mcpAppBundleName}`) ||
    mcpClientPathExists(mcpEnvInputs, mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, "Applications", mcpAppBundleName))
}

function mcpWindowsProgramPresent(mcpEnvInputs: McpClientEnvironmentInputs, ...mcpProgramParts: string[]): boolean {
  if (mcpEnvInputs.mcpClientPlatformName !== "win32") return false
  const mcpLocalAppDataDir = mcpEnvInputs.mcpClientEnvVars.LOCALAPPDATA ?? mcpClientJoin(mcpEnvInputs, mcpEnvInputs.mcpClientHomeDir, "AppData", "Local")
  const roots = [mcpClientJoin(mcpEnvInputs, mcpLocalAppDataDir, "Programs"),
    mcpEnvInputs.mcpClientEnvVars.ProgramFiles, mcpEnvInputs.mcpClientEnvVars["ProgramFiles(x86)"]]
  return roots.some(root => !!root && mcpClientPathExists(mcpEnvInputs, mcpClientJoin(mcpEnvInputs, root, ...mcpProgramParts)))
}

function codexDesktopPresent(env: McpClientEnvironmentInputs): boolean {
  if (env.mcpClientPlatformName === "darwin") {
    // Older ChatGPT chat-only builds have no local Codex runtime.
    return mcpDarwinAppPresent(env, "Codex.app") ||
      mcpDarwinAppPresent(env, "ChatGPT.app/Contents/Resources/codex-cli/bin/codex")
  }
  if (env.mcpClientPlatformName !== "win32") return false
  if (mcpWindowsProgramPresent(env, "Codex", "Codex.exe")) return true
  const local = env.mcpClientEnvVars.LOCALAPPDATA || mcpClientJoin(env, env.mcpClientHomeDir, "AppData", "Local")
  try {
    return (env.mcpClientListDir ?? readdirSync)(mcpClientJoin(env, local, "Packages"))
      .some(name => /^OpenAI\.Codex_[a-z0-9]+$/i.test(name))
  } catch { return false }
}

function cursorDesktopPresent(env: McpClientEnvironmentInputs): boolean {
  return mcpDarwinAppPresent(env, "Cursor.app") || mcpWindowsProgramPresent(env, "cursor", "Cursor.exe")
}

export function cursorCliOnly(env: McpClientEnvironmentInputs): boolean {
  return !cursorDesktopPresent(env) && mcpFindGuiExecutable(env, "cursor-agent", env.mcpClientPathExists) !== null
}

function mcpDirNameForClientPlatform(mcpEnvInputs: McpClientEnvironmentInputs, mcpFilePath: string): string {
  return mcpEnvInputs.mcpClientPlatformName === "win32" ? win32.dirname(mcpFilePath) : posix.dirname(mcpFilePath)
}

/** Stable VS Code wins when both flavors are present; Insiders-only machines use Insiders. */
export function mcpDetectVsCodeFlavor(mcpEnvInputs: McpClientEnvironmentInputs): McpVsCodeFlavorName {
  const mcpStablePresent = mcpDarwinAppPresent(mcpEnvInputs, "Visual Studio Code.app") ||
    mcpWindowsProgramPresent(mcpEnvInputs, "Microsoft VS Code", "Code.exe") ||
    mcpClientPathExists(mcpEnvInputs, mcpVsCodeUserDir(mcpEnvInputs, "stable"))
  return !mcpStablePresent && mcpVsCodePresent(mcpEnvInputs) ? "insiders" : "stable"
}

function mcpVsCodePresent(mcpEnvInputs: McpClientEnvironmentInputs): boolean {
  return mcpDarwinAppPresent(mcpEnvInputs, "Visual Studio Code.app") ||
    mcpDarwinAppPresent(mcpEnvInputs, "Visual Studio Code - Insiders.app") ||
    mcpWindowsProgramPresent(mcpEnvInputs, "Microsoft VS Code", "Code.exe") ||
    mcpWindowsProgramPresent(mcpEnvInputs, "Microsoft VS Code Insiders", "Code - Insiders.exe") ||
    mcpClientPathExists(mcpEnvInputs, mcpVsCodeUserDir(mcpEnvInputs, "stable")) ||
    mcpClientPathExists(mcpEnvInputs, mcpVsCodeUserDir(mcpEnvInputs, "insiders"))
}

function mcpBaseCard(mcpCardInputs: {
  id: McpClientId
  label: string
  status: McpClientStatus
  availableOnPlatform: boolean
  configPath: string | null
  entryRead: McpClientEntryReadResult | null
  present: boolean
  detail: string
  copySnippet: string
  copyCommand?: string | null
  experimental?: boolean
}): McpClientCard {
  const mcpCardEntry = mcpCardInputs.entryRead?.entry ?? null
  return {
    id: mcpCardInputs.id,
    label: mcpCardInputs.label,
    status: mcpCardInputs.status,
    availableOnPlatform: mcpCardInputs.availableOnPlatform,
    ...(mcpCardInputs.experimental ? { experimental: true } : {}),
    configPath: mcpCardInputs.configPath,
    installedCommand: mcpCardInputs.status === "connected" ? mcpCardEntry?.command ?? null : null,
    configParseError: mcpCardInputs.entryRead !== null && mcpCardInputs.entryRead.exists && !mcpCardInputs.entryRead.parseOk,
    clientRunning: null,
    canInstall: mcpCardInputs.availableOnPlatform && mcpCardInputs.present && mcpCardInputs.status !== "connected" && mcpCardInputs.entryRead?.parseOk !== false,
    canUninstall: mcpCardEntry !== null,
    detail: mcpCardInputs.detail,
    copySnippet: mcpCardInputs.copySnippet,
    copyCommand: mcpCardInputs.copyCommand ?? null,
  }
}

export function mcpDetectClients(mcpEnvInputs: McpClientEnvironmentInputs): McpClientCard[] {
  const mcpServerName = mcpExpectedServerName(mcpEnvInputs)
  const mcpExpectedEntry = mcpExpectedServerEntry(mcpEnvInputs)
  const mcpStdioSnippet = mcpStdioJsonSnippet(mcpServerName, mcpExpectedEntry)
  const mcpExecutableCheck = mcpEnvInputs.mcpClientPathExists
  const mcpCards: McpClientCard[] = []

  // Claude Desktop
  const mcpClaudeDesktopPath = mcpClaudeDesktopConfigPath(mcpEnvInputs)
  const mcpClaudeDesktopEntry = mcpClaudeDesktopPath !== null
    ? mcpReadJsonServerEntry(mcpClaudeDesktopPath, "mcpServers", mcpServerName)
    : null
  const mcpClaudeDesktopPresent = mcpClaudeDesktopPath !== null && (
    mcpDarwinAppPresent(mcpEnvInputs, "Claude.app") ||
    mcpWindowsProgramPresent(mcpEnvInputs, "Claude", "Claude.exe") ||
    mcpClientPathExists(mcpEnvInputs, mcpDirNameForClientPlatform(mcpEnvInputs, mcpClaudeDesktopPath)) ||
    (mcpClaudeDesktopEntry?.exists ?? false))
  mcpCards.push(mcpBaseCard({
    id: "claude-desktop", label: "Claude Desktop",
    status: mcpClaudeDesktopEntry !== null ? mcpStatusForEntryRead(mcpEnvInputs, mcpClaudeDesktopEntry, mcpClaudeDesktopPresent) : "not_detected",
    availableOnPlatform: mcpClaudeDesktopPath !== null,
    configPath: mcpClaudeDesktopPath, entryRead: mcpClaudeDesktopEntry, present: mcpClaudeDesktopPresent,
    detail: "Quit and reopen Claude Desktop after setup. Use either the configuration or the extension.",
    copySnippet: mcpStdioSnippet,
  }))

  // Claude Code
  const mcpClaudeCodePath = mcpClaudeCodeConfigPath(mcpEnvInputs)
  const mcpClaudeCodeEntry = mcpReadJsonServerEntry(mcpClaudeCodePath, "mcpServers", mcpServerName)
  const mcpClaudeBinary = mcpFindGuiExecutable(mcpEnvInputs, "claude", mcpExecutableCheck)
  const mcpClaudeCodePresent = mcpClaudeBinary !== null || mcpClaudeCodeEntry.exists
  mcpCards.push(mcpBaseCard({
    id: "claude-code", label: "Claude Code",
    status: mcpStatusForEntryRead(mcpEnvInputs, mcpClaudeCodeEntry, mcpClaudeCodePresent),
    availableOnPlatform: true, configPath: mcpClaudeCodePath, entryRead: mcpClaudeCodeEntry,
    present: mcpClaudeCodePresent,
    detail: "Start a new Claude Code session and check /mcp in a trusted folder.",
    copySnippet: mcpStdioSnippet, copyCommand: mcpClaudeCodeAddCommandText(mcpServerName, mcpExpectedEntry),
  }))

  // The CLI, IDE and local desktop sessions share the user's configuration.
  const mcpCodexPath = mcpCodexConfigPath(mcpEnvInputs)
  const mcpCodexEntry = mcpReadTomlServerEntry(mcpCodexPath, mcpServerName)
  const mcpCodexBinary = mcpFindGuiExecutable(mcpEnvInputs, "codex", mcpExecutableCheck)
  const mcpCodexPresent = mcpCodexBinary !== null || mcpCodexEntry.exists || codexDesktopPresent(mcpEnvInputs)
  mcpCards.push(mcpBaseCard({
    id: "codex", label: "Codex",
    status: mcpStatusForEntryRead(mcpEnvInputs, mcpCodexEntry, mcpCodexPresent),
    availableOnPlatform: true, configPath: mcpCodexPath, entryRead: mcpCodexEntry,
    present: mcpCodexPresent,
    detail: "Shared by Codex CLI, IDE extensions and local Codex sessions in ChatGPT desktop. Start a new session.",
    copySnippet: mcpTomlSnippetForServer(mcpServerName, mcpExpectedEntry),
    copyCommand: mcpCodexBinary ? mcpCodexAddCommandText(mcpServerName, mcpExpectedEntry) : null,
  }))

  // Copilot Global is shared by the CLI and the native Copilot harness in
  // VS Code. The older editor-managed profile below uses a different schema.
  const mcpVsCodeIsPresent = mcpVsCodePresent(mcpEnvInputs)
  const copilotPath = mcpCopilotConfigPath(mcpEnvInputs)
  const copilotEntry = mcpReadJsoncServerEntry(copilotPath, "mcpServers", mcpServerName)
  const copilotBinary = mcpFindGuiExecutable(mcpEnvInputs, "copilot", mcpExecutableCheck)
  const copilotPresent = copilotEntry.exists || copilotBinary !== null || mcpVsCodeIsPresent
  mcpCards.push(mcpBaseCard({
    id: "copilot-cli", label: "GitHub Copilot",
    status: mcpStatusForEntryRead(mcpEnvInputs, copilotEntry, copilotPresent),
    availableOnPlatform: true, configPath: copilotPath, entryRead: copilotEntry, present: copilotPresent,
    detail: "For Copilot CLI and Copilot in VS Code. Run /mcp reload in the CLI or open Chat: Open Customizations → MCP Servers in VS Code.",
    copySnippet: mcpCopilotSnippet(mcpServerName, mcpExpectedEntry),
    copyCommand: copilotBinary ? `copilot mcp add --timeout ${COPILOT_SERVER_DEFAULTS.timeout} ${mcpServerName} -- ${quoteCommandPath(mcpExpectedEntry.command)} ${mcpExpectedEntry.args.join(" ")}` : null,
  }))

  // VS Code
  const mcpVsCodeFlavor = mcpDetectVsCodeFlavor(mcpEnvInputs)
  const mcpVsCodePath = mcpVsCodeConfigPath(mcpEnvInputs, mcpVsCodeFlavor)
  const mcpVsCodeEntry = mcpReadJsoncServerEntry(mcpVsCodePath, "servers", mcpServerName)
  mcpCards.push(mcpBaseCard({
    id: "vscode", label: mcpVsCodeFlavor === "insiders" ? "VS Code Insiders" : "VS Code",
    status: mcpStatusForEntryRead(mcpEnvInputs, mcpVsCodeEntry, mcpVsCodeIsPresent),
    availableOnPlatform: true, configPath: mcpVsCodePath, entryRead: mcpVsCodeEntry,
    present: mcpVsCodeIsPresent,
    detail: "For editor-managed profiles. For current Copilot sessions, use GitHub Copilot above. Install in one place to avoid duplicate tools.",
    copySnippet: mcpVsCodeJsonSnippet(mcpServerName, mcpExpectedEntry),
  }))

  // Cursor
  const mcpCursorPath = mcpCursorConfigPath(mcpEnvInputs)
  const mcpCursorEntry = mcpReadJsonServerEntry(mcpCursorPath, "mcpServers", mcpServerName)
  const cliOnly = cursorCliOnly(mcpEnvInputs)
  const mcpCursorPresent = cliOnly || cursorDesktopPresent(mcpEnvInputs) ||
    mcpClientPathExists(mcpEnvInputs, mcpDirNameForClientPlatform(mcpEnvInputs, mcpCursorPath))
  mcpCards.push(mcpBaseCard({
    id: "cursor", label: "Cursor",
    status: mcpStatusForEntryRead(mcpEnvInputs, mcpCursorEntry, mcpCursorPresent),
    availableOnPlatform: true, configPath: mcpCursorPath, entryRead: mcpCursorEntry,
    present: mcpCursorPresent,
    detail: cliOnly ? "Enable the server in Cursor CLI, then check its tools with cursor-agent mcp list-tools " + mcpServerName + "."
      : "Approve the prompt in Cursor and check its MCP tools. Cursor CLI reads the same user settings.",
    copySnippet: mcpStdioSnippet,
  }))

  // Devin Local and CLI use a new file, separate from legacy Windsurf / Cascade.
  const devinPath = mcpDevinConfigPath(mcpEnvInputs)
  const devinEntry = mcpReadJsonServerEntry(devinPath, "mcpServers", mcpServerName)
  const devinPresent = mcpDarwinAppPresent(mcpEnvInputs, "Devin.app") || mcpDarwinAppPresent(mcpEnvInputs, "Devin Desktop.app") ||
    mcpWindowsProgramPresent(mcpEnvInputs, "Devin", "Devin.exe") ||
    mcpFindGuiExecutable(mcpEnvInputs, "devin", mcpExecutableCheck) !== null ||
    mcpClientPathExists(mcpEnvInputs, mcpDirNameForClientPlatform(mcpEnvInputs, devinPath))
  mcpCards.push(mcpBaseCard({
    id: "devin", label: "Devin Desktop and CLI",
    status: mcpStatusForEntryRead(mcpEnvInputs, devinEntry, devinPresent),
    availableOnPlatform: true, configPath: devinPath, entryRead: devinEntry, present: devinPresent,
    detail: "For Devin Local. Refresh MCPs under This computer. Keep this server out of Devin Cloud.",
    copySnippet: mcpStdioSnippet,
  }))

  // Windsurf
  const mcpWindsurfPath = mcpWindsurfConfigPath(mcpEnvInputs)
  const mcpWindsurfEntry = mcpReadJsonServerEntry(mcpWindsurfPath, "mcpServers", mcpServerName)
  const mcpWindsurfPresent = mcpDarwinAppPresent(mcpEnvInputs, "Windsurf.app") ||
    mcpWindowsProgramPresent(mcpEnvInputs, "Windsurf", "Windsurf.exe") ||
    mcpClientPathExists(mcpEnvInputs, mcpDirNameForClientPlatform(mcpEnvInputs, mcpWindsurfPath))
  mcpCards.push(mcpBaseCard({
    id: "windsurf", label: "Windsurf",
    status: mcpStatusForEntryRead(mcpEnvInputs, mcpWindsurfEntry, mcpWindsurfPresent),
    availableOnPlatform: true, configPath: mcpWindsurfPath, entryRead: mcpWindsurfEntry,
    present: mcpWindsurfPresent,
    detail: "For older Windsurf installations. Refresh the MCP list in Cascade. For current releases use Devin Desktop and CLI.",
    copySnippet: mcpStdioSnippet,
  }))

  // Windows On-Device Agent Registry (Experimental, Windows only)
  const mcpOdrAvailable = mcpEnvInputs.mcpClientPlatformName === "win32"
  const mcpOdrBinary = mcpWindowsOdrPath(mcpEnvInputs)
  mcpCards.push(mcpBaseCard({
    id: "windows-odr", label: "Windows Agent Registry",
    status: mcpOdrBinary !== null ? "detected" : "not_detected",
    availableOnPlatform: mcpOdrAvailable && mcpOdrBinary !== null, configPath: null, entryRead: null,
    present: mcpOdrBinary !== null, experimental: true,
    detail: "Registers TenuVault with the Windows On-Device Agent Registry. Needs the Windows 11 AI preview parts.",
    copySnippet: mcpStdioSnippet,
  }))

  // Other MCP clients (snippets only)
  mcpCards.push({
    id: "other", label: "Other MCP clients", status: "detected", availableOnPlatform: true,
    configPath: null, installedCommand: null, configParseError: false, clientRunning: null,
    canInstall: false, canUninstall: false,
    detail: "Copy the settings into any other local MCP client that can start a program.",
    copySnippet: mcpStdioSnippet, copyCommand: null,
  })

  return mcpCards
}
