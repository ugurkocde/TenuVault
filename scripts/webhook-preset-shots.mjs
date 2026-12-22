/**
 * Captures the webhook channel dialog and the webhook delivery view from the built app with
 * fictional data and swapped IPC handlers (run `npm run build` first).
 *
 *   node scripts/webhook-preset-shots.mjs [outDir] [prefix]
 *
 * prefix names the files (for example "before" or "after"). Works on builds with and without
 * webhook presets: steps the build does not have are skipped.
 */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const require = createRequire(import.meta.url)
const electronPath = require("electron")
const desktopDir = resolve(import.meta.dirname, "..")
const shotsDir = resolve(process.argv[2] ?? join(desktopDir, "out", "webhook-preset-shots"))
const prefix = process.argv[3] ?? "after"

const NOW = Date.now()
const DAY = 86400000
const CLIENT_ID = "5c3b8e21-7a4f-4d19-9c6e-2f81d0a4b7e3"
const TENANTS = [
  { id: 1, name: "Contoso Ltd", guid: "8c6f2b1e-4d3a-4f7b-9e21-6a5d0c3b7f14", domain: "contoso.onmicrosoft.com" },
]
const EVENT_ID = "3f1c9a7e5b2d4c6a8e0f1b3d5c7a9e2f4b6d8c0a1e3f5b7d9c2a4e6f8b0d1c3e"
const ENVELOPE = {
  schema: "tenuvault.notification/v1", eventId: EVENT_ID, type: "backup.failed", severity: "critical",
  tenant: { id: TENANTS[0].guid, name: "Contoso Ltd" }, occurredAt: new Date(NOW - 3600000).toISOString(),
  title: "Backup failed: Contoso Ltd", summary: "Open TenuVault to see what could not be saved.",
  details: [{ label: "Backup", value: "backup-2026-11-30-020000" }, { label: "Result", value: "Failed" }, { label: "Item failures", value: "3" }, { label: "Trigger", value: "scheduled" }],
  items: [], moreCount: 0, source: "desktop",
}
const FLAT = JSON.stringify(Object.fromEntries(Object.entries({
  schema: "tenuvault.notification.flat/v1", eventId: EVENT_ID, eventType: "backup.failed", severity: "critical", tenantId: TENANTS[0].guid, tenantName: "Contoso Ltd",
  occurredAt: ENVELOPE.occurredAt, title: ENVELOPE.title, summary: ENVELOPE.summary, source: "desktop", test: false, itemCount: 0, moreCount: 0, items: "",
  detail_backup: "backup-2026-11-30-020000", detail_result: "Failed", detail_item_failures: "3", detail_trigger: "scheduled",
}).sort(([a], [b]) => (a < b ? -1 : 1))))
const SPLUNK = { id: "ch-splunk", kind: "webhook", title: "Splunk (SOC)", enabled: true, urlHost: "splunk.contoso.example", headerName: "Authorization", hasSecret: true, signRequests: false, preset: "splunk-raw", format: "flat-json", recipients: [], lastDelivery: { at: new Date(NOW - 3500000).toISOString(), ok: true, attempts: 1, status: 200, error: null, test: false } }
const GENERIC = { id: "ch-generic", kind: "webhook", title: "Ticketing hook", enabled: true, urlHost: "hooks.fabrikam.example", headerName: "X-Api-Key", hasSecret: true, signRequests: false, recipients: [], lastDelivery: null }
const STATUS = {
  licensed: true, runtimeNote: "Desktop alerts run only while TenuVault is running on this computer.", signedIn: true,
  channels: [SPLUNK, GENERIC],
  rules: [{ id: "r1", title: "Backup problems", enabled: true, eventTypes: ["backup.failed"], minSeverity: "info", channelIds: ["ch-splunk"], mode: "immediate", conditions: null, delivery: "digest", summary: "1 event type at info or above to 1 channel." }],
  auditWatch: { enabled: false, intervalMinutes: 15, categories: [], ignoreOwnChanges: true, includeActor: false, externalWatcher: false, lastPollAt: null, lastError: null, watermark: null, conditionalAccess: { enabled: false, watermark: null, lastPollAt: null, lastError: null } },
  watcherAlerts: null, watcherDeploy: null,
  deliveries: [{ id: "d1", eventId: EVENT_ID, eventType: "backup.failed", title: ENVELOPE.title, channelTitle: "Splunk (SOC)", state: "sent", attempts: 1, lastError: null, at: new Date(NOW - 3500000).toISOString() }],
}
const DELIVERY = {
  id: "d1", state: "sent", attempts: 1, lastError: null, sentAt: new Date(NOW - 3500000).toISOString(), channelTitle: "Splunk (SOC)", channelKind: "webhook", envelope: ENVELOPE,
  request: { method: "POST", url: "https://splunk.contoso.example/[hidden]", format: "flat-json", preset: "splunk-raw", contentType: "application/json", headers: [{ name: "content-type", value: "application/json" }, { name: "x-tenuvault-event-id", value: EVENT_ID }, { name: "x-splunk-request-channel", value: ENVELOPE.tenant.id }, { name: "Authorization", value: "Splunk [hidden]" }], body: FLAT },
}
const MOCK = {
  status: STATUS, delivery: DELIVERY,
  tenants: TENANTS.map(t => ({ id: t.id, name: t.name, domain: t.domain, status: "healthy", tags: [], configCount: 0, users: 0, devices: 0, policies: { compliance: 0, configuration: 0, apps: 0 }, credentials: { tenantId: t.guid, appId: CLIENT_ID, clientSecret: "tenuvault-desktop-delegated-auth" }, resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName: `tvlocal-${t.guid}`, automationAccountName: "" } })),
  accounts: TENANTS.map(t => ({ tenantId: t.guid, clientId: CLIENT_ID, username: `admin@${t.domain}`, name: "Megan Bowen" })),
  license: { hasKey: true, keyState: "active", keyHint: "****TEST", persisted: true, offline: false, message: null, plan: "pro", tenantLimit: 2, communityTenantId: null, tenants: TENANTS.map(t => ({ tenantId: t.guid, signedIn: true, activated: true, entitled: true, source: "key", plan: "pro", expiresAt: new Date(NOW + 30 * DAY).toISOString() })) },
  schedules: [],
  preferences: { startAtLogin: false, keepRunningInTray: true, retentionDays: 30, firstBackupNoteSeen: true, autoUpdate: true, nightlyUpdates: false },
  backupSettings: { localFolder: "TenuVault Backups", keyFingerprint: "7F3A-91C2-4D0E", recoveryExported: true },
}
const MAIN_OVERRIDES = `(() => {
  const req = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")
  const { ipcMain, BrowserWindow } = req("electron")
  const M = globalThis.__marketingMock = ${JSON.stringify(MOCK)}
  const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, (_event, ...args) => fn(...args)) }
  const json = value => ({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(value)) })
  const readBody = (request) => { try { return request.body ? JSON.parse(new TextDecoder().decode(request.body)) : {} } catch { return {} } }
  handle("api", request => {
    if (request.path === "/api/notifications") {
      const body = readBody(request)
      if (body.action === "get-delivery") return json(M.delivery)
      if (body.action === "get-card-layout") return json({ layout: { base: {} } })
      if (body.action === "list-audit-categories") return json({ categories: [], source: "known" })
      return json(M.status)
    }
    return json({ backups: [], data: [], entries: [], records: [], tenants: [], jobs: [], exists: true })
  })
  handle("auth:accounts", () => M.accounts)
  handle("license:status", () => M.license)
  handle("schedules:list", () => M.schedules)
  handle("schedules:refusals", () => [])
  handle("preferences:get", () => M.preferences)
  handle("backups:settings", () => M.backupSettings)
  handle("backups:scope", () => ({ scope: { excluded: [] }, saved: true }))
  handle("updates:status", () => ({ state: "not-available" }))
  const blocked = new Set(["license:changed", "schedules:changed", "schedules:refusalsChanged", "updates:changed", "auth:signInRequired"])
  for (const win of BrowserWindow.getAllWindows()) {
    const send = win.webContents.send.bind(win.webContents)
    win.webContents.send = (channel, ...args) => blocked.has(channel) ? undefined : send(channel, ...args)
  }
  return BrowserWindow.getAllWindows().length
})()`

