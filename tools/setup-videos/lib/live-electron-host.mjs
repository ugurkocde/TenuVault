/**
 * Live desktop recordings: the built TenuVault app, signed in to the lab tenant as the lab video admin, with
 * real network access. The capture runner, steps, masks, DOM leak audit and editing are the same as for the
 * offline fixtures (electron-host.mjs); only the host differs.
 *
 * - The overlay swaps the lab's tenant name, domains, admin and member names for Contoso values and every GUID
 *   for the all-zero ID, in text, attributes and input values.
 * - The app's shell.openExternal is captured in the main process. Microsoft sign-in and consent pages are
 *   completed as the lab admin in a separate headless browser, never on the recorded display.
 * - Preparation (sign-in, first backup, license) runs before recording starts. Long live operations run between
 *   steps, which the editor never exports.
 */
import { spawn } from "node:child_process"
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { chromium } from "playwright"
import { captureHostScenario, connectMain, repoRoot } from "./electron-host.mjs"
import { completeMicrosoftFlow, isMicrosoftSignIn, labCredentials, labIdentity } from "./live-lab.mjs"
import { retry } from "./retry.mjs"

/** @import { Page } from "playwright" */
/** @import { CaptureContext, CaptureHost } from "./electron-host.mjs" */
/** @import { LabCredentials, LabIdentity } from "./live-lab.mjs" */
/** @import { ScenarioSpec } from "../types.ts" */
/** @typedef {CaptureHost & { lab: LabCredentials, identity: LabIdentity, opened: string[], log: (line: string) => void }} LiveHost */

const desktopRequire = createRequire(join(repoRoot, "package.json"))
const videoRequire = createRequire(import.meta.url)
const { buildOverlayInitScript } = /** @type {{ buildOverlayInitScript: (config: Record<string, unknown>) => string }} */ (videoRequire("./overlay.mjs"))

/**
 * Serialized into the main inspector. Captures links the app opens and sizes the window for capture.
 */
function installLiveMain() {
  const { shell, BrowserWindow } = process.getBuiltinModule("module").createRequire(process.cwd() + "/package.json")("electron")
  const globals = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (globalThis))
  /** @type {string[]} */
  const opened = []
  globals.__tvOpened = opened
  shell.openExternal = async (/** @type {string} */ url) => { opened.push(String(url)) }
  globals.__tvShowLive = () => {
    const [window] = BrowserWindow.getAllWindows()
    window.removeMenu()
    // Xvfb has no window manager to place the window, so pin it to the capture area like the fixture host.
    window.setBounds({ x: 0, y: 0, width: 1920, height: 1080 })
    window.setKiosk(true)
    window.show()
    window.setContentSize(1920, 1080)
    window.setPosition(0, 0)
    window.focus()
  }
}

/**
 * @param {{ env: NodeJS.ProcessEnv }} display
 * @param {{ lab: LabCredentials, identity: LabIdentity, signal: AbortSignal, log?: (line: string) => void }} options
 * @returns {Promise<LiveHost>}
 */
