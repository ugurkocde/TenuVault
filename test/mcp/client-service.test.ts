import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpClientSetupService } from "../../src/main/mcp/client-service"
import type { McpExecFileOutcome, McpExecFileRunner } from "../../src/main/mcp/client-install"
import type { McpClientEnvironmentInputs } from "../../src/main/mcp/client-detect"
import type { McpConfig } from "../../src/main/mcp/config"

let bridgePath = ""

let root = ""
let home = ""
let userData = ""
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tv-mcp-service-"))
  home = join(root, "home")
  userData = join(root, "userData")
  mkdirSync(home, { recursive: true })
  mkdirSync(userData, { recursive: true })
  // A real, writable bridge location so the macOS disk-image guard stays clear.
  bridgePath = join(root, "TenuVault.app", "Contents", "Resources", "mcp", "tenuvault-mcp")
  mkdirSync(join(root, "TenuVault.app", "Contents", "Resources", "mcp"), { recursive: true })
  writeFileSync(bridgePath, "fake bridge")
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

interface Harness {
  service: McpClientSetupService
  storeValues: Map<string, string>
  execCalls: Array<{ file: string; args: string[] }>
  openedUrls: string[]
  clipboardTexts: string[]
  appliedPrevious: McpConfig[]
}

function makeHarness(options: {
  entitled?: boolean
  execImpl?: (file: string, args: string[]) => Promise<McpExecFileOutcome>
  execPath?: string
  extraExisting?: string[]
} = {}): Harness {
  const storeValues = new Map<string, string>()
  const execCalls: Harness["execCalls"] = []
  const openedUrls: string[] = []
  const clipboardTexts: string[] = []
  const appliedPrevious: McpConfig[] = []
  const allowed = new Set(options.extraExisting ?? [])
  const envInputs: McpClientEnvironmentInputs = {
    mcpClientPlatformName: "darwin",
    mcpClientHomeDir: home,
    mcpClientEnvVars: { PATH: "" },
    mcpClientPathExists: candidate =>
      allowed.has(candidate) || (candidate.startsWith(root) && existsSync(candidate)),
    mcpClientBridgeChannel: "stable",
    mcpClientBridgePath: bridgePath,
  }
  const defaultExec = async (file: string, args: string[]): Promise<McpExecFileOutcome> => {
    if (file.endsWith("pgrep")) throw Object.assign(new Error("no match"), { code: 1 })
    if (file === bridgePath && args.includes("--self-test")) {
      return { stdout: "ok:list_tenants\nself-test ok in 7 ms\n", stderr: "" }
    }
    return { stdout: "", stderr: "" }
  }
  const execRunner: McpExecFileRunner = async (file, args) => {
    execCalls.push({ file, args: [...args] })
    return (options.execImpl ?? defaultExec)(file, args)
  }
  const service = new McpClientSetupService({
    mcpServiceStore: {
      get: key => storeValues.get(key) ?? null,
      set: (key, value) => { storeValues.set(key, value) },
      delete: key => { storeValues.delete(key) },
    },
    mcpServiceUserDataDir: userData,
    mcpServiceInstallDeps: {
      mcpInstallEnv: envInputs,
      mcpInstallExecFile: execRunner,
      mcpInstallOpenExternal: async url => { openedUrls.push(url) },
      mcpInstallRuntimeFilePath: join(userData, "mcp-runtime.json"),
      mcpInstallOdrManifestPath: join(userData, "mcp-odr-manifest.json"),
      mcpInstallAppVersionText: "0.7.0",
    },
    mcpServiceExecPath: options.execPath ?? "/Applications/TenuVault.app/Contents/MacOS/TenuVault",
    mcpServiceRequireEntitlement: async () => {
      if (options.entitled === false) throw new Error("The local MCP server: included in TenuVault Pro and MSP. Upgrade on the License page.")
    },
    mcpServiceApplyConfigChange: async previous => { appliedPrevious.push(previous) },
    mcpServiceServerRunning: () => false,
    mcpServiceServerPort: () => null,
    mcpServiceServerEndpoint: () => null,
    mcpServicePendingCount: () => 0,
    mcpServicePendingViews: () => [],
    mcpServiceRecentActivity: () => [],
    mcpServiceClipboardWrite: text => { clipboardTexts.push(text) },
    mcpServiceDefaultPort: 47621,
  })
  return { service, storeValues, execCalls, openedUrls, clipboardTexts, appliedPrevious }
}

