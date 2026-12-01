/**
 * Capture the restore approval dialog while Microsoft applies a new consent, from the built app with
 * fictional Contoso data and swapped IPC handlers. No Microsoft sign-in or tenant request is made.
 *
 * node scripts/permission-wait-shots.mjs <output folder> [before|after]
 * SHOT_APP_PATH points at another build, for example the previous commit's, for the before shots.
 */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const require = createRequire(import.meta.url)
const electronPath = require("electron")
const desktopDir = resolve(import.meta.dirname, "..")
const shotsDir = resolve(process.argv[2] ?? join(desktopDir, "pr-assets/permission-wait"))
const label = process.argv[3] === "before" ? "before" : "after"

const NOW = Date.parse("2026-11-15T10:00:00Z")
const DAY = 86400000
const APP_ID = "61eff188-672b-4be4-acac-2d254a6f9e05"
const TENANT = { id: 1, name: "Contoso Ltd", guid: "8c6f2b1e-4d3a-4f7b-9e21-6a5d0c3b7f14", domain: "contoso.onmicrosoft.com" }
const MOCK = {
  tenants: [{ id: TENANT.id, name: TENANT.name, domain: TENANT.domain, status: "healthy", tags: [], configCount: 0, users: 0, devices: 0, policies: { compliance: 0, configuration: 0, apps: 0 }, credentials: { tenantId: TENANT.guid, appId: APP_ID, clientSecret: "tenuvault-desktop-delegated-auth" }, resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName: `tvlocal-${TENANT.guid}`, automationAccountName: "" } }],
  accounts: [{ tenantId: TENANT.guid, clientId: APP_ID, username: `admin@${TENANT.domain}`, name: "Contoso Admin" }],
  license: { tenantTrialsEnabled: true, hasKey: true, keyState: "active", keyHint: "****TEST", persisted: true, offline: false, message: null, plan: "pro", tenantLimit: 2, communityTenantId: null, tenants: [{ tenantId: TENANT.guid, signedIn: true, activated: true, entitled: true, source: "key", plan: "pro", expiresAt: new Date(NOW + DAY).toISOString() }] },
  schedules: [{ tenantId: TENANT.guid, enabled: true, frequency: "daily", time: "02:00", since: new Date(NOW - DAY).toISOString(), attempts: 0, nextRunAt: "2026-11-16T01:00:00Z" }],
  preferences: { startAtLogin: false, keepRunningInTray: true, retentionDays: 30, autoUpdate: true, nightlyUpdates: false },
  backupSettings: { localFolder: "TenuVault Backups", keyFingerprint: "7F3A-91C2-4D0E", recoveryExported: true },
}
const backup = { id: "contoso-backup", timestamp: "2026-11-15T10:00:00Z", status: "Completed", type: "manual", totalPolicies: 1, size: 635, duration: 3, changes: null, comparedWith: null }
const policy = { path: "DeviceConfigurations/windows-security.json", displayName: "Windows security baseline" }
const NOT_ACTIVE = { code: "not_active", message: "Microsoft confirmed the approval, but the new permissions are not active yet. Nothing failed: Microsoft can take a few minutes to apply a new approval. Select Check again in a minute." }
const PENDING = { code: "approval_pending", message: "Restore permissions could not be verified for your account. Confirm approval and check again." }

