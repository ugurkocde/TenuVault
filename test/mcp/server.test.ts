import { statSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, request } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js"
import { PlanRequired } from "../../src/shared/plans"
import { readMcpConfig, saveMcpConfig, type McpConfig } from "../../src/main/mcp/config"
import { LocalMcpServer } from "../../src/main/mcp/server"
import type { McpRuntime } from "../../src/main/mcp/runtime-file"

const dispose: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of dispose.splice(0).reverse()) await cleanup() })

async function fixture(requireEntitlement = async () => {}, port = 0,
  extra: { hasCurrentEntitlement?: () => boolean; onEntitlementLost?: () => void; registerTools?: ConstructorParameters<typeof LocalMcpServer>[0]["registerTools"]; mcpOnGuardedOff?: () => void } = {}) {
  const userData = await mkdtemp(join(tmpdir(), "tv-mcp-"))
  dispose.push(async () => { await rm(userData, { recursive: true, force: true }) })
  const runtimePath = join(userData, "mcp-runtime.json")
  writeFileSync(runtimePath, "old runtime file", { mode: 0o644 })
  let now = Date.now()
  const config: McpConfig = {
    enabled: true, mode: "read-only", advancedHttpEnabled: true, persistentToken: randomBytes(32).toString("base64url"),
  }
  const server = new LocalMcpServer({
    userData, config: () => config, requireEntitlement, channel: "stable", version: "0.6.5", port,
    now: () => now,
    mcpOnGuardedOff: extra.mcpOnGuardedOff,
    hasCurrentEntitlement: extra.hasCurrentEntitlement, onEntitlementLost: extra.onEntitlementLost,
    registerTools: extra.registerTools ?? (mcp => mcp.registerTool("ping_tool", { description: "Test", inputSchema: {} },
      () => ({ content: [{ type: "text", text: "pong" }] }))),
  })
  dispose.push(() => server.stop())
  return {
    server, runtimePath, userData, config, advance: (ms: number) => { now += ms },
    readRuntime: () => JSON.parse(readFileSync(runtimePath, "utf8")) as McpRuntime,
  }
}

function http(runtime: McpRuntime, path: string, {
  method = "GET", headers = {}, body,
}: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1", port: runtime.port, path, method, headers: { authorization: `Bearer ${runtime.token}`, ...headers },
    }, res => {
      res.setEncoding("utf8")
      let contents = ""
      res.on("data", chunk => { contents += chunk })
      res.on("end", () => resolve({ status: res.statusCode!, body: contents, headers: res.headers }))
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end(body)
  })
}

async function connect(runtime: McpRuntime, token = runtime.token) {
  const client = new Client({ name: "Test client", version: "1.0.0" })
  const transport = new StreamableHTTPClientTransport(new URL(runtime.endpoint), { requestInit: { headers: { authorization: `Bearer ${token}` } } })
  dispose.push(async () => { await client.close() })
  await client.connect(transport)
  return { client, transport }
}

