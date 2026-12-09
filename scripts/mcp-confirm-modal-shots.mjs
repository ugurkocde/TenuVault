/** Capture the MCP action confirmation modal from the built app with fictional mock data only. */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const require = createRequire(import.meta.url)
const electronPath = require("electron")
const desktopDir = resolve(import.meta.dirname, "..")
const shotsDir = resolve(process.argv[2] ?? join(desktopDir, "pr-assets", "mcp-confirm-modal"))

const TENANT_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const mockAction = (mode) => ({
  actionId: "11111111-1111-4111-8111-111111111111",
  kind: "restore",
  planHash: "a".repeat(64),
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
const inspectPort = port + 400
const profile = mkdtempSync(join(tmpdir(), "tenuvault-mcp-modal-"))
mkdirSync(shotsDir, { recursive: true })

const args = [desktopDir, `--remote-debugging-port=${port}`, `--inspect=${inspectPort}`, `--user-data-dir=${profile}`]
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
    await sleep(400)
    const { data } = await send("Page.captureScreenshot", { format: "png" })
    const file = join(shotsDir, `${name}.png`)
    writeFileSync(file, Buffer.from(data, "base64"))
    shots.push(name)
    console.log(`shot ${file}`)
  }

  await waitFor(`typeof window.tenuvault?.mcp?.pendingActions === "function"`, 30000)
  await send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 950, deviceScaleFactor: 1, mobile: false })

  // Swap only the MCP handlers for mock data; the modal itself is the real built component.
  const installMock = (mode) => main.evaluate(`(() => {
    const req = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")
    const { ipcMain, BrowserWindow } = req("electron")
    const actions = ${JSON.stringify([mockAction(mode)])}
    for (const channel of ["mcp:pendingAction", "mcp:resolveAction"]) ipcMain.removeHandler(channel)
    ipcMain.handle("mcp:pendingAction", () => actions)
    ipcMain.handle("mcp:resolveAction", () => undefined)
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send("mcp:pendingAction", actions)
  })()`)

  for (const mode of ["copy", "replace"]) {
    for (const theme of ["light", "dark"]) {
      await installMock(mode)
      await setTheme(theme)
      await evaluate(`location.reload()`)
      await sleep(1500)
      await disableAnimations()
      await installMock(mode)
      if (!(await waitFor(`!!document.querySelector('[data-testid="mcp-action-modal"]')`, 20000))) {
        throw new Error(`Modal did not appear for ${mode}/${theme}`)
      }
      await evaluate(`document.activeElement?.blur?.()`)
      await screenshot(`mcp-confirm-${mode}-${theme}`)
    }
  }
  console.log(`${shots.length} screenshots captured from the built Electron app`)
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
