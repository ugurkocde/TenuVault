/**
 * Captures app sign-in from the built app with fictional tenants and swapped IPC handlers.
 * node scripts/app-sign-in-shots.mjs <output folder> [scene,scene]
 * SHOT_APP_PATH: another built checkout, for "before". SHOT_WIDTH, SHOT_LANGUAGE and SHOT_SCHEME (light or dark): the window.
 * Reports text and controls that run out of their box, which a screenshot shows only to a careful eye.
 */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const electronPath = createRequire(import.meta.url)("electron")
const appPath = resolve(process.env.SHOT_APP_PATH ?? join(import.meta.dirname, ".."))
const output = resolve(process.argv[2] ?? "out/smoke/app-sign-in")
const wanted = process.argv[3]?.split(",")
const TENANT = "8c6f2b1e-4d3a-4f7b-9e21-6a5d0c3b7f14", CLIENT = "5c3b8e21-7a4f-4d19-9c6e-2f81d0a4b7e3", READER = "b41f7c02-93de-4a56-8f10-d27e5c6a9b38", PRINCIPAL = "e2a90c57-6b1d-4f83-a7c4-10f5d8b3269e"
const day = (days) => new Date(Date.now() + days * 86_400_000).toISOString()
const ROLES = ["Apps", "Configuration", "RBAC", "Scripts", "ServiceConfig"].map((name) => `DeviceManagement${name}.Read.All`)
const tenant = { id: 1, name: "Contoso Ltd", domain: "contoso.onmicrosoft.com", status: "healthy", tags: [], configCount: 0, users: 0, devices: 0, policies: { compliance: 0, configuration: 0, apps: 0 }, credentials: { tenantId: TENANT, appId: CLIENT, clientSecret: "tenuvault-desktop-delegated-auth" }, resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName: `tvlocal-${TENANT}`, automationAccountName: "" } }
const reader = (extra) => ({ tenantId: TENANT, clientId: READER, state: "verified", credential: "generated", certificatePem: "x", thumbprintSha256: "AB".repeat(32), thumbprint: "9F1C04D7A2B86E35F0C1D94A7E62B8053D1FA6C9", certificateName: "TenuVault Backup Reader (PC-017)", notAfter: day(240), verifiedRoles: ROLES, verifiedAt: day(-3), exportedCertificate: null, lastTest: { at: day(-3), graph: true, storage: null, audit: null }, lastRun: { at: day(-1), status: "Completed" }, excludedTypes: ["DeviceCategories", "DeviceCleanupRules"], roleChange: null, renewalPending: false, ...extra })
const readerState = (value, appSignIn) => ({ ...(appSignIn ? { appSignIn: true } : {}), supported: true, available: true, windowsCredentials: true, reader: value, services: ["intune"], setupArguments: "" })
const admin = { tenantId: TENANT, clientId: CLIENT, username: "admin@contoso.onmicrosoft.com", name: "Contoso Admin" }
const appAccount = { tenantId: TENANT, clientId: READER, username: "App sign-in (read-only)", name: "App sign-in (read-only)", app: true }
const signedOutAt = day(0.0104)
const off = { enabled: false, active: false, ready: true, administrator: null }, on = { ...off, enabled: true, active: true }
const certificates = [
  { store: "CurrentUser", subject: "Contoso Intune Backup", issuer: "Contoso Issuing CA 1", hardware: true, provider: "Microsoft Platform Crypto Provider", thumbprint: "51AE0B7C93D2F4681E7A0C5D9B3F26A8E4C17D09", thumbprintSha256: "CD".repeat(32), notBefore: day(-30), notAfter: day(335), certificatePem: "x" },
  { store: "LocalMachine", subject: "pc-017.contoso.com", issuer: "Contoso Issuing CA 1", hardware: false, provider: "Microsoft Software Key Storage Provider", thumbprint: "7B20C9E1A45D38F6B9027E1C6A8D50F34E9B12C7", thumbprintSha256: "EF".repeat(32), notBefore: day(-60), notAfter: day(305), certificatePem: "x" },
]
const SIGN_IN = "/portal/settings?section=signin", READER_CARD = "/portal/settings?section=background#backup-reader"
const scenes = {
  "sign-in-off": { route: SIGN_IN, accounts: [admin], appSignIn: off, reader: reader() },
  "sign-in-on": { route: SIGN_IN, accounts: [appAccount], appSignIn: on, reader: reader() },
  "sign-in-administrator": { route: SIGN_IN, accounts: [{ ...admin, until: signedOutAt }], appSignIn: { ...on, administrator: { username: admin.username, until: signedOutAt } }, reader: reader() },
  "sign-in-changing": { route: SIGN_IN, accounts: [{ ...admin, until: signedOutAt }], appSignIn: { ...on, changing: true, administrator: { username: admin.username, until: signedOutAt } }, reader: reader() },
  "overview-app": { route: "/portal/overview", accounts: [appAccount], appSignIn: on, reader: reader() },
  "reader-setup": { route: READER_CARD, accounts: [admin], appSignIn: { ...off, ready: false }, reader: null },
  "reader-windows-certificate": { route: READER_CARD, accounts: [admin], appSignIn: { ...off, ready: false }, reader: null, pick: 1 },
  "reader-managed-identity": { route: READER_CARD, accounts: [admin], appSignIn: { ...off, ready: false }, reader: reader({ state: "pending", credential: "managedIdentity", principalId: PRINCIPAL, userAssigned: false, certificatePem: "", thumbprint: "", certificateName: "", notAfter: "9999-12-31T00:00:00.000Z", verifiedRoles: null, verifiedAt: null, lastTest: null, lastRun: null, excludedTypes: [] }) },
  "reader-verified": { route: READER_CARD, accounts: [admin], appSignIn: off, reader: reader() },
  "reader-verified-confirm": { route: READER_CARD, accounts: [admin], appSignIn: off, reader: reader(), confirm: true },
  "reader-verified-tpm": { route: READER_CARD, accounts: [appAccount], appSignIn: on, reader: reader({ credential: "windowsStore", store: "CurrentUser", hardware: true, certificateName: "Contoso Intune Backup", thumbprint: certificates[0].thumbprint, notAfter: certificates[0].notAfter }) },
  onboarding: { route: "/portal/onboarding", accounts: [], tenants: [], appSignIn: off, reader: null },
}

