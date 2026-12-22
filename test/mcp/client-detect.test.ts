import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  mcpAppTranslocationGuard, mcpClaudeDesktopConfigPath, mcpCursorInstallDeeplink,
  mcpDetectClients, mcpFindGuiExecutable, mcpIsAllowedInstallDeeplink, mcpVsCodeInstallDeeplink,
  type McpClientEnvironmentInputs,
} from "../../src/main/mcp/client-detect"
import { mcpMergeJsonServerEntry } from "../../src/main/mcp/client-safe-write"

let home = ""
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "tv-mcp-home-")) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

const bridgePath = "/Applications/TenuVault.app/Contents/Resources/mcp/tenuvault-mcp"

/** Exists check confined to the fake home plus an explicit allowlist, so host binaries never leak in. */
function fakeExists(extra: string[] = []) {
  const allowed = new Set(extra)
  return (candidate: string) => allowed.has(candidate) || (candidate.startsWith(home) && existsSync(candidate))
}

function envInputs(overrides: Partial<McpClientEnvironmentInputs> = {}): McpClientEnvironmentInputs {
  return {
    mcpClientPlatformName: "darwin",
    mcpClientHomeDir: home,
    mcpClientEnvVars: { PATH: "" },
    mcpClientPathExists: fakeExists(),
    mcpClientBridgeChannel: "stable",
    mcpClientBridgePath: bridgePath,
    ...overrides,
  }
}

function card(inputs: McpClientEnvironmentInputs, id: string) {
  return mcpDetectClients(inputs).find(candidate => candidate.id === id)!
}

describe("GUI-safe executable lookup", () => {
  it("finds a CLI under ~/.local/bin without a login-shell PATH", () => {
    const binDir = join(home, ".local", "bin")
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, "claude"), "#!/bin/sh\n")
    expect(mcpFindGuiExecutable(envInputs(), "claude", fakeExists())).toBe(join(binDir, "claude"))
  })

  it("returns null when the CLI is nowhere GUI apps search", () => {
    expect(mcpFindGuiExecutable(envInputs(), "codex", fakeExists())).toBeNull()
  })

  it("prefers .exe over .cmd shims on Windows", () => {
    const npmDir = "C:\\Users\\Admin\\AppData\\Roaming\\npm"
    const inputs = envInputs({
      mcpClientPlatformName: "win32",
      mcpClientHomeDir: "C:\\Users\\Admin",
      mcpClientEnvVars: { PATH: "", APPDATA: "C:\\Users\\Admin\\AppData\\Roaming", SystemRoot: "C:\\Windows" },
      mcpClientPathExists: candidate => candidate === `${npmDir}\\codex.cmd` || candidate === `${npmDir}\\codex.exe`,
    })
    expect(mcpFindGuiExecutable(inputs, "codex", inputs.mcpClientPathExists)).toBe(`${npmDir}\\codex.exe`)
  })
})