function claudeDesktopConfig(): string {
  return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
}

describe("client install and uninstall through the service", () => {
  it("installs Claude Desktop into the fake home only, then uninstalls only our entry", async () => {
    const harness = makeHarness({ extraExisting: ["/Applications/Claude.app"] })
    const installed = await harness.service.installClient("claude-desktop")
    expect(installed).toMatchObject({ ok: true, method: "config", configPath: claudeDesktopConfig() })
    expect(installed.configPath!.startsWith(home)).toBe(true)
    const state = await harness.service.screenState()
    expect(state.clients.find(client => client.id === "claude-desktop")?.status).toBe("connected")

    const removed = await harness.service.uninstallClient("claude-desktop")
    expect(removed.ok).toBe(true)
    expect(JSON.parse(readFileSync(claudeDesktopConfig(), "utf8")).mcpServers.tenuvault).toBeUndefined()
  })

  it("runs the Claude Code CLI with an argv array pinned to the bridge path", async () => {
    const binDir = join(home, ".local", "bin")
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, "claude"), "#!/bin/sh\n")
    const harness = makeHarness()
    const installed = await harness.service.installClient("claude-code")
    expect(installed).toMatchObject({ ok: true, method: "cli" })
    const addCall = harness.execCalls.find(call => call.args[0] === "mcp" && call.args[1] === "add")
    expect(addCall?.file).toBe(join(binDir, "claude"))
    expect(addCall?.args).toEqual(["mcp", "add", "--scope", "user", "tenuvault", "--", bridgePath, "--channel", "stable"])
  })

  it("falls back to the config file when the CLI refuses", async () => {
    const binDir = join(home, ".local", "bin")
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, "claude"), "#!/bin/sh\n")
    const harness = makeHarness({
      execImpl: async () => { throw Object.assign(new Error("already exists"), { stderr: "already exists" }) },
    })
    const installed = await harness.service.installClient("claude-code")
    expect(installed).toMatchObject({ ok: true, method: "config" })
    const parsed = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"))
    expect(parsed.mcpServers.tenuvault.command).toBe(bridgePath)
  })

  it("opens an allowlisted VS Code deeplink built in main", async () => {
    mkdirSync(join(home, "Library", "Application Support", "Code", "User"), { recursive: true })
    const harness = makeHarness()
    const installed = await harness.service.installClient("vscode")
    expect(installed).toMatchObject({ ok: true, method: "deeplink" })
    expect(harness.openedUrls).toHaveLength(1)
    expect(harness.openedUrls[0]).toContain(encodeURIComponent(bridgePath).slice(0, 20))
    expect(harness.openedUrls[0]!.startsWith("vscode:mcp/install?")).toBe(true)
  })

  it("returns path plus snippet and leaves an unparseable file untouched", async () => {
    const harness = makeHarness({ extraExisting: ["/Applications/Claude.app"] })
    mkdirSync(join(home, "Library", "Application Support", "Claude"), { recursive: true })
    writeFileSync(claudeDesktopConfig(), "{ broken")
    const installed = await harness.service.installClient("claude-desktop")
    expect(installed.ok).toBe(false)
    expect(installed.configPath).toBe(claudeDesktopConfig())
    expect(installed.snippet).toContain(bridgePath)
    expect(readFileSync(claudeDesktopConfig(), "utf8")).toBe("{ broken")
  })

  it("repairs a drifted entry to the current bridge path", async () => {
    const harness = makeHarness()
    const windsurfPath = join(home, ".codeium", "windsurf", "mcp_config.json")
    mkdirSync(join(home, ".codeium", "windsurf"), { recursive: true })
    writeFileSync(windsurfPath, JSON.stringify({
      mcpServers: { tenuvault: { command: "/OldPlace/tenuvault-mcp", args: ["--channel", "stable"] } },
    }))
    const before = await harness.service.screenState()
    expect(before.repairNeeded).toContain("windsurf")
    const repairs = await harness.service.repairClients()
    expect(repairs).toHaveLength(1)
    expect(repairs[0]).toMatchObject({ clientId: "windsurf", ok: true })
    expect(JSON.parse(readFileSync(windsurfPath, "utf8")).mcpServers.tenuvault.command).toBe(bridgePath)
  })

  it("blocks installs while translocated", async () => {
    const harness = makeHarness({
      execPath: "/private/var/folders/ab/T/AppTranslocation/XYZ/d/TenuVault.app/Contents/MacOS/TenuVault",
      extraExisting: ["/Applications/Claude.app"],
    })
    const installed = await harness.service.installClient("claude-desktop")
    expect(installed.ok).toBe(false)
    expect(installed.message).toContain("Applications folder")
    expect(existsSync(claudeDesktopConfig())).toBe(false)
    const state = await harness.service.screenState()
    expect(state.settings.translocationBlocked).toBe(true)
  })

  it("reports bridge self-test latency", async () => {
    const harness = makeHarness()
    await expect(harness.service.selfTest()).resolves.toEqual({ ok: true, latencyMs: 7, error: null })
  })
})

