/** Opt in with explicit executable paths. No installed app or user profile is modified. */
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { isAbsolute, join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { expect, it, vi } from "vitest"
import { MCP_TOOL_DESCRIPTIONS } from "../../src/main/mcp/tool-catalog"
import { backupId, fakeName, localMcpFixture, privateId, sensitiveMarker, tenantId } from "./client-smoke-fixture"

type Fixture = ReturnType<typeof localMcpFixture>
const guardedCount = Object.keys(MCP_TOOL_DESCRIPTIONS).length
const readCount = guardedCount - 2
const programs = ["CODEX", "CHATGPT_CODEX", "CURSOR", "VSCODE", "MCPB", "CLAUDE", "COPILOT", "DEVIN"] as const
const configured = (name: string) => process.env["TV_MCP_TEST_" + name]
const snapshot = { backupId, folder: "DeviceConfigurations", itemId: "policy-1", includeRawJson: true }
if (!programs.some(configured)) throw new Error("Provide an absolute TV_MCP_TEST_* executable path. See RELEASING.md.")

function run(f: Fixture, file: string, args: string[], env: Record<string, string> = {}) {
  const task = promisify(execFile)(file, args, { cwd: f.home, env: { ...f.env, ...env }, encoding: "utf8", timeout: 45_000, maxBuffer: 1024 * 1024 })
  task.child.stdin?.end()
  return task
}

function check(name: typeof programs[number], test: (fixture: Fixture, program: string) => Promise<void>) {
  const path = configured(name)
  it.skipIf(!path)("verifies " + name + " using a disposable home", async () => {
    if (!path || !isAbsolute(path)) throw new Error("Provide an absolute path for " + name)
    const cli: Record<string, string> = name === "CODEX" ? { codex: path } : name === "CLAUDE" ? { claude: path } : {}
    const f = localMcpFixture(cli)
    try {
      await f.start()
      await test(f, path)
    } finally { f.close() }
  })
}

async function codex(f: Fixture, path: string) {
  mkdirSync(join(f.home, ".codex"), { recursive: true })
  writeFileSync(join(f.home, ".codex", "config.toml"),
    'cli_auth_credentials_store = "file"\ncheck_for_update_on_startup = false\n[analytics]\nenabled = false\n')
  const result = await f.setup.installClient("codex")
  expect(result.ok).toBe(true)
  expect((await run(f, path, ["mcp", "get", "tenuvault"])).stdout).toContain(f.binary)
  const child = spawn(path, ["app-server", "--listen", "stdio://"], { cwd: f.home, env: f.env, stdio: ["pipe", "pipe", "ignore"] })
  const reader = createInterface({ input: child.stdout })
  let next = 0
  function rpc<T>(method: string, params: object): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = ++next
      const finish = (error?: Error, value?: T) => {
        clearTimeout(timeout)
        reader.off("line", receive)
        reader.off("close", closed)
        if (error) reject(error)
        else resolve(value!)
      }
      const closed = () => finish(new Error("Codex exited during " + method))
      const timeout = setTimeout(() => finish(new Error("Timed out during " + method)), 15_000)
      const receive = (line: string) => {
        const message = JSON.parse(line)
        if (message.id !== id || message.method) return
        finish(message.error ? new Error(message.error.message) : undefined, message.result)
      }
      reader.on("line", receive)
      reader.once("close", closed)
      child.stdin.write(JSON.stringify({ method, params, id }) + "\n")
    })
  }
  try {
    await rpc("initialize", { clientInfo: { name: "tenuvault_test", version: "0.7.0" }, capabilities: { experimentalApi: true } })
    child.stdin.write('{"method":"initialized"}\n')
    const { thread } = await rpc<{ thread: { id: string } }>("thread/start", {
      cwd: f.home, ephemeral: true, sandbox: "read-only", approvalPolicy: "never",
    })
    const threadId = thread.id
    const tools = async () => {
      const { data } = await rpc<{ data: Array<{ name: string; tools: Record<string, unknown> }> }>("mcpServerStatus/list", { threadId })
      return Object.keys(data.find(entry => entry.name === "tenuvault")?.tools ?? {})
    }
    await vi.waitFor(async () => expect(await tools()).toHaveLength(readCount), { timeout: 12_000, interval: 400 })
    const call = (tool: string, args = {}) => rpc("mcpServer/tool/call", { threadId, server: "tenuvault", tool, arguments: args })
    expect(await call("list_tenants")).toMatchObject({ structuredContent: { tenants: [{ displayName: fakeName }] } })
    expect(await call("list_backups", { tenantId: privateId })).toMatchObject({ isError: true })
    // list_tenants looks up the last backup for the shared tenant.
    expect(f.calls).toEqual([tenantId])
    expect(await call("list_backups")).toMatchObject({ structuredContent: { backups: [{ backupId }] } })
    const health = await call("get_backup_health")
    expect(health).toMatchObject({ structuredContent: { tenantId, storage: { unreadableFiles: 7 }, latestCompleteForCurrentScope: null } })
    expect(JSON.stringify(health)).not.toContain(sensitiveMarker)
    const policy = await call("get_policy_snapshot", snapshot)
    expect(policy).toMatchObject({ structuredContent: { settings: { timeoutMinutes: 5, backupKey: "[redacted by MCP policy]" } } })
    expect(JSON.stringify(policy).includes(sensitiveMarker)).toBe(false)
    await f.setup.applySettingsPatch({ mode: "guarded-actions" })
    await vi.waitFor(async () => expect(await tools()).toHaveLength(guardedCount), { timeout: 6_000, interval: 400 })
    const pending = call("start_backup")
    await vi.waitFor(() => expect(f.queue.listPending()).toHaveLength(1), { timeout: 5_000 })
    f.queue.deny(f.queue.listPending()[0]!.mcpActionRef)
    expect(await pending).toMatchObject({ structuredContent: { status: "denied" } })
    await f.setup.applySettingsPatch({ mode: "read-only" })
    await vi.waitFor(async () => expect(await tools()).toHaveLength(readCount), { timeout: 6_000, interval: 400 })
    expect(f.calls).toEqual(Array(4).fill(tenantId))
  } finally {
    reader.close()
    child.stdin.end()
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close")
      child.kill()
      await closed
    }
  }
  await withModel(f, async url => {
    const result = await run(f, path, ["exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
      "--model", "gpt-5.1-codex-mini", "-c", 'model_provider="fixture"',
      "-c", `model_providers.fixture={name="Local test model",base_url="${url}/v1",wire_api="responses",request_max_retries=0,stream_max_retries=0}`,
      "Use only TenuVault Local MCP. List shared tenants, check my backups, then read a policy snapshot."])
    expect(result.stdout).toContain("Local MCP result verified")
  })
  expect(f.calls).toEqual(Array(7).fill(tenantId))
  expect((await f.setup.uninstallClient("codex")).ok).toBe(true)
  expect((await run(f, path, ["mcp", "list"])).stdout).not.toContain("tenuvault")
}

