import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { access, mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { chromium } from "playwright"
import { SetupError, tryCreateContainer } from "./azure-env.mjs"
import { buildOverlayInitScript, pause, smoothClick, smoothScrollTo } from "./overlay.mjs"
import { HEIGHT, WIDTH } from "./recorder.mjs"

const desktopDir = resolve(import.meta.dirname, "../../..")
const require = createRequire(join(desktopDir, "package.json"))
const electronPath = () => join(resolve(require.resolve("electron"), ".."), "dist", "electron")

async function freePort() {
  const server = createServer()
  await new Promise((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolveListen)
  })
  const { port } = server.address()
  await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()))
  return port
}

async function debugTarget(port, type, child) {
  for (let poll = 0; poll < 80 && child.exitCode === null && !child.signalCode; poll++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
      const targets = await response.json()
      const target = targets.find(item => item.type === type)
      if (target?.webSocketDebuggerUrl) return target.webSocketDebuggerUrl
    } catch {
      // The inspector can start before the renderer is ready.
    }
    await pause(250)
  }
  throw new SetupError(`The built TenuVault app did not expose its ${type} debug target.`)
}

async function connectMain(url) {
  const ws = new WebSocket(url)
  const connected = await new Promise(resolveConnection => {
    ws.addEventListener("open", () => resolveConnection(true), { once: true })
    ws.addEventListener("error", () => resolveConnection(false), { once: true })
  })
  if (!connected) throw new SetupError("Could not connect to the TenuVault main-process inspector.")
  let id = 0
  return {
    close: () => ws.close(),
    evaluate: expression => new Promise((resolveEvaluation, reject) => {
      const messageId = ++id
      const onMessage = event => {
        const message = JSON.parse(event.data)
        if (message.id !== messageId) return
        clearTimeout(timeout)
        ws.removeEventListener("message", onMessage)
        if (message.error || message.result?.exceptionDetails) reject(new SetupError("The TenuVault main-process fixture failed."))
        else resolveEvaluation(message.result?.result?.value)
      }
      const timeout = setTimeout(() => {
        ws.removeEventListener("message", onMessage)
        reject(new SetupError("The TenuVault main-process inspector timed out."))
      }, 10_000)
      ws.addEventListener("message", onMessage)
      ws.send(JSON.stringify({ id: messageId, method: "Runtime.evaluate", params: { expression, returnByValue: true } }))
    }),
  }
}

function installFixture(mock) {
  // Electron's main inspector has no module-scoped require. Use the same
  // createRequire and ipcMain handler replacement as onboarding-shots.mjs.
  const req = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.cjs")
  const { ipcMain, BrowserWindow } = req("electron")
  const handle = (channel, fn) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_event, ...args) => fn(...args))
  }
  const enabled = ["intune", "entra"].map(id => ({ id, enabled: true, access: "backup", areas: [] }))
  handle("auth:accounts", () => [mock.account])
  handle("auth:connection", () => ({ ...mock.account, graphScopes: [] }))
  handle("license:status", () => mock.license)
  handle("services:status", () => ({ tenantId: mock.account.tenantId, modules: enabled, needsAccess: [] }))
  handle("health:check", () => ({ ...mock.account, granted: [], services: enabled }))
  handle("preferences:get", () => ({ startAtLogin: false, keepRunningInTray: false, retentionDays: 30, autoUpdate: false }))
  handle("schedules:list", () => [])
  handle("schedules:refusals", () => [])
  handle("backups:inventoryProblem", () => null)
  handle("backups:settings", () => ({ localFolder: "TenuVault Backups", recoveryExported: true }))
  handle("diagnostics:status", () => ({ state: "unasked", policy: false, reminder: { setup: false, signin: false } }))
  handle("updates:status", () => ({ state: "not-available" }))
  handle("backups:verifyAzureStorage", async (tenantId, clientId, accountName) => {
    if (tenantId !== mock.account.tenantId || clientId !== mock.account.clientId || accountName !== mock.storage.name) {
      throw new Error("Unexpected recording fixture storage selection.")
    }
    await new Promise(resolveCheck => setTimeout(resolveCheck, 1200))
  })
  handle("api", ({ path }) => {
    const payload = {
      "/api/list-azure-resources": { storageAccounts: [mock.storage] },
      "/api/fetch-tenant-details": { organization: { id: mock.account.tenantId, displayName: "Contoso Demo" } },
    }[path.split("?")[0]] ?? { backups: [], data: [], entries: [], records: [], tenants: [], jobs: [], exists: true }
    return { status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(payload)) }
  })
  const blocked = new Set(["license:changed", "schedules:changed", "updates:changed", "auth:signInRequired"])
  const [window] = BrowserWindow.getAllWindows()
  const send = window.webContents.send.bind(window.webContents)
  window.webContents.send = (channel, ...args) => blocked.has(channel) ? undefined : send(channel, ...args)
  window.removeMenu()
  window.setBounds({ x: 0, y: 0, width: mock.width, height: mock.height })
  globalThis.showRecorderWindow = () => {
    window.setKiosk(true)
    window.show()
    window.focus()
  }
  return true
}

