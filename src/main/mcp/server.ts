import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { rmSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js"
import type { McpConfig } from "./config"
import { writeRuntimeFile, type McpRuntime } from "./runtime-file"
import { MCP_INSTRUCTIONS } from "./tool-catalog"

const AUTH_WINDOW_MS = 60_000
const IDLE_MS = 30 * 60_000
const LOOPBACK = "127.0.0.1"
const MAX_SESSIONS = 128
const MAX_REQUEST_BYTES = 64 * 1024
type TokenClass = "ephemeral" | "persistent"
type Session = {
  server: McpServer
  transport: StreamableHTTPServerTransport
  tokenClass: TokenClass
  touched: number
  initialized: boolean
  busy: number
  mcpToolsController?: { applyMode: (mcpNextMode: McpConfig["mode"]) => boolean }
}

interface Options {
  userData: string
  channel: McpRuntime["channel"]
  version: string
  serverName?: string
  config: () => McpConfig
  requireEntitlement: () => Promise<void>
  hasCurrentEntitlement?: () => boolean
  onEntitlementLost?: () => void
  registerTools: (server: McpServer) => unknown
  /** Called when MCP is disabled or leaves guarded-actions, so pending approvals are cancelled. */
  mcpOnGuardedOff?: () => void
  now?: () => number
  port?: number
  /** Live preferred port (Advanced settings); overrides `port` when it returns a value. */
  mcpPreferredPort?: () => number | undefined
}

class AuthFailures {
  private failures: number[] = []
  until = 0

  record(now: number) {
    this.failures = this.failures.filter(time => now - time < AUTH_WINDOW_MS)
    this.failures.push(now)
    if (this.failures.length >= 10) {
      this.until = now + AUTH_WINDOW_MS
      this.failures = []
    }
  }

  reset() {
    this.failures = []
    this.until = 0
  }
}

const digest = (token: string) => createHash("sha256").update(token).digest()

function authenticate(header: string | undefined, runtime: McpRuntime, config: McpConfig): TokenClass | null {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header ?? "")
  if (!match) return null
  const supplied = digest(match[1]!)
  if (timingSafeEqual(supplied, digest(runtime.token))) return "ephemeral"
  if (config.advancedHttpEnabled && config.persistentToken &&
      timingSafeEqual(supplied, digest(config.persistentToken))) return "persistent"
  return null
}

function reply(response: ServerResponse, status: number, message: string, code = -32000) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  response.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }))
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    server.once("error", onError)
    server.listen(port, LOOPBACK, () => {
      server.off("error", onError)
      const address = server.address()
      if (address && typeof address !== "string") resolve(address.port)
      else reject(new Error("The MCP listener has no TCP address."))
    })
  })
}

export class LocalMcpServer {
  private readonly runtimePath: string
  private readonly sessions = new Map<string, Session>()
  private readonly opening = new Set<Session>()
  private readonly failures = new AuthFailures()
  private readonly now: () => number
  private http?: Server
  private runtime?: McpRuntime
  private timer?: ReturnType<typeof setInterval>
  private starting?: Promise<void>
  private generation = 0
  private mcpLastPreferredPort?: number

  constructor(private readonly options: Options) {
    this.runtimePath = join(options.userData, "mcp-runtime.json")
    this.now = options.now ?? Date.now
  }

  start(): Promise<void> {
    if (this.runtime) return Promise.resolve()
    if (this.starting) return this.starting
    const generation = this.generation
    const starting = this.open(generation).finally(() => {
      if (this.starting === starting) this.starting = undefined
    })
    this.starting = starting
    return starting
  }