check("CODEX", codex)
check("CHATGPT_CODEX", codex)

check("DEVIN", async (f, path) => {
  expect((await f.setup.installClient("devin")).ok).toBe(true)
  const list = async () => JSON.parse((await run(f, path, ["--process-model", "in-process", "mcp", "list", "--json"])).stdout)
  const servers = await list()
  expect(servers).toMatchObject([{ name: "tenuvault", transport: "stdio", enabled: true, command: f.binary }])
  await launch(f, servers[0])
  expect((await f.setup.uninstallClient("devin")).ok).toBe(true)
  expect(await list()).toHaveLength(0)
})

check("CURSOR", async (f, path) => {
  expect((await f.setup.installClient("cursor")).ok).toBe(true)
  await run(f, path, ["mcp", "enable", "tenuvault"])
  const tools = async () => (await run(f, path, ["mcp", "list-tools", "tenuvault"])).stdout
  const readOnly = await tools()
  for (const name of Object.keys(MCP_TOOL_DESCRIPTIONS)) {
    if (name === "request_restore" || name === "start_backup") expect(readOnly).not.toContain(name)
    else expect(readOnly).toContain(name)
  }
  await f.setup.applySettingsPatch({ mode: "guarded-actions" })
  const guarded = await tools()
  for (const name of Object.keys(MCP_TOOL_DESCRIPTIONS)) expect(guarded).toContain(name)
  await f.setup.applySettingsPatch({ mode: "read-only" })
  expect((await f.setup.uninstallClient("cursor")).ok).toBe(true)
  expect((await run(f, path, ["mcp", "list"])).stdout).not.toContain("tenuvault")
})