function fixture(storageAccountName, resourceGroup, location) {
  const tenantId = randomUUID()
  const clientId = randomUUID()
  const account = { tenantId, clientId, username: "admin@contoso.example", name: "Demo Admin" }
  const tenant = {
    id: 1, name: "Contoso Demo", domain: "contoso.example", status: "healthy", tags: [], configCount: 0,
    users: 0, devices: 0, policies: { compliance: 0, configuration: 0, apps: 0 },
    // Not a credential: the app's DELEGATED_CLIENT_SECRET marker for delegated sign-in (src/shared/constants.ts).
    credentials: { tenantId, appId: clientId, clientSecret: "tenuvault-desktop-delegated-auth" },
    resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName: `tvlocal-${tenantId}`, automationAccountName: "" },
  }
  const license = {
    tenantTrialsEnabled: false, hasKey: true, keyState: "active", persisted: true, offline: false, message: null,
    plan: "pro", tenantLimit: 2, communityTenantId: null,
    tenants: [{ tenantId, signedIn: true, activated: true, entitled: true, source: "key", plan: "pro",
      expiresAt: new Date(Date.now() + 86400_000).toISOString() }],
  }
  return { account, tenant, license, storage: { name: storageAccountName, resourceGroup, location, subscriptionId: randomUUID() }, width: WIDTH, height: HEIGHT }
}

export async function assertBuiltApp() {
  try {
    await access(join(desktopDir, "out/main/index.js"))
    await access(electronPath())
  } catch {
    throw new SetupError("Build TenuVault and install root dependencies before running the recorder.")
  }
}

export async function openTenuVault({ env, ctx, storageAccountName, location }) {
  const cdpPort = await freePort()
  let inspectPort = await freePort()
  while (inspectPort === cdpPort) inspectPort = await freePort()
  const profile = await mkdtemp(join(tmpdir(), "tenuvault-recorder-app-"))
  const appEnv = { ...env }
  delete appEnv.ELECTRON_RENDERER_URL
  const app = spawn(electronPath(), [
    desktopDir, "--hidden", "--no-sandbox", "--ozone-platform=x11", "--password-store=basic",
    `--user-data-dir=${profile}`, `--remote-debugging-port=${cdpPort}`, `--inspect=127.0.0.1:${inspectPort}`,
    "--proxy-server=http://127.0.0.1:1",
  ], { cwd: desktopDir, stdio: "ignore", env: appEnv, detached: true })
  let exited = false
  const stopped = new Promise(resolveExit => {
    const done = () => { exited = true; resolveExit() }
    app.once("error", done)
    app.once("exit", done)
  })
  let browser
  let main
  let closing
  const stop = async () => {
    main?.close()
    await browser?.close().catch(() => {})
    if (!exited) app.kill("SIGTERM")
    const deadline = new AbortController()
    try {
      if (!await Promise.race([stopped.then(() => true), pause(4000, false, { signal: deadline.signal })])) {
        app.kill("SIGKILL")
        await stopped
      }
    } finally {
      deadline.abort()
      await rm(profile, { force: true, recursive: true })
    }
  }
  const close = () => {
    closing ??= stop()
    return closing
  }

  try {
    const [mainUrl] = await Promise.all([debugTarget(inspectPort, "node", app), debugTarget(cdpPort, "page", app)])
    main = await connectMain(mainUrl)
    const mock = fixture(storageAccountName, ctx.resourceGroupName, location)
    await main.evaluate(`(${installFixture.toString()})(${JSON.stringify(mock)})`)
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 15_000 })
    const [context] = browser.contexts()
    const [page] = context.pages()
    await context.addInitScript({ content: buildOverlayInitScript(ctx.maskTargets) })
    await page.waitForFunction(() => window.tenuvault?.storage, undefined, { timeout: 15_000 })
    await page.evaluate(async tenant => {
      await Promise.all([
        window.tenuvault.storage.setItem("tenuvault_tenants", JSON.stringify([tenant])),
        window.tenuvault.storage.setItem("tenuvault_selected_tenant", "1"),
      ])
      localStorage.setItem("tenuvault-appearance", "light")
      location.hash = "#/portal/settings"
    }, mock.tenant)
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.getByRole("navigation", { name: "Settings sections" }).waitFor()
    return { page, show: () => main.evaluate("globalThis.showRecorderWindow(); true"), close }
  } catch (error) {
    await close()
    throw error
  }
}

export async function recordTenuVaultStorage(page, { ctx, storageAccountName, verifyReal, mark }) {
  const click = locator => smoothClick(page, locator)
  const button = name => page.getByRole("button", { name, exact: true })
  await click(page.getByRole("link", { name: "Sign-in", exact: true }))
  await click(button("Change storage"))
  await click(page.getByRole("button", { name: /^Your Azure storage account/ }))
  const select = page.getByRole("combobox", { name: "Storage account", exact: true })
  await select.locator("option").filter({ hasText: storageAccountName }).waitFor({ state: "attached" })
  await smoothScrollTo(page, select)
  await select.selectOption(storageAccountName)
  await pause(650)
  let realCheck
  if (verifyReal) realCheck = tryCreateContainer(ctx, storageAccountName)
  await click(button("Check access"))
  await button("Access confirmed").waitFor()
  await pause(750)
  await mark("app-access-confirmed")
  await click(button("Save"))
  await page.getByText(`Backups: ${storageAccountName}`, { exact: false }).waitFor()
  await pause(650)
  await mark("app-storage-saved")
  return { realCheck }
}
