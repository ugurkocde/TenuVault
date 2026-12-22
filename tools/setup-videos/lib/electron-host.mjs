import { execFile, spawn } from "node:child_process"
import { access, link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { chromium } from "playwright"
import { assertExpectedCaptureText, watchCaptureState } from "./capture-state.mjs"
import { assertValidScenarioContract, validateCaptureManifest } from "./contract.mjs"
import { clampRect, expandRect, isOpaqueFill, isRect, MissingMandatoryMaskError, scanTextForLeaks } from "./redaction.mjs"
import { getTheme, resolvePinnedFonts } from "./theme-tokens.mjs"
import { sha256File } from "./timeline-editor.mjs"
import { computeAppBuildIdentity, verifyMediaToolchain } from "./toolchain.mjs"

/** @import { Browser, BrowserContext, Frame, Locator, Page } from "playwright" */
/** @import { CaptureManifest, CapturedMarker, FocusAnchor, MaskAnchor, ReadyAnchor, Rect, ResolvedMask, ScenarioSpec, StepCapture } from "../types.ts" */
/** @typedef {{ kind: "ipc" | "api" | "network", target: string }} UnexpectedCall */
/** @typedef {(...args: unknown[]) => unknown} IpcHandler */
/** @typedef {{ path: string, method?: string, body?: Uint8Array }} FixtureRequest */
/** @typedef {(request: FixtureRequest) => unknown} ApiHandler */
/** @typedef {{ ipcHandlers: Record<string, IpcHandler>, apiRoutes: Record<string, ApiHandler>, storage: Map<string, string> }} FixtureHandlers */
/** @typedef {{
 *   clockSeed: string, hash: string, replacements: {
 *     tenantId: string, tenantName: string, userEmail: string, userDisplayName: string, verifiedDomains: string[],
 *   }, install: () => FixtureHandlers,
 * }} FixtureBundle */
/** @typedef {{
 *   page: Page, step: (id: string, prepare?: () => Promise<void>, perform?: () => Promise<void>) => Promise<void>,
 *   click: (locator: Locator, note: string) => Promise<void>,
 *   observe: (options?: { focus?: boolean }) => Promise<void>,
 * }} CaptureContext */

export const repoRoot = resolve(import.meta.dirname, "../../..")
const desktopRequire = createRequire(join(repoRoot, "package.json"))
const videoRequire = createRequire(import.meta.url)
const exec = promisify(execFile)
// These FV-01 helpers predate checkJs. Declare the interfaces used by the fixture path.
const { buildOverlayInitScript, smoothClick } = /** @type {{
  buildOverlayInitScript: (config: FixtureBundle["replacements"]) => string,
  smoothClick: (page: Page, locator: Locator, options: {
    before: number, after: number, onArrive?: (target: { rect: Rect, point: { x: number, y: number } }) => Promise<unknown> | undefined,
  }) => Promise<void>,
}} */ (videoRequire("./overlay.mjs"))
const { WIDTH, HEIGHT, findVideoTools, startDisplay, startRecording } = /** @type {{
  WIDTH: number, HEIGHT: number,
  findVideoTools: () => Promise<{ ffmpeg: string, ffprobe: string }>,
  startDisplay: () => Promise<{ display: string, env: NodeJS.ProcessEnv, stop: () => Promise<void> }>,
  startRecording: (options: { display: string, env: NodeJS.ProcessEnv, fps: number, outputPath: string, ffmpeg: string, trackFrames: true }) =>
    Promise<{ stop: () => Promise<void>, waitForFrame: (timeoutMs?: number) => Promise<number> }>,
}} */ (videoRequire("./recorder.mjs"))
export { findVideoTools }
const FPS = 30
const blockedRequest = /^(?!file:|data:|blob:|devtools:|about:)/i

// The two debuggers only accept inbound connections. Landlock blocks every outbound TCP
// connect, including Node clients that bypass Chromium. Seccomp denies IP datagram/raw sockets.
const offlineLauncher = String.raw`
import ctypes as c
import errno, os, platform, socket, sys

if platform.machine() not in ("x86_64", "aarch64"):
    sys.exit("Offline Electron confinement requires Linux x86_64 or aarch64.")
libc = c.CDLL(None, use_errno=True)
libc.syscall.restype = c.c_long
def checked(result, operation):
    if result < 0:
        raise OSError(c.get_errno(), operation)
    return result

abi = libc.syscall(444, 0, 0, 1)
if abi < 4:
    sys.exit("Offline Electron confinement requires Landlock ABI 4 or newer.")
tcp_connect = c.c_uint64(1 << 1)
class Ruleset(c.Structure):
    _fields_ = [("fs", c.c_uint64), ("net", c.c_uint64)]
rules = Ruleset(0, tcp_connect.value)
fd = checked(libc.syscall(444, c.byref(rules), c.sizeof(rules), 0), "landlock_create_ruleset")
checked(libc.prctl(38, 1, 0, 0, 0), "PR_SET_NO_NEW_PRIVS")
checked(libc.syscall(446, fd, 0), "landlock_restrict_self")
os.close(fd)

seccomp = c.CDLL("libseccomp.so.2")
seccomp.seccomp_init.restype = c.c_void_p
seccomp.seccomp_rule_add_array.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint, c.c_void_p]
seccomp.seccomp_load.argtypes = [c.c_void_p]
seccomp.seccomp_release.argtypes = [c.c_void_p]
class Compare(c.Structure):
    _fields_ = [("arg", c.c_uint), ("op", c.c_int), ("a", c.c_uint64), ("b", c.c_uint64)]
ctx = seccomp.seccomp_init(0x7fff0000)
if not ctx:
    sys.exit("Could not initialize the offline socket filter.")
def deny(name, *comparisons):
    call = seccomp.seccomp_syscall_resolve_name(name.encode())
    args = (Compare * len(comparisons))(*comparisons)
    result = seccomp.seccomp_rule_add_array(ctx, 0x00050000 | errno.EACCES, call, len(args), args)
    if result < 0:
        raise OSError(-result, name)

# Linux socket types occupy the low four bits. Allow stream sockets for inspector/CDP,
# and Unix and netlink sockets for local desktop services.
for family in (socket.AF_INET, socket.AF_INET6):
    for kind in range(16):
        if kind != socket.SOCK_STREAM:
            deny("socket", Compare(0, 4, family, 0), Compare(1, 7, 15, kind))
allowed = sorted((socket.AF_UNIX, socket.AF_INET, socket.AF_INET6, socket.AF_NETLINK))
for low, high in zip([-1] + allowed, allowed):
    for family in range(low + 1, high):
        deny("socket", Compare(0, 4, family, 0))
deny("socket", Compare(0, 6, allowed[-1], 0))
deny("io_uring_setup")
result = seccomp.seccomp_load(ctx)
if result < 0:
    raise OSError(-result, "seccomp_load")
seccomp.seccomp_release(ctx)
os.execv(sys.argv[1], sys.argv[1:])
`

/** @param {Record<string, IpcHandler>} ipcHandlers @param {Record<string, ApiHandler>} apiRoutes */
export function createStrictFixtureDispatcher(ipcHandlers, apiRoutes) {
  /** @type {UnexpectedCall[]} */
  const unexpectedCalls = []
  /** @param {"ipc" | "api"} kind @param {string} target */
  const unexpected = (kind, target) => {
    unexpectedCalls.push({ kind, target })
    throw new Error(kind === "ipc"
      ? "Unexpected IPC channel in offline fixture: " + target
      : "Unexpected API route in offline fixture: " + target)
  }
  return {
    unexpectedCalls,
    /** @param {FixtureRequest} request */
    dispatchApi(request) {
      const path = typeof request?.path === "string" ? request.path : "<invalid path>"
      if (!Object.hasOwn(apiRoutes, path)) return unexpected("api", path)
      return apiRoutes[path](request)
    },
    /** @param {string} channel @param {...unknown} args */
    dispatchIpc(channel, ...args) {
      if (channel === "api") return this.dispatchApi(/** @type {FixtureRequest} */ (args[0]))
      if (!Object.hasOwn(ipcHandlers, channel)) return unexpected("ipc", channel)
      return ipcHandlers[channel](...args)
    },
  }
}

export class MissingReadyEventError extends Error {
  /** @param {string} target @param {unknown} cause */
  constructor(target, cause) {
    super("Capture readiness failed for " + target, { cause })
    this.name = "MissingReadyEventError"
  }
}

/** @param {Page} page @param {ReadyAnchor} anchor */
export async function waitForReady(page, anchor) {
  const { selector, role, text, timeoutMs, stableMs = 250, dismissHover } = anchor
  const label = selector ?? role?.name ?? role?.role ?? text ?? "ready anchor"
  const locator = selector ? page.locator(selector) : role
    ? page.getByRole(/** @type {Parameters<Page["getByRole"]>[0]} */ (role.role), { name: role.name, exact: true })
    : page.getByText(text ?? "", { exact: true })
  const forbidden = [...new Set([".animate-spin", '[aria-busy="true"]', ...(anchor.forbidSelectors ?? [])])].join(", ")
  const deadline = performance.now() + timeoutMs
  try {
    if (dismissHover) await page.mouse.move(8, 8)
    await locator.first().waitFor({ state: "visible", timeout: Math.max(1, deadline - performance.now()) })
    for (;;) {
      if (await page.locator(forbidden).count() === 0) {
        await delay(stableMs)
        if (await locator.first().isVisible() && await page.locator(forbidden).count() === 0) return
      }
      if (performance.now() >= deadline) throw new Error("Anchor did not settle with zero matches for " + forbidden)
      await delay(50)
    }
  } catch (error) {
    throw new MissingReadyEventError(label, error)
  }
}

/** @param {Rect} rect */
function pixelRect(rect) {
  const x = Math.floor(rect.x)
  const y = Math.floor(rect.y)
  return clampRect({ x, y, width: Math.ceil(rect.x + rect.width) - x, height: Math.ceil(rect.y + rect.height) - y }, WIDTH, HEIGHT)
}

/** @param {Page} page @param {FocusAnchor} anchor */
export async function measureFocusRect(page, anchor) {
  const target = anchor.selector ? page.locator(anchor.selector).first() : undefined
  const rect = (target && await target.count() ? await target.boundingBox({ timeout: 1000 }) : null) ?? anchor.fallbackRect
  if (!rect) return undefined
  const result = pixelRect(rect)
  return isRect(result) ? result : undefined
}

/** @param {Page} page @param {MaskAnchor[]} anchors @param {string} defaultFill @returns {Promise<ResolvedMask[]>} */
export async function measureMaskRects(page, anchors, defaultFill) {
  /** @type {ResolvedMask[]} */
  const masks = []
  for (const anchor of anchors) {
    const locator = page.locator(anchor.selector)
    const matches = anchor.allowMultiple ? await locator.all() : (await locator.count() ? [locator.first()] : [])
    const fill = anchor.fill ?? defaultFill
    if (!isOpaqueFill(fill)) throw new Error("Mask must use an opaque fill: " + anchor.id)
    /** @type {ResolvedMask[]} */
    const resolved = []
    for (const match of matches) {
      if (!await match.isVisible()) continue
      const box = await match.boundingBox({ timeout: 1000 })
      const visible = box && clampRect(box, WIDTH, HEIGHT)
      if (!visible || !visible.width || !visible.height) continue
      if (!isRect(visible, 4)) {
        if (anchor.required) throw new MissingMandatoryMaskError(anchor.id, "visible DOM target is smaller than 4 pixels")
        continue
      }
      const rect = pixelRect(expandRect(box, anchor.padding ?? 4, WIDTH, HEIGHT))
      resolved.push({ id: anchor.id, selector: anchor.selector, required: anchor.required, reason: anchor.reason, rect, fill })
    }
    if (!resolved.length && anchor.required) throw new MissingMandatoryMaskError(anchor.id, "no visible DOM target for " + anchor.selector)
    masks.push(...resolved)
  }
  return masks
}

/** @param {Page | Frame} page */
export function collectDomAuditText(page) {
  return page.evaluate(() => {
    /** @type {Set<string>} */
    const values = new Set()
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    /** @param {string | null} value */
    const add = value => { if (value?.trim()) values.add(value.trim()) }
    while (walker.nextNode()) {
      const node = walker.currentNode
      const element = node instanceof Element ? node : node.parentElement
      if (!element || element.closest("script, style, template") || !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
      if (node instanceof Element) {
        add(node.getAttribute("title"))
        add(node.getAttribute("aria-label"))
      } else {
        const range = document.createRange()
        range.selectNodeContents(node)
        const box = range.getBoundingClientRect()
        if (box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight) {
          add(node.textContent)
        }
      }
    }
    return [...values]
  })
}

/** @param {string} expression @param {WebSocket} socket @param {number} id */
function evaluate(expression, socket, id) {
  return new Promise((resolveResult, reject) => {
    const timeout = setTimeout(() => {
      socket.removeEventListener("message", receive)
      reject(new Error("Electron main inspector evaluation timed out."))
    }, 10_000)
    /** @param {MessageEvent} event */
    function receive(event) {
      const message = JSON.parse(String(event.data))
      if (message.id !== id) return
      clearTimeout(timeout)
      socket.removeEventListener("message", receive)
      const error = message.error?.message ?? message.result?.exceptionDetails?.exception?.description
        ?? message.result?.exceptionDetails?.text
      if (error) reject(new Error("Electron main fixture: " + error))
      else resolveResult(message.result?.result?.value)
    }
    socket.addEventListener("message", receive)
    socket.send(JSON.stringify({
      id, method: "Runtime.evaluate", params: { expression, returnByValue: true },
    }))
  })
}

/** @param {string} url */
export async function connectMain(url) {
  const socket = new WebSocket(url)
  try {
    await new Promise((resolveConnection, reject) => {
      const timeout = setTimeout(() => reject(new Error("Electron main inspector connection timed out.")), 10_000)
      socket.addEventListener("open", () => { clearTimeout(timeout); resolveConnection(undefined) }, { once: true })
      socket.addEventListener("error", () => { clearTimeout(timeout); reject(new Error("Electron main inspector connection failed.")) }, { once: true })
    })
  } catch (error) {
    socket.close()
    throw error
  }
  let id = 0
  return { close: () => socket.close(), evaluate: (/** @type {string} */ expression) => evaluate(expression, socket, ++id) }
}

/**
 * This function is serialized into the main inspector. Keep all dependencies explicit.
 * @param {() => FixtureHandlers} install
 * @param {typeof createStrictFixtureDispatcher} createDispatcher
 * @param {string} hash @param {string} blankPath
 */
function installMain(install, createDispatcher, hash, blankPath) {
  /** @type {{ ipcMain: typeof import("electron").ipcMain & { _invokeHandlers: Map<string, unknown> }, app: typeof import("electron").app, session: typeof import("electron").session, BrowserWindow: typeof import("electron").BrowserWindow }} */
  const { ipcMain, app, session, BrowserWindow } = process.getBuiltinModule("module").createRequire(process.cwd() + "/package.json")("electron")
  const globals = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (globalThis))
  const { ipcHandlers, apiRoutes, storage } = install()
  // Fixtures start in a local profile with hosted settings sync off.
  ipcHandlers["hostedSettings:ready"] ??= () => undefined
  ipcHandlers["hostedSettings:state"] ??= tenantId => ({ tenantId, enabled: false, sharing: false, phase: "idle" })
  ipcHandlers["hostedSettings:onboarding"] ??= () => ({})
  const dispatcher = createDispatcher(ipcHandlers, apiRoutes)
  globals.__tvUnexpectedCalls = dispatcher.unexpectedCalls
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = channel => handle(channel, async (_event, ...args) => {
    if (channel !== "api") return dispatcher.dispatchIpc(channel, ...args)
    let payload
    let status = 200
    try {
      payload = await dispatcher.dispatchIpc(channel, ...args)
    } catch (error) {
      status = 500
      payload = { error: error instanceof Error ? error.message : String(error) }
    }
    return {
      status, statusText: status === 200 ? "OK" : "Internal Server Error",
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify(payload)),
    }
  })
  const registeredChannels = Array.from(ipcMain._invokeHandlers.keys())
  for (const channel of registeredChannels) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, () => undefined)
  }

  const on = ipcMain.on.bind(ipcMain)
  ipcMain.removeAllListeners("storage:getSync")
  on("storage:getSync", (event, key) => { event.returnValue = typeof key === "string" ? storage.get(key) ?? null : null })
  ipcMain.on = (channel, listener) => channel === "storage:getSync" ? ipcMain : on(channel, listener)

  // Deny renderer requests even before CDP routing is attached. Request URLs can contain
  // query values, so record only the origin (or protocol for opaque URLs).
  void app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((request, callback) => {
      const { protocol, origin } = new URL(request.url)
      const blocked = !["file:", "data:", "blob:", "devtools:", "about:"].includes(protocol)
      if (blocked) dispatcher.unexpectedCalls.push({ kind: "network", target: origin === "null" ? protocol : origin })
      callback({ cancel: blocked })
    })
  })

  /** @type {() => void} */
  let release = () => {}
  const readyToLoad = new Promise(resolveLoad => { release = () => resolveLoad(undefined) })
  const loadFile = BrowserWindow.prototype.loadFile
  BrowserWindow.prototype.loadFile = async function (path, options) {
    this.removeMenu()
    this.setBounds({ x: 0, y: 0, width: 1920, height: 1080 })
    const contents = this.webContents
    const send = contents.send.bind(contents)
    contents.send = (channel, ...args) => {
      if (channel === "license:changed") {
        // The real main process refreshes its empty offline profile after startup.
        // Keep push notifications consistent with the fixture's license:status reply.
        send(channel, dispatcher.dispatchIpc("license:status"))
      } else {
        send(channel, ...args)
      }
    }
    contents.setWindowOpenHandler(({ url }) => {
      const { origin, protocol } = new URL(url)
      dispatcher.unexpectedCalls.push({ kind: "network", target: origin === "null" ? protocol : origin })
      return { action: "deny" }
    })
    await loadFile.call(this, blankPath)
    await readyToLoad
    return loadFile.call(this, path, { ...options, hash })
  }
  globals.__tvReleaseRenderer = release
  globals.__tvShowFixture = () => {
    const [window] = BrowserWindow.getAllWindows()
    window.setKiosk(true)
    window.show()
    window.setContentSize(1920, 1080)
    window.focus()
  }
}

