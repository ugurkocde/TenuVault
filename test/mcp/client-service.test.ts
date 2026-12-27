import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpClientSetupService } from "../../src/main/mcp/client-service"
import type { McpExecFileOutcome, McpExecFileRunner } from "../../src/main/mcp/client-install"
import type { McpClientEnvironmentInputs } from "../../src/main/mcp/client-detect"
import type { McpConfig } from "../../src/main/mcp/config"
import { mcpToolSummaries } from "../../src/main/mcp/tool-catalog"
import { serializeWindowsOdrManifest } from "../../src/main/mcp/odr-manifest"

const tenantId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const secondId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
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
  verifyOwner?: (purpose: string) => Promise<void>
  entitled?: boolean
  disabledByPolicy?: boolean
  failStart?: boolean
  tenantIds?: string[]
  execImpl?: (file: string, args: string[]) => Promise<McpExecFileOutcome>
  execPath?: string
  platform?: NodeJS.Platform
  extraExisting?: string[]
} = {}): Harness {
  const storeValues = new Map<string, string>()
  const execCalls: Harness["execCalls"] = []
  const openedUrls: string[] = []
  const clipboardTexts: string[] = []
  const appliedPrevious: McpConfig[] = []
  const allowed = new Set(options.extraExisting ?? [])
  const envInputs: McpClientEnvironmentInputs = {
    mcpClientPlatformName: options.platform ?? "darwin",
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
    verifyOwner: options.verifyOwner ?? (async () => {}),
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
      mcpInstallRuntime: () => null,
      mcpInstallOdrManifestPath: join(userData, "mcp-odr-manifest.json"),
      mcpInstallAppVersionText: "0.7.0",
    },
    mcpServiceExecPath: options.execPath ?? "/Applications/TenuVault.app/Contents/MacOS/TenuVault",
    mcpServiceDisabledByPolicy: !!options.disabledByPolicy,
    mcpServiceEligibleTenantIds: async () => {
      if (options.entitled === false) throw new Error("The local MCP server: included in TenuVault Pro and Enterprise. Upgrade on the License page.")
      return options.tenantIds ?? [tenantId]
    },
    mcpServiceApplyConfigChange: async previous => {
      appliedPrevious.push(previous)
      if (!previous.enabled && options.failStart) throw new Error("Cannot start")
    },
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
  it("flags stale Windows registrations separately from client path repair", async () => {
    const odr = "C:\\Windows\\System32\\odr.exe"
    bridgePath = "C:\\Program Files\\TenuVault\\resources\\mcp\\tenuvault-mcp.exe"
    const { service } = makeHarness({
      platform: "win32", extraExisting: [odr],
      execImpl: async (file, args) => ({ stdout: file === odr && args[1] === "list" ? "tenuvault" : "", stderr: "" }),
    })
    const registration = (state: Awaited<ReturnType<typeof service.screenState>>) => state.clients.find(item => item.id === "windows-odr")
    const missing = await service.screenState()
    expect(registration(missing)).toMatchObject({ status: "needs_repair", canUninstall: true, detail: expect.stringContaining("Unregister") })
    expect(missing.repairNeeded).toEqual([])
    const file = join(userData, "mcp-odr-manifest.json")
    const current = serializeWindowsOdrManifest({
      odrAppVersionText: "0.7.0", odrBridgeChannel: "stable", odrBridgeExecutablePath: bridgePath,
      odrStaticInitializeResult: { protocolVersion: "2025-03-26", serverInfo: { name: "tenuvault", version: "0.7.0" } },
      odrStaticToolsList: mcpToolSummaries(),
    })
    writeFileSync(file, current)
    expect(registration(await service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId], mode: "guarded-actions" }))?.status).toBe("connected")
    writeFileSync(file, current.replaceAll("0.7.0", "0.6.5"))
    expect(registration(await service.screenState())?.status).toBe("needs_repair")
    writeFileSync(file, current)
    expect(registration(await service.applySettingsPatch({ mode: "read-only" }))?.status).toBe("needs_repair")
    expect(await service.repairClients()).toEqual([])
  })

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
    const harness = makeHarness({ execImpl: async () => {
      writeFileSync(join(home, ".claude.json"), JSON.stringify({
        mcpServers: { tenuvault: { command: bridgePath, args: ["--channel", "stable"] } },
      }))
      return { stdout: "", stderr: "" }
    } })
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
      enabled: true, allowedTenantIds: [tenantId], mode: "guarded-actions", autoAllowStartBackup: true, autoLaunch: true,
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
      const state = await harness.service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId], advancedHttpEnabled: true })
      const stored = JSON.parse(harness.storeValues.get("mcp.config")!) as { persistentToken?: string }
      expect(stored.persistentToken).toMatch(/^[\w-]{43}$/)
      const tokenText = stored.persistentToken!
      expect(state.settings.hasAdvancedHttpToken).toBe(true)
      expect(state.settings.httpEndpoint).toBe("http://127.0.0.1:47621/mcp")
      expect(state.otherSnippets.http).toContain("http://127.0.0.1:47621/mcp")
      expect(JSON.stringify(state)).not.toContain(tokenText)

      // Copy goes through the main-process clipboard; only a boolean comes back.
      expect(await harness.service.copyAdvancedHttpToken()).toBe(true)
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

