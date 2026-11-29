/**
 * Screens of the Pro replacement-tenant restore from the built app, with fictional tenants and
 * swapped IPC handlers (run `npm run build` first). No Microsoft or licensing service is called.
 *
 *   node scripts/replacement-restore-shots.mjs [outDir] [before]
 *
 * With "before", only the screens that exist without the feature are captured (for a build of
 * the previous commit).
 */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const require = createRequire(import.meta.url)
const electronPath = require("electron")
const desktopDir = resolve(import.meta.dirname, "..")
const shotsDir = resolve(process.argv[2] ?? join(desktopDir, "out", "replacement-shots"))
const before = process.argv[3] === "before"

const NOW = Date.now()
const DAY = 86400000
const CLIENT_ID = "5c3b8e21-7a4f-4d19-9c6e-2f81d0a4b7e3"
const TENANTS = [
  { id: 1, name: "Contoso Ltd", guid: "8c6f2b1e-4d3a-4f7b-9e21-6a5d0c3b7f14", domain: "contoso.onmicrosoft.com" },
  { id: 2, name: "Contoso Rebuild", guid: "2f9d4a7c-1b6e-4c3d-8a5f-9e0b7c2d4a61", domain: "contosorebuild.onmicrosoft.com" },
]
const SOURCE = TENANTS[0].guid
const TARGET = TENANTS[1].guid
const pad = n => String(n).padStart(2, "0")
const backupId = (() => { const d = new Date(NOW - 2 * 3600000); return `backup-${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00` })()
const POLICIES = [
  ["DeviceConfigurations", "configuration profile", "Devices", ["Windows - Defender Antivirus", "Windows - BitLocker", "iOS - Restrictions"]],
  ["CompliancePolicies", "compliance policy", "Devices", ["Windows 11 baseline compliance", "iOS minimum OS"]],
  ["SettingsCatalog", "Settings Catalog policy", "Devices", ["Edge security baseline", "OneDrive Known Folder Move"]],
]
const CONTENTS = { content: { groups: POLICIES.map(([folder, label, area, names]) => ({ folder, label, area, policies: names.map((name, i) => ({ path: `${backupId}/${folder}/${i}.json`, displayName: name })) })) } }
const PREVIEW = { items: POLICIES.flatMap(([folder, , , names]) => names.map((name, i) => ({ path: `${backupId}/${folder}/${i}.json`, name }))) }
const BACKUPS = [{ id: backupId, timestamp: new Date(NOW - 2 * 3600000).toISOString(), type: "scheduled", status: "Completed", totalPolicies: 7, scope: null, size: 184000, duration: 42, changes: null, comparedWith: null, counts: { DeviceConfigurations: 3, CompliancePolicies: 2, SettingsCatalog: 2 } }]
const tenantStatus = t => ({ tenantId: t.guid, signedIn: true, activated: true, entitled: true, source: "key", plan: "pro", tenants: 2, expiresAt: new Date(NOW + 13 * DAY).toISOString(), validUntil: null, shared: true, shareNeedsSignIn: false, displayKey: null, message: null, licenseGroup: "a1b2c3d4e5f60718" })
const MOCK = {
  tenants: TENANTS.map(t => ({ id: t.id, name: t.name, domain: t.domain, status: "healthy", tags: [], configCount: 0, users: 0, devices: 0, policies: { compliance: 0, configuration: 0, apps: 0 }, credentials: { tenantId: t.guid, appId: CLIENT_ID, clientSecret: "tenuvault-desktop-delegated-auth" }, resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName: `tvlocal-${t.guid}`, automationAccountName: "" } })),
  accounts: TENANTS.map(t => ({ tenantId: t.guid, clientId: CLIENT_ID, username: `admin@${t.domain}`, name: t.name })),
  license: { hasKey: true, keyState: "active", keyMessage: null, keyHint: "****TEST", persisted: true, offline: false, message: null, plan: "pro", tenantLimit: 2, communityTenantId: null, tenants: TENANTS.map(tenantStatus) },
  schedules: TENANTS.map(t => ({ tenantId: t.guid, enabled: true, frequency: "daily", time: "02:00", since: new Date(NOW - DAY).toISOString(), attempts: 0, nextRunAt: null })),
  preferences: { startAtLogin: false, keepRunningInTray: true, retentionDays: 30, autoUpdate: true, nightlyUpdates: false },
  backupSettings: { localFolder: "TenuVault Backups", keyFingerprint: "7F3A-91C2-4D0E", recoveryExported: true },
  contents: CONTENTS, preview: PREVIEW, backups: BACKUPS, pair: { source: SOURCE, target: TARGET, at: Math.floor((NOW - 3 * DAY) / 1000) },
}
const MAIN_OVERRIDES = `(() => {
  const req = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")
  const { ipcMain, BrowserWindow } = req("electron")
  const M = globalThis.__marketingMock = ${JSON.stringify(MOCK)}
  const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, (_event, ...args) => fn(...args)) }
  const json = value => ({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(value)) })
  const bodyOf = request => { try { return JSON.parse(new TextDecoder().decode(request.body)) } catch { try { return JSON.parse(request.body) } catch { return {} } } }
  handle("api", request => {
    const body = bodyOf(request)
    if (request.path === "/api/list-backups") return json({ backups: M.backups })
    if (request.path === "/api/list-backup-contents") return json(M.contents)
    if (request.path === "/api/restore-preview") return json(M.preview)
    if (request.path === "/api/restore-backup" && body.approvalAction === "detect") return json({ enabled: false })
    if (request.path === "/api/restore-backup" && body.approvalAction) return json({ records: [] })
    if (request.path === "/api/restore-backup") return json({ success: true, message: "Copied 7 items to 1 tenant", details: { restoredCount: 7, results: (body.selectedPolicies ?? []).map(p => ({ path: p.path, success: true, action: "created", targetTenantId: body.targetTenants?.[0]?.tenantId })) } })
    return json({ backups: [], data: [], entries: [], records: [], tenants: [], jobs: [], exists: true })
  })
  handle("auth:accounts", () => M.accounts)
  handle("license:status", () => M.license)
  handle("license:claimReplacement", () => { M.license = { ...M.license, tenants: M.license.tenants.map(t => ({ ...t, replacement: M.pair })) }; return M.license })
  handle("health:check", tenantId => ({ tenantId, clientId: "${CLIENT_ID}", granted: null, services: [] }))
  handle("auth:connection", () => ({ clientId: "${CLIENT_ID}", graphScopes: [] }))
  handle("auth:packConsentPlan", () => ({ packs: [] }))
  handle("auth:savedDirectoryRestores", () => ({ owner: "owner", pages: [] }))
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
const profile = mkdtempSync(join(tmpdir(), "tenuvault-marketing-"))
mkdirSync(shotsDir, { recursive: true })

const args = [desktopDir, `--remote-debugging-port=${port}`, `--inspect=${inspectPort}`, `--user-data-dir=${profile}`, "--password-store=basic"]
if (process.platform === "linux") args.push("--no-sandbox")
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
  // 1. Main process: wait for the window, then swap in the demo IPC handlers.
  main = await connect(await target(`http://127.0.0.1:${inspectPort}/json/list`, (t) => t.type === "node"))
  const windowsReady = `(() => { try { const r = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs"); return r("electron").BrowserWindow.getAllWindows().length } catch { return 0 } })()`
  for (let i = 0; i < 60 && !(await main.evaluate(windowsReady)); i++) await sleep(500)
  await sleep(1000) // bootstrap registers the IPC handlers before it creates the window
  const windows = await main.evaluate(MAIN_OVERRIDES)
  if (!windows) throw new Error("App window not found in the main process")

  // 2. Renderer: seed the tenant profiles in the app's own store, then reload with the demo data.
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
  const screenshot = async (name, expectedVerificationFailure = false) => {
    await evaluate(`document.activeElement?.blur?.()`)
    await sleep(400)
    const toast = await evaluate(`[...document.querySelectorAll('[role="status"], [role="alert"]')].map(e => e.innerText).join(" | ")`)
    if (!expectedVerificationFailure && /fail|error|unavailable/i.test(toast)) throw new Error(`Error visible before ${name}: ${toast}`)
    const { data } = await send("Page.captureScreenshot", { format: "png" })
    const file = join(shotsDir, `${name}.png`)
    writeFileSync(file, Buffer.from(data, "base64"))
    shots.push(name)
    console.log(`shot ${file}`)
  }

  await waitFor(`typeof window.tenuvault?.storage?.setItem === "function"`, 30000)
  await evaluate(`Promise.all([
    window.tenuvault.storage.setItem("tenuvault_tenants", ${JSON.stringify(JSON.stringify(MOCK.tenants))}),
    window.tenuvault.storage.setItem("tenuvault_selected_tenant", "1"),
  ])`)
  await setTheme("light")
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false })
  const click = (text, scope = "document") => evaluate(`(() => { const b = [...${scope}.querySelectorAll("button")].find(e => e.textContent.trim().startsWith(${JSON.stringify(text)}) && !e.disabled); if (!b) return false; b.click(); return true })()`)
  const clickOrFail = async (text, scope) => { if (!(await click(text, scope))) throw new Error(`No enabled button "${text}" on ${await evaluate("location.hash")}`) }
  const toWhere = async () => {
    console.log("step: restore tab")
    await evaluate(`setTimeout(() => { location.hash = "#/portal/backup?tab=restore"; location.reload() }, 0)`)
    await sleep(1500)
    await disableAnimations()
    await assertText("Choose a backup", 30000).catch(() => assertText("Backup", 30000))
    await waitFor(`[...document.querySelectorAll('[role="option"]')].length > 0`)
    await evaluate(`document.querySelector('[role="option"]').click()`)
    await assertText("Select all")
    await clickOrFail("Select all")
    await sleep(300)
    await clickOrFail("Next")
    await assertText("Where")
    await evaluate(`[...document.querySelectorAll("h3")].find(h => h.textContent === "Where")?.scrollIntoView({ block: "start" })`)
    await sleep(300)
  }
  const setPair = (on) => main.evaluate(`(() => { const M = globalThis.__marketingMock; M.license = { ...M.license, tenants: M.license.tenants.map(t => { const { replacement, ...rest } = t; return ${on} ? { ...rest, replacement: M.pair } : rest }) } })()`)

  // 1. Options step on Pro without a replacement tenant yet.
  await setPair(false)
  await toWhere()
  await screenshot(before ? "before-pro-where" : "after-pro-where-not-set")

  if (!before) {
    // 2. The one-time confirmation before the first copy.
    await evaluate(`document.querySelector('[data-testid="replacement-target"] input[type="checkbox"]').click()`)
    await sleep(200)
    await clickOrFail("Review")
    await assertText("Restore 7 items")
    await clickOrFail("Restore 7 items")
    await assertText("Set the replacement tenant")
    await screenshot("after-confirm-dialog")
    // 3. Confirm: the pair is set and the copy runs.
    await clickOrFail("Set replacement tenant and copy", `document.querySelector('[role="dialog"]')`)
    await assertText("Restore more items", 30000)
    await screenshot("after-copy-result")
    // 4. Options step once the pair is set.
    await setPair(true)
    await toWhere()
    await screenshot("after-pro-where-set")
    // 5. Opened on the replacement tenant itself: no other tenant is offered.
    await evaluate(`window.tenuvault.storage.setItem("tenuvault_selected_tenant", "2")`)
    await toWhere()
    await screenshot("after-pro-where-other-source")
    await evaluate(`window.tenuvault.storage.setItem("tenuvault_selected_tenant", "1")`)
  }

  // 6. License page tenants card.
  await setPair(!before)
  await evaluate(`setTimeout(() => { location.hash = "#/license"; location.reload() }, 0)`)
  await sleep(1500)
  await disableAnimations()
  await assertText("Tenants", 30000)
  await evaluate(`[...document.querySelectorAll("h3, div")].find(e => e.textContent?.trim() === "Tenants")?.scrollIntoView({ block: "start" })`)
  await sleep(300)
  await screenshot(before ? "before-license-tenants" : "after-license-tenants")
  console.log(`captured ${shots.length} screens`)
} catch (error) {
  exitCode = 1
  console.error(`FAILED: ${error.message}`)
  if (page) {
    const { data } = await page.send("Page.captureScreenshot", { format: "png" }).catch(() => ({}))
    if (data) writeFileSync(join(shotsDir, "failure.png"), Buffer.from(data, "base64"))
  }
} finally {
  try { main?.ws.close(); page?.ws.close() } catch { /* closing */ }
  app.kill()
  await sleep(500)
  rmSync(profile, { recursive: true, force: true })
  process.exit(exitCode)
}