const port = 9300 + Math.floor(Math.random() * 400), inspectPort = port + 400
const profile = mkdtempSync(join(tmpdir(), "tenuvault-app-sign-in-"))
mkdirSync(output, { recursive: true })
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const args = [appPath, "--proxy-server=http://127.0.0.1:1", `--remote-debugging-port=${port}`, `--inspect=${inspectPort}`, `--user-data-dir=${profile}`]
if (process.platform === "linux") args.push("--no-sandbox", "--ozone-platform=x11", "--password-store=basic")
const app = spawn(electronPath, args, { stdio: ["ignore", "pipe", "pipe"], env })
let log = ""
for (const stream of [app.stdout, app.stderr]) stream.on("data", (data) => { log += data })
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
async function connect(url, pick) {
  let address
  for (let i = 0; i < 80 && !address; i++) { address = await fetch(url).then((r) => r.json()).then((list) => list.find(pick)?.webSocketDebuggerUrl).catch(() => undefined); if (!address) await sleep(250) }
  if (!address) throw new Error(`No debug target. ${log.slice(-2000)}`)
  const socket = new WebSocket(address), pending = new Map()
  await new Promise((done, fail) => { socket.addEventListener("open", done, { once: true }); socket.addEventListener("error", fail, { once: true }) })
  socket.addEventListener("message", (event) => { const message = JSON.parse(event.data); pending.get(message.id)?.(message); pending.delete(message.id) })
  let id = 0
  const send = (method, params = {}) => new Promise((done, fail) => { const key = ++id; const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 20_000); pending.set(key, (message) => { clearTimeout(timer); message.error ? fail(new Error(message.error.message)) : done(message.result) }); socket.send(JSON.stringify({ id: key, method, params })) })
  const evaluate = async (expression) => { const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text); return result.result.value }
  return { send, evaluate, close: () => socket.close() }
}
const ELECTRON = `process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")("electron")`
let failed = 0
try {
  const main = await connect(`http://127.0.0.1:${inspectPort}/json/list`, (entry) => entry.type === "node")
  for (let i = 0; i < 80 && !await main.evaluate(`(() => { try { return ${ELECTRON}.BrowserWindow.getAllWindows().length } catch { return 0 } })()`); i++) await sleep(250)
  await sleep(1000)
  await main.evaluate(`(() => {
    const { ipcMain, BrowserWindow } = ${ELECTRON}
    globalThis.__scene = {}
    const handle = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, (_event, ...args) => fn(...args)) }
    const json = (value) => ({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(value)) })
    handle("api", () => json({ backups: [], data: [], entries: [], records: [], tenants: [], jobs: [], exists: true }))
    handle("auth:accounts", () => __scene.accounts)
    handle("auth:appSignIn", () => __scene.appSignIn)
    handle("auth:tenuvaultAppAvailable", () => true)
    handle("auth:packConsentPlan", () => null)
    handle("auth:connection", () => ({ version: 1, method: "ownApp", origin: "wizard", clientId: ${JSON.stringify(CLIENT)}, createdAt: "", updatedAt: "" }))
    handle("license:status", () => ({ hasKey: true, keyState: "active", keyHint: "****TEST", persisted: true, offline: false, message: null, plan: "pro", tenantLimit: 2, communityTenantId: null, tenants: [{ tenantId: ${JSON.stringify(TENANT)}, signedIn: true, activated: true, entitled: true, source: "key", plan: "pro", expiresAt: ${JSON.stringify(day(300))} }] }))
    handle("schedules:list", () => [])
    handle("schedules:refusals", () => [])
    handle("updates:status", () => ({ state: "not-available" }))
    handle("backgroundLaunch:status", () => ({ supported: true, installed: true }))
    handle("backupReader:status", () => __scene.reader)
    handle("backupReader:windowsCertificates", () => ${JSON.stringify(certificates)})
    handle("backups:inventoryProblem", () => null)
    const blocked = new Set(["license:changed", "updates:changed", "auth:signInRequired"])
    for (const win of BrowserWindow.getAllWindows()) { const send = win.webContents.send.bind(win.webContents); win.webContents.send = (channel, ...args) => blocked.has(channel) ? undefined : send(channel, ...args) }
  })()`)
  const page = await connect(`http://127.0.0.1:${port}/json/list`, (entry) => entry.type === "page")
  await page.send("Page.enable")
  await page.send("Emulation.setDeviceMetricsOverride", { width: Number(process.env.SHOT_WIDTH ?? 1180), height: 1000, deviceScaleFactor: 1.5, mobile: false })
  if (process.env.SHOT_SCHEME) await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: process.env.SHOT_SCHEME }] })
  if (process.env.SHOT_LANGUAGE) await page.evaluate(`window.tenuvault.preferences.set({ language: ${JSON.stringify(process.env.SHOT_LANGUAGE)} })`)
  // What is cut off, or wider than the page, inside the part of the page a scene is about.
  const overflow = (anchor) => page.evaluate(`(() => {
    const root = (${anchor ?? "document.querySelector('main')"}) ?? document.body, found = []
    for (const node of [root, ...root.querySelectorAll("*")]) {
      const style = getComputedStyle(node), box = node.getBoundingClientRect()
      if (!box.width || node.closest(".sr-only") || style.visibility === "hidden") continue
      if (node.scrollWidth > node.clientWidth + 1 && style.overflowX !== "visible" && style.display !== "inline" && node.innerText?.trim()) found.push("cut off: " + node.innerText.trim().slice(0, 70))
      if (box.right > innerWidth + 1) found.push("outside the window: " + (node.innerText ?? node.tagName).trim().slice(0, 70))
    }
    return [...new Set(found)]
  })()`)
  const until = async (expression) => { for (let i = 0; i < 60; i++) { if (await page.evaluate(expression).catch(() => false)) return true; await sleep(150) } return false }
  for (const [name, scene] of Object.entries(scenes)) {
    if (wanted && !wanted.includes(name)) continue
    await main.evaluate(`globalThis.__scene = ${JSON.stringify({ accounts: scene.accounts, appSignIn: scene.appSignIn, reader: readerState(scene.reader, scene.appSignIn.active) })}; 0`)
    await until(`typeof window.tenuvault?.storage?.setItem === "function"`)
    await page.evaluate(`Promise.all([window.tenuvault.storage.setItem("tenuvault_tenants", ${JSON.stringify(JSON.stringify(scene.tenants ?? [tenant]))}), window.tenuvault.storage.setItem("tenuvault_selected_tenant", "1")]).then(() => { location.hash = ${JSON.stringify("#" + scene.route)}; location.reload() })`)
    await sleep(1500)
    const ready = scene.route === "/portal/onboarding" ? `!!document.querySelector("[data-sign-in-method]")` : `document.body.innerText.includes("Contoso Ltd") || document.body.innerText.includes("Backup Reader")`
    if (!await until(ready)) { console.error(`${name}: did not load`); failed++; continue }
    await sleep(700)
    if (scene.pick !== undefined) { await page.evaluate(`document.querySelectorAll('fieldset input[type="radio"]')[${scene.pick}]?.click()`); await sleep(600) }
    const anchor = scene.route.includes("#backup-reader") ? `[...document.querySelectorAll("h3, [data-slot=card-title], div")].find((node) => node.textContent.trim().startsWith("Backup Reader"))?.closest("[data-slot=card]") ?? document.getElementById("backup-reader")` : scene.route === SIGN_IN ? `document.getElementById("sign-in-${TENANT}")` : null
    if (anchor) await page.evaluate(`(${anchor})?.scrollIntoView({ block: "center" })`)
    if (scene.confirm) await page.evaluate(`[...(${anchor}).querySelectorAll("button")].find((button) => button.textContent.trim() === "Use app sign-in").click()`)
    await sleep(300)
    const { data } = await page.send("Page.captureScreenshot", { format: "png" })
    writeFileSync(join(output, `${name}.png`), Buffer.from(data, "base64"))
    console.log([name, ...await overflow(anchor)].join("\n  "))
  }
  page.close(); main.close()
} catch (error) { console.error(error); failed++ } finally {
  app.kill()
  await sleep(500)
  if (app.exitCode === null) app.kill("SIGKILL")
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
process.exit(failed ? 1 : 0)