describe("MCP setup safety", () => {
  it("preserves existing read access but drops pre-verification privileges and credentials on upgrade", async () => {
    const { service, storeValues } = makeHarness()
    storeValues.set("mcp.config", JSON.stringify({ enabled: true, mode: "guarded-actions", allowedTenantIds: [tenantId],
      advancedHttpEnabled: true, persistentToken: "a".repeat(43), autoAllowStartBackup: true }))
    expect((await service.screenState()).settings).toMatchObject({
      enabled: true, allowedTenantIds: [tenantId], mode: "read-only",
      autoAllowStartBackup: false, advancedHttpEnabled: false, hasAdvancedHttpToken: false,
    })
    expect(await service.copyAdvancedHttpToken()).toBe(false)
  })

  it("verifies every privilege increase and token copy, never read-only setup or revocation", async () => {
    const verifyOwner = vi.fn(async (_purpose: string): Promise<void> => { throw new Error("cancelled") })
    const { service, clipboardTexts } = makeHarness({ verifyOwner })
    await service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId] })
    expect(verifyOwner).not.toHaveBeenCalled()
    await expect(service.applySettingsPatch({ mode: "guarded-actions" })).rejects.toThrow("cancelled")
    await expect(service.applySettingsPatch({ advancedHttpEnabled: true })).rejects.toThrow("cancelled")
    expect((await service.screenState()).settings).toMatchObject({ mode: "read-only", advancedHttpEnabled: false })
    verifyOwner.mockResolvedValueOnce(undefined)
    await service.applySettingsPatch({ mode: "guarded-actions", advancedHttpEnabled: true })
    await expect(service.applySettingsPatch({ autoAllowStartBackup: true })).rejects.toThrow("cancelled")
    await expect(service.copyAdvancedHttpToken()).rejects.toThrow("cancelled")
    expect(clipboardTexts).toEqual([])
    expect((await service.screenState()).settings.autoAllowStartBackup).toBe(false)
    await service.applySettingsPatch({ mode: "read-only", advancedHttpEnabled: false })
    await service.applySettingsPatch({ enabled: false })
    expect(verifyOwner).toHaveBeenCalledTimes(5)
    for (const [purpose] of verifyOwner.mock.calls) expect(purpose).toContain(tenantId)
  })

  it.each(["disable", "sign out", "lose entitlement"])("never persists an outdated grant after %s", async event => {
    const options = { entitled: true, verifyOwner: async () => {
      if (event === "disable") await service.applySettingsPatch({ enabled: false })
      if (event === "sign out") service.invalidateVerifications()
      if (event === "lose entitlement") options.entitled = false
    } }
    const { service } = makeHarness(options)
    await service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId] })
    await expect(service.applySettingsPatch({ mode: "guarded-actions", autoAllowStartBackup: true })).rejects.toThrow()
    expect((await service.screenState()).settings).toMatchObject({ enabled: event !== "disable", mode: "read-only", autoAllowStartBackup: false })
  })

  it("does not copy a revoked or rotated token after verification", async () => {
    const verifyOwner = vi.fn(async () => {})
    const { service, clipboardTexts } = makeHarness({ verifyOwner })
    await service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId], advancedHttpEnabled: true })
    verifyOwner.mockImplementationOnce(async () => { await service.rotateAdvancedHttpToken() })
    await expect(service.copyAdvancedHttpToken()).rejects.toThrow("access changed")
    expect(clipboardTexts).toEqual([])
  })

  it("allows revocation after a downgrade and restarts read-only with a new HTTP credential", async () => {
    const options = { entitled: true }
    const { service, storeValues } = makeHarness(options)
    await service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId], mode: "guarded-actions", autoAllowStartBackup: true, autoLaunch: true, advancedHttpEnabled: true })
    const old = JSON.parse(storeValues.get("mcp.config")!).persistentToken
    options.entitled = false
    await expect(service.installClient("codex")).rejects.toThrow("Pro")
    await expect(service.selfTest()).rejects.toThrow("Pro")
    await expect(service.repairClients()).rejects.toThrow("Pro")
    await expect(service.exportMcpb()).rejects.toThrow("Pro")
    await expect(service.copyAdvancedHttpToken()).rejects.toThrow("Pro")
    await expect(service.rotateAdvancedHttpToken()).rejects.toThrow("Pro")
    const off = await service.applySettingsPatch({ enabled: false })
    expect(off.settings).toMatchObject({
      enabled: false, mode: "read-only", autoAllowStartBackup: false, autoLaunch: false, advancedHttpEnabled: false, hasAdvancedHttpToken: false,
    })
    expect(service.readAutoLaunch()).toBe(false)
    expect(storeValues.get("mcp.config")).not.toContain(old)
    options.entitled = true
    await expect(service.applySettingsPatch({ advancedHttpEnabled: true })).rejects.toThrow("Turn on Local MCP")
    await service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId], advancedHttpEnabled: true })
    expect(JSON.parse(storeValues.get("mcp.config")!).persistentToken).not.toBe(old)
  })

  it("does not open a deeplink or invoke a CLI for an unreadable or conflicting file", async () => {
    const { service, openedUrls, execCalls } = makeHarness({ extraExisting: ["/opt/homebrew/bin/codex"] })
    const vs = join(home, "Library", "Application Support", "Code", "User")
    mkdirSync(vs, { recursive: true })
    mkdirSync(join(home, ".codex"), { recursive: true })
    const config = join(home, ".codex", "config.toml")
    writeFileSync(config, '[mcp_servers.tenuvault]\ncommand = "another-server"\n')
    writeFileSync(join(vs, "mcp.json"), '{ "servers": null }')
    for (const id of ["codex", "vscode"] as const) {
      expect(await service.installClient(id)).toMatchObject({ ok: false, method: "snippet" })
      expect(await service.uninstallClient(id)).toMatchObject({ ok: false, method: "snippet" })
    }
    expect(execCalls).toEqual([])
    expect(openedUrls).toEqual([])
    expect(existsSync(`${config}.tenuvault.bak`)).toBe(false)
    expect(readFileSync(config, "utf8")).toContain("another-server")
  })

  it("backs up an existing Codex config before letting its CLI edit it", async () => {
    const config = join(home, ".codex", "config.toml")
    mkdirSync(join(home, ".codex"), { recursive: true })
    writeFileSync(config, 'model = "test"\n')
    const { service, execCalls } = makeHarness({ extraExisting: ["/opt/homebrew/bin/codex"], execImpl: async () => {
      writeFileSync(config, `model = "test"\n[mcp_servers.tenuvault]\ncommand = ${JSON.stringify(bridgePath)}\nargs = ["--channel","stable"]\n`)
      return { stdout: "", stderr: "" }
    } })
    expect(await service.installClient("codex")).toMatchObject({ ok: true, method: "cli" })
    expect(execCalls).toEqual([{ file: "/opt/homebrew/bin/codex", args: ["mcp", "add", "tenuvault", "--", bridgePath, "--channel", "stable"] }])
    expect(readFileSync(`${config}.tenuvault.bak`, "utf8")).toBe('model = "test"\n')
  })

  it("reports an unverified CLI change when a command edits another profile", async () => {
    const { service } = makeHarness({ extraExisting: ["/opt/homebrew/bin/claude"] })
    expect(await service.installClient("claude-code")).toMatchObject({ ok: false, method: "cli" })
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      mcpServers: { tenuvault: { command: bridgePath, args: ["--channel", "stable"] } },
    }))
    expect(await service.uninstallClient("claude-code")).toMatchObject({ ok: false, method: "cli" })
  })

  it("uses the shared settings file without opening a desktop link for Cursor CLI alone", async () => {
    const { service, openedUrls } = makeHarness({ extraExisting: [join(home, ".local", "bin", "cursor-agent")] })
    expect(await service.installClient("cursor")).toMatchObject({ ok: true, method: "config" })
    expect(openedUrls).toHaveLength(0)
    expect((await service.screenState()).clients.find(card => card.id === "cursor")).toMatchObject({ status: "connected" })
  })
})