async function launch(f: Fixture, entry: { command: string; args: string[] }) {
  const client = new Client({ name: "TenuVault client setup test", version: "1" })
  try {
    await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, env: f.env, stderr: "pipe" }))
    expect((await client.listTools()).tools).toHaveLength(readCount)
    expect((await client.callTool({ name: "list_tenants", arguments: {} })).structuredContent).toMatchObject({ tenants: [{ tenantId }] })
    expect((await client.callTool({ name: "list_backups", arguments: { tenantId: privateId } })).isError).toBe(true)
    expect((await client.callTool({ name: "get_backup_health", arguments: {} })).structuredContent)
      .toMatchObject({ tenantId, warnings: expect.arrayContaining(["unreadable_files", "narrower_than_current_scope"]) })
    const policy = await client.callTool({ name: "get_policy_snapshot", arguments: snapshot })
    expect(policy.structuredContent).toMatchObject({ settings: { timeoutMinutes: 5, backupKey: "[redacted by MCP policy]" } })
    expect(JSON.stringify(policy).includes(sensitiveMarker)).toBe(false)
  } finally { await client.close() }
}

check("VSCODE", async (f, path) => {
  await f.setup.installClient("vscode")
  const data = join(f.home, "test-profile")
  const definition = decodeURIComponent(new URL(f.links[0]!).search.slice(1))
  await run(f, path, ["--user-data-dir", data, "--extensions-dir", join(f.home, "test-extensions"), "--add-mcp", definition])
  const config = JSON.parse(readFileSync(join(data, "User", "mcp.json"), "utf8"))
  expect(config.servers.tenuvault.command).toBe(f.binary)
  await launch(f, config.servers.tenuvault)
})

check("MCPB", async (f, path) => {
  const exported = await f.setup.exportMcpb()
  const file = join(f.home, exported.fileName)
  const dir = join(f.home, "unpacked")
  writeFileSync(file, exported.bytes)
  await run(f, path, ["unpack", file, dir])
  const manifest = join(dir, "manifest.json")
  await run(f, path, ["validate", manifest])
  const entry = JSON.parse(readFileSync(manifest, "utf8")).server.mcp_config
  await launch(f, { command: entry.command.replace("${__dirname}", dir), args: entry.args })
})