const port = 9300 + Math.floor(Math.random() * 400)
const inspectPort = port + 400
const profile = mkdtempSync(join(tmpdir(), "tenuvault-webhook-shots-"))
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
    } catch {
      /* not up yet */
    }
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
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectSend(new Error(`${method} timed out`))
      }, 30000)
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
  await sleep(1000) // bootstrap registers the IPC handlers before it creates the window

  page = await connect(await target(`http://127.0.0.1:${port}/json/list`, (t) => t.type === "page"))
  page.ws.addEventListener("message", event => {
    const message = JSON.parse(event.data)
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") console.error(message.params.args.map(arg => arg.description ?? arg.value).join(" "))
  })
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
  const waitForText = (text, timeout) => waitFor(`document.body?.innerText.includes(${JSON.stringify(text)})`, timeout)
  const assertText = async (text, timeout) => {
    if (!(await waitForText(text, timeout))) throw new Error(`"${text}" did not appear on ${await evaluate("location.hash")}`)
  }
  const disableAnimations = () =>
    evaluate(`(() => {
      if (document.getElementById("marketing-no-animations")) return
      const style = document.createElement("style")
      style.id = "marketing-no-animations"
      style.textContent = "*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }"
      document.head.appendChild(style)
    })()`)
  const setTheme = (theme) =>
    evaluate(`localStorage.setItem("tenuvault-appearance", "${theme}"); document.documentElement.classList.toggle("dark", ${theme === "dark"})`)
  const shots = []
  const screenshot = async (name) => {
    await evaluate(`document.activeElement?.blur?.()`)
    await sleep(400)
    const { data } = await send("Page.captureScreenshot", { format: "png" })
    const file = join(shotsDir, `${name}.png`)
    writeFileSync(file, Buffer.from(data, "base64"))
    shots.push(name)
    console.log(`shot ${file}`)
  }

  await waitFor(`typeof window.tenuvault?.storage?.setItem === "function"`, 30000)
  await main.evaluate(MAIN_OVERRIDES)
  await evaluate(`window.tenuvault.storage.setItem("tenuvault_tenants", ${JSON.stringify(JSON.stringify(MOCK.tenants))})`)
  await evaluate(`window.tenuvault.storage.setItem("tenuvault_selected_tenant", "1")`)
  const size = (width, height = 900) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false })
  await size(1280, 1100)

  // Sets a React controlled select or input through the native setter, then fires the event React listens to.
  const setField = (selector, value, eventName = "change") => evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(${JSON.stringify(eventName)}, { bubbles: true }))
    return true
  })()`)
  const clickText = (text, scope = "document") => evaluate(`(() => {
    const el = [...${scope}.querySelectorAll("button, label, [role=radio]")].find((node) => node.innerText.trim().startsWith(${JSON.stringify(text)}))
    if (!el) return false
    el.click()
    return true
  })()`)
  const dialogOpen = () => waitFor(`Boolean(document.querySelector('[role="dialog"]'))`, 10000)
  const closeDialog = async () => { await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await sleep(500) }
  const hasPresets = () => evaluate(`Boolean(document.querySelector('[role="dialog"] [data-webhook-preset]'))`)
  // The dialog from its top, and from its bottom when it scrolls.
  const dialogShot = async (name) => {
    await evaluate(`document.querySelector('[role="dialog"]')?.scrollTo?.(0, 0)`)
    await screenshot(name)
    const scrolls = await evaluate(`(() => { const d = document.querySelector('[role="dialog"]'); return Boolean(d && d.scrollHeight > d.clientHeight + 4) })()`)
    if (scrolls) {
      await evaluate(`(() => { const d = document.querySelector('[role="dialog"]'); d.scrollTo(0, d.scrollHeight) })()`)
      await screenshot(`${name}-bottom`)
    }
  }

  for (const theme of ["light", "dark"]) {
    await setTheme(theme)
    await evaluate(`location.hash = "#/portal/alerts/channels"; location.reload()`)
    await sleep(1500)
    await assertText("Splunk (SOC)", 30000)
    await disableAnimations()
    await sleep(500)
    if (theme === "light") await screenshot(`${prefix}-channels`)

    // The Add channel dialog with Webhook picked.
    if (!(await clickText("Add channel"))) throw new Error("No Add channel button")
    await dialogOpen()
    await setField('[role="dialog"] select', "webhook")
    await sleep(400)
    await dialogShot(`${prefix}-add-webhook-${theme}`)
    if (theme === "light" && await hasPresets()) {
      for (const preset of ["splunk-raw", "datadog", "sumo", "elastic-agent"]) {
        await evaluate(`document.querySelector('[role="dialog"] [data-webhook-preset="${preset}"] input')?.click()`)
        await sleep(300)
        await dialogShot(`${prefix}-add-${preset}`)
      }
      await evaluate(`document.querySelector('[role="dialog"] [data-webhook-preset="generic"] input')?.click()`)
      await sleep(200)
      await setField('[role="dialog"] select[name="format"]', "cef")
      await sleep(300)
      await dialogShot(`${prefix}-add-generic-cef`)
    }
    if (theme === "light") {
      // The narrowest window: the dialog reflows to one column.
      await size(700, 900)
      await sleep(500)
      if (await hasPresets()) await evaluate(`document.querySelector('[role="dialog"] [data-webhook-preset="splunk-raw"] input')?.click()`)
      await sleep(300)
      await dialogShot(`${prefix}-add-narrow`)
      await size(1280, 1100)
      await sleep(300)
    }
    await closeDialog()

    if (theme === "light") {
      // Editing the Splunk channel: the stored token stays hidden.
      await evaluate(`(() => { const row = [...document.querySelectorAll("li")].find((li) => li.innerText.includes("Splunk (SOC)")); [...row.querySelectorAll("button")].find((b) => b.innerText.includes("Edit")).click() })()`)
      await dialogOpen()
      await sleep(400)
      await dialogShot(`${prefix}-edit-splunk`)
      await closeDialog()

      // The delivery view of a webhook delivery.
      await evaluate(`location.hash = "#/portal/alerts/deliveries"`)
      await assertText("Backup failed: Contoso Ltd", 20000)
      await sleep(500)
      if (!(await clickText("View"))) throw new Error("No View button on the delivery")
      await dialogOpen()
      await sleep(600)
      await dialogShot(`${prefix}-delivery-view`)
      await closeDialog()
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
