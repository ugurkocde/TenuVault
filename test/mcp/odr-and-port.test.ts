import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  mcpCaptureOdrStaticResponses, mcpInstallClient, mcpUninstallClient,
  type McpClientInstallDeps, type McpExecFileRunner,
} from "../../src/main/mcp/client-install"
import { LocalMcpServer } from "../../src/main/mcp/server"
import type { McpConfig } from "../../src/main/mcp/config"

let root = ""
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tv-mcp-odr-")) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const odrExePath = "C:\\Windows\\System32\\odr.exe"
const winBridgePath = "C:\\Program Files\\TenuVault\\resources\\mcp\\tenuvault-mcp.exe"
const runtimeBearer = "odr-test-bearer-value-that-must-not-leak-000000"

function odrDeps(execCalls: Array<{ file: string; args: string[] }>): McpClientInstallDeps {
  const runtimePath = join(root, "mcp-runtime.json")
  writeFileSync(runtimePath, JSON.stringify({
    endpoint: "http://127.0.0.1:47621/mcp", token: runtimeBearer, protocolVersion: "2025-03-26",
  }))
  const execRunner: McpExecFileRunner = async (file, args) => {
    execCalls.push({ file, args: [...args] })
    return { stdout: "", stderr: "" }
  }
  const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as { id?: number; method?: string }
    if (body.method === "initialize") {
      return {
        ok: true, headers: new Headers({ "mcp-session-id": "session-1" }),
        text: async () => `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0", id: 1,
          result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "tenuvault", version: "0.7.0" } },
        })}\n`,
      }
    }
    if (body.method === "tools/list") {
      return {
        ok: true, headers: new Headers(),
        text: async () => JSON.stringify({
          jsonrpc: "2.0", id: 2, result: { tools: [{ name: "list_tenants", description: "List tenants.", inputSchema: { type: "object" } }] },
        }),
      }
    }
    return { ok: true, headers: new Headers(), text: async () => "" }
  }) as unknown as typeof fetch
  return {
    mcpInstallEnv: {
      mcpClientPlatformName: "win32",
      mcpClientHomeDir: "C:\\Users\\Admin",
      mcpClientEnvVars: { PATH: "", APPDATA: "C:\\Users\\Admin\\AppData\\Roaming", SystemRoot: "C:\\Windows" },
      mcpClientPathExists: candidate => candidate === odrExePath,
      mcpClientBridgeChannel: "stable",
      mcpClientBridgePath: winBridgePath,
    },
    mcpInstallExecFile: execRunner,
    mcpInstallOpenExternal: async () => undefined,
    mcpInstallLocationGuard: { blocked: false, message: null },
    mcpInstallRuntime: () => JSON.parse(readFileSync(runtimePath, "utf8")),
    mcpInstallOdrManifestPath: join(root, "mcp-odr-manifest.json"),
    mcpInstallAppVersionText: "0.7.0",
    mcpInstallFetchImpl: fetchImpl,
  }
}

describe("Windows ODR registration (Experimental)", () => {
  it("captures live static responses, writes the manifest and registers via odr.exe argv", async () => {
    const execCalls: Array<{ file: string; args: string[] }> = []
    const deps = odrDeps(execCalls)
    const captured = await mcpCaptureOdrStaticResponses(deps)
    expect(captured.odrStaticInitializeResult.protocolVersion).toBe("2025-03-26")
    expect(captured.odrStaticToolsList[0]?.name).toBe("list_tenants")

    const installed = await mcpInstallClient(deps, "windows-odr")
    expect(installed).toMatchObject({ ok: true, method: "odr" })
    expect(execCalls).toEqual([{ file: odrExePath, args: ["mcp", "add", deps.mcpInstallOdrManifestPath] }])
    const manifestText = readFileSync(deps.mcpInstallOdrManifestPath, "utf8")
    expect(manifestText).toContain("static_responses")
    expect(JSON.parse(manifestText).tools).toEqual([{ name: "list_tenants", description: "List tenants." }])
    expect(manifestText).not.toContain("request_restore")
    expect(manifestText).not.toContain(runtimeBearer)
    expect(JSON.stringify(execCalls)).not.toContain(runtimeBearer)

    const removed = await mcpUninstallClient(deps, "windows-odr")
    expect(removed).toMatchObject({ ok: true, method: "odr" })
    expect(execCalls[1]).toEqual({ file: odrExePath, args: ["mcp", "remove", "tenuvault"] })
  })

  it("refuses to register while the MCP server is off", async () => {
    const execCalls: Array<{ file: string; args: string[] }> = []
    const deps = odrDeps(execCalls)
    deps.mcpInstallRuntime = () => null
    const installed = await mcpInstallClient(deps, "windows-odr")
    expect(installed.ok).toBe(false)
    expect(installed.message).toContain("Turn on the local MCP server first")
    expect(execCalls).toHaveLength(0)
  })
})

describe("Advanced port preference", () => {
  it("restarts the listener when the preferred port changes", async () => {
    const freePort = await new Promise<number>((resolve, reject) => {
      const probe = createServer()
      probe.once("error", reject)
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address()
        const port = address && typeof address !== "string" ? address.port : 0
        probe.close(() => resolve(port))
      })
    })
    let config: McpConfig = { enabled: true, mode: "read-only", advancedHttpEnabled: true }
    let preferred = 0
    const server = new LocalMcpServer({
      userData: root, channel: "stable", version: "0.7.0",
      config: () => config,
      requireEntitlement: async () => undefined,
      registerTools: () => undefined,
      mcpPreferredPort: () => preferred,
    })
    try {
      await server.start()
      expect(server.isRunning()).toBe(true)
      const firstPort = server.currentPort()
      expect(firstPort).not.toBeNull()
      expect(firstPort).not.toBe(freePort)
      const previous = config
      config = { ...config, advancedHttpPort: freePort }
      preferred = freePort
      await server.configChanged(previous)
      expect(server.currentPort()).toBe(freePort)
      expect(server.currentEndpoint()).toBe(`http://127.0.0.1:${freePort}/mcp`)
    } finally {
      server.stop()
    }
    expect(server.isRunning()).toBe(false)
    expect(server.currentPort()).toBeNull()
  })
})