/** @param {{env: NodeJS.ProcessEnv}} display @param {string} profile */
export async function buildFixtureEnvironment(display, profile) {
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", DISPLAY: display.env.DISPLAY, XAUTHORITY: display.env.XAUTHORITY,
    LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TZ: "UTC",
    HOME: join(profile, "home"), XDG_CONFIG_HOME: join(profile, "config"),
    XDG_CACHE_HOME: join(profile, "cache"), TMPDIR: join(profile, "tmp"),
  }
  await Promise.all([env.HOME, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, env.TMPDIR].map(path => mkdir(path)))
  return env
}

/** @param {BrowserContext} context @param {FixtureBundle} fixture */
async function installRenderer(context, fixture) {
  await context.addInitScript({ content: buildOverlayInitScript(fixture.replacements) })
  await context.addInitScript(({ clockSeed }) => {
    const native = Date
    const seeded = native.parse(clockSeed)
    const offset = seeded - native.now()
    const now = () => native.now() + offset
    globalThis.Date = new Proxy(native, {
      apply: () => new native(now()).toString(),
      construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
      get: (target, key, receiver) => key === "now" ? now : Reflect.get(target, key, receiver),
    })
    const style = document.createElement("style")
    style.textContent = "*, *::before, *::after { caret-color: transparent !important; scroll-behavior: auto !important; transition-duration: 0s !important; animation-duration: 0s !important; }"
    const mount = () => document.documentElement.append(style)
    if (document.documentElement) mount()
    else document.addEventListener("DOMContentLoaded", mount, { once: true })
  }, { clockSeed: fixture.clockSeed })
}