// The loopback model requests three reads and inspects the results the real CLI
// sends back. No account, external model or Graph call.
async function withModel(f: Fixture, runClient: (url: string) => Promise<void>) {
  const runtime = f.server.localRegistrationRuntime()
  if (!runtime) throw new Error("Missing test server")
  let receivedTenant = false
  let receivedHealth = false
  let receivedSnapshot = false
  const requested: string[] = []
  let exposed = false
  const offered = new Set<string>()
  const local = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    if ([privateId, "Excluded customer", runtime.token, sensitiveMarker].some(value => raw.includes(value))) exposed = true
    if (req.url?.includes("count_tokens")) { res.end('{"input_tokens":10}'); return }
    if (!raw) { res.end('{"data":[]}'); return }
    const body = JSON.parse(raw)
    type ModelTool = { name?: string; function?: { name: string }; tools?: ModelTool[] }
    const definitions: ModelTool[] = body.tools ?? []
    const tools = definitions.map(tool =>
      tool.name ?? tool.function?.name ?? "")
    tools.forEach(name => offered.add(name))
    if (raw.includes(fakeName) && raw.includes(tenantId)) receivedTenant = true
    if (raw.includes("Fabrikam screen lock") && raw.includes("[redacted by MCP policy]")) receivedSnapshot = true
    if (raw.includes("unreadable_files") && raw.includes("narrower_than_current_scope")) receivedHealth = true
    const next = !receivedTenant ? "list_tenants" : !receivedHealth ? "get_backup_health" : "get_policy_snapshot"
    const namespace = definitions.find(entry => entry.name === "mcp__tenuvault" && entry.tools?.some(t => t.name === next))?.name
    const tool = namespace ? next : tools.find(name => name.includes("tenuvault") && name.endsWith(next))
    const ask = !!tool && !requested.includes(next)
    const input = next === "get_policy_snapshot" ? snapshot : {}
    if (ask) requested.push(next)
    const text = receivedTenant && receivedHealth && receivedSnapshot ? "Local MCP result verified" : "No tool result"
    if (req.url?.includes("/responses")) {
      res.writeHead(200, { "content-type": "text/event-stream" })
      const item = ask
        ? { type: "function_call", id: "fc_" + next, call_id: "call_" + next, namespace, name: tool, arguments: JSON.stringify(input) }
        : { type: "message", id: "msg_result", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }
      const response = { id: "resp_" + item.id, object: "response", model: body.model }
      let sequence = 0
      const send = (type: string, value: object) => res.write("event: " + type + "\ndata: " +
        JSON.stringify({ type, sequence_number: sequence++, ...value }) + "\n\n")
      send("response.created", { response: { ...response, status: "in_progress", output: [] } })
      send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress" } })
      send("response.output_item.done", { output_index: 0, item: { ...item, status: "completed" } })
      send("response.completed", { response: { ...response, status: "completed", output: [item],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })
      res.end()
    } else if (req.url?.includes("/messages")) {
      const content = ask ? { type: "tool_use", id: "toolu_" + next, name: tool, input } : { type: "text", text }
      const message = { type: "message", id: "msg_fixture", model: body.model, role: "assistant", content: [], stop_reason: null,
        stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } }
      const stop_reason = ask ? "tool_use" : "end_turn"
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" })
        const send = (type: string, value: object = {}) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...value }) + "\n\n")
        send("message_start", { message })
        send("content_block_start", { index: 0, content_block: ask ? { ...content, input: {} } : { type: "text", text: "" } })
        send("content_block_delta", { index: 0, delta: ask ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text } })
        send("content_block_stop", { index: 0 })
        send("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: message.usage })
        send("message_stop")
        res.end()
      } else {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ...message, content: [content], stop_reason }))
      }
    } else {
      const call = { id: "call_" + next, type: "function", function: { name: tool, arguments: JSON.stringify(input) } }
      const completion = { id: "chatcmpl-fixture", model: body.model, created: Math.floor(Date.now() / 1000) }
      const finish = ask ? "tool_calls" : "stop"
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" })
        const chunk = (delta: object, finish_reason: string | null) =>
          res.write("data: " + JSON.stringify({ ...completion, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n")
        chunk({ role: "assistant", ...ask ? { tool_calls: [{ index: 0, ...call }] } : { content: text } }, null)
        chunk({}, finish)
        res.end("data: [DONE]\n\n")
      } else {
        res.writeHead(200, { "content-type": "application/json" })
        const message = { role: "assistant", ...ask ? { content: null, tool_calls: [call] } : { content: text } }
        res.end(JSON.stringify({ ...completion, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }] }))
      }
    }
  })
  await new Promise<void>((resolve, reject) => local.once("error", reject).listen(0, "127.0.0.1", resolve))
  try {
    const addr = local.address()
    if (!addr || typeof addr === "string") throw new Error("Missing test endpoint")
    await runClient("http://127.0.0.1:" + addr.port)
    expect(requested, "Client offered " + [...offered].join(", ")).toEqual(["list_tenants", "get_backup_health", "get_policy_snapshot"])
    expect(receivedTenant && receivedHealth && receivedSnapshot, "Missing MCP result in the local model request").toBe(true)
    expect(exposed, "A client sent an excluded tenant, credential or sensitive setting to the model").toBe(false)
  } finally { local.close(); local.closeAllConnections() }
}