describe("client detection with a fake home", () => {
  it("reports not_detected for an empty home (except Other)", () => {
    const inputs = envInputs()
    expect(card(inputs, "claude-desktop").status).toBe("not_detected")
    expect(card(inputs, "claude-code").status).toBe("not_detected")
    expect(card(inputs, "codex").status).toBe("not_detected")
    expect(card(inputs, "vscode").status).toBe("not_detected")
    expect(card(inputs, "other").status).toBe("detected")
    expect(card(inputs, "windows-odr").availableOnPlatform).toBe(false)
  })

  it("detects Claude Desktop from the app bundle and reports connected after a merge", () => {
    const inputs = envInputs({ mcpClientPathExists: fakeExists(["/Applications/Claude.app"]) })
    expect(card(inputs, "claude-desktop").status).toBe("detected")
    const configPath = mcpClaudeDesktopConfigPath(inputs)!
    mcpMergeJsonServerEntry({
      filePath: configPath, topLevelKey: "mcpServers", serverName: "tenuvault",
      entry: { command: bridgePath, args: ["--channel", "stable"] },
    })
    const connected = card(inputs, "claude-desktop")
    expect(connected.status).toBe("connected")
    expect(connected.installedCommand).toBe(bridgePath)
    expect(connected.canUninstall).toBe(true)
  })

  it("flags path drift as needs_repair when the entry points at a stale bridge", () => {
    const inputs = envInputs({ mcpClientPathExists: fakeExists(["/Applications/Claude.app"]) })
    const configPath = mcpClaudeDesktopConfigPath(inputs)!
    mcpMergeJsonServerEntry({
      filePath: configPath, topLevelKey: "mcpServers", serverName: "tenuvault",
      entry: { command: "/OldPlace/TenuVault.app/Contents/Resources/mcp/tenuvault-mcp", args: ["--channel", "stable"] },
    })
    expect(card(inputs, "claude-desktop").status).toBe("needs_repair")
  })

  it("detects Codex from an existing config.toml", () => {
    mkdirSync(join(home, ".codex"), { recursive: true })
    writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-5"\n')
    expect(card(envInputs(), "codex").status).toBe("detected")
  })

  it("resolves the Windows MSIX Claude package-family config path", () => {
    const inputs = envInputs({
      mcpClientPlatformName: "win32",
      mcpClientHomeDir: "C:\\Users\\Admin",
      mcpClientEnvVars: {
        PATH: "", APPDATA: "C:\\Users\\Admin\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\Admin\\AppData\\Local", SystemRoot: "C:\\Windows",
      },
      mcpClientPathExists: () => false,
      mcpClientListDir: () => ["Microsoft.WindowsStore_abc", "Claude_pzs8sxrjxfjjc"],
    })
    expect(mcpClaudeDesktopConfigPath(inputs)).toBe(
      "C:\\Users\\Admin\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json")
  })

  it("uses Lab server name and channel arguments in Lab builds", () => {
    const inputs = envInputs({ mcpClientBridgeChannel: "lab" })
    const other = card(inputs, "other")
    expect(other.copySnippet).toContain('"tenuvault-lab"')
    expect(other.copySnippet).toContain('"lab"')
    expect(card(inputs, "claude-code").copyCommand).toContain("tenuvault-lab")
    expect(card(inputs, "codex").copySnippet).toContain("[mcp_servers.tenuvault-lab]")
  })
})

describe("install deeplinks", () => {
  const deeplinkEntry = { command: bridgePath, args: ["--channel", "stable"] }

  it("builds VS Code and Insiders deeplinks carrying the pinned bridge path", () => {
    const stable = mcpVsCodeInstallDeeplink("stable", "tenuvault", deeplinkEntry)
    expect(stable.startsWith("vscode:mcp/install?")).toBe(true)
    const payload = JSON.parse(decodeURIComponent(stable.slice("vscode:mcp/install?".length)))
    expect(payload).toEqual({ name: "tenuvault", command: bridgePath, args: ["--channel", "stable"] })
    expect(mcpVsCodeInstallDeeplink("insiders", "tenuvault", deeplinkEntry).startsWith("vscode-insiders:mcp/install?")).toBe(true)
  })

  it("builds a Cursor deeplink with a base64 config", () => {
    const url = new URL(mcpCursorInstallDeeplink("tenuvault-lab", { command: bridgePath, args: ["--channel", "lab"] }))
    expect(url.protocol).toBe("cursor:")
    expect(url.host).toBe("anysphere.cursor-deeplink")
    expect(url.searchParams.get("name")).toBe("tenuvault-lab")
    const config = JSON.parse(Buffer.from(url.searchParams.get("config")!, "base64").toString("utf8"))
    expect(config).toEqual({ command: bridgePath, args: ["--channel", "lab"] })
  })

  it("allowlist accepts only the exact schemes, host and paths", () => {
    expect(mcpIsAllowedInstallDeeplink(mcpVsCodeInstallDeeplink("stable", "tenuvault", deeplinkEntry))).toBe(true)
    expect(mcpIsAllowedInstallDeeplink(mcpCursorInstallDeeplink("tenuvault", deeplinkEntry))).toBe(true)
    expect(mcpIsAllowedInstallDeeplink("https://example.com/mcp/install")).toBe(false)
    expect(mcpIsAllowedInstallDeeplink("vscode:workbench/action")).toBe(false)
    expect(mcpIsAllowedInstallDeeplink("cursor://evil.example/mcp/install")).toBe(false)
    expect(mcpIsAllowedInstallDeeplink("cursor://anysphere.cursor-deeplink/other/path")).toBe(false)
    expect(mcpIsAllowedInstallDeeplink("not a url")).toBe(false)
  })
})