describe("Local MCP access and managed policy", () => {
  it("only starts for an explicit, valid subset and removes the selection on stop", async () => {
    const { service, storeValues } = makeHarness()
    for (const ids of [undefined, [], [secondId], [tenantId, secondId], [tenantId, ""], ["*"], null]) {
      await expect(service.applySettingsPatch({ enabled: true, allowedTenantIds: ids })).rejects.toThrow("Choose")
    }
    expect(storeValues.has("mcp.config")).toBe(false)
    const on = await service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId.toUpperCase(), tenantId] })
    expect(on.settings.allowedTenantIds).toEqual([tenantId])
    await expect(service.applySettingsPatch({ enabled: true, allowedTenantIds: [secondId] })).rejects.toThrow("Turn off")
    expect((await service.applySettingsPatch({ mode: "guarded-actions" })).settings.allowedTenantIds).toEqual([tenantId])
    expect((await service.applySettingsPatch({ enabled: false })).settings.allowedTenantIds).toEqual([])
    await expect(service.applySettingsPatch({ enabled: true })).rejects.toThrow("Choose")
  })

  it("does not share new tenants or expand an old or corrupted preview configuration", async () => {
    const { service, storeValues } = makeHarness({ tenantIds: [tenantId, secondId] })
    for (const allowedTenantIds of [undefined, [tenantId, "bad"], [], "all"]) {
      storeValues.set("mcp.config", JSON.stringify({ enabled: true, mode: "guarded-actions", advancedHttpEnabled: true, allowedTenantIds }))
      expect((await service.screenState()).settings).toMatchObject({
        enabled: false, allowedTenantIds: [], advancedHttpEnabled: false, mode: "read-only",
      })
    }
    const state = await service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId] })
    expect(state.eligibleTenantIds).toEqual([tenantId, secondId])
    expect(state.settings.allowedTenantIds).toEqual([tenantId])
  })

  it("rolls a failed start back to off so sharing cannot silently start later", async () => {
    const harness = makeHarness({ failStart: true })
    await expect(harness.service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId] })).rejects.toThrow("Cannot start")
    expect(harness.service.sidebarStatus().enabled).toBe(false)
    expect(harness.appliedPrevious.map(c => c.enabled)).toEqual([false, true])
  })

  it("enforces policy even if the encrypted store cannot persist the reset", async () => {
    const { service, storeValues } = makeHarness({ disabledByPolicy: true })
    storeValues.set("mcp.config", JSON.stringify({ enabled: true, allowedTenantIds: [tenantId], mode: "guarded-actions" }))
    service.writeAutoLaunch(true)
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
    const failed = vi.spyOn(storeValues, "set").mockImplementation(() => { throw new Error("Cannot write") })
    try {
      service.enforceManagedPolicy()
      expect(warning).toHaveBeenCalledOnce()
      expect(service.readAutoLaunch()).toBe(false)
      expect(service.sidebarStatus()).toMatchObject({ enabled: false, mode: "read-only" })
      expect((await service.screenState()).settings).toMatchObject({ enabled: false, allowedTenantIds: [], disabledByPolicy: true })
    } finally { warning.mockRestore(); failed.mockRestore() }
  })

  it("revokes existing access at policy startup and blocks detection, setup, credentials and self-test", async () => {
    const { service, storeValues, execCalls } = makeHarness({ disabledByPolicy: true, extraExisting: ["/Applications/Claude.app"] })
    const token = "0".repeat(43)
    storeValues.set("mcp.config", JSON.stringify({
      enabled: true, mode: "guarded-actions", allowedTenantIds: [tenantId], advancedHttpEnabled: true, persistentToken: token,
    }))
    service.writeAutoLaunch(true)
    service.enforceManagedPolicy()
    expect(service.readAutoLaunch()).toBe(false)
    expect(storeValues.get("mcp.config")).not.toContain(token)
    expect(await service.screenState()).toMatchObject({
      settings: { disabledByPolicy: true, enabled: false, hasAdvancedHttpToken: false }, eligibleTenantIds: [], clients: [],
    })
    for (const attempt of [
      () => service.applySettingsPatch({ enabled: true, allowedTenantIds: [tenantId] }), () => service.selfTest(),
      () => service.installClient("claude-desktop"), () => service.exportMcpb(), () => service.repairClients(),
      () => service.copyAdvancedHttpToken(), () => service.rotateAdvancedHttpToken(),
    ]) await expect(attempt()).rejects.toThrow("organization")
    expect(execCalls).toEqual([])
    expect(existsSync(claudeDesktopConfig())).toBe(false)
  })
})