  private async open(generation: number) {
    const config = this.options.config()
    if (!config.enabled) {
      rmSync(this.runtimePath, { force: true })
      return
    }
    try {
      await this.options.requireEntitlement()
    } catch (error) {
      if (generation === this.generation) rmSync(this.runtimePath, { force: true })
      throw error
    }
    if (generation !== this.generation) return
    const http = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (request, response) => {
      void this.handle(request, response).catch(() => {
        if (!response.headersSent) reply(response, 500, "The local MCP request failed.")
        else response.end()
      })
    })
    this.http = http
    try {
      const preferred = this.options.mcpPreferredPort?.() ?? this.options.port ?? 47621
      this.mcpLastPreferredPort = preferred
      const port = await listen(http, preferred).catch(error => {
        if ((error?.code === "EADDRINUSE" || error?.code === "EACCES") && generation === this.generation) return listen(http, 0)
        throw error
      })
      if (generation !== this.generation) {
        http.close()
        return
      }
      const runtime: McpRuntime = {
        version: 1,
        protocolVersion: LATEST_PROTOCOL_VERSION,
        instanceId: randomUUID(),
        pid: process.pid,
        port,
        endpoint: `http://${LOOPBACK}:${port}/mcp`,
        token: randomBytes(32).toString("base64url"),
        startedAt: new Date(this.now()).toISOString(),
        channel: this.options.channel,
      }
      if (!this.reconcileEntitlement()) return
      writeRuntimeFile(this.runtimePath, runtime)
      this.runtime = runtime
      this.timer = setInterval(() => this.expire(), 60_000)
      this.timer.unref()
    } catch (error) {
      if (generation !== this.generation) return
      this.stop()
      throw error
    }
  }

  stop(): void {
    this.generation++
    this.starting = undefined
    clearInterval(this.timer)
    this.timer = undefined
    this.runtime = undefined
    this.failures.reset()
    for (const session of [...this.sessions.values(), ...this.opening]) this.closeSession(session)
    this.sessions.clear()
    this.opening.clear()
    this.http?.close()
    this.http?.closeAllConnections()
    this.http = undefined
    rmSync(this.runtimePath, { force: true })
  }

  /** Use the cached signed-in plan here. Refreshing a license emits another change event. */
  reconcileEntitlement(): boolean {
    if (!this.options.hasCurrentEntitlement || this.options.hasCurrentEntitlement()) return true
    try { this.stop() } finally {
      this.options.mcpOnGuardedOff?.()
      this.options.onEntitlementLost?.()
    }
    return false
  }

  isRunning(): boolean {
    return this.runtime !== undefined
  }

  /** Main-process only. Never return this value via IPC. */
  localRegistrationRuntime() {
    if (!this.runtime) return null
    const { endpoint, token, protocolVersion } = this.runtime
    return { endpoint, token, protocolVersion }
  }

  currentPort(): number | null {
    return this.runtime?.port ?? null
  }

  currentEndpoint(): string | null {
    return this.runtime?.endpoint ?? null
  }

  async configChanged(previous: McpConfig): Promise<void> {
    const config = this.options.config()
    if (!config.enabled || config.mode !== "guarded-actions") this.options.mcpOnGuardedOff?.()
    if (!config.enabled) {
      this.stop()
      return
    }
    // A new preferred port only takes effect on a fresh listener; the bridge
    // reconnects through the rewritten runtime file.
    const mcpNextPreferredPort = this.options.mcpPreferredPort?.() ?? this.options.port ?? 47621
    if (this.runtime && mcpNextPreferredPort !== this.mcpLastPreferredPort) this.stop()
    await this.start()
    for (const session of [...this.sessions.values(), ...this.opening]) {
      if (session.tokenClass === "persistent" &&
          (!config.advancedHttpEnabled || previous.persistentToken !== config.persistentToken)) this.closeSession(session)
      else if (previous.mode !== config.mode) {
        session.mcpToolsController?.applyMode(config.mode)
        if (session.initialized) await session.server.server.sendToolListChanged().catch(() => undefined)
      }
    }
  }

  private closeSession(session: Session) {
    if (session.transport.sessionId) this.sessions.delete(session.transport.sessionId)
    this.opening.delete(session)
    void session.server.close().catch(() => undefined)
  }

  private expire() {
    if (!this.reconcileEntitlement()) return
    for (const session of this.sessions.values()) {
      if (!session.busy && this.now() - session.touched >= IDLE_MS) this.closeSession(session)
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const runtime = this.runtime
    if (!runtime) return reply(response, 503, "The local MCP server is unavailable.")
    if (request.headersDistinct.origin?.some(Boolean) || request.headersDistinct.host?.length !== 1 ||
        (request.headers.host !== `${LOOPBACK}:${runtime.port}` && request.headers.host !== `localhost:${runtime.port}`)) {
      return reply(response, 403, "The request origin or host is not allowed.")
    }
    const now = this.now()
    if (now < this.failures.until) {
      response.setHeader("retry-after", Math.ceil((this.failures.until - now) / 1000))
      return reply(response, 429, "Too many failed authentication attempts.")
    }
    const config = this.options.config()
    if (!config.enabled) return reply(response, 503, "The local MCP server is unavailable.")
    const tokenClass = request.headersDistinct.authorization?.length === 1
      ? authenticate(request.headers.authorization, runtime, config) : null
    if (!tokenClass) {
      this.failures.record(now)
      response.setHeader("www-authenticate", "Bearer")
      return reply(response, 401, "A valid local MCP bearer token is required.")
    }
    this.expire()
    if (this.runtime !== runtime) return reply(response, 503, "The local MCP server is unavailable.")
    response.setHeader("cache-control", "no-store")
    if (request.method === "GET" && request.url === "/mcp/health") {
      const { instanceId, pid, port, channel, protocolVersion } = runtime
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ ok: true, instanceId, pid, port, channel, protocolVersion }))
      return
    }
    if (request.url !== "/mcp") return reply(response, 404, "Unknown MCP endpoint.")
    if (request.method === "POST" && request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return reply(response, 415, "Send MCP requests as application/json.")
    }
    if (!["POST", "GET", "DELETE"].includes(request.method ?? "")) {
      response.setHeader("allow", "POST, GET, DELETE")
      return reply(response, 405, "This method is not supported.")
    }

    const id = request.headers["mcp-session-id"]
    if (id !== undefined) {
      const session = typeof id === "string" ? this.sessions.get(id) : undefined
      if (!session || session.tokenClass !== tokenClass) return reply(response, 404, "The MCP session is unavailable.")
      session.touched = now
      if (request.method === "POST") session.busy++
      try {
        const body = request.method === "POST" ? await readRequestBody(request, response) : undefined
        if (response.writableEnded) return
        if (this.sessions.get(id as string) !== session) return reply(response, 404, "The MCP session is unavailable.")
        await session.transport.handleRequest(request, response, body)
      } finally {
        if (request.method === "POST") {
          session.busy--
          session.touched = this.now()
        }
      }
      return
    }

    if (request.method !== "POST") return reply(response, 400, "An MCP session ID is required.")
    if (this.sessions.size + this.opening.size >= MAX_SESSIONS) return reply(response, 503, "Too many local MCP sessions.")
    // The SDK validates the initialization request once the transport is connected.
    const server = new McpServer({ name: this.options.serverName ?? "tenuvault", version: this.options.version },
      { capabilities: { tools: { listChanged: true } }, instructions: MCP_INSTRUCTIONS })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: sessionId => {
        if (this.runtime !== runtime || !this.opening.has(session)) throw new Error("The local MCP server is stopping.")
        this.opening.delete(session)
        this.sessions.set(sessionId, session)
      },
      onsessionclosed: sessionId => { this.sessions.delete(sessionId) },
    })
    const session: Session = { server, transport, tokenClass, touched: now, initialized: false, busy: 0 }
    this.opening.add(session)
    server.server.oninitialized = () => { session.initialized = true }
    try {
      const mcpToolsResult = this.options.registerTools(server) as Session["mcpToolsController"] | undefined
      if (mcpToolsResult && typeof mcpToolsResult.applyMode === "function") session.mcpToolsController = mcpToolsResult
      await server.connect(transport)
      if (this.runtime !== runtime) return reply(response, 503, "The local MCP server is stopping.")
      const body = await readRequestBody(request, response)
      if (response.writableEnded) return
      if (!this.opening.has(session)) return reply(response, 404, "The MCP session is unavailable.")
      await transport.handleRequest(request, response, body)
    } finally {
      if (!transport.sessionId || !this.sessions.has(transport.sessionId)) this.closeSession(session)
    }
  }
}

async function readRequestBody(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > MAX_REQUEST_BYTES) {
      response.setHeader("connection", "close")
      reply(response, 413, "The MCP request is too large.")
      request.resume()
      return
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    reply(response, 400, "The MCP request body is not valid JSON.", -32700)
  }
}
