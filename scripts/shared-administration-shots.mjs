/** Render the built Settings UI against a fictional Windows Backup Service in an isolated profile. */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createDevToolsConnector } from "./devtools-client.mjs"

const require = createRequire(import.meta.url)
const electronPath = require("electron")
const desktopDir = resolve(import.meta.dirname, "..")
const shotsDir = resolve(process.argv[2] ?? join(tmpdir(), "tenuvault-shared-admin-shots"))
const { buildSync } = require("esbuild")
const bundle = buildSync({ entryPoints: [join(desktopDir, "src/shared/managed-access.ts")], bundle: true, platform: "node", format: "esm", write: false })
const { effectiveRights } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"))

const NOW = Date.parse("2026-11-15T10:00:00Z")
const DAY = 86400000
const CLIENT_ID = "5c3b8e21-7a4f-4d19-9c6e-2f81d0a4b7e3"
const TENANTS = [
  { id: 1, name: "Contoso Ltd", guid: "8c6f2b1e-4d3a-4f7b-9e21-6a5d0c3b7f14", domain: "contoso.onmicrosoft.com", local: true },
]
const MOCK = {
  tenants: TENANTS.map(t => ({ id: t.id, name: t.name, domain: t.domain, status: "healthy", tags: [], configCount: 0, users: 0, devices: 0, policies: { compliance: 0, configuration: 0, apps: 0 }, credentials: { tenantId: t.guid, appId: CLIENT_ID, clientSecret: "tenuvault-desktop-delegated-auth" }, resources: { subscriptionId: t.local ? "local" : CLIENT_ID, resourceGroupName: t.local ? "local" : "rg-backups", storageAccountName: t.local ? `tvlocal-${t.guid}` : "stcontosointune", automationAccountName: "" } })),
  accounts: TENANTS.map(t => ({ tenantId: t.guid, clientId: CLIENT_ID, username: `admin@${t.domain}`, name: t.name })),
  license: { hasKey: true, keyState: "active", keyHint: "****TEST", persisted: true, offline: false, message: null, plan: "pro", tenantLimit: 2, communityTenantId: null, tenants: TENANTS.map(t => ({ tenantId: t.guid, signedIn: true, activated: true, entitled: true, source: "key", plan: "pro", expiresAt: new Date(NOW + DAY).toISOString() })) },
  schedules: TENANTS.map(t => ({ tenantId: t.guid, enabled: true, frequency: "daily", time: "02:00", since: new Date(NOW - DAY).toISOString(), attempts: 0, nextRunAt: "2026-11-16T01:00:00Z" })),
  preferences: { startAtLogin: false, keepRunningInTray: true, retentionDays: 30, autoUpdate: true, nightlyUpdates: false },
  backupSettings: { localFolder: "TenuVault Backups", keyFingerprint: "7F3A-91C2-4D0E", recoveryExported: true },
}
const MAIN_OVERRIDES = `(() => {
  const req = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")
  const { ipcMain, BrowserWindow } = req("electron")
  const M = globalThis.__marketingMock = ${JSON.stringify(MOCK)}
  const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, (_event, ...args) => fn(...args)) }
  const json = value => ({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(value)) })
  handle("api", request => request.path === "/api/notifications" ? json({ licensed: false, runtimeNote: "Runs while TenuVault is running.", channels: [{ id: "local", kind: "local", title: "This computer", enabled: true, recipients: [], lastDelivery: null }], rules: [], auditWatch: { enabled: true, intervalMinutes: 15, categories: [], ignoreOwnChanges: true, includeActor: false, externalWatcher: false, lastPollAt: null, lastError: null, watermark: null, conditionalAccess: { enabled: false, watermark: null, lastPollAt: null, lastError: null } }, deliveries: [] }) : request.path === "/api/reports" ? json({ licensed: false, runtimeNote: "Runs while TenuVault is running.", reports: [], settings: { afterScheduledBackup: true, recipients: [], includeValues: true } }) : json({ backups: [], data: [], entries: [], records: [], tenants: [], jobs: [], exists: true }))
  handle("auth:accounts", () => M.accounts)
  handle("license:status", () => M.license)
  handle("schedules:list", () => M.schedules)
  handle("schedules:refusals", () => [])
  handle("preferences:get", () => M.preferences)
  handle("backups:settings", () => M.backupSettings)
  handle("backups:scope", () => ({ scope: { excluded: ["Apps"] }, saved: true }))
  handle("updates:status", () => ({ state: "not-available" }))
  const blocked = new Set(["license:changed", "schedules:changed", "schedules:refusalsChanged", "updates:changed", "auth:signInRequired"])
  for (const win of BrowserWindow.getAllWindows()) {
    const send = win.webContents.send.bind(win.webContents)
    win.webContents.send = (channel, ...args) => blocked.has(channel) ? undefined : send(channel, ...args)
  }
  return BrowserWindow.getAllWindows().length
})()`

