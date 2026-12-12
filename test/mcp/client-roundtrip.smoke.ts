import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import JSZip from "jszip"
import { expect, it, vi } from "vitest"
import { mcpReadTomlServerEntry, type McpClientServerEntry } from "../../src/main/mcp/client-safe-write"
import { MCP_INSTRUCTIONS, MCP_TOOL_DESCRIPTIONS } from "../../src/main/mcp/tool-catalog"
import { backupId, fakeName, localMcpFixture, privateId, sensitiveMarker, tenantId } from "./client-smoke-fixture"

async function verify(entry: McpClientServerEntry, env: Record<string, string>, name: string) {
  const client = new Client({ name, version: "1" })
  try {
    await client.connect(new StdioClientTransport({ ...entry, env, stderr: "pipe" }))
    const tools = await client.listTools()
    expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS)
    expect(tools.tools).toHaveLength(Object.keys(MCP_TOOL_DESCRIPTIONS).length - 2)
    const result = await client.callTool({ name: "list_tenants", arguments: {} })
    expect(result.structuredContent).toMatchObject({ tenants: [{ tenantId, displayName: fakeName }] })
    expect(JSON.stringify(result)).not.toContain(privateId)
    expect(JSON.stringify(result)).not.toContain("Excluded customer")
    expect((await client.callTool({ name: "list_backups", arguments: { tenantId: privateId } })).isError).toBe(true)
    const backups = await client.callTool({ name: "list_backups", arguments: { tenantId } })
    expect(backups.structuredContent).toMatchObject({ backups: [{ backupId }] })
    for (const name of ["get_backup_health", "get_backup_coverage", "get_storage_health", "get_backup_schedule", "get_connection_health"]) {
      const result = await client.callTool({ name, arguments: { tenantId } })
      expect(result.isError).not.toBe(true)
      expect(result.structuredContent).toMatchObject({ tenantId })
      expect(JSON.stringify(result)).not.toContain(sensitiveMarker)
      expect((await client.callTool({ name, arguments: { tenantId: privateId } })).isError).toBe(true)
    }
  } finally { await client.close() }
}

it("installs, launches, calls tools and removes each supported user configuration in a disposable profile", async () => {
  const f = localMcpFixture()
  try {
    const initial = await f.start()
    expect(initial.settings.allowedTenantIds).toEqual([tenantId])
    expect((await f.setup.selfTest()).ok).toBe(true)
    f.tenants.push("dddddddd-dddd-dddd-dddd-dddddddddddd")
    f.signedIn.push("dddddddd-dddd-dddd-dddd-dddddddddddd")
    for (const card of initial.clients.filter(card => card.availableOnPlatform && card.configPath)) {
      const result = await f.setup.installClient(card.id)
      expect(result, card.id).toMatchObject({ ok: true, method: "config" })
      const file = card.configPath!
      const raw = readFileSync(file, "utf8")
      const entry = card.id === "codex" ? mcpReadTomlServerEntry(file, "tenuvault").entry
        : JSON.parse(raw)[card.id === "vscode" ? "servers" : "mcpServers"].tenuvault
      expect(entry).toMatchObject({ command: f.binary, args: ["--channel", "stable"] })
      expect(raw).not.toContain(f.server.localRegistrationRuntime()!.token)
      expect(raw).not.toContain(tenantId)
      expect((await f.setup.screenState()).clients.find(c => c.id === card.id)?.status).toBe("connected")
      await verify(entry, f.env, card.id)
      expect((await f.setup.uninstallClient(card.id)).ok).toBe(true)
      expect((await f.setup.screenState()).clients.find(c => c.id === card.id)?.canUninstall).toBe(false)
    }
    const [code, cursor] = f.links
    expect(f.links).toHaveLength(2)
    await verify(JSON.parse(decodeURIComponent(new URL(code!).search.slice(1))), f.env, "VS Code install link")
    await verify(JSON.parse(Buffer.from(new URL(cursor!).searchParams.get("config")!, "base64").toString("utf8")), f.env, "Cursor install link")
    await verify(JSON.parse(initial.otherSnippets.stdio).mcpServers.tenuvault, f.env, "manual stdio")
    expect(new Set(f.calls)).toEqual(new Set([tenantId]))
    const state = await f.setup.applySettingsPatch({ enabled: false })
    expect(state.settings.serverRunning).toBe(false)
    expect(state.settings.allowedTenantIds).toEqual([])
    expect((await f.setup.selfTest()).ok).toBe(false)
  } finally { f.close() }
}, 120_000)