/** @param {{env: NodeJS.ProcessEnv}} display @param {FixtureBundle} fixture @param {AbortSignal} [signal] */
export async function openFixtureElectron(display, fixture, signal) {
  signal?.throwIfAborted()
  if (process.platform !== "linux") throw new Error("Offline Electron capture requires Linux.")
  if (!Number.isFinite(Date.parse(fixture.clockSeed))) throw new Error("Fixture clockSeed must be a valid ISO date.")
  const electron = desktopRequire("electron")
  const appEntry = join(repoRoot, "out/main/index.js")
  await Promise.all([access(electron), access(appEntry)])
  const profile = await mkdtemp(join(tmpdir(), "tenuvault-fixture-"))
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let child
  let stderr = ""
  /** @type {Promise<unknown> | undefined} */
  let stopped
  /** @type {Browser | undefined} */
  let browser
  /** @type {Awaited<ReturnType<typeof connectMain>> | undefined} */
  let main
  /** @type {UnexpectedCall[]} */
  const networkCalls = []
  const stop = async () => {
    main?.close()
    try {
      await browser?.close().catch(() => {})
      if (child && stopped) {
        const pid = child.pid
        if (pid) {
          try { process.kill(-pid, "SIGKILL") } catch (error) {
            if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ESRCH") throw error
          }
        }
        await stopped
      }
    } finally {
      await rm(profile, { force: true, recursive: true })
    }
  }
  try {
    const env = await buildFixtureEnvironment(display, profile)
    const launcher = join(profile, "bootstrap")
    await mkdir(launcher)
    const blankPath = join(launcher, "capture.html")
    await writeFile(blankPath, "<!doctype html><meta charset=utf-8><title>Fixture bootstrap</title>")
    const { name, version, productName } = desktopRequire("./package.json")
    await writeFile(join(launcher, "package.json"), JSON.stringify({ name, version, productName, main: "main.cjs" }))
    await writeFile(join(launcher, "main.cjs"), [
      `require("electron").app.setAppPath(${JSON.stringify(repoRoot)})`,
      `globalThis.__tvStartFixtureApp = () => { void import(${JSON.stringify(appEntry)}).catch(error => { console.error(error); process.exit(1) }) }`,
    ].join("\n"))
    signal?.throwIfAborted()
    const app = spawn("python3", ["-I", "-c", offlineLauncher, electron, launcher,
      "--hidden", "--no-sandbox", "--ozone-platform=x11", "--password-store=basic",
      "--proxy-server=http://127.0.0.1:1", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--disable-background-networking", "--disable-quic", "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0", "--inspect=127.0.0.1:0", `--user-data-dir=${join(profile, "user-data")}`,
    ], { cwd: repoRoot, env, detached: true, stdio: ["ignore", "ignore", "pipe"] })
    child = app
    app.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-16_384) })
    const appStopped = new Promise(resolveExit => {
      app.once("error", error => { stderr += error.message; resolveExit(undefined) })
      app.once("exit", resolveExit)
    })
    stopped = appStopped
    /** @param {RegExp} pattern @param {string} label */
    const readEndpoint = async (pattern, label) => {
      for (let i = 0; i < 150 && app.exitCode === null && !app.signalCode; i++) {
        signal?.throwIfAborted()
        const url = pattern.exec(stderr)?.[1]
        if (url) return url
        if (await Promise.race([appStopped.then(() => true), delay(100, false, { ref: false, signal })])) break
      }
      throw new Error("Could not start offline Electron " + label + ".\n" + stderr.trim())
    }
    main = await connectMain(await readEndpoint(/Debugger listening on (ws:\/\/127\.0\.0\.1:[^\s]+)/, "inspector"))
    for (let i = 0; i < 100; i++) {
      if (await main.evaluate('typeof globalThis.__tvStartFixtureApp === "function"')) break
      if (i === 99) throw new Error("Offline Electron bootstrap did not load.")
      await delay(50, undefined, { signal })
    }
    await main.evaluate(`(${installMain.toString()})(${fixture.install.toString()}, ${createStrictFixtureDispatcher.toString()}, ${JSON.stringify(fixture.hash)}, ${JSON.stringify(blankPath)}); globalThis.__tvStartFixtureApp(); true`)
    const chromiumUrl = await readEndpoint(/DevTools listening on (ws:\/\/127\.0\.0\.1:[^\s]+)/, "CDP")
    browser = await chromium.connectOverCDP(chromiumUrl, { timeout: 15_000 })
    const [context] = browser.contexts()
    if (!context) throw new Error("Built TenuVault did not expose a browser context.")
    const page = context.pages()[0] ?? await context.waitForEvent("page", { timeout: 15_000 })
    page.setDefaultTimeout(10_000)
    /** @type {string[]} */
    const rendererErrors = []
    page.on("pageerror", error => rendererErrors.push(error.message))
    await context.route("**/*", async route => {
      const url = new URL(route.request().url())
      if (blockedRequest.test(url.protocol)) {
        networkCalls.push({ kind: "network", target: url.origin === "null" ? url.protocol : url.origin })
        await route.abort("blockedbyclient")
      } else {
        await route.continue()
      }
    })
    await installRenderer(context, fixture)
    signal?.throwIfAborted()
    const inspector = main
    const getUnexpectedCalls = async () => {
      const calls = /** @type {UnexpectedCall[]} */ (await inspector.evaluate("globalThis.__tvUnexpectedCalls.slice()"))
      return [...calls, ...networkCalls]
    }
    const assertNoUnexpectedCalls = async () => {
      const calls = await getUnexpectedCalls()
      if (calls.length) throw new Error("Unexpected offline fixture calls: " + calls.map(call => call.kind + " " + call.target).join(", "))
      if (rendererErrors.length) throw new Error("Offline fixture renderer error: " + [...new Set(rendererErrors)].join(", "))
    }
    /** @type {Promise<void> | undefined} */
    let closing
    const close = () => {
      closing ??= assertNoUnexpectedCalls().finally(stop)
      return closing
    }
    await inspector.evaluate("globalThis.__tvReleaseRenderer(); true")
    await page.waitForURL(url => url.protocol === "file:" && url.hash === "#" + fixture.hash)
    await assertNoUnexpectedCalls()
    const electronVersion = /** @type {string} */ (await main.evaluate("process.versions.electron"))
    return { page, electronVersion, getUnexpectedCalls, assertNoUnexpectedCalls, close, show: async () => {
      await inspector.evaluate("globalThis.__tvShowFixture(); true")
      try {
        await page.waitForFunction(([width, height]) => devicePixelRatio === 1
          && innerWidth >= width - 1 && innerWidth <= width && innerHeight >= height - 1 && innerHeight <= height, [WIDTH, HEIGHT], { timeout: 2000 })
      } catch (error) {
        const size = await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio])
        const bounds = await inspector.evaluate('process.getBuiltinModule("module").createRequire(process.cwd() + "/package.json")("electron").BrowserWindow.getAllWindows()[0].getContentBounds()')
        throw new Error("Offline Electron did not reach the capture size: " + JSON.stringify({ size, bounds }), { cause: error })
      }
    } }
  } catch (error) {
    await stop()
    throw new Error(String(error) + (stderr.trim() ? "\nElectron output:\n" + stderr.trim() : ""), { cause: error })
  }
}