it("manages Copilot Global separately from the editor profile and preserves comments, other servers and restricted tools", async () => {
  const { service, execCalls, openedUrls } = makeHarness({ extraExisting: ["/opt/homebrew/bin/copilot"] })
  const folder = join(home, ".copilot")
  const config = join(folder, "mcp-config.json")
  mkdirSync(folder)
  const before = '{\n  // keep this\n  "mcpServers": { "other": { "command": "keep" }, },\n}\n'
  writeFileSync(config, before)
  const card = async () => (await service.screenState()).clients.find(c => c.id === "copilot-cli")!
  expect((await card()).status).toBe("detected")
  expect(await service.installClient("copilot-cli")).toMatchObject({ ok: true, method: "config", configPath: config })
  expect(readFileSync(config + ".tenuvault.bak", "utf8")).toBe(before)
  const result = await card()
  expect(result.status).toBe("connected")
  expect(JSON.parse(result.copySnippet).mcpServers.tenuvault).toMatchObject({
    type: "stdio", command: bridgePath, args: ["--channel", "stable"], tools: ["*"], timeout: 120000,
  })
  const installed = readFileSync(config, "utf8")
  expect(installed).toContain("// keep this")
  writeFileSync(config, installed.replace(JSON.stringify(bridgePath), '"/old/tenuvault-mcp"').replace('"*"', '"list_tenants"'))
  expect((await card()).status).toBe("needs_repair")
  await service.repairClients()
  expect((await card()).status).toBe("connected")
  expect(readFileSync(config, "utf8")).toContain('"list_tenants"')
  expect((await service.uninstallClient("copilot-cli")).ok).toBe(true)
  expect((await card()).canUninstall).toBe(false)
  expect(readFileSync(config, "utf8")).toContain("// keep this")
  expect(readFileSync(config, "utf8")).toContain('"keep"')
  expect(execCalls).toEqual([])
  expect(openedUrls).toEqual([])
})
