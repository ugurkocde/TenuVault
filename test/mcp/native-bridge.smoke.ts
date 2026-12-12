import { execFile } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js"
import { expect, it, vi } from "vitest"
import { LocalMcpServer } from "../../src/main/mcp/server"
import { McpActivity } from "../../src/main/mcp/activity"
import { resolveBundledMcpBridgePath, mcpServerNameForBridgeChannel } from "../../src/main/mcp/bridge-path"
import type { McpConfig } from "../../src/main/mcp/config"
import { PendingActionQueue } from "../../src/main/mcp/pending-actions"
import { McpRouteAdapter } from "../../src/main/mcp/route-adapter"
import { mcpCaptureOdrStaticResponses } from "../../src/main/mcp/client-install"
import { serializeWindowsOdrManifest, windowsOdrRegistrationMatches } from "../../src/main/mcp/odr-manifest"
import { mcpToolSummaries } from "../../src/main/mcp/tool-catalog"
import { registerMcpTools } from "../../src/main/mcp/tools"

const app = process.env.TENUVAULT_SMOKE_APP
const resources = app ? resolve(dirname(app), process.platform === "darwin" ? "../Resources" : "resources") : ""
const binary = resolveBundledMcpBridgePath({
  mcpBridgeIsPackaged: Boolean(app), mcpBridgeResourcesPath: resources, mcpBridgeAppPath: process.cwd(),
  mcpBridgePlatformName: process.platform, mcpBridgeArchName: process.arch,
})
const tenantId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const appId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"

it.runIf(process.platform === "win32" || process.platform === "darwin")("ships a runnable verifier that rejects invalid requests without prompting", async () => {
  const helper = join(dirname(binary), process.platform === "win32" ? "tenuvault-verify.exe" : "tenuvault-verify")
  expect(existsSync(helper)).toBe(true)
  // An extra argument on macOS and a null HWND on Windows must fail before any OS prompt.
  await expect(promisify(execFile)(helper, ["0"], { timeout: 10_000, windowsHide: true }))
    .rejects.toMatchObject({ code: 1, stdout: "" })
})

it.each(["stable", "lab"] as const)("connects the %s native stdio bridge to the real SDK server", async channel => {
  expect(existsSync(binary), `Build the native bridge first. Expected ${binary}`).toBe(true)
  // Use the ordinary client arguments and a private home to exercise native discovery.
  const home = mkdtempSync(join(tmpdir(), "TenuVault MCP smoke "))
  const env = { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), XDG_CONFIG_HOME: join(home, ".config") }
  const appData = process.platform === "win32" ? env.APPDATA
    : process.platform === "darwin" ? join(home, "Library", "Application Support") : env.XDG_CONFIG_HOME
  const userData = join(appData, channel === "lab" ? "TenuVault Lab" : "TenuVault")
  mkdirSync(userData, { recursive: true })
  const runtime = join(userData, "mcp-runtime.json")
  const args = ["--channel", channel]
  let entitled = true
  const adapter = new McpRouteAdapter({
    host: { dispatch: async request => {
      if (new URL(request.url).pathname !== "/api/list-backups") throw new Error("Unplanned dispatch")
      return Response.json({ backups: [] })
    } },
    tenants: () => [tenantId],
    profile: () => ({ tenantId, clientId: appId, storageAccountName: `tvlocal-${tenantId}`, name: "Fictional tenant" }),
    requireEntitlement: async () => entitled ? "pro" : "community",
  })
  const executed = vi.fn()
  const activity = new McpActivity()
  const queue = new PendingActionQueue({ mcpExecute: executed })
  let config: McpConfig = { enabled: true, mode: "read-only", advancedHttpEnabled: false }
  const server = new LocalMcpServer({
    userData, channel, port: 0, version: "0.7.0", serverName: mcpServerNameForBridgeChannel(channel),
    config: () => config, requireEntitlement: () => adapter.requireAnyPlan(),
    mcpOnGuardedOff: () => queue.cancelAllPending(),
    registerTools: mcp => registerMcpTools(mcp, {
      adapter, activity, queue, mcpConfigValue: () => config, surfaceAction: () => {}, disclaimerRequired: () => false,
      tenantInfo: () => ({ isActive: true, authState: "signed_in", disclaimerAccepted: true }),
    }),
  })
  // Exercise the real HTTP registration capture without invoking the Windows registry.
  const registration = async () => {
    const command = "C:\\Program Files\\TenuVault\\resources\\mcp\\tenuvault-mcp.exe"
    const captured = await mcpCaptureOdrStaticResponses({
      mcpInstallRuntime: () => server.localRegistrationRuntime(), mcpInstallAppVersionText: "0.7.0",
    })
    const text = serializeWindowsOdrManifest({
      odrAppVersionText: "0.7.0", odrBridgeChannel: channel, odrBridgeExecutablePath: command, ...captured,
    })
    expect(text).not.toContain(server.localRegistrationRuntime()!.token)
    const current = () => windowsOdrRegistrationMatches(text, "0.7.0", channel, command, config.mode)
    expect(current()).toBe(true)
    return current
  }
  const client = new Client({ name: "TenuVault smoke client", version: "1" })
  const transport = new StdioClientTransport({ command: binary, args, env, stderr: "pipe" })
  const changed = vi.fn()
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed() })
  const selfTest = () => promisify(execFile)(binary, [...args, "--self-test"], { env: { ...process.env, ...env }, timeout: 15_000, windowsHide: true })
  try {
    await server.start()
    const { stdout } = await selfTest()
    expect(stdout.trim()).toMatch(/^self-test ok in \d+ ms$/)
    await client.connect(transport)
    expect(client.getServerVersion()?.name).toBe(mcpServerNameForBridgeChannel(channel))
    expect(client.getInstructions()).toContain("Do not switch to computer control")
    const names = async () => (await client.listTools()).tools.map(tool => tool.name)
    const reads = await names()
    expect(reads).toContain("preview_restore")
    expect(reads).not.toContain("request_restore")
    expect(reads).not.toContain("start_backup")
    const initialRegistration = await registration()
    const list = () => client.callTool({ name: "list_tenants", arguments: {} })
    const answer = await list()
    expect(answer.structuredContent).toMatchObject({ tenants: [{ tenantId, displayName: "Fictional tenant" }] })
    expect(JSON.stringify(answer)).not.toContain(appId)
    expect(JSON.stringify(answer)).not.toContain(server.localRegistrationRuntime()!.token)
    const previous = config
    config = { ...config, mode: "guarded-actions" }
    await server.configChanged(previous)
    expect(initialRegistration()).toBe(false)
    await registration()
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 5_000 })
    expect((await client.listTools()).tools.map(({ name, description }) => ({ name, description }))).toEqual(mcpToolSummaries())
    const request = client.callTool({ name: "start_backup", arguments: {} })
    await vi.waitFor(() => expect(queue.listPending()).toHaveLength(1))
    queue.deny(queue.listPending()[0]!.mcpActionRef)
    expect((await request).structuredContent).toMatchObject({ status: "denied" })
    expect(executed).not.toHaveBeenCalled()

    server.stop()
    expect(existsSync(runtime)).toBe(false)
    await server.start()
    expect((await list()).structuredContent).toMatchObject({ tenants: [{ tenantId }] })
    entitled = false
    expect((await list()).isError).toBe(true)
    await expect(selfTest()).rejects.toMatchObject({ code: 1 })
    expect(executed).not.toHaveBeenCalled()
  } finally {
    await client.close().catch(() => undefined)
    server.stop()
    queue.cancelAllPending()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
})