check("CLAUDE", async (f, path) => {
  writeFileSync(join(f.home, ".claude.json"), JSON.stringify({
    projects: { [realpathSync(f.home)]: { hasTrustDialogAccepted: true }, [f.home]: { hasTrustDialogAccepted: true } },
    hasCompletedOnboarding: true,
  }))
  expect(await f.setup.installClient("claude-code")).toMatchObject({ ok: true, method: "cli" })
  const { stdout } = await run(f, path, ["mcp", "list"])
  expect(stdout).toContain("tenuvault")
  expect(stdout).toContain("Connected")
  await withModel(f, async url => {
    const result = await run(f, path, ["-p", "Use only TenuVault Local MCP. List shared tenants, check my backups, then read a policy snapshot.", "--tools", "",
      "--allowedTools", "mcp__tenuvault__list_tenants", "mcp__tenuvault__get_backup_health", "mcp__tenuvault__get_policy_snapshot",
      "--no-session-persistence", "--disable-slash-commands", "--max-turns", "5"], {
      ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "test-only", ENABLE_TOOL_SEARCH: "false",
    })
    expect(result.stdout).toContain("Local MCP result verified")
  })
  expect(f.calls).toEqual([tenantId, tenantId, tenantId])
  expect((await f.setup.uninstallClient("claude-code")).ok).toBe(true)
  expect((await run(f, path, ["mcp", "list"])).stdout).not.toContain("tenuvault")
})

check("COPILOT", async (f, path) => {
  expect((await f.setup.installClient("copilot-cli")).ok).toBe(true)
  expect((await run(f, path, ["mcp", "get", "tenuvault"])).stdout).toContain(f.binary)
  await withModel(f, async url => {
    const result = await run(f, path, ["-p", "Use only TenuVault Local MCP. List shared tenants, check my backups, then read a policy snapshot.", "--no-ask-user", "--no-auto-update",
      "--disable-builtin-mcps", "--no-custom-instructions", "--allow-tool=tenuvault(list_tenants)",
      "--allow-tool=tenuvault(get_backup_health)", "--allow-tool=tenuvault(get_policy_snapshot)", "--stream", "off", "--silent"], {
      COPILOT_PROVIDER_BASE_URL: url + "/v1", COPILOT_PROVIDER_TYPE: "openai", COPILOT_MODEL: "gpt-4.1",
      COPILOT_PROVIDER_API_KEY: "test-only", COPILOT_PROVIDER_WIRE_API: "completions",
    })
    expect(result.stdout).toContain("Local MCP result verified")
  })
  expect(f.calls).toEqual([tenantId, tenantId, tenantId])
  expect((await f.setup.uninstallClient("copilot-cli")).ok).toBe(true)
  expect((await run(f, path, ["mcp", "list"])).stdout).not.toContain("tenuvault")
  // Verify the alternate Copy command path against Copilot's own parser.
  await run(f, path, ["mcp", "add", "--timeout", "120000", "tenuvault", "--", f.binary, "--channel", "stable"])
  const saved = JSON.parse(readFileSync(join(f.home, ".copilot", "mcp-config.json"), "utf8"))
  expect(saved.mcpServers.tenuvault).toMatchObject({ command: f.binary, args: ["--channel", "stable"], timeout: 120000 })
  expect((await f.setup.uninstallClient("copilot-cli")).ok).toBe(true)
  expect((await run(f, path, ["mcp", "list"])).stdout).not.toContain("tenuvault")
})