it("blocks a signed-out tenant on an already connected client despite a cached license", async () => {
  const f = localMcpFixture()
  const client = new Client({ name: "Sign-out test", version: "1" })
  try {
    const state = await f.start()
    const entry = JSON.parse(state.otherSnippets.stdio).mcpServers.tenuvault
    await client.connect(new StdioClientTransport({ ...entry, env: f.env, stderr: "pipe" }))
    const list = () => client.callTool({ name: "list_tenants", arguments: {} })
    expect((await list()).structuredContent).toMatchObject({ tenants: [{ tenantId }] })
    f.signedIn.shift()
    expect((await f.setup.screenState()).eligibleTenantIds).toEqual([privateId])
    const after = await list()
    expect(after.isError).toBe(true)
    expect(JSON.stringify(after)).not.toContain(fakeName)
    expect((await client.callTool({ name: "list_backups", arguments: { tenantId } })).isError).toBe(true)
    expect(f.calls).toEqual([tenantId])
    await f.setup.applySettingsPatch({ enabled: false })
    await expect(f.start()).rejects.toThrow("signed-in tenant")
  } finally { await client.close(); f.close() }
})

it.skipIf(process.platform === "win32")("starts the packaged app hidden only after opting in and waits for its server", async () => {
  const f = localMcpFixture()
  const client = new Client({ name: "Launch test", version: "1" })
  const off = new Client({ name: "Launch disabled", version: "1" })
  try {
    const root = join(f.home, "test app")
    const command = join(root, "resources", "mcp", basename(f.binary))
    const exe = process.platform === "darwin" ? join(root, "MacOS", "TenuVault") : join(root, "tenuvault-desktop")
    const marker = join(f.home, "launch.args")
    mkdirSync(dirname(command), { recursive: true })
    mkdirSync(dirname(exe), { recursive: true })
    copyFileSync(f.binary, command)
    // The stand-in records the real bridge's launch arguments. The real server
    // is started below, after the process has asked for it.
    writeFileSync(exe, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$HOME/launch.args"\n', { mode: 0o700 })
    const transport = () => new StdioClientTransport({ command, args: ["--channel", "stable"], env: f.env, stderr: "pipe" })
    await expect(off.connect(transport())).rejects.toThrow()
    expect(existsSync(marker)).toBe(false)
    await f.start()
    await f.setup.applySettingsPatch({ autoLaunch: true })
    f.server.stop()
    const connecting = client.connect(transport())
    void connecting.catch(() => {})
    await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("--hidden\n"), { timeout: 5000 })
    await f.server.start()
    await connecting
    expect((await client.callTool({ name: "list_tenants", arguments: {} })).structuredContent).toMatchObject({ tenants: [{ tenantId }] })
    expect(readFileSync(marker, "utf8")).toBe("--hidden\n")
  } finally { await Promise.all([off.close(), client.close()]); f.close() }
})

it.skipIf(process.platform === "linux")("runs the native executable extracted from the Claude Desktop extension", async () => {
  const f = localMcpFixture()
  try {
    await f.start()
    const { bytes } = await f.setup.exportMcpb()
    const zip = await JSZip.loadAsync(bytes)
    const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"))
    const file = zip.file(manifest.server.entry_point)!
    const command = join(f.home, "extension" + (process.platform === "win32" ? ".exe" : ""))
    writeFileSync(command, await file.async("nodebuffer"))
    if (process.platform !== "win32") chmodSync(command, Number(file.unixPermissions) & 0o777)
    expect(manifest.server.mcp_config.command).toBe("${__dirname}/" + manifest.server.entry_point)
    await verify({ command, args: manifest.server.mcp_config.args }, f.env, "MCPB test")
  } finally { f.close() }
})

it("limits direct HTTP to selected tenants and invalidates the previous credential on rotation and stop", async () => {
  const f = localMcpFixture()
  const client = new Client({ name: "Direct HTTP", version: "1" })
  try {
    await f.start()
    await f.setup.applySettingsPatch({ advancedHttpEnabled: true })
    const runtime = f.server.localRegistrationRuntime()!
    expect(await f.setup.copyAdvancedHttpToken()).toBe(true)
    expect(f.clipboard[0]).not.toBe(runtime.token)
    const headers = { Authorization: "Bearer " + f.clipboard[0] }
    await client.connect(new StreamableHTTPClientTransport(new URL(runtime.endpoint), { requestInit: { headers } }))
    expect((await client.callTool({ name: "list_tenants", arguments: {} })).structuredContent).toMatchObject({ tenants: [{ tenantId }] })
    expect((await client.callTool({ name: "list_backups", arguments: { tenantId: privateId } })).isError).toBe(true)
    await f.setup.rotateAdvancedHttpToken()
    expect((await fetch(runtime.endpoint + "/health", { headers })).status).toBe(401)
    await expect(client.listTools()).rejects.toThrow()
    await f.setup.copyAdvancedHttpToken()
    expect((await fetch(runtime.endpoint + "/health", { headers: { Authorization: "Bearer " + f.clipboard[1] } })).ok).toBe(true)
    await f.setup.applySettingsPatch({ enabled: false })
    expect(await f.setup.copyAdvancedHttpToken()).toBe(false)
  } finally { await client.close(); f.close() }
})