export async function openLiveElectron(display, { lab, identity, signal, log = line => console.log("[live] " + line) }) {
  if (process.platform !== "linux") throw new Error("Live Electron capture runs in the Linux recording container.")
  const electron = desktopRequire("electron")
  const profile = await mkdtemp(join(tmpdir(), "tenuvault-live-"))
  // HOME shows in the local backup folder path, so keep it free of /home/ and user names.
  const home = join(profile, "Contoso")
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", DISPLAY: display.env.DISPLAY, XAUTHORITY: display.env.XAUTHORITY,
    LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TZ: "UTC", HOME: home,
    XDG_CONFIG_HOME: join(profile, "config"), XDG_CACHE_HOME: join(profile, "cache"), TMPDIR: join(profile, "tmp"),
  }
  await Promise.all([env.HOME, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, env.TMPDIR].map(path => mkdir(path)))
  if (lab.installId) {
    // A fresh profile is a new installation, and a tenant's license allows five. Every recording reuses one
    // installation ID instead, so it reuses one activation. Without OS encryption (Linux, basic store) the
    // development build keeps its app state as plain JSON.
    await mkdir(join(profile, "user-data"))
    await writeFile(join(profile, "user-data", "app-state.bin"), JSON.stringify({ "license.installId": lab.installId }))
  }
  const app = spawn(electron, [repoRoot, "--hidden", "--no-sandbox", "--ozone-platform=x11", "--password-store=basic",
    "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${Number(process.env.TV_LIVE_DEBUG_PORT) || 0}`, "--inspect=127.0.0.1:0", `--user-data-dir=${join(profile, "user-data")}`],
  { cwd: repoRoot, env, detached: true, stdio: ["ignore", "ignore", "pipe"] })
  let stderr = ""
  app.stderr.setEncoding("utf8").on("data", chunk => {
    stderr = (stderr + chunk).slice(-32_768)
    // Local debugging only: the app log can name the lab tenant, so it never goes to a run folder.
    if (process.env.TV_LIVE_DEBUG_DIR) void appendFile(join(process.env.TV_LIVE_DEBUG_DIR, "electron.log"), chunk).catch(() => {})
  })
  const stopped = new Promise(resolveExit => { app.once("error", resolveExit); app.once("exit", resolveExit) })
  /** @type {import("playwright").Browser | undefined} */
  let browser
  /** @type {Awaited<ReturnType<typeof connectMain>> | undefined} */
  let main
  /** @type {unknown[]} */
  const flowErrors = []
  /** @type {string[]} */
  const opened = []
  let watching = true
  /** @type {Promise<void> | undefined} */
  let watcher
  const stop = async () => {
    watching = false
    await watcher?.catch(() => {})
    main?.close()
    await browser?.close().catch(() => {})
    if (app.pid) {
      try { process.kill(-app.pid, "SIGKILL") } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ESRCH") throw error
      }
    }
    await stopped
    // Electron's helper processes can keep the inherited pipe open; release it so the recorder can exit.
    app.stderr?.destroy()
    app.unref()
    await rm(profile, { force: true, recursive: true })
  }
  try {
    /** @param {RegExp} pattern @param {string} label */
    const endpoint = async (pattern, label) => {
      for (let i = 0; i < 300 && app.exitCode === null; i++) {
        signal.throwIfAborted()
        const url = pattern.exec(stderr)?.[1]
        if (url) return url
        await delay(100)
      }
      throw new Error("Could not start live Electron " + label + ".\n" + stderr.trim())
    }
    main = await connectMain(await endpoint(/Debugger listening on (ws:\/\/127\.0\.0\.1:[^\s]+)/, "inspector"))
    for (let i = 0; i < 100 && !await main.evaluate("Boolean(process.getBuiltinModule)"); i++) await delay(50)
    await main.evaluate(`(${installLiveMain.toString()})(); true`)
    browser = await chromium.connectOverCDP(await endpoint(/DevTools listening on (ws:\/\/127\.0\.0\.1:[^\s]+)/, "CDP"), { timeout: 30_000 })
    const [context] = browser.contexts()
    if (!context) throw new Error("Built TenuVault did not expose a browser context.")
    await context.addInitScript({ content: buildOverlayInitScript({
      tenantId: lab.tenantId, tenantName: identity.tenantName, userEmail: lab.upn, userDisplayName: identity.adminDisplayName,
      verifiedDomains: identity.verifiedDomains, domainPrefixes: identity.domainPrefixes, maskGuids: true,
    }) })
    // Member names become a neutral placeholder (the overlay only knows one person alias), and the tenant's
    // avatar initials, a text node of their own, become Contoso's.
    const initials = identity.tenantName.split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0]?.toUpperCase() ?? "").join("")
    await context.addInitScript(({ names, initials }) => {
      const pattern = names.length ? new RegExp(names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length).join("|"), "g") : undefined
      const scrub = (/** @type {Node} */ root) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        for (let node = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode(); node; node = walker.nextNode()) {
          const text = /** @type {Text} */ (node)
          if (initials.length === 2 && text.data.trim() === initials) text.data = text.data.replace(initials, "CO")
          if (pattern?.test(text.data)) text.data = text.data.replace(pattern, "Contoso User")
          if (pattern) pattern.lastIndex = 0
        }
      }
      new MutationObserver(records => records.forEach(record => {
        if (record.type === "characterData") scrub(record.target)
        else record.addedNodes.forEach(scrub)
      })).observe(document, { childList: true, subtree: true, characterData: true })
      document.addEventListener("DOMContentLoaded", () => scrub(document.body))
    }, { names: identity.peopleNames, initials })
    await context.addInitScript(() => {
      const style = document.createElement("style")
      style.textContent = "*, *::before, *::after { caret-color: transparent !important; scroll-behavior: auto !important; }"
      const mount = () => document.documentElement.append(style)
      if (document.documentElement) mount()
      else document.addEventListener("DOMContentLoaded", mount, { once: true })
    })
    const page = context.pages().find(candidate => !candidate.url().startsWith("devtools:")) ?? await context.waitForEvent("page", { timeout: 30_000 })
    page.setDefaultTimeout(20_000)
    // The init scripts apply from the next document; reload so the first screen is masked as well.
    await page.reload({ waitUntil: "domcontentloaded" })
    const inspector = main
    watcher = (async () => {
      while (watching) {
        const urls = /** @type {string[]} */ (await inspector.evaluate("globalThis.__tvOpened.splice(0)").catch(() => []))
        for (const url of urls) {
          opened.push(url)
          if (!isMicrosoftSignIn(url)) { log("The app opened a link outside Microsoft sign-in; left closed."); continue }
          log("Completing a Microsoft sign-in page for the app.")
          await completeMicrosoftFlow(url, lab, { log }).catch(error => { flowErrors.push(error); log(String(error)) })
        }
        await delay(400)
      }
    })()
    const electronVersion = /** @type {string} */ (await main.evaluate("process.versions.electron"))
    /** @type {Promise<void> | undefined} */
    let closing
    return {
      page, electronVersion, lab, identity, opened, log,
      assertNoUnexpectedCalls: async () => {
        if (flowErrors.length) throw flowErrors[0]
      },
      show: async () => { await inspector.evaluate("globalThis.__tvShowLive(); true") },
      close: () => { closing ??= stop(); return closing },
    }
  } catch (error) {
    await stop()
    throw new Error(String(error) + (stderr.trim() ? "\nElectron output:\n" + stderr.trim().slice(-4000) : ""), { cause: error })
  }
}