const port = 9300 + Math.floor(Math.random() * 400)
const inspectPort = port + 1000
const profile = mkdtempSync(join(tmpdir(), "tenuvault-services-"))
mkdirSync(shotsDir, { recursive: true })

const args = [process.env.SHOT_APP_PATH ?? desktopDir, "--proxy-server=http://127.0.0.1:1", `--remote-debugging-port=${port}`, `--inspect=${inspectPort}`, `--user-data-dir=${profile}`]
if (process.platform === "darwin") args.push("--use-mock-keychain")
if (process.platform === "linux") args.push("--no-sandbox", "--ozone-platform=x11", "--password-store=basic")
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
if (process.platform === "win32") args.push("--disable-gpu", "--lang=en-US")
const app = spawn(electronPath, args, { cwd: desktopDir, stdio: ["ignore", "pipe", "pipe"], env })
let appLog = ""
app.stdout.on("data", (d) => (appLog += d))
app.stderr.on("data", (d) => (appLog += d))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const connect = createDevToolsConnector(() => appLog, 60_000)

let exitCode = 0
let main = null
let page = null
try {
  main = await connect(`http://127.0.0.1:${inspectPort}/json/list`, t => t.type === "node")
  for (let i = 0; i < 60; i++) {
    if (await main.evaluate(`(() => { try { return process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")("electron").BrowserWindow.getAllWindows().length } catch { return 0 } })()`)) break
    await sleep(500)
  }
  await sleep(1000)
  await main.evaluate(MAIN_OVERRIDES)
  await main.evaluate(`(() => {
    const { ipcMain } = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")("electron")
    const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, (_event, ...args) => fn(...args)) }
    const M = globalThis.__marketingMock
    handle("backups:inventoryProblem", () => null)
    handle("backups:copies", () => ({ pending: 0, failed: 0 }))
    handle("backups:liveRuns", () => [])
    handle("backups:failedAttempts", () => [])
    handle("backups:managed", (_, action) => {
      if (action.action === "save") M.policy = action.policy
      return M.status
    })
    handle("backups:runManaged", () => ({ ...M.status, running: true }))
    handle("backups:saveChannels", (_, channels) => {
      if (M.rejectSave) { M.rejectSave = false; throw new Error("Channel save failed") }
      return { ...M.status, channels: channels.map(c => ({ kind: c.kind, host: new URL(c.url).host, hasSecret: !!c.headerValue })) }
    })
    handle("backups:effectiveAccess", () => ({ governed: M.status.mode === "roles", available: true, mode: M.status.mode, rights: M.status.rights }))
    handle("backups:access", () => M.snapshot)
    handle("backups:resolvePrincipal", (_, value) => M.names[value] ?? M.add)
    handle("backups:activity", () => M.activity)
    handle("backups:saveAccess", () => { throw new Error("Access changed. Reload before saving.") })
  })()`)
  page = await connect(`http://127.0.0.1:${port}/json/list`, t => t.type === "page")
  const { send, evaluate } = page
  await send("Page.enable")
  await send("Emulation.setTimezoneOverride", { timezoneId: "Europe/Berlin" })
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `{
    Object.defineProperty(navigator, "platform", { value: "Win32" })
    const OriginalDate = Date
    globalThis.Date = class extends OriginalDate {
      constructor(...args) { super(...(args.length ? args : [${NOW}])) }
      static now() { return ${NOW} }
    }
  }` })
  const waitFor = async (expression) => {
    for (let i = 0; i < 100; i++) { if (await evaluate(expression).catch(() => false)) return; await sleep(200) }
    throw new Error(`Screen did not become ready: ${expression}`)
  }
  await waitFor(`typeof window.tenuvault?.storage?.setItem === "function"`)
  await evaluate(`Promise.all([window.tenuvault.storage.setItem("tenuvault_tenants", ${JSON.stringify(JSON.stringify(MOCK.tenants))}), window.tenuvault.storage.setItem("tenuvault_selected_tenant", "1")])`)
  const shot = async (state, theme) => {
    await evaluate(`document.activeElement?.blur?.()`)
    await evaluate("document.fonts.ready.then(() => true)")
    await sleep(150)
    // Keep the entire fieldset in view without the sidebar or unrelated controls below it.
    const clip = await evaluate(`(() => {
      const box = document.querySelector("[data-shared]").getBoundingClientRect()
      return { x: Math.floor(box.left) - 16, y: Math.floor(box.top) - 16,
        width: Math.ceil(box.width) + 32, height: Math.ceil(box.height) + 32 }
    })()`)
    if (clip.y < 0 || clip.y + clip.height > 1120) throw new Error("Shared controls outside capture area")
    // CDP clip changes the emulated viewport on some platforms. Crop the full frame instead.
    const { data } = await send("Page.captureScreenshot", { format: "png" })
    const cropped = await main.evaluate(`(() => {
      const { nativeImage } = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")("electron")
      return nativeImage.createFromBuffer(Buffer.from("${data}", "base64")).crop(${JSON.stringify(clip)}).toPNG().toString("base64")
    })()`)
    const png = Buffer.from(cropped, "base64")
    if (png.length < 10000) throw new Error("Empty shared administration capture")
    writeFileSync(join(shotsDir, `${state}-${theme}.png`), png)
    console.log(`shot ${state}-${theme}.png`)
  }
  const click = async text => {
    await waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled)`)
    await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)}).click()`)
  }
  const sid = n => "S-1-5-21-18471342-43759120-58291102-" + n
  const names = Object.fromEntries(["Service Admins", "Backup Team", "Audit Team", "Morgan Bell", "Alex Stone"].map((name, i) =>
    [sid(1100 + i), { name: "CONTOSO\\" + name, sid: sid(1100 + i), kind: i < 3 ? "group" : "user" }]))
  const assignments = ["administrator", "backupOperator", "auditor", "viewer"].map((role, i) => ({
    role, workloads: ["intune", "entra"], sid: sid(1100 + i), sensitive: i ? [] : ["recovery.key"],
  }))
  const time = "2026-11-15T08:18:00Z"
  const snapshot = { revision: 3, assignments, lastSeen: { [sid(1100)]: time, [sid(1101)]: time }, matchedSids: [sid(1100)] }
  const activity = { entries: ["saveAccess", "run", "save", "notifications"].map((action, i) => ({
    id: 8 - i, actor: sid(1104), principal: names[sid(1104)], time: new Date(Date.parse(time) - i * 3600000).toISOString(), action,
    result: i === 1 ? "refused" : "succeeded", count: i === 1 ? 3 : 1,
    detail: i ? { revision: 2 } : { added: [assignments[1]], removed: [assignments[3]] },
  })) }
  const scroll = async selector => {
    await evaluate(`document.querySelector('${selector}').scrollIntoView({block:'center'})`)
    await sleep(350)
  }
  for (const theme of ["light", "dark"]) for (const state of ["administrator", "add", "stale", "viewer", "schedule", "activity", "operators"]) {
    const index = state === "viewer" ? 3 : state === "schedule" ? 1 : state === "activity" ? 2 : 0
    const rights = effectiveRights(assignments, [sid(1100 + index)])
    const status = { mode: state === "operators" ? "operators" : "roles", caller: sid(1104), callerName: names[sid(1104)].name, rights,
      workloads: ["intune", "entra"], account: "tvlocal-contoso", expires: "2027-10-19T00:00:00Z", revision: 3,
      lastTick: time, serviceVersion: "0.8.0", desktopVersion: "0.8.0", protocolVersion: 2, schemaVersion: state === "operators" ? 2 : 3,
      policy: index < 2 ? { schedule: { ...MOCK.schedules[0], timeZone: "Europe/Berlin" }, retentionDays: 30, scope: { excluded: [] }, secondaryId: null } : undefined }
    await main.evaluate(`Object.assign(globalThis.__marketingMock, ${JSON.stringify({ status, snapshot, activity, names, add: names[sid(1104)] })})`)
    await send("Emulation.setDeviceMetricsOverride", { width: 1220, height: 1120, deviceScaleFactor: 1, mobile: false })
    await evaluate(`localStorage.setItem("tenuvault-appearance", "${theme}"); location.hash = "#/portal/settings?section=storage"; location.reload()`)
    await click("Connect to this computer’s service")
    await waitFor('document.body.innerText.includes("Reload shared settings")')
    if (["administrator", "add", "stale"].includes(state)) {
      await click("Access")
      await waitFor('document.body.innerText.includes("Service Admins")')
      if (state !== "administrator") {
        await click("Add assignment")
        await evaluate(`(() => { const input = document.querySelector('[data-shared] form input')
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "Alex Stone")
          input.dispatchEvent(new Event("input", { bubbles: true })) })()`)
        await click("Check account")
        await waitFor('document.body.innerText.includes("Sensitive permissions")')
        if (state === "stale") {
          await evaluate(`[...document.querySelectorAll('[data-shared] input[type=checkbox]')].at(-1).click()`)
          await click("Review")
          await click("Confirm")
          await waitFor('document.body.innerText.includes("A colleague")')
        }
      }
    }
    if (state === "activity") {
      await click("Activity")
      await waitFor('document.querySelector("[data-shared]").innerText.includes("Alex Stone")')
    }
    if (state === "schedule") await click("Schedule")
    await evaluate(`document.documentElement.classList.toggle("dark", ${theme === "dark"})`)
    await scroll("[data-shared]")
    if (await evaluate(`document.documentElement.classList.contains("dark") !== ${theme === "dark"} || document.querySelector("[data-shared]").scrollWidth > document.querySelector("[data-shared]").clientWidth`)) throw new Error("Unexpected theme or overflow")
    await shot(state, theme)
    if (state === "schedule") {
      await evaluate(`document.querySelector('[data-shared] input[type=checkbox]').click()`)
      await click("Save shared settings")
      await waitFor(`!document.querySelector('[data-shared]').disabled`)
      const uploaded = await main.evaluate("globalThis.__marketingMock.policy")
      if (!uploaded || uploaded.schedule.enabled || uploaded.retentionDays !== 30) throw new Error("Schedule save failed")
      await click("Status")
      await main.evaluate("globalThis.__marketingMock.status.policyUnreadable = true")
      await click("Reload shared settings")
      await waitFor('document.querySelector("[data-shared]").innerText.includes("cannot read the saved policy")')
      if (!await evaluate('[...document.querySelectorAll("[data-shared] button")].find(b => b.textContent.trim() === "Run now")?.disabled')) throw new Error("Unreadable policy allowed a run")
      await main.evaluate("globalThis.__marketingMock.status.policyUnreadable = false")
      await click("Reload shared settings")
      await click("Run now")
      await waitFor('document.querySelector("[data-shared]").innerText.includes("Running")')
    }
    if (state === "administrator") {
      await click("Amazon S3")
      await waitFor('document.body.innerText.includes("can see sensitive settings") && !!document.querySelector("option[value=json]:checked")')
      if (await evaluate('document.body.innerText.includes("Recover a backup")')) throw new Error("Administrator without raw export can recover copies")
      await click("Amazon S3")
      await click("Notifications")
      await click("Add channel")
      await evaluate(`document.querySelector('[data-shared] input[type=password]').value = "https://alerts.example.org/channel"`)
      await main.evaluate("globalThis.__marketingMock.rejectSave = true")
      await click("Replace all channels")
      await waitFor('!!document.querySelector("[data-shared] form [role=alert]")')
      if (!await evaluate('document.querySelector("[data-shared] input[type=password]")?.value === "https://alerts.example.org/channel"')) throw new Error("Channel draft lost after a failed save")
      await click("Replace all channels")
      await waitFor('document.body.innerText.includes("alerts.example.org")')
      if (await evaluate('!!document.querySelector("[data-shared] input[type=password]")')) throw new Error("Channel draft retained after success")
      await click("Clear all channels")
      await click("Confirm · Clear all channels")
      await waitFor('!document.body.innerText.includes("alerts.example.org")')
    }
  }
} catch (error) {
  exitCode = 1
  console.error(`FAILED: ${error.stack}`)
  if (page) {
    const { data } = await page.send("Page.captureScreenshot", { format: "png" }).catch(() => ({}))
    if (data) writeFileSync(join(shotsDir, "failure.png"), Buffer.from(data, "base64"))
  }
} finally {
  page?.ws.close()
  main?.ws.close()
  const exited = new Promise(resolveExit => app.once("exit", resolveExit))
  app.kill()
  await Promise.race([exited, sleep(5000)])
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  process.exit(exitCode)
}