/** @param {Rect} a @param {Rect} b */
function unionRect(a, b) {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y }
}

/**
 * @typedef {{ spec: ScenarioSpec, fixture: FixtureBundle, runSteps: (context: CaptureContext) => Promise<void>,
 *   outputDir: string, signal?: AbortSignal }} CaptureOptions
 */
/**
 * A started app the capture runner records: the offline fixture app, or the live app signed in to a lab tenant.
 * @typedef {{ page: Page, electronVersion: string, assertNoUnexpectedCalls: () => Promise<void>,
 *   close: () => Promise<void>, show: () => Promise<void> }} CaptureHost
 * @typedef {{ spec: ScenarioSpec, runSteps: (context: CaptureContext) => Promise<void>, outputDir: string,
 *   signal?: AbortSignal, mode: "fixture" | "live", clockSeed: string,
 *   openHost: (display: { display: string, env: NodeJS.ProcessEnv }, signal: AbortSignal) => Promise<CaptureHost> }} HostCaptureOptions
 */

/** @param {CaptureOptions} options */
export function captureFixtureScenario({ fixture, ...options }) {
  return captureHostScenario({
    ...options, mode: "fixture", clockSeed: fixture.clockSeed,
    openHost: (display, signal) => openFixtureElectron(display, fixture, signal),
  })
}