/**
 * Connects the lab tenant from the Welcome screen and finishes onboarding with an encrypted local first backup.
 * Pass `clientId` to sign in through an existing app registration instead of the TenuVault app.
 * @param {LiveHost} host @param {{ clientId?: string, licensed?: boolean, firstBackupTimeoutMs?: number }} [options]
 */
export async function onboardLabTenant(host, { clientId, licensed = false, firstBackupTimeoutMs = 600_000 } = {}) {
  const { page } = host
  if (licensed && !host.lab.appClientId && !host.lab.licenseKey) throw new Error("This scenario needs Pro: set TV_VIDEO_CLIENT_ID (the lab registration with the organization license) or TV_VIDEO_LICENSE_KEY.")
  await startLabSignIn(host, { clientId: clientId ?? (licensed && !host.lab.licenseKey ? host.lab.appClientId : undefined) })
  await page.getByRole("heading", { name: "Where should backups go?" }).waitFor({ timeout: 180_000 })
  await page.evaluate(() => { Reflect.deleteProperty(window, "__tvKeepInputs") })
  await page.getByRole("button", { name: /^This device, encrypted/ }).click()
  await page.getByRole("button", { name: "Start first backup", exact: true }).click()
  await page.getByRole("heading", { name: "Your first backup is done" }).waitFor({ timeout: firstBackupTimeoutMs })
  const noThanks = page.getByRole("button", { name: "No thanks", exact: true })
  if (await noThanks.isVisible()) await noThanks.click()
  await page.getByRole("button", { name: "Go to dashboard", exact: true }).click()
  await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor({ timeout: 60_000 })
  // The tenant's name arrives after onboarding; until then the switcher says "New tenant".
  const named = page.locator('aside button[aria-label^="Switch tenant. Current: Contoso"]')
  await retry(() => named.waitFor({ timeout: 20_000 }), {
    attempts: 4, delayMs: 0, onRetry: () => page.reload({ waitUntil: "domcontentloaded" }).then(() => undefined),
  })
  if (licensed && host.lab.licenseKey) await activateLicense(host)
  if (licensed) await expectPro(host)
}