const MAIN_OVERRIDES = `(() => {
  const { ipcMain, BrowserWindow } = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")("electron")
  const M = ${JSON.stringify(MOCK)}
  globalThis.__checkMode = "pending"
  const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, (_event, ...args) => fn(...args)) }
  const json = value => ({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(value)) })
  handle("api", ({ path }) => {
    const answers = {
      "/api/list-backups": { backups: ${JSON.stringify([backup])} },
      "/api/list-backup-contents": { content: { groups: [{ folder: "DeviceConfigurations", label: "configuration profile", area: "Devices", policies: ${JSON.stringify([policy])} }] } },
      "/api/restore-preview": { items: [{ path: ${JSON.stringify(policy.path)}, name: ${JSON.stringify(policy.displayName)} }] },
    }
    return json(answers[path.split("?")[0]] ?? { backups: [], data: [], entries: [], records: [], tenants: [], jobs: [], exists: true })
  })
  handle("health:check", () => ({ tenantId: M.accounts[0].tenantId, clientId: "${APP_ID}", granted: ["DeviceManagementConfiguration.Read.All"], services: [{ id: "intune", enabled: true, access: "backup", areas: [] }] }))
  handle("auth:connection", () => ({ tenantId: M.accounts[0].tenantId, clientId: "${APP_ID}", graphScopes: [] }))
  handle("auth:savedDirectoryRestores", () => ({ owner: "Contoso Admin", pages: [] }))
  handle("auth:tenuvaultAppAvailable", () => true)
  handle("auth:restorePackConsent", (_tenant, _service, action) => action === "open" ? { status: "received" }
    : globalThis.__checkMode === "pending" ? new Promise(() => {})
    : { status: "waiting", issue: globalThis.__checkMode === "notActive" ? ${JSON.stringify(NOT_ACTIVE)} : ${JSON.stringify(PENDING)} })
  handle("auth:cancelSignIn", () => false)
  handle("services:status", () => ({ tenantId: M.accounts[0].tenantId, modules: [{ id: "intune", enabled: true }], needsAccess: [] }))
  handle("diagnostics:status", () => ({ state: "declined", policy: false, reminder: { setup: false, signin: false } }))
  handle("backups:inventoryProblem", () => null)
  handle("backups:failedAttempts", () => [])
  handle("backups:liveRuns", () => [])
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
const profile = mkdtempSync(join(tmpdir(), "tenuvault-permission-wait-"))
mkdirSync(shotsDir, { recursive: true })
const args = [process.env.SHOT_APP_PATH ?? desktopDir, `--remote-debugging-port=${port}`, `--inspect=127.0.0.1:${inspectPort}`, `--user-data-dir=${profile}`, "--proxy-server=http://127.0.0.1:1"]
if (process.platform === "linux") args.push("--no-sandbox", "--ozone-platform=x11", "--password-store=basic")
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const app = spawn(electronPath, args, { stdio: ["ignore", "pipe", "pipe"], env })
let appLog = ""
app.stdout.on("data", d => (appLog += d))
app.stderr.on("data", d => (appLog += d))
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function target(url, pick) {
  for (let i = 0; i < 60; i++) {
    try {
      const found = (await (await fetch(url, { signal: AbortSignal.timeout(1000) })).json()).find(pick)
      if (found) return found.webSocketDebuggerUrl
    } catch { /* not up yet */ }
    await sleep(500)
  }
  throw new Error(`No debug target at ${url}. App log:\n${appLog.slice(-4000)}`)
}

async function connect(wsUrl, awaitPromise = true) {
  const ws = new WebSocket(wsUrl)
  await new Promise((r, j) => { ws.addEventListener("open", r, { once: true }); ws.addEventListener("error", j, { once: true }) })
  let nextId = 1
  const pending = new Map()
  ws.addEventListener("message", event => {
    const message = JSON.parse(event.data)
    if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id) }
  })
  const send = (method, params = {}) => new Promise((resolveSend, rejectSend) => {
    const id = nextId++
    const timer = setTimeout(() => { pending.delete(id); rejectSend(new Error(`${method} timed out`)) }, 10000)
    pending.set(id, message => { clearTimeout(timer); if (message.error) rejectSend(new Error(`${method}: ${message.error.message}`)); else resolveSend(message.result) })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  return { ws, send, evaluate }
}

const scenes = label === "before"
  ? [["received", "Microsoft returned the consent confirmation."], ["checking", "Check again is running."], ["check-failed", "An immediate Check again could not verify the new approval."]]
  : [["received", "Microsoft returned the consent confirmation."], ["waiting", "Check again waits for Microsoft to apply the approval."], ["not-active", "The wait ended before Microsoft applied the approval."]]
// The window cannot be narrower than 1024 (minWidth in src/main/index.ts), so narrow is that minimum.
const sizes = [["desktop", 1440, 900], ["narrow", 1024, 768]]

let exitCode = 0
let main = null
let page = null
try {
  main = await connect(await target(`http://127.0.0.1:${inspectPort}/json/list`, t => t.type === "node"), false)
  page = await connect(await target(`http://127.0.0.1:${port}/json/list`, t => t.type === "page"))
  for (let i = 0; i < 60 && !await main.evaluate(MAIN_OVERRIDES).catch(() => 0); i++) await sleep(500)
  const { send, evaluate } = page
  await send("Page.enable")
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
  const waitFor = async (expression, attempts = 100) => {
    for (let i = 0; i < attempts; i++) { if (await evaluate(expression).catch(() => false)) return; await sleep(100) }
    throw new Error(`Screen did not become ready: ${expression}. Visible text: ${await evaluate("document.body?.innerText")}`)
  }
  const click = async (text, exact = true, scope = "document") => {
    await waitFor(`(() => {
      const button = [...(${scope}?.querySelectorAll('button') ?? [])].find(b => !b.disabled && (${exact} ? b.textContent.trim() === ${JSON.stringify(text)} : b.textContent.trim().includes(${JSON.stringify(text)})))
      if (!button) return false
      button.click()
      return true
    })()`)
    await sleep(150)
  }
  const inDialog = `document.querySelector('[role="dialog"]')`
  const dialogShows = text => waitFor(`document.querySelector('[role="dialog"]')?.innerText.includes(${JSON.stringify(text)})`)
  await waitFor(`typeof window.tenuvault?.storage?.setItem === "function"`)
  await evaluate(`Promise.all([window.tenuvault.storage.setItem("tenuvault_tenants", ${JSON.stringify(JSON.stringify(MOCK.tenants))}), window.tenuvault.storage.setItem("tenuvault_selected_tenant", "1")])`)
  const inventory = []
  for (const [size, width, height] of sizes) {
    for (const [scene, description] of scenes) {
      for (const theme of ["light", "dark"]) {
        await main.evaluate(`globalThis.__checkMode = ${JSON.stringify(scene === "not-active" ? "notActive" : scene === "check-failed" ? "failed" : "pending")}`)
        await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false })
        await evaluate(`localStorage.setItem("tenuvault-appearance", "${theme}"); location.hash = "#/portal/backup?tab=restore"; location.reload()`)
        await sleep(300)
        await waitFor(`typeof window.tenuvault?.storage?.setItem === "function"`)
        await click("1 items", false)
        await waitFor(`(() => { const button = document.querySelector('button[aria-label="Details: Needs restore access for Intune."]'); if (!button) return false; if (button.getAttribute("aria-expanded") !== "true") button.click(); return true })()`)
        await click("Allow restore for Intune")
        await dialogShows("Open admin consent")
        await click("Open admin consent", true, inDialog)
        await dialogShows("Microsoft returned a consent confirmation")
        if (scene !== "received") {
          await click("Check again", true, inDialog)
          await dialogShows(scene === "waiting" ? "Waiting for Microsoft to apply the approval" : scene === "checking" ? "Checking" : scene === "not-active" ? "Permissions added, not active yet" : "could not be verified")
        }
        await evaluate(`document.documentElement.classList.toggle("dark", ${theme === "dark"}); document.activeElement?.blur?.()`)
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 })
        await sleep(300)
        if (await evaluate(`document.documentElement.scrollWidth > ${width}`)) throw new Error(`Horizontal overflow: ${scene} at ${width}`)
        const name = `${label}-${scene}-${size}-${theme}.png`
        const { data } = await send("Page.captureScreenshot", { format: "png" })
        writeFileSync(join(shotsDir, name), Buffer.from(data, "base64"))
        inventory.push(`* ${name}: ${description} ${width} by ${height}.`)
        console.log(`Captured ${name}`)
      }
    }
  }
  writeFileSync(join(shotsDir, `README-${label}.md`), `# Restore approval wait (${label})\n\nBuilt desktop app with fictional Contoso data and local IPC fixtures. Generated by \`node scripts/permission-wait-shots.mjs\`. No Microsoft sign-in or tenant request.\n\n${inventory.join("\n")}\n`)
} catch (error) {
  exitCode = 1
  console.error(error.stack, appLog.slice(-4000))
  if (page) {
    const { data } = await page.send("Page.captureScreenshot", { format: "png" }).catch(() => ({}))
    if (data) writeFileSync(join(shotsDir, `failure-${label}.png`), Buffer.from(data, "base64"))
  }
} finally {
  page?.ws.close()
  main?.ws.close()
  const closed = new Promise(resolveExit => app.once("exit", resolveExit))
  app.kill()
  await Promise.race([closed, sleep(1500)])
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  process.exit(exitCode)
}
