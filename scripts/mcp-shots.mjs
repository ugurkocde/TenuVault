/** Render the built MCP screen in an isolated profile with only fictional tenant and client data. */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runnerImport } from "vite"

const require = createRequire(import.meta.url)
const electronPath = require("electron")
const desktopDir = resolve(import.meta.dirname, "..")
const modalOnly = process.argv.includes("--modal-only")
const verifySetup = process.argv.includes("--verify-setup")
const shotsDir = resolve(process.argv.slice(2).find(arg => !arg.startsWith("--")) ?? join(desktopDir, "pr-assets", modalOnly ? "mcp-confirm-modal" : "mcp"))

const TENANT_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const mockAction = (mode) => ({
  actionId: "11111111-1111-4111-8111-111111111111",
  kind: "restore",
  planHash: "a".repeat(64),
  backupId: "backup-2026-12-10-080000",
  clientName: "Claude Desktop",
  reason: "Restore the lab baseline Wi-Fi policy after the test change.",
  tenantId: TENANT_ID,
  tenantName: "Lab Tenant (lab.example.test)",
  mode,
  includeAssignments: false,
  items: [
    {
      folder: "DeviceConfigurations", itemId: "policy-1",
      displayName: "Lab Wi-Fi baseline",
      predicted: mode === "replace" ? "update_in_place" : "create_copy",
      diffSummary: mode === "replace" ? ["SSID: LabNet-Old → LabNet", "Security type: WPA2 → WPA3"] : [],
    },
    {
      folder: "CompliancePolicies", itemId: "policy-2",
      displayName: "Lab device compliance",
      predicted: mode === "replace" ? "update_in_place" : "create_copy",
      diffSummary: mode === "replace" ? ["Minimum OS: 10.0 → 11.0"] : [],
    },
  ],
  disclaimerRequired: false,
  missingScopes: [],
  expiresAt: new Date(Date.now() + 4 * 60_000 + 32_000).toISOString(),
  createdAt: new Date().toISOString(),
  status: "pending_approval",
})

const port = 9300 + Math.floor(Math.random() * 400)
// Keep the inspector range above port 10080, which fetch rejects even on loopback.
const inspectPort = port + 1000
const profile = mkdtempSync(join(tmpdir(), "tenuvault-mcp-shots-"))
mkdirSync(shotsDir, { recursive: true })

const args = [desktopDir, `--remote-debugging-port=${port}`, `--inspect=${inspectPort}`, `--user-data-dir=${profile}`]
if (process.platform === "darwin") args.push("--use-mock-keychain")
if (process.platform === "linux") args.push("--no-sandbox", "--ozone-platform=x11")
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const app = spawn(electronPath, args, { stdio: ["ignore", "pipe", "pipe"], env })
let appLog = ""
app.stdout.on("data", (d) => (appLog += d))
app.stderr.on("data", (d) => (appLog += d))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function target(url, pick) {
  for (let i = 0; i < 60; i++) {
    try {
      const found = (await (await fetch(url)).json()).find(pick)
      if (found) return found.webSocketDebuggerUrl
    } catch { /* not up yet */ }
    await sleep(500)
  }
  throw new Error(`No debug target at ${url}. App log:\n${appLog.slice(-4000)}`)
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((r, j) => {
    ws.addEventListener("open", r, { once: true })
    ws.addEventListener("error", j, { once: true })
  })
  let nextId = 1
  const pending = new Map()
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data)
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message)
      pending.delete(message.id)
    }
  })
  const send = (method, params = {}) =>
    new Promise((resolveSend, rejectSend) => {
      const id = nextId++
      const timer = setTimeout(() => { pending.delete(id); rejectSend(new Error(`${method} timed out`)) }, 30000)
      pending.set(id, (message) => {
        clearTimeout(timer)
        if (message.error) rejectSend(new Error(`${method}: ${message.error.message}`))
        else resolveSend(message.result)
      })
      ws.send(JSON.stringify({ id, method, params }))
    })
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  return { ws, send, evaluate }
}