/** Records a scenario's steps on any capture host. @param {HostCaptureOptions} options */
export async function captureHostScenario(options) {
  const controller = new AbortController()
  const interrupt = () => controller.abort(new Error("Capture interrupted."))
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)
  try {
    return await captureOnHost({ ...options, signal })
  } finally {
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
  }
}

/** @param {HostCaptureOptions & { signal: AbortSignal }} options */
async function captureOnHost({ spec, runSteps, outputDir, signal, mode, clockSeed, openHost }) {
  signal.throwIfAborted()
  assertValidScenarioContract(spec, { repoRoot })
  if (spec.mode !== mode) throw new Error("The " + mode + " capture runner requires " + mode + " mode.")
  const theme = getTheme(spec.theme)
  if (!("maskFillFfmpeg" in theme)) throw new Error("Desktop capture requires a writable theme.")
  const { ffmpeg, ffprobe } = await findVideoTools()
  const fonts = resolvePinnedFonts()
  const [toolchain, appBuild] = await Promise.all([
    verifyMediaToolchain({ ffmpeg, ffprobe, fonts, enforcePin: process.env.TV_VIDEO_ENFORCE_TOOLCHAIN_PIN === "1" }),
    computeAppBuildIdentity(repoRoot),
  ])
  signal.throwIfAborted()
  const out = resolve(outputDir)
  await mkdir(out, { recursive: true })
  const staged = await mkdtemp(join(out, ".capture-"))
  const sourceVideo = spec.slug + "-raw.mp4"
  const raw = join(staged, sourceVideo)
  const manifestName = "capture-manifest.json"
  const published = []
  try {
    const display = await startDisplay()
    /** @type {CaptureHost | undefined} */
    let host
    /** @type {Awaited<ReturnType<typeof startRecording>> | undefined} */
    let recording
    /** @type {CapturedMarker[]} */
    const markers = []
    /** @type {StepCapture[]} */
    const stepCaptures = []
    const audit = new Set()
    /** @type {string | undefined} */
    let currentStep
    const failures = []
    try {
      signal.throwIfAborted()
      host = await openHost(display, signal)
      signal.throwIfAborted()
      const { page, assertNoUnexpectedCalls } = host
      await host.show()
      await waitForReady(page, spec.steps[0].ready)
      const assertExpectedState = await watchCaptureState(page, spec.expectedDialogs ?? [], spec.expectedPrompts)
      await assertExpectedState()
      const capture = await startRecording({ display: display.display, env: display.env, fps: FPS, outputPath: raw, ffmpeg, trackFrames: true })
      recording = capture
      signal.throwIfAborted()
      /** @param {CapturedMarker["type"]} type @param {Partial<CapturedMarker>} [detail] */
      const mark = async (type, detail = {}) => {
        signal.throwIfAborted()
        const stepId = currentStep
        if (!stepId) throw new Error("Capture markers require an active step.")
        const captured = await capture.waitForFrame()
        await assertExpectedState()
        signal.throwIfAborted()
        const frame = type === "step-end" ? captured + 1 : captured
        markers.push({ ...detail, type, stepId, frame, timeSeconds: frame / FPS })
        return frame
      }
      /** @type {CaptureContext["observe"] | undefined} */
      let observeStep
      /** @type {CaptureContext} */
      const context = {
        page,
        click: async (locator, note) => {
          signal.throwIfAborted()
          if (currentStep) await mark("action", { note })
          await smoothClick(page, locator, {
            before: 80, after: 160,
            // The cursor is on the target here: record where it is so portrait cuts can frame the click.
            onArrive: target => currentStep ? mark("click", target) : undefined,
          })
          await assertNoUnexpectedCalls()
        },
        observe: options => {
          if (!observeStep) throw new Error("DOM observations require an active, ready step.")
          return observeStep(options)
        },
        step: async (id, prepare, perform) => {
          const step = spec.steps[stepCaptures.length]
          if (currentStep || step?.id !== id) throw new Error("Capture step is missing or out of scenario order: " + id)
          await assertNoUnexpectedCalls()
          currentStep = id
          await mark("step-start")
          await prepare?.()
          await waitForReady(page, step.ready)
          await assertNoUnexpectedCalls()
          // Give Chromium a paint opportunity before waiting for a fresh X11 sample. Busy CI runners
          // throttle animation frames on the Xvfb window, so allow well over the usual two frames.
          await page.waitForFunction(
            () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
            undefined, { timeout: 10_000 },
          )
          const readyFrame = await mark("ready", { readyOk: true, spinnerCount: 0 })
          /** @type {Rect | undefined} */
          let focusRect
          /** @type {ResolvedMask[]} */
          const masks = []
          observeStep = async ({ focus = true } = {}) => {
            signal.throwIfAborted()
            if (focus && step.focus) {
              const rect = await measureFocusRect(page, step.focus)
              if (!rect) throw new Error("No visible focus rectangle for step " + id)
              focusRect = focusRect ? unionRect(focusRect, rect) : rect
              await mark("focus", { rect })
            }
            const measured = await measureMaskRects(page, [...(spec.mandatoryMasks ?? []), ...(step.masks ?? [])], theme.maskFillFfmpeg)
            await mark("mask", { masks: measured })
            const anchors = [...(spec.mandatoryMasks ?? []), ...(step.masks ?? [])]
            for (const mask of measured) {
              const multiple = anchors.find(anchor => anchor.id === mask.id)?.allowMultiple
              const prior = masks.find(entry => entry.id === mask.id && (!multiple || (
                entry.rect.x === mask.rect.x && entry.rect.y === mask.rect.y
                && entry.rect.width === mask.rect.width && entry.rect.height === mask.rect.height
              )))
              if (prior) prior.rect = unionRect(prior.rect, mask.rect)
              else masks.push({ ...mask })
            }
            for (const line of await collectDomAuditText(page)) {
              assertExpectedCaptureText(line, spec.expectedPrompts)
              if (!scanTextForLeaks(line).ok) throw new Error("Capture DOM audit detected an unredacted value at step " + id)
              audit.add(line)
            }
          }
          await observeStep({ focus: false })
          await mark("action", { note: step.action })
          if (perform) await perform()
          await observeStep()
          const endFrame = await mark("step-end")
          observeStep = undefined
          currentStep = undefined
          await assertNoUnexpectedCalls()
          stepCaptures.push({ stepId: id, readyFrame, endFrame, readyVerified: true, spinnerCount: 0,
            focusRect, masks, resultProvenance: step.resultProvenance })
        },
      }
      /** @type {() => void} */
      let abort = () => {}
      const interrupted = new Promise((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener("abort", abort, { once: true })
      })
      try {
        signal.throwIfAborted()
        await Promise.race([runSteps(context), interrupted])
      } finally {
        signal.removeEventListener("abort", abort)
      }
      signal.throwIfAborted()
      await assertNoUnexpectedCalls()
      await recording.stop()
      await assertExpectedState()
      await host.close()
    } catch (error) {
      failures.push(error)
    }
    const cleanup = await Promise.allSettled([recording?.stop(), host?.close()])
    for (const result of cleanup) {
      if (result.status === "rejected" && !failures.some(error => String(error) === String(result.reason))) failures.push(result.reason)
    }
    await display.stop()
    signal.throwIfAborted()
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, failures.map(error => String(error)).join("\n"))
    if (!host) throw new Error("Electron capture did not start.")
    const [{ stdout }, sourceSha256] = await Promise.all([
      exec(ffprobe, ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
        "stream=nb_read_frames", "-of", "csv=p=0", raw], { signal }),
      sha256File(raw),
    ])
    signal.throwIfAborted()
    const totalFrames = Number(stdout.trim())
    for (const marker of markers) {
      if (marker.frame > (marker.type === "step-end" ? totalFrames : totalFrames - 1)) {
        throw new Error("Capture marker exceeds the decoded frame count for " + marker.stepId + ".")
      }
    }
    /** @type {CaptureManifest} */
    const manifest = {
      schemaVersion: 1, scenarioId: spec.id, mode: spec.mode, sourceVideo, sourceSha256,
      fps: FPS, width: WIDTH, height: HEIGHT, totalFrames, capturedAt: new Date().toISOString(),
      clockSeed, markers, stepCaptures, domAuditText: [...audit], appBuild,
      toolVersions: {
        node: process.version, electron: host.electronVersion, playwright: videoRequire("playwright/package.json").version,
        ffmpeg: toolchain.ffmpegVersion, ffprobe: toolchain.ffprobeVersion,
        ffmpegSha256: toolchain.ffmpegSha256, ffprobeSha256: toolchain.ffprobeSha256,
        toolchainPinned: String(toolchain.pinned),
        fontRegularSha256: fonts.regularSha256, fontBoldSha256: fonts.boldSha256,
      },
    }
    const validation = validateCaptureManifest(spec, manifest, { throwOnMissingMask: true })
    if (!validation.ok) throw new Error(validation.errors.join("\n"))
    await writeFile(join(staged, manifestName), JSON.stringify(manifest, null, 2) + "\n", { signal })
    for (const file of [sourceVideo, manifestName]) {
      signal.throwIfAborted()
      const path = join(out, file)
      await link(join(staged, file), path)
      published.push(path)
    }
    await rm(staged, { force: true, recursive: true })
    signal.throwIfAborted()
    return { manifest, sourceVideoPath: join(out, sourceVideo), manifestPath: join(out, manifestName) }
  } catch (error) {
    await Promise.all([...published, staged].map(path => rm(path, { force: true, recursive: path === staged })))
    throw error
  }
}