describe("Local MCP HTTP server", () => {
  it("refuses startup when no connected tenant is entitled and clears the stale runtime", async () => {
    const { server, runtimePath } = await fixture(async () => { throw new PlanRequired("mcpServer") })
    await expect(server.start()).rejects.toMatchObject({ name: "PlanRequired", feature: "mcpServer" })
    expect(() => statSync(runtimePath)).toThrow()
  })

  it("replaces a stale runtime, falls back from an occupied port and rotates on restart", async () => {
    const occupied = createServer()
    await new Promise<void>(resolve => occupied.listen(0, "127.0.0.1", resolve))
    dispose.push(() => { occupied.close() })
    const port = (occupied.address() as { port: number }).port
    const { server, runtimePath, userData, readRuntime } = await fixture(undefined, port)
    await Promise.all([server.start(), server.start()])
    const first = readRuntime()
    expect(first).toMatchObject({ version: 1, channel: "stable", pid: process.pid, token: expect.stringMatching(/^[\w-]{43}$/) })
    expect(first.port).not.toBe(port)
    expect(first.endpoint).toBe(`http://127.0.0.1:${first.port}/mcp`)
    if (process.platform !== "win32") expect(statSync(runtimePath).mode & 0o777).toBe(0o600)
    expect(readdirSync(userData)).toEqual(["mcp-runtime.json"])
    server.stop()
    expect(readdirSync(userData)).toEqual([])
    await server.start()
    const second = readRuntime()
    expect(second.instanceId).not.toBe(first.instanceId)
    expect(second.token).not.toBe(first.token)
  })

  it("validates Origin, Host, Content-Type and authentication on both endpoints", async () => {
    const { server, readRuntime } = await fixture()
    await server.start()
    const runtime = readRuntime()
    const health = await http(runtime, "/mcp/health", { headers: { host: `localhost:${runtime.port}` } })
    expect(health.status).toBe(200)
    expect(JSON.parse(health.body)).toEqual({
      ok: true, instanceId: runtime.instanceId, pid: runtime.pid, port: runtime.port, channel: runtime.channel, protocolVersion: runtime.protocolVersion,
    })
    for (const path of ["/mcp", "/mcp/health"]) {
      expect((await http(runtime, path, { headers: { origin: `http://127.0.0.1:${runtime.port}` } })).status).toBe(403)
      expect((await http(runtime, path, { headers: { host: `invalid.test:${runtime.port}` } })).status).toBe(403)
      expect((await http(runtime, path, { headers: { host: "127.0.0.1" } })).status).toBe(403)
      expect((await http(runtime, path, { headers: { authorization: "" } })).status).toBe(401)
    }
    expect((await http(runtime, "/mcp", { method: "POST", headers: { "content-type": "application/jsonp" } })).status).toBe(415)
    const initialized = await http(runtime, "/mcp", {
      method: "POST", headers: { "content-type": "application/json; charset=utf-8", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: runtime.protocolVersion, capabilities: {}, clientInfo: { name: "Test", version: "1" },
      } }),
    })
    expect(initialized.status).toBe(200)
    expect(initialized.headers["mcp-session-id"]).toBeTruthy()
    expect((await http(runtime, "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: " ".repeat(65_537) })).status).toBe(413)
  })

  it("enters a timed cooldown after ten failed bearer attempts", async () => {
    const { server, readRuntime, advance } = await fixture()
    await server.start()
    const runtime = readRuntime()
    const wrong = randomBytes(32).toString("base64url")
    for (let index = 0; index < 10; index++) {
      expect((await http(runtime, "/mcp/health", { headers: { authorization: `Bearer ${wrong}` } })).status).toBe(401)
    }
    const limited = await http(runtime, "/mcp/health")
    expect(limited.status).toBe(429)
    expect(limited.headers["retry-after"]).toBe("60")
    advance(60_000)
    expect((await http(runtime, "/mcp/health")).status).toBe(200)
  })

  it("toggles write tools synchronously before list_changed and cancels pending work when leaving guarded mode", async () => {
    const order: string[] = []
    const onGuardedOff = vi.fn(() => { order.push("cancel-pending") })
    const { server, readRuntime, config } = await fixture(undefined, 0, {
      mcpOnGuardedOff: onGuardedOff,
      registerTools: mcp => {
        const writeTool = mcp.registerTool("write_tool", { description: "Write", inputSchema: {} },
          () => ({ content: [{ type: "text", text: "done" }] }))
        let currentMode: string = "guarded-actions"
        return {
          applyMode: (nextMode: string) => {
            if (nextMode === currentMode) return false
            currentMode = nextMode
            order.push(`apply:${nextMode}`)
            if (nextMode === "read-only") writeTool.disable(); else writeTool.enable()
            return true
          },
        }
      },
    })
    config.mode = "guarded-actions"
    await server.start()
    const runtime = readRuntime()
    const { client } = await connect(runtime)
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["write_tool"])
    const changed = new Promise<void>(resolve => client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      order.push("list-changed")
      resolve()
    }))
    const previous = { ...config }
    config.mode = "read-only"
    await server.configChanged(previous)
    await changed
    expect(onGuardedOff).toHaveBeenCalledTimes(1)
    expect(order.indexOf("apply:read-only")).toBeGreaterThanOrEqual(0)
    expect(order.indexOf("apply:read-only")).toBeLessThan(order.indexOf("list-changed"))
    expect((await client.listTools()).tools).toHaveLength(0)
    const beforeDisable = { ...config }
    config.enabled = false
    await server.configChanged(beforeDisable)
    expect(onGuardedOff).toHaveBeenCalledTimes(2)
  })

  it("binds sessions to token classes, expires idle sessions and closes connections at shutdown", async () => {
    const { server, readRuntime, config, advance, runtimePath } = await fixture()
    await server.start()
    const runtime = readRuntime()
    const ephemeral = await connect(runtime)
    const persistent = await connect(runtime, config.persistentToken)
    expect((await persistent.client.listTools()).tools.map(tool => tool.name)).toEqual(["ping_tool"])
    const authorization = `Bearer ${config.persistentToken}`
    expect((await http(runtime, "/mcp", { method: "DELETE", headers: { authorization, "mcp-session-id": ephemeral.transport.sessionId! } })).status).toBe(404)
    expect((await http(runtime, "/mcp", { method: "DELETE", headers: { "mcp-session-id": persistent.transport.sessionId! } })).status).toBe(404)

    const changed = new Promise<void>(resolve => ephemeral.client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()))
    const previous = { ...config }
    config.mode = "guarded-actions"
    await server.configChanged(previous)
    await changed

    advance(30 * 60_000)
    expect((await http(runtime, "/mcp", { method: "DELETE", headers: { "mcp-session-id": ephemeral.transport.sessionId! } })).status).toBe(404)
    const next = await connect(runtime)
    expect((await next.client.listTools()).tools).toHaveLength(1)
    const beforeDisable = { ...config }
    config.advancedHttpEnabled = false
    await server.configChanged(beforeDisable)
    expect((await http(runtime, "/mcp/health", { headers: { authorization } })).status).toBe(401)
    const raw = await http(runtime, "/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: runtime.protocolVersion, capabilities: {}, clientInfo: { name: "Raw test", version: "1" },
      } }),
    })
    const stream = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const connected = request({ host: "127.0.0.1", port: runtime.port, path: "/mcp", headers: {
        authorization: `Bearer ${runtime.token}`, "mcp-session-id": String(raw.headers["mcp-session-id"]),
        accept: "text/event-stream",
      } }, resolve)
      connected.on("error", reject)
      connected.end()
    })
    expect(stream.statusCode).toBe(200)
    expect(stream.headers["content-type"]).toContain("text/event-stream")
    const closed = new Promise<void>(resolve => {
      stream.on("close", resolve)
      stream.on("error", () => undefined)
      stream.resume()
    })
    server.stop()
    await closed
    expect(() => statSync(runtimePath)).toThrow()
    await expect(http(runtime, "/mcp/health")).rejects.toThrow()
  })
})