let exitCode = 0
let main = null
let page = null
try {
  main = await connect(await target(`http://127.0.0.1:${inspectPort}/json/list`, (t) => t.type === "node"))
  const windowsReady = `(() => { try { const r = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs"); return r("electron").BrowserWindow.getAllWindows().length } catch { return 0 } })()`
  for (let i = 0; i < 60 && !(await main.evaluate(windowsReady)); i++) await sleep(500)
  await sleep(1000)

  page = await connect(await target(`http://127.0.0.1:${port}/json/list`, (t) => t.type === "page"))
  const { send, evaluate } = page
  await send("Page.enable")
  await send("Runtime.enable")

  const waitFor = async (expression, timeout = 20000) => {
    const start = Date.now()
    while (Date.now() - start < timeout) {
      if (await evaluate(expression).catch(() => false)) return true
      await sleep(250)
    }
    return false
  }
  const disableAnimations = () =>
    evaluate(`(() => {
      if (document.getElementById("shots-no-animations")) return
      const style = document.createElement("style")
      style.id = "shots-no-animations"
      style.textContent = "*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }"
      document.head.appendChild(style)
    })()`)
  const setTheme = (theme) =>
    evaluate(`localStorage.setItem("tenuvault-appearance", "${theme}"); document.documentElement.classList.toggle("dark", ${theme === "dark"})`)
  const shots = []
  const screenshot = async (name) => {
    if (verifySetup) return
    await sleep(400)
    const { data } = await send("Page.captureScreenshot", { format: "png" })
    const file = join(shotsDir, `${name}.png`)
    const png = Buffer.from(data, "base64")
    writeFileSync(file, png)
    if (process.argv.includes("--docs") && ["mcp-light", "mcp-consent-light", "mcp-confirm-replace-light"].includes(name)) {
      const sharp = createRequire(join(desktopDir, "docs-site", "package.json"))("sharp")
      await sharp(png).webp({ lossless: true }).toFile(join(desktopDir, "docs-site", "public", "images", "screenshots", name + ".webp"))
    }
    shots.push(name)
    console.log(`shot ${file}`)
  }

  await waitFor(`typeof window.tenuvault?.mcp?.pendingActions === "function"`, 30000)
  const resize = (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false })
  const clientId = "22222222-2222-2222-2222-222222222222"
  const tenant = {
    id: 1, name: "Fabrikam", domain: "fabrikam.example.test", status: "healthy", tags: [], configCount: 0,
    users: 0, devices: 0, policies: { compliance: 0, configuration: 0, apps: 0 },
    credentials: { tenantId: TENANT_ID, appId: clientId, clientSecret: "tenuvault-desktop-delegated-auth" },
    resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName: `tvlocal-${TENANT_ID}`, automationAccountName: "" },
  }
  const license = {
    hasKey: true, keyState: "active", persisted: true, offline: false, plan: "pro", tenantLimit: 2,
    tenants: [{ tenantId: TENANT_ID, signedIn: true, activated: true, entitled: true, source: "key", plan: "pro" }],
  }
  const bridgePath = "/Applications/TenuVault.app/Contents/Resources/mcp/tenuvault-mcp"
  const stdio = JSON.stringify({ mcpServers: { tenuvault: { command: bridgePath, args: ["--channel", "stable"] } } }, null, 2)
  const settings = {
    enabled: true, allowedTenantIds: [TENANT_ID], disabledByPolicy: false, mode: "read-only", autoAllowStartBackup: false, autoLaunch: false, advancedHttpEnabled: false,
    advancedHttpPort: 47621, hasAdvancedHttpToken: false, entitled: true, serverRunning: true, serverPort: 47621,
    httpEndpoint: null, pendingCount: 0, serverName: "tenuvault", bridgePath, translocationBlocked: false, translocationMessage: null,
  }
  // Use the real descriptions, labels and snippets with an isolated home.
  const { module: { mcpDetectClients } } = await runnerImport(join(desktopDir, "src/main/mcp/client-detect.ts"), { configFile: false })
  const demoApps = new Set(["/Applications/Claude.app", "/Applications/Visual Studio Code.app", "/Applications/Cursor.app",
    "/opt/homebrew/bin/claude", "/opt/homebrew/bin/codex", "/opt/homebrew/bin/copilot"])
  const clients = mcpDetectClients({
    mcpClientPlatformName: "darwin", mcpClientHomeDir: profile, mcpClientEnvVars: {},
    mcpClientBridgeChannel: "stable", mcpClientBridgePath: bridgePath,
    mcpClientPathExists: file => demoApps.has(file),
  }).map(card => ["claude-desktop", "codex"].includes(card.id)
    ? { ...card, status: "connected", canInstall: false, canUninstall: true, installedCommand: bridgePath }
    : card)
  const activity = ["get_backup_coverage", "get_backup_health", "list_tenants"].map((tool, i) => ({
    id: String(i), timestamp: new Date(2026, 11, 10, 9, 41 - i * 2, 31 - i).toISOString(),
    clientName: i === 1 ? "Codex" : "Claude Desktop", tool, tenantId: TENANT_ID, status: "completed", summary: "",
  }))
  const fixture = { settings, eligibleTenantIds: [TENANT_ID], clients, activity, pendingActions: [], repairNeeded: [], otherSnippets: { stdio, http: null } }
  await main.evaluate(`(() => {
    const req = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")
    const { ipcMain, BrowserWindow } = req("electron")
    const state = globalThis.mcpFixture = ${JSON.stringify(fixture)}
    const handle = (name, fn) => { ipcMain.removeHandler(name); ipcMain.handle(name, (_event, ...args) => fn(...args)) }
    const send = (channel, value) => BrowserWindow.getAllWindows().forEach(win => win.webContents.send(channel, value))
    // The isolated profile has no real sign-in. Keep background events from
    // substituting the actual empty account or license for the screenshot data.
    const blocked = new Set(["auth:signInRequired", "auth:accountsChanged", "license:changed", "updates:changed"])
    for (const win of BrowserWindow.getAllWindows()) {
      const emit = win.webContents.send.bind(win.webContents)
      win.webContents.send = (channel, ...args) => blocked.has(channel) ? undefined : emit(channel, ...args)
    }
    handle("license:status", () => (${JSON.stringify(license)}))
    handle("auth:accounts", () => [${JSON.stringify({ tenantId: TENANT_ID, clientId, username: "admin@fabrikam.example.test", name: "Fabrikam" })}])
    handle("schedules:list", () => [])
    handle("schedules:refusals", () => [])
    handle("updates:status", () => ({ state: "not-available" }))
    handle("api", () => ({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: new TextEncoder().encode('{"data":[],"backups":[],"entries":[],"jobs":[]}') }))
    handle("mcp:getScreenState", () => state)
    handle("mcp:status", () => state.settings)
    handle("mcp:pendingAction", () => state.pendingActions)
    handle("mcp:selfTest", () => ({ ok: true, latencyMs: 16, error: null }))
    handle("mcp:setSettings", patch => {
      Object.assign(state.settings, patch)
      send("mcp:statusChanged", state.settings)
      return state
    })
    for (const name of ["resolveAction", "installClient", "uninstallClient", "repairClients", "exportMcpb", "copyAdvancedHttpToken", "rotateAdvancedHttpToken"]) {
      handle("mcp:" + name, () => { throw new Error("Disabled in screenshots") })
    }
    globalThis.setMcpActions = actions => {
      state.pendingActions = actions
      state.settings.pendingCount = actions.length
      send("mcp:statusChanged", state.settings)
      send("mcp:pendingAction", actions)
    }
  })()`)
  await evaluate(`Promise.all([window.tenuvault.storage.setItem("tenuvault_tenants", ${JSON.stringify(JSON.stringify([tenant]))}), window.tenuvault.storage.setItem("tenuvault_selected_tenant", "1")])`)
  await resize(1240, 1100)
  await evaluate(`location.hash = "#/portal/mcp"; location.reload()`)
  if (!await waitFor(`document.querySelector("main")?.innerText.includes("Test local server")`)) {
    // The route without its query and the heading only: this ends up in the CI log.
    const shown = await evaluate("`${location.hash.split('?')[0]}, heading: ${document.querySelector('main h1')?.textContent ?? 'none'}`").catch(() => "the page did not answer")
    throw new Error(`MCP page did not load. Open page: ${shown}`)
  }
  await disableAnimations()
  const checkWidth = async () => {
    if (await evaluate(`document.documentElement.scrollWidth > innerWidth`)) throw new Error("MCP page overflowed the window")
    if (await evaluate(`document.body.innerText.includes("You are not signed in")`)) throw new Error("Demo sign-in state was replaced")
  }
  await checkWidth()
  if (!modalOnly) {
    await resize(1240, await evaluate("document.documentElement.scrollHeight"))
    for (const theme of ["light", "dark"]) {
      await setTheme(theme)
      await screenshot(`mcp-${theme}`)
    }
    await resize(1100, 880)
    await evaluate('window.tenuvault.mcp.setSettings({ enabled: false, allowedTenantIds: [], serverRunning: false })')
    if (!await waitFor('document.body.innerText.includes("Choose tenants to share")')) throw new Error("Missing tenant selection")
    await evaluate(`document.querySelector('[aria-label="Install GitHub Copilot"]').click()`)
    if (!await waitFor(`document.querySelector('[role="dialog"]')?.innerText.includes("outside your Microsoft tenant")`)) throw new Error("Missing consent notice")
    if (!await evaluate(`document.querySelector('[role="dialog"]').innerText.includes("${TENANT_ID}")`)) throw new Error("Missing tenant ID")
    for (const theme of ["light", "dark"]) {
      await setTheme(theme)
      await screenshot(`mcp-consent-${theme}`)
    }
    await evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(el => el.textContent === "Cancel").click()`)
    await evaluate(`window.tenuvault.mcp.setSettings({ enabled: true, allowedTenantIds: ["${TENANT_ID}"], serverRunning: true })`)
    if (!await waitFor('document.body.innerText.includes("Test local server")')) throw new Error("Could not resume local server")
  }
  await resize(1024, 800)
  await checkWidth()
  await evaluate(`document.querySelector('input[value="guarded-actions"]').click()`)
  if (!await waitFor(`document.body.innerText.includes("Allow backups of the saved scope")`)) throw new Error("Could not select guarded actions")
  if (!modalOnly) {
    await evaluate(`[...document.querySelectorAll("button")].find(button => button.textContent.includes("Test local server")).click()`)
    if (!await waitFor(`document.body.innerText.includes("Local server responded in 16 ms")`)) throw new Error("Self-test status missing")
    await checkWidth()
    const endpoint = "http://127.0.0.1:47621/mcp"
    await main.evaluate(`Object.assign(globalThis.mcpFixture.otherSnippets, { http: "URL: ${endpoint}\\nAuthorization: Bearer <token>" })`)
    await evaluate(`window.tenuvault.mcp.setSettings({ advancedHttpEnabled: true, httpEndpoint: "${endpoint}", hasAdvancedHttpToken: true })`)
    await evaluate(`window.dispatchEvent(new Event("focus"))`)
    await evaluate(`[...document.querySelectorAll("summary")].find(el => el.innerText.includes("Advanced")).click()`)
    if (!await waitFor(`document.body.innerText.includes("Rotate token")`)) throw new Error("Direct HTTP controls missing")
    await evaluate(`window.scrollTo(0, document.body.scrollHeight)`)
    await checkWidth()
    for (const theme of ["light", "dark"]) {
      await setTheme(theme)
      await screenshot(`mcp-advanced-${theme}`)
    }
  }
  await resize(1100, 940)
  await evaluate(`window.scrollTo(0, 0)`)
  for (const mode of ["copy", "replace"]) {
    await main.evaluate(`globalThis.setMcpActions(${JSON.stringify([{ ...mockAction(mode), tenantName: "Fabrikam" }])})`)
    if (!await waitFor(`!!document.querySelector('[data-testid="mcp-action-modal"]')`)) throw new Error("Approval missing")
    for (const theme of ["light", "dark"]) {
      await setTheme(theme)
      await screenshot(`mcp-confirm-${mode}-${theme}`)
    }
    await main.evaluate(`globalThis.setMcpActions([])`)
    await waitFor(`!document.querySelector('[data-testid="mcp-action-modal"]')`)
  }
  if (verifySetup) {
    const { verifyLocalSetup } = await import("./mcp-setup-smoke.mjs")
    await verifyLocalSetup({ main, evaluate, waitFor })
  } else console.log(`${shots.length} screenshots captured from the built Electron app`)
} catch (error) {
  exitCode = 1
  console.error(`FAILED: ${error.message}`)
  if (page) {
    const { data } = await page.send("Page.captureScreenshot", { format: "png" }).catch(() => ({}))
    if (data) writeFileSync(join(shotsDir, "failure.png"), Buffer.from(data, "base64"))
  }
} finally {
  page?.ws.close()
  main?.ws.close()
  const exited = new Promise((r) => app.once("exit", r))
  app.kill()
  await Promise.race([exited, sleep(5000)])
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  } catch (error) {
    console.warn(`Could not remove profile ${profile}: ${error.message}`)
  }
  process.exit(exitCode)
}
