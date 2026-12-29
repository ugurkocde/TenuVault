// On macOS, with Node 26: npm ci && node scripts/install-electron.mjs && npm run build
// node scripts/mac-setup-shots.mjs out/docs-mac
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import electron from "electron"
import { createDevToolsConnector } from "./devtools-client.mjs"

// Only the main process supplies test data. No renderer markup or styles are changed.
function fixtures(profile) {
  const { ipcMain, app, BrowserWindow } = process.getBuiltinModule("module").createRequire(process.cwd() + "/shots.cjs")("electron")
  const { realpathSync } = process.getBuiltinModule("fs")
  if (realpathSync(app.getPath("userData")) !== realpathSync(profile)) throw Error("Expected a disposable profile")
  if (process.platform !== "darwin") throw Error("Run the macOS capture on a Mac")
  const handle = (channel, fn) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_event, ...args) => fn(...args))
  }
  const tenantId = "8c6f2b1e-4d3a-4f7b-9e21-6a5d0c3b7f14", clientId = "5c3b8e21-7a4f-4d19-9c6e-2f81d0a4b7e3"
  const account = { tenantId, clientId, username: "admin@contoso.onmicrosoft.com", name: "Contoso Admin" }
  const tenant = { id: 1, name: "Contoso Ltd", domain: "contoso.onmicrosoft.com", status: "healthy",
    tags: [], policies: {}, credentials: { tenantId, appId: clientId }, resources: { storageAccountName: "tvlocal-" + tenantId } }
  let scene = "welcome"
  globalThis.setScene = value => { scene = value }
  ipcMain.removeAllListeners("storage:getSync")
  ipcMain.on("storage:getSync", (event, key) => {
    if (key === "tenuvault.onboarding.draft" && scene === "storage") {
      event.returnValue = JSON.stringify({ method: "ownApp", step: 4, savedAt: Date.now(), signedInAt: Date.now(),
        tenant: tenantId, clientId, displayName: tenant.name, account, services: { intune: { access: "backup" } } })
    } else if (key === "tenuvault_tenants") event.returnValue = JSON.stringify(scene === "settings" ? [tenant] : [])
    else event.returnValue = key === "tenuvault_selected_tenant" && scene === "settings" ? "1" : null
  })
  for (const channel of ["storage:set", "storage:remove", "diagnostics:record", "backups:verifyAzureStorage"]) handle(channel, () => undefined)
  for (const channel of ["license:setKey", "auth:signIn", "auth:wizardStage", "setup:createRegistration", "preferences:set",
    "updates:check", "updates:install", "app:openExternal"]) handle(channel, () => { throw Error("Unexpected action " + channel) })
  handle("auth:accounts", () => scene === "welcome" ? [] : [account])
  handle("auth:tenuvaultAppAvailable", () => true)
  handle("license:status", () => ({ hasKey: false, keyState: "none", plan: null, tenantTrialsEnabled: true,
    tenants: scene === "welcome" ? [] : [{ tenantId, signedIn: true, activated: true, entitled: true, source: "tenant", plan: "pro" }] }))
  handle("setup:checkPermissions", () => ({ missing: [], coverage: [{ service: "intune", folders: ["DeviceConfigurations"], readable: ["DeviceConfigurations"] }] }))
  handle("preferences:get", () => ({ language: "en", autoUpdate: true, nightlyUpdates: false, autoUpdateManaged: false, retentionDays: 30 }))
  handle("updates:status", () => ({ state: "not-available" }))
  handle("updates:whatsNew", () => ({ entries: [], hasUnseen: false }))
  handle("backups:settings", () => ({ localFolder: "/Users/Contoso/Documents/TenuVault Backups", recoveryExported: true }))
  handle("diagnostics:status", () => ({ state: "unasked", policy: false, reminder: { setup: false, signin: false } }))
  handle("services:status", () => ({ tenantId, modules: [{ id: "intune", enabled: true }], needsAccess: [] }))
  for (const channel of ["setup:clipboardIds", "license:clipboardKey", "backups:inventoryProblem"]) handle(channel, () => null)
  for (const channel of ["backups:liveRuns", "backups:failedAttempts", "schedules:list", "schedules:refusals"]) handle(channel, () => [])
  handle("api", ({ path }) => {
    const data = {
      "/api/fetch-tenant-details": { organization: { id: tenantId, displayName: tenant.name } },
      "/api/list-azure-resources": { storageAccounts: [{ name: "stcontosobackups", subscriptionId: clientId, resourceGroup: "rg-backups", location: "westeurope" }] },
    }[path.split("?")[0]] ?? { backups: [], data: [], entries: [], records: [], tenants: [], jobs: [] }
    return { status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(data)) }
  })
  for (const { webContents } of BrowserWindow.getAllWindows()) {
    const send = webContents.send.bind(webContents)
    webContents.send = (name, ...args) => ["license:changed", "updates:changed"].includes(name) ? undefined : send(name, ...args)
  }
  return app.getVersion() + " on " + process.platform + ", Electron " + process.versions.electron
}

const dir = resolve(process.argv[2] ?? "out/docs-mac")
mkdirSync(dir, { recursive: true })
const root = resolve(import.meta.dirname, "..")
const profile = mkdtempSync(join(tmpdir(), "tv-docs-"))
const app = spawn(electron, [root, "--user-data-dir=" + profile, "--use-mock-keychain", "--proxy-server=http://127.0.0.1:1",
  "--remote-debugging-port=0", "--inspect=127.0.0.1:0"], { cwd: root, env: { HOME: profile, PATH: process.env.PATH, TMPDIR: profile }, stdio: ["ignore", "ignore", "pipe"] })