it("defaults to disabled and persists a distinct advanced token in the configured secure store", () => {
  const values = new Map<string, string>()
  const store = {
    get: (key: string) => values.get(key) ?? null,
    set: (key: string, value: string) => { values.set(key, value) },
    delete: (key: string) => { values.delete(key) },
  }
  expect(readMcpConfig(store)).toMatchObject({ enabled: false, mode: "read-only", advancedHttpEnabled: false })
  const saved = saveMcpConfig(store, { enabled: true, allowedTenantIds: ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"], mode: "guarded-actions", advancedHttpEnabled: true })
  expect(saved.persistentToken).toMatch(/^[\w-]{43}$/)
  expect(readMcpConfig(store)).toEqual(saved)
})

it("does not register tools for a request arriving after coverage expires", async () => {
  let eligible = true
  const registerTools = vi.fn()
  const { server, readRuntime } = await fixture(async () => {}, 0, { hasCurrentEntitlement: () => eligible, registerTools })
  await server.start()
  const runtime = readRuntime()
  eligible = false
  await connect(runtime).catch(() => undefined)
  expect(server.isRunning()).toBe(false)
  expect(registerTools).not.toHaveBeenCalled()
})

it("stops and cancels pending approvals when the last shared tenant loses coverage", async () => {
  let eligible = true
  const cancel = vi.fn(), notify = vi.fn()
  const { server, runtimePath } = await fixture(async () => {}, 0, {
    hasCurrentEntitlement: () => eligible, mcpOnGuardedOff: cancel, onEntitlementLost: notify,
  })
  await server.start()
  expect(server.reconcileEntitlement()).toBe(true)
  eligible = false
  expect(server.reconcileEntitlement()).toBe(false)
  expect(server.isRunning()).toBe(false)
  expect(() => statSync(runtimePath)).toThrow(/ENOENT/)
  expect(cancel).toHaveBeenCalledOnce()
  expect(notify).toHaveBeenCalledOnce()
  eligible = true
  await server.start()
  expect(server.isRunning()).toBe(true)
})