describe("macOS translocation guard", () => {
  it("blocks config writes from a translocated path", () => {
    const guard = mcpAppTranslocationGuard({
      mcpGuardPlatformName: "darwin",
      mcpGuardExecPath: "/private/var/folders/ab/cd/T/AppTranslocation/XYZ/d/TenuVault.app/Contents/MacOS/TenuVault",
      mcpGuardBridgePath: bridgePath,
      mcpGuardPathWritable: () => true,
    })
    expect(guard.blocked).toBe(true)
    expect(guard.message).toContain("Applications folder")
  })

  it("blocks when the bridge folder is read-only (disk image)", () => {
    const guard = mcpAppTranslocationGuard({
      mcpGuardPlatformName: "darwin",
      mcpGuardExecPath: "/Volumes/TenuVault/TenuVault.app/Contents/MacOS/TenuVault",
      mcpGuardBridgePath: "/Volumes/TenuVault/TenuVault.app/Contents/Resources/mcp/tenuvault-mcp",
      mcpGuardPathWritable: () => false,
    })
    expect(guard.blocked).toBe(true)
  })

  it("allows a normal /Applications install and never blocks other platforms", () => {
    expect(mcpAppTranslocationGuard({
      mcpGuardPlatformName: "darwin",
      mcpGuardExecPath: "/Applications/TenuVault.app/Contents/MacOS/TenuVault",
      mcpGuardBridgePath: bridgePath,
      mcpGuardPathWritable: () => true,
    }).blocked).toBe(false)
    expect(mcpAppTranslocationGuard({
      mcpGuardPlatformName: "win32",
      mcpGuardExecPath: "/private/var/folders/anything",
      mcpGuardBridgePath: "C:\\Program Files\\TenuVault\\resources\\mcp\\tenuvault-mcp.exe",
      mcpGuardPathWritable: () => false,
    }).blocked).toBe(false)
  })
})

describe("desktop applications and Copilot CLI", () => {
  it("distinguishes a ChatGPT desktop local Codex runtime from a chat-only build", () => {
    const chat = "/Applications/ChatGPT.app"
    expect(card(envInputs({ mcpClientPathExists: fakeExists([chat]) }), "codex").status).toBe("not_detected")
    const bundled = envInputs({ mcpClientPathExists: fakeExists([chat + "/Contents/Resources/codex-cli/bin/codex"]) })
    expect(card(bundled, "codex")).toMatchObject({ status: "detected", canInstall: true, copyCommand: null })
    expect(card(bundled, "codex").detail).toContain("ChatGPT desktop")
  })

  it("detects Store Codex, system-wide VS Code and the Copilot CLI Windows shim", () => {
    const inputs = envInputs({
      mcpClientPlatformName: "win32", mcpClientHomeDir: "C:\\Users\\Fictional",
      mcpClientEnvVars: { ProgramFiles: "C:\\Program Files", COPILOT_HOME: "D:\\Copilot" },
      mcpClientPathExists: fakeExists(["C:\\Program Files\\Microsoft VS Code\\Code.exe", "C:\\Users\\Fictional\\AppData\\Roaming\\npm\\copilot.cmd"]),
      mcpClientListDir: () => ["OpenAI.Codex_123ab"],
    })
    expect(card(inputs, "codex").status).toBe("detected")
    expect(card(inputs, "vscode").status).toBe("detected")
    expect(card(inputs, "copilot-cli")).toMatchObject({ status: "detected", configPath: "D:\\Copilot\\mcp-config.json" })
  })

  it("supports a custom COPILOT_HOME and the lab channel without assuming an account", () => {
    const folder = join(home, "custom")
    mkdirSync(folder)
    writeFileSync(join(folder, "mcp-config.json"), "{ // personal settings\n}")
    const inputs = envInputs({ mcpClientEnvVars: { COPILOT_HOME: folder }, mcpClientBridgeChannel: "lab",
      mcpClientPathExists: fakeExists(["/opt/homebrew/bin/copilot"]) })
    expect(card(inputs, "copilot-cli").copyCommand).toContain("copilot mcp add --timeout 120000 tenuvault-lab --")
    expect(card(inputs, "copilot-cli").status).toBe("detected")
    expect(card(inputs, "vscode").status).toBe("not_detected")
  })

  it("offers Copilot Global with a portable stdio configuration on an editor-only install", () => {
    const inputs = envInputs({ mcpClientPathExists: fakeExists(["/Applications/Visual Studio Code.app"]) })
    const copilot = card(inputs, "copilot-cli")
    expect(copilot).toMatchObject({ label: "GitHub Copilot", status: "detected", canInstall: true, copyCommand: null })
    expect(JSON.parse(copilot.copySnippet).mcpServers.tenuvault).toMatchObject({ type: "stdio", tools: ["*"] })
    expect(card(inputs, "vscode").detail).toContain("editor-managed")
    expect(card(inputs, "vscode").configPath).not.toBe(copilot.configPath)
  })
})