let log = "", main, page
app.stderr.on("data", data => { log += data })
const connect = createDevToolsConnector(() => "")
try {
  const session = async (label, type) => {
    for (let i = 0; i < 200; i++) {
      const port = log.match(new RegExp(label + " listening on ws://127[.]0[.]0[.]1:([0-9]+)/"))?.[1]
      if (port) return connect("http://127.0.0.1:" + port + "/json/list", t => t.type === type)
      if (app.exitCode !== null) break
      await sleep(100)
    }
    throw Error(label + " did not start")
  }
  main = await session("Debugger", "node")
  page = await session("DevTools", "page")
  const { evaluate, send } = page
  const wait = async condition => {
    for (let i = 0; i < 120; i++) {
      if (await evaluate(condition).catch(() => false)) return
      await sleep(100)
    }
    throw Error("Missing " + condition + "\n" + await evaluate("document.body.innerText"))
  }
  const visible = text => wait("document.body?.innerText.includes(" + JSON.stringify(text) + ")")
  const click = async label => {
    const query = "[...document.querySelectorAll('button,summary')].find(b => b.checkVisibility() && !b.disabled && (b.ariaLabel ?? b.textContent.trim()).startsWith(" + JSON.stringify(label) + "))"
    await wait("Boolean(" + query + ")")
    await evaluate(query + ".click()")
  }
  await wait("typeof window.tenuvault?.storage?.getItemSync === 'function'")
  console.log(await main.evaluate("(" + fixtures + ")(" + JSON.stringify(profile) + ")"))
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1180, deviceScaleFactor: 2, mobile: false })
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: "light" }] })
  const capture = async (name, target = "document.querySelector('[id^=setup-step-]').closest('.bg-card').parentElement") => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 })
    await evaluate("document.fonts.ready.then(() => true)")
    await sleep(400)
    const clip = await evaluate("(" + (el => {
      const rect = el.getBoundingClientRect()
      const x = Math.floor(rect.x) - 24, y = Math.floor(rect.y) - 24
      const width = Math.ceil(rect.right) + 24 - x, height = Math.ceil(rect.bottom) + 24 - y
      if (x < 0 || y < 0 || x + width > innerWidth || y + height > innerHeight || document.documentElement.classList.contains("dark")
        || document.documentElement.dataset.chrome !== "mac" || [...document.querySelectorAll('[role=dialog],[role=alert]')].some(e => e.checkVisibility() && e.innerText))
        throw Error("Unexpected viewport, theme, platform or overlay")
      return { x, y, width, height, scale: 1 }
    }) + ")(" + target + ")")
    const png = Buffer.from((await send("Page.captureScreenshot", { format: "png", clip })).data, "base64")
    if (png.readUInt32BE(16) !== clip.width * 2 || png.readUInt32BE(20) !== clip.height * 2) throw Error("Expected a 2x capture")
    writeFileSync(join(dir, name + ".png"), png)
    console.log(name, clip.width * 2, clip.height * 2)
  }
  await evaluate("localStorage.setItem('tenuvault-appearance', 'light'); location.reload()")
  await visible("Connect an eligible tenant")
  const welcome = "document.querySelector('.tv-activation > div')"
  await capture("welcome", welcome)
  await click("I have a license key")
  await wait("document.querySelector('[name=license-key]')?.value === ''")
  await capture("welcome-key", welcome)
  await click("Connect your tenant")
  await visible("How do you want to connect?")
  await wait("document.querySelectorAll('[data-sign-in-method]:enabled').length === 2")
  await capture("setup-method")
  await click("Choose Your own app registration")
  await visible("Create your TenuVault app registration")
  await click("Can't sign in as an admin here?")
  await visible("Use the setup script instead")
  await capture("setup-connect")
  await click("I already have an app registration")
  await wait("['tenant','clientId'].every(id => document.getElementById(id)?.value === '')")
  await capture("setup-signin")

  // Continue a fictional local setup draft without submitting the sign-in form.
  await main.evaluate("setScene('storage')")
  await evaluate("location.reload()")
  await visible("You're ready to back up Intune.")
  await click("Continue")
  await visible("/Users/Contoso/Documents/TenuVault Backups")
  await wait("document.querySelectorAll('button[aria-pressed]:enabled').length === 2")
  await capture("setup-storage")
  await click("Your Azure storage account")
  await wait("Boolean(document.querySelector('#storage-account option[value=stcontosobackups]'))")
  await evaluate("document.querySelector('#storage-account').focus()")
  await send("Input.dispatchKeyEvent", { type: "char", key: "s", text: "s" })
  await wait("document.querySelector('#storage-account')?.value === 'stcontosobackups'")
  await visible("Access confirmed")
  await evaluate("document.activeElement.blur()")
  await capture("setup-azure")

  await main.evaluate("setScene('settings')")
  await evaluate("location.hash = '#/portal/settings?section=updates'; location.reload()")
  await visible("TenuVault is up to date.")
  await wait("document.querySelector('#settings-updates input:checked') && document.querySelectorAll('#settings-updates input').length === 2")
  await capture("mac-updates", "document.querySelector('nav[data-settings-sections]').parentElement")
} finally {
  page?.ws.close()
  main?.ws.close()
  if (app.exitCode === null && app.signalCode === null) {
    const closed = once(app, "exit")
    app.kill()
    if (!await Promise.race([closed, sleep(2000)])) { app.kill("SIGKILL"); await closed }
  }
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
}