/** Fails before recording when the lab tenant is not on Pro or MSP. @param {LiveHost} host */
async function expectPro({ page }) {
  await retry(async () => {
    const status = await page.evaluate(() => /** @type {{ tenuvault: { license: { status: () => Promise<any> } } }} */ (/** @type {unknown} */ (window)).tenuvault.license.status())
    const tenant = status?.tenants?.[0]
    if (tenant?.entitled && tenant.plan !== "community") return
    throw new Error("The lab tenant is not licensed for Pro: " + (tenant?.message ?? tenant?.trialRefusal ?? "no entitlement"))
  }, { attempts: 20, delayMs: 1500 })
}

/** Starts the first sign-in; the watcher completes the Microsoft pages. @param {LiveHost} host @param {{ clientId?: string }} options */
export async function startLabSignIn({ page, lab }, { clientId }) {
  await page.getByText("Welcome to TenuVault").waitFor({ timeout: 60_000 })
  await page.getByRole("button", { name: "Connect your tenant", exact: true }).click()
  if (clientId) {
    await page.getByRole("button", { name: "Choose Your own app registration", exact: true }).click()
    const alternate = page.getByText("Can't sign in as an admin here?", { exact: true })
    if (await alternate.isVisible()) await alternate.click()
    await page.getByRole("button", { name: "I already have an app registration", exact: true }).click()
    await page.evaluate(() => { Reflect.set(window, "__tvKeepInputs", true) })
    await page.locator("#tenant").fill(lab.tenantId)
    await page.locator("#clientId").fill(clientId)
  } else {
    await page.getByRole("button", { name: "Choose TenuVault app", exact: true }).click()
  }
  await page.getByRole("button", { name: "Sign in with Microsoft", exact: true }).first().click()
}

/**
 * Accepts the once-per-tenant change disclaimer before recording, for scenarios whose subject is not the
 * first change. FV-06 shows it on screen instead.
 * @param {LiveHost} host
 */
export async function acceptChangeDisclaimer({ page, lab }) {
  await page.evaluate(tenantId => /** @type {{ tenuvault: { disclaimer: { accept: (ids: string[]) => Promise<unknown> } } }} */ (/** @type {unknown} */ (window)).tenuvault.disclaimer.accept([tenantId]), lab.tenantId)
}

/** Adds the Pro key through the License API, before recording. @param {LiveHost} host */
export async function activateLicense({ page, lab }) {
  if (!lab.licenseKey) throw new Error("This scenario needs a Pro license: set TV_VIDEO_LICENSE_KEY.")
  const status = await page.evaluate(key => /** @type {{ tenuvault: { license: { setKey: (key: string) => Promise<any> } } }} */ (/** @type {unknown} */ (window)).tenuvault.license.setKey(key), lab.licenseKey)
  const tenant = status?.tenants?.[0]
  if (!tenant?.entitled || tenant.plan === "community") throw new Error("The license key did not license the lab tenant: " + (tenant?.message ?? status?.keyMessage ?? "no entitlement"))
}

/**
 * @typedef {{
 *   spec: ScenarioSpec, outputDir: string, signal?: AbortSignal,
 *   setup?: (context: { lab: LabCredentials }) => Promise<unknown>,
 *   prepare: (host: LiveHost, setup: unknown) => Promise<void>,
 *   runSteps: (context: CaptureContext & { host: LiveHost, setup: unknown }) => Promise<void>,
 *   cleanup?: (context: { lab: LabCredentials, setup: unknown, log: (line: string) => void }) => Promise<void>,
 * }} LiveDesktopOptions
 */