describe("MCP settings plumbing", () => {
  it("refuses to enable the server without a Pro-covered tenant", async () => {
    const harness = makeHarness({ entitled: false })
    await expect(harness.service.applySettingsPatch({ enabled: true })).rejects.toThrow("Pro")
    expect(harness.service.sidebarStatus().enabled).toBe(false)
  })

  it("saves settings, writes the auto-launch prefs file and applies the change", async () => {
    const harness = makeHarness()
    const state = await harness.service.applySettingsPatch({
      enabled: true, mode: "guarded-actions", autoAllowStartBackup: true, autoLaunch: true,
    })
    expect(state.settings).toMatchObject({
      enabled: true, mode: "guarded-actions", autoAllowStartBackup: true, autoLaunch: true,
      serverName: "tenuvault", bridgePath,
    })
    expect(JSON.parse(readFileSync(join(userData, "mcp-bridge-prefs.json"), "utf8"))).toEqual({ autoLaunch: true })
    expect(harness.appliedPrevious).toHaveLength(1)
    expect(harness.service.sidebarStatus()).toEqual({
      enabled: true, serverRunning: false, pendingCount: 0, mode: "guarded-actions",
    })
  })

  it("rejects an out-of-range Advanced port and bad patch shapes", async () => {
    const harness = makeHarness()
    await expect(harness.service.applySettingsPatch({ advancedHttpPort: 80 })).rejects.toThrow("port")
    await expect(harness.service.applySettingsPatch({ enabled: "yes" })).rejects.toThrow("Invalid")
    await expect(harness.service.applySettingsPatch({ mode: "open" })).rejects.toThrow("Invalid")
  })

  it("keeps the Advanced HTTP token out of screen state, snippets and logs", async () => {
    const harness = makeHarness()
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const state = await harness.service.applySettingsPatch({ enabled: true, advancedHttpEnabled: true })
      const stored = JSON.parse(harness.storeValues.get("mcp.config")!) as { persistentToken?: string }
      expect(stored.persistentToken).toMatch(/^[\w-]{43}$/)
      const tokenText = stored.persistentToken!
      expect(state.settings.hasAdvancedHttpToken).toBe(true)
      expect(state.settings.httpEndpoint).toBe("http://127.0.0.1:47621/mcp")
      expect(state.otherSnippets.http).toContain("http://127.0.0.1:47621/mcp")
      expect(JSON.stringify(state)).not.toContain(tokenText)

      // Copy goes through the main-process clipboard; only a boolean comes back.
      expect(harness.service.copyAdvancedHttpToken()).toBe(true)
      expect(harness.clipboardTexts).toEqual([tokenText])

      const rotated = await harness.service.rotateAdvancedHttpToken()
      const rotatedStored = JSON.parse(harness.storeValues.get("mcp.config")!) as { persistentToken?: string }
      expect(rotatedStored.persistentToken).not.toBe(tokenText)
      expect(JSON.stringify(rotated)).not.toContain(rotatedStored.persistentToken!)

      const loggedText = [...logSpy.mock.calls, ...warnSpy.mock.calls].flat().map(String).join(" ")
      expect(loggedText).not.toContain(tokenText)
      expect(loggedText).not.toContain(rotatedStored.persistentToken!)
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it("shows no HTTP snippet while Advanced HTTP is off", async () => {
    const harness = makeHarness()
    const state = await harness.service.screenState()
    expect(state.otherSnippets.http).toBeNull()
    expect(state.settings.httpEndpoint).toBeNull()
    expect(state.otherSnippets.stdio).toContain(bridgePath)
  })
})