/**
 * Opens a live host, shows the window, runs scenario preparation, and closes the host if any step throws.
 * @template {{ show: () => Promise<void>, close: () => Promise<void>, page: { evaluate: (fn: () => string) => Promise<string> } }} Host
 * @param {{
 *   open: () => Promise<Host>,
 *   prepare: (host: Host, setup: unknown) => Promise<void>,
 *   prepared: unknown,
 *   log: (line: string) => void,
 * }} options
 * @returns {Promise<Host>}
 */
export async function openPreparedLiveHost({ open, prepare, prepared, log }) {
  const host = await open()
  try {
    await host.show()
    log("Preparing the app before recording.")
    await prepare(host, prepared)
    log("Prepared. Recording starts.")
    if (process.env.TV_LIVE_DEBUG) log("DEBUG page text: " + (await host.page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 1500))
    return host
  } catch (error) {
    await host.close().catch(() => {})
    throw error
  }
}

/** Records a live desktop scenario in the lab tenant, with setup before and cleanup after, always. @param {LiveDesktopOptions} options */
export async function captureLiveDesktopScenario({ spec, outputDir, signal, setup, prepare, runSteps, cleanup }) {
  const lab = labCredentials()
  const identity = await labIdentity(lab)
  const log = (/** @type {string} */ line) => console.log(`[${spec.id}] ${line}`)
  /** @type {unknown} */
  let prepared
  /** @type {LiveHost | undefined} */
  let host
  try {
    prepared = await setup?.({ lab })
    return await captureHostScenario({
      spec, outputDir, signal, mode: "live", clockSeed: new Date().toISOString(),
      openHost: async (display, hostSignal) => {
        host = await openPreparedLiveHost({
          open: () => openLiveElectron(display, { lab, identity, signal: hostSignal, log }),
          prepare,
          prepared,
          log,
        })
        return host
      },
      runSteps: async context => {
        try {
          await runSteps({ ...context, host: /** @type {LiveHost} */ (host), setup: prepared })
        } catch (error) {
          // The page carries the overlay, so this still shows Contoso values only. It sits next to the
          // capture folder, outside the walkthrough that publish reads.
          await context.page.screenshot({ path: join(outputDir, "..", "live-failure.png") }).catch(() => {})
          throw error
        }
      },
    })
  } finally {
    if (cleanup) {
      log("Cleaning up lab objects.")
      await cleanup({ lab, setup: prepared, log }).catch(error => { log("Cleanup failed: " + String(error)); throw error })
    }
  }
}

/** Waits for a live operation between steps, so the editor never exports the wait. @param {Page} page @param {() => Promise<boolean>} done @param {number} timeoutMs @param {string} label */
export async function waitBetweenSteps(page, done, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await done()) return
    await page.waitForTimeout(1000)
  }
  throw new Error("Timed out waiting for " + label + ".")
}

/** Runs a manual backup of everything except apps before recording, and waits until it has finished. @param {LiveHost} host */
export async function runAppBackup({ page }) {
  await page.evaluate(() => { location.hash = "#/portal/backup?tab=backup" })
  await page.getByRole("heading", { name: "Backup Timeline" }).waitFor({ timeout: 30_000 })
  await page.getByRole("button", { name: "Run Backup", exact: true }).first().click()
  const dialog = page.locator('[role="dialog"]')
  await dialog.getByRole("radio", { name: /^Everything except apps/ }).click()
  await dialog.getByRole("button", { name: "Start backup", exact: true }).click()
  await page.waitForTimeout(3000)
  await waitBetweenSteps(page, async () => !await dialog.count() || !/in progress|Starting|Reading/.test(await dialog.innerText().catch(() => "")), 600_000, "the backup")
  // The progress dialog closes with Close or Done, or is already gone when the backup finished quickly.
  const close = dialog.getByRole("button", { name: /^(Close|Done)$/ }).first()
  if (await dialog.count() && await close.isVisible().catch(() => false)) await close.click()
  if (await dialog.count()) await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden", timeout: 10_000 })
}
