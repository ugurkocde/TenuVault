import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { access, link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { chromium } from "playwright"
import { watchCaptureState } from "./capture-state.mjs"
import { buildCaptureManifest, CaptureError, createStepEngine, FPS, projectedEditSeconds } from "./capture-engine.mjs"
import { assertValidScenarioContract } from "./contract.mjs"
import {
  collectDomAuditText, measureFocusRect, measureMaskRects, MissingReadyEventError, openFixtureElectron, repoRoot, waitForReady,
} from "./electron-host.mjs"
import { MissingMandatoryMaskError } from "./redaction.mjs"
import { getTheme, resolvePinnedFonts } from "./theme-tokens.mjs"
import { sha256File } from "./timeline-editor.mjs"
import { computeAppBuildIdentity, verifyMediaToolchain } from "./toolchain.mjs"

/** @import { BrowserContext, Frame, Locator, Page } from "playwright" */
/** @import { CaptureManifest, ReadyAnchor, ScenarioSpec } from "../types.ts" */
/** @import { FixtureBundle } from "./electron-host.mjs" */
/** @import { CaptureSurface, StepObserver, StepRunner } from "./capture-engine.mjs" */

// The live Azure helpers predate checkJs, like the overlay helpers in electron-host.mjs.
// Declare the parts this capture uses.
const videoRequire = createRequire(import.meta.url)
/**
 * @typedef {{
 *   tenantId: string, subscriptionId: string, resourceGroupName: string, runId: string, groupId?: string,
 *   credentials: Record<string, string | undefined>, maskTargets: Record<string, unknown>, keepResourceGroup?: boolean,
 * }} AzureContext
 */
/** @typedef {{ prepare?: () => Promise<void>, perform: () => Promise<void> }} PortalPhase */
/** @typedef {Record<"resourceGroup" | "basics" | "security" | "review" | "roles", PortalPhase>} PortalPhases */
/** @typedef {{ rect: { x: number, y: number, width: number, height: number }, point: { x: number, y: number } }} ArrivalTarget */
const azure = /** @type {{
  SetupError: new (message: string) => Error,
  inspectAzure: (resourceGroupName: string) => Promise<AzureContext>,
  assertResourceGroupAbsent: (ctx: AzureContext) => Promise<void>,
  resolveAzureRegion: (ctx: AzureContext, location: string) => Promise<{ displayName: string }>,
  provisionDemoContext: (ctx: AzureContext) => Promise<AzureContext>,
  verifyStorageAccount: (rg: string, account: string, groupId: string, subscriptionId: string) => Promise<Record<string, boolean>>,
  cleanupDemoContext: (ctx: AzureContext) => Promise<void>,
}} */ (videoRequire("./azure-env.mjs"))
const { signInToAzurePortal } = /** @type {{
  signInToAzurePortal: (page: Page, options: { tenantId: string, redactNames?: string[], username?: string, password?: string, totpSecret?: string }) => Promise<void>,
}} */ (videoRequire("./portal-auth.mjs"))
const { portalStoragePhases } = /** @type {{
  portalStoragePhases: (page: Page, options: { ctx: AzureContext, accountName: string, region: RegExp,
    onArrive: (target: ArrivalTarget) => Promise<void> }) => PortalPhases,
}} */ (videoRequire("./portal-storage.mjs"))
const { buildOverlayInitScript, smoothClick } = /** @type {{
  buildOverlayInitScript: (config: Record<string, unknown>) => string,
  smoothClick: (page: Page, locator: Locator, options: { before: number, after: number, onArrive?: (target: ArrivalTarget) => Promise<void> }) => Promise<void>,
}} */ (videoRequire("./overlay.mjs"))
const { WIDTH, HEIGHT, findVideoTools, startDisplay, startRecording } = /** @type {{
  WIDTH: number, HEIGHT: number,
  findVideoTools: () => Promise<{ ffmpeg: string, ffprobe: string }>,
  startDisplay: () => Promise<{ display: string, env: NodeJS.ProcessEnv, stop: () => Promise<void> }>,
  startRecording: (options: { display: string, env: NodeJS.ProcessEnv, fps: number, outputPath: string, ffmpeg: string, trackFrames: true }) =>
    Promise<{ stop: () => Promise<void>, waitForFrame: (timeoutMs?: number) => Promise<number> }>,
}} */ (videoRequire("./recorder.mjs"))
const exec = promisify(execFile)
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

/**
 * Portal text can show identifiers the overlay cannot know in advance, such as deployment
 * correlation IDs. Serialized into the Portal, so keep it self-contained.
 * @param {string} value
 */
export function scrubIdentifiers(value) {
  return value.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "00000000-0000-0000-0000-000000000000")
}

/** @param {(value: string) => string} scrub */
function installIdentifierScrub(scrub) {
  const flags = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (window))
  if (flags.__tvIdentifierScrub) return
  flags.__tvIdentifierScrub = true
  /** @param {Node} node */
  const clean = node => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.parentElement?.closest("script,style,textarea")) return
      const text = /** @type {Text} */ (node)
      const value = scrub(text.data)
      if (value !== text.data) text.data = value
    } else if (node instanceof Element) {
      for (const attr of ["title", "aria-label"]) {
        const previous = node.getAttribute(attr)
        if (previous !== null && scrub(previous) !== previous) node.setAttribute(attr, scrub(previous))
      }
    }
  }
  /** @param {Node} root */
  const visit = root => {
    clean(root)
    if (root.nodeType !== Node.ELEMENT_NODE) return
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) clean(walker.currentNode)
  }
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "childList") record.addedNodes.forEach(visit)
      else clean(record.target)
    }
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["title", "aria-label"] })
  setInterval(() => { if (document.body) visit(document.body) }, 500)
  if (document.body) visit(document.body)
}

export function buildIdentifierScrubScript() {
  return `(${installIdentifierScrub.toString()})(${scrubIdentifiers.toString()})`
}

/**
 * Text anchors match the way Playwright's getByText does without `exact`: case-insensitive
 * substrings. Role names match whole and case-insensitively. Portal wording drifts in case
 * and spacing, and each step's prepare has already proven which blade is open.
 * @param {Frame} frame @param {ReadyAnchor} anchor
 */
function portalAnchor(frame, anchor) {
  if (anchor.selector) return frame.locator(anchor.selector)
  if (anchor.role) {
    const name = anchor.role.name === undefined ? undefined : new RegExp(`^\\s*${anchor.role.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i")
    return frame.getByRole(/** @type {Parameters<Frame["getByRole"]>[0]} */ (anchor.role.role), { name })
  }
  return frame.getByText(anchor.text ?? "")
}

/** @param {Locator} locator */
async function countVisible(locator) {
  let visible = 0
  for (const match of await locator.all().catch(() => [])) {
    if (await match.isVisible().catch(() => false) && await match.boundingBox().catch(() => null)) visible++
  }
  return visible
}

/** @param {Page} page @param {ReadyAnchor} anchor */
export async function waitForPortalReady(page, anchor) {
  const { timeoutMs, stableMs = 400 } = anchor
  const label = anchor.selector ?? anchor.role?.name ?? anchor.role?.role ?? anchor.text ?? "ready anchor"
  const busy = [...new Set([".animate-spin", '[aria-busy="true"]', ...(anchor.forbidSelectors ?? [])])].join(", ")
  const deadline = performance.now() + timeoutMs
  /** @param {Frame[]} frames */
  const anchored = async frames => {
    for (const frame of frames) if (await countVisible(portalAnchor(frame, anchor).first())) return true
    return false
  }
  /** @param {Frame[]} frames */
  const spinners = async frames => {
    let total = 0
    for (const frame of frames) total += await countVisible(frame.locator(busy))
    return total
  }
  try {
    for (;;) {
      const frames = [...page.frames()].reverse()
      if (await anchored(frames) && await spinners(frames) === 0) {
        await delay(stableMs)
        const settled = [...page.frames()].reverse()
        if (await anchored(settled) && await spinners(settled) === 0) return
      }
      if (performance.now() >= deadline) throw new Error("Anchor did not appear with zero visible matches for " + busy)
      await delay(200)
    }
  } catch (error) {
    throw new MissingReadyEventError(label, error)
  }
}

/** @param {Page} page */
function paint(page) {
  return page.waitForFunction(
    () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
    undefined, { timeout: 2000 },
  ).then(() => undefined)
}

/** @param {Frame} frame @param {unknown} error */
function frameGone(frame, error) {
  return frame.isDetached() || /execution context was destroyed|cannot find context|frame was detached/i.test(String(error))
}

/** @param {Page} page @returns {CaptureSurface} */
function portalSurface(page) {
  return {
    name: "Azure Portal",
    waitReady: anchor => waitForPortalReady(page, anchor),
    paint: () => paint(page),
    measureFocus: anchor => measureFocusRect(page, anchor),
    measureMasks: (anchors, fill) => measureMaskRects(page, anchors, fill),
    // Audit every frame. A frame that cannot be read fails the capture unless it is gone.
    auditText: async () => (await Promise.all(page.frames().map(frame => collectDomAuditText(frame).catch(error => {
      if (frameGone(frame, error)) return []
      throw new CaptureError("Capture DOM audit could not read an Azure Portal frame.")
    })))).flat(),
  }
}

/**
 * @param {Awaited<ReturnType<typeof openFixtureElectron>>} host @param {() => Promise<void>} assertState
 * @returns {CaptureSurface}
 */
function desktopSurface(host, assertState) {
  return {
    name: "TenuVault",
    waitReady: anchor => waitForReady(host.page, anchor),
    paint: () => paint(host.page),
    measureFocus: anchor => measureFocusRect(host.page, anchor),
    measureMasks: (anchors, fill) => measureMaskRects(host.page, anchors, fill),
    auditText: () => collectDomAuditText(host.page),
    check: async () => {
      await assertState()
      await host.assertNoUnexpectedCalls()
    },
  }
}

/** @param {Page} page @param {string} script */
async function protectPortalFrames(page, script) {
  await page.context().addInitScript({ content: script })
  // Documents that predate addInitScript need the same first redaction pass.
  for (const frame of page.frames()) {
    try {
      await frame.evaluate(script)
    } catch (error) {
      if (!frameGone(frame, error)) throw error
    }
  }
  await page.waitForFunction(() => Reflect.get(window, "__tvOverlay") && location.origin === "https://portal.azure.com", undefined, { timeout: 15_000 })
  await delay(650)
}

/** @param {Page} page @param {string} name */
async function ensureFullscreen(page, name) {
  // On bare Xvfb, Chromium can reserve one pixel at the right and bottom.
  await page.waitForFunction(({ width, height }) =>
    screen.width === width && screen.height === height && innerWidth >= width - 1 && innerHeight >= height - 1,
  { width: WIDTH, height: HEIGHT }, { timeout: 8000 }).catch(() => {
    throw new azure.SetupError(`${name} did not fill the recording display.`)
  })
}

/**
 * Only messages built from scenario data or our own checks are printed. Playwright and Azure
 * CLI errors can embed URLs, tenant data and request bodies, so they are reduced to a stage.
 * @param {unknown} error @param {string} stage @param {boolean} synthetic
 */
export function describeFailure(error, stage, synthetic) {
  if (error instanceof azure.SetupError || error instanceof CaptureError || error instanceof MissingReadyEventError
      || error instanceof MissingMandatoryMaskError) return error.message
  // The desktop stage runs the offline fixture, which only holds synthetic data.
  if (synthetic && error instanceof Error) return error.message
  return `Recording stopped while ${stage}${error instanceof Error ? ` (${error.name})` : ""}.`
}

/**
 * @typedef {{
 *   step: StepRunner, observe: StepObserver, portal: PortalPhases, storageAccountName: string,
 *   showDesktop: () => Promise<{ page: Page, click: (locator: Locator, note: string) => Promise<void> }>,
 * }} AzureStorageContext
 */
/**
 * @typedef {{
 *   spec: ScenarioSpec, outputDir: string, location?: string, resourceGroup?: string, signal?: AbortSignal,
 *   loadFixture: (target: { storageAccountName: string, resourceGroup: string, location: string }) => FixtureBundle,
 *   runSteps: (context: AzureStorageContext) => Promise<void>, progress?: (message: string) => void,
 * }} AzureStorageCaptureOptions
 */

/** @param {{ location?: string, resourceGroup?: string }} options */
export function parseAzureCaptureOptions(options) {
  const location = (options.location ?? "westeurope").toLowerCase()
  const resourceGroup = options.resourceGroup ?? "tenuvault-backup-rg"
  if (!/^[a-z0-9]+$/.test(location)) throw new CaptureError("Use an Azure region name such as westeurope.")
  if (!/^[\w().-]{1,90}$/.test(resourceGroup) || resourceGroup.endsWith(".")) throw new CaptureError("The resource group name is invalid.")
  // Checked before any Azure CLI call: inspectAzure refuses a different active tenant.
  if (!UUID.test(process.env.AZURE_DEV_TENANT_ID?.trim() ?? "")) throw new CaptureError("Set AZURE_DEV_TENANT_ID to the development tenant ID before recording a live scenario.")
  if (process.platform !== "linux") throw new CaptureError("The live capture requires Linux with Xvfb.")
  return { location, resourceGroup }
}

/** @param {AzureStorageCaptureOptions} options */
export async function captureAzureStorageScenario(options) {
  const controller = new AbortController()
  const interrupt = () => controller.abort(new CaptureError("Capture interrupted."))
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"])
  for (const name of signals) process.on(name, interrupt)
  try {
    return await capture({ ...options, signal })
  } finally {
    for (const name of signals) process.off(name, interrupt)
  }
}

/**
 * Records the live Azure Portal part and the fixture desktop part on one display and one
 * frame clock. Sign-in runs with recording off, Azure objects are cleaned up in finally, and
 * the outputs match the fixture runner: `<slug>-raw.mp4` and `capture-manifest.json`.
 * @param {AzureStorageCaptureOptions & { signal: AbortSignal }} options
 * @returns {Promise<{ manifest: CaptureManifest, sourceVideoPath: string, manifestPath: string }>}
 */
async function capture({ spec, outputDir, signal, loadFixture, runSteps, progress = message => console.log(message), ...requested }) {
  const { location, resourceGroup } = parseAzureCaptureOptions(requested)
  assertValidScenarioContract(spec, { repoRoot })
  if (spec.mode !== "hybrid") throw new CaptureError("The Azure storage capture requires hybrid mode.")
  const theme = getTheme(spec.theme)
  if (!("maskFillFfmpeg" in theme)) throw new CaptureError("The Azure storage capture requires a writable theme.")
  const { ffmpeg, ffprobe } = await findVideoTools()
  const fonts = resolvePinnedFonts()
  const [toolchain, appBuild] = await Promise.all([
    verifyMediaToolchain({ ffmpeg, ffprobe, fonts, enforcePin: process.env.TV_VIDEO_ENFORCE_TOOLCHAIN_PIN === "1" }),
    computeAppBuildIdentity(repoRoot),
    access(chromium.executablePath()).catch(() => { throw new CaptureError("Install the Playwright Chromium browser before recording.") }),
  ])
  signal.throwIfAborted()
  const out = resolve(outputDir)
  await mkdir(out, { recursive: true })
  const staged = await mkdtemp(join(out, ".capture-"))
  const sourceVideo = spec.slug + "-raw.mp4"
  const raw = join(staged, sourceVideo)
  const manifestName = "capture-manifest.json"
  /** @type {string[]} */
  const published = []
  /** @type {string[]} */
  const failures = []
  let stage = "starting the display"
  let synthetic = false
  /** @type {Awaited<ReturnType<typeof startDisplay>> | undefined} */
  let display
  /** @type {AzureContext | undefined} */
  let ctx
  /** @type {Awaited<ReturnType<typeof openFixtureElectron>> | undefined} */
  let host
  /** @type {BrowserContext | undefined} */
  let browser
  /** @type {string | undefined} */
  let browserProfile
  /** @type {Awaited<ReturnType<typeof startRecording>> | undefined} */
  let recording
  /** @type {ReturnType<typeof createStepEngine> | undefined} */
  let engine
  /** @type {string | undefined} */
  let clockSeed
  // Closing the windows breaks any pending Portal or desktop wait after an interrupt.
  const onAbort = () => {
    void browser?.close().catch(() => {})
    void host?.close().catch(() => {})
  }
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    display = await startDisplay()
    signal.throwIfAborted()

    stage = "checking the Azure context"
    progress("Checking the Azure CLI context and resource group availability.")
    ctx = await azure.inspectAzure(resourceGroup)
    // A tag value that is not a GUID passes the DOM audit and survives the identifier scrub.
    ctx.runId = "tvrun-" + randomBytes(8).toString("hex")
    await azure.assertResourceGroupAbsent(ctx)
    const azureRegion = await azure.resolveAzureRegion(ctx, location)
    const regionName = azureRegion.displayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const region = new RegExp(`^(?:\\([^)]*\\)\\s*)?${regionName}$`, "i")
    signal.throwIfAborted()

    stage = "provisioning the recorder identity"
    progress("Preparing the recorder identity and the TenuVault Intune Admins group.")
    await azure.provisionDemoContext(ctx)
    signal.throwIfAborted()

    stage = "starting the TenuVault desktop fixture"
    synthetic = true
    const storageAccountName = `tenuvaultbackups${randomBytes(3).toString("hex")}`
    const fixture = loadFixture({ storageAccountName, resourceGroup: ctx.resourceGroupName, location })
    clockSeed = fixture.clockSeed
    host = await openFixtureElectron(display, fixture, signal)
    synthetic = false
    signal.throwIfAborted()

    stage = "signing in to Azure Portal"
    progress("Signing in to Azure Portal with recording off.")
    browserProfile = await mkdtemp(join(tmpdir(), "tenuvault-recorder-browser-"))
    const chromiumDefaults = join(browserProfile, "Default")
    await mkdir(chromiumDefaults, { mode: 0o700 })
    await writeFile(join(chromiumDefaults, "Preferences"), JSON.stringify({
      credentials_enable_service: false, profile: { password_manager_enabled: false },
    }), { mode: 0o600 })
    browser = await chromium.launchPersistentContext(browserProfile, {
      headless: false, env: /** @type {Record<string, string>} */ (display.env), viewport: null, locale: "en-US",
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      args: ["--window-position=0,0", `--window-size=${WIDTH},${HEIGHT}`, "--kiosk", "--disable-infobars", "--no-first-run",
        "--no-default-browser-check", "--ozone-platform=x11", "--force-device-scale-factor=1", "--lang=en-US"],
    })
    const page = browser.pages()[0] ?? await browser.newPage()
    page.setDefaultTimeout(12_000)
    const targets = ctx.maskTargets
    const redactNames = [targets.tenantName, targets.verifiedDomains, targets.domainPrefixes].flat()
      .filter(/** @returns {value is string} */ value => typeof value === "string" && value.length > 0)
    await signInToAzurePortal(page, { tenantId: ctx.tenantId, ...ctx.credentials, redactNames })
    ctx.credentials = {}
    await protectPortalFrames(page, buildOverlayInitScript(ctx.maskTargets) + ";\n" + buildIdentifierScrubScript())
    await ensureFullscreen(page, "Chromium")
    signal.throwIfAborted()

    stage = "recording the Azure Portal workflow"
    progress("Recording the Azure Portal steps.")
    const clock = await startRecording({ display: display.display, env: display.env, fps: FPS, outputPath: raw, ffmpeg, trackFrames: true })
    recording = clock
    const steps = createStepEngine({ spec, maskFill: theme.maskFillFfmpeg, waitForFrame: () => clock.waitForFrame(), signal })
    engine = steps
    steps.use(portalSurface(page))
    const portal = portalStoragePhases(page, { ctx, accountName: storageAccountName, region, onArrive: steps.onArrive })
    /** @type {Awaited<ReturnType<AzureStorageContext["showDesktop"]>> | undefined} */
    let desktop
    const desktopHost = host
    const showDesktop = async () => {
      if (desktop) return desktop
      stage = "recording the TenuVault Settings steps"
      synthetic = true
      progress("Recording the TenuVault Settings steps.")
      await desktopHost.show()
      await ensureFullscreen(desktopHost.page, "TenuVault")
      const assertState = await watchCaptureState(desktopHost.page, spec.expectedDialogs ?? [], spec.expectedPrompts)
      steps.use(desktopSurface(desktopHost, assertState))
      desktop = {
        page: desktopHost.page,
        click: async (/** @type {Locator} */ locator, /** @type {string} */ note) => {
          await steps.note(note)
          await smoothClick(desktopHost.page, locator, { before: 80, after: 160, onArrive: steps.onArrive })
          await desktopHost.assertNoUnexpectedCalls()
        },
      }
      return desktop
    }
    /** @type {() => void} */
    let stopWaiting = () => {}
    const interrupted = new Promise((_, reject) => {
      stopWaiting = () => reject(signal.reason)
      signal.addEventListener("abort", stopWaiting, { once: true })
    })
    try {
      await Promise.race([runSteps({ step: steps.step, observe: steps.observe, portal, showDesktop, storageAccountName }), interrupted])
    } finally {
      signal.removeEventListener("abort", stopWaiting)
    }
    await clock.stop()
    recording = undefined
    await host.assertNoUnexpectedCalls()
    synthetic = false
    signal.throwIfAborted()

    stage = "verifying the storage account"
    progress("Verifying the storage account settings and role assignments with Azure CLI.")
    const checks = await azure.verifyStorageAccount(ctx.resourceGroupName, storageAccountName, ctx.groupId ?? "", ctx.subscriptionId)
    progress(`Azure verification passed: ${Object.keys(checks).length} checks.`)
  } catch (error) {
    failures.push(signal.aborted ? "Capture interrupted." : describeFailure(error, stage, synthetic))
  } finally {
    signal.removeEventListener("abort", onAbort)
    /** @param {string} label @param {() => Promise<unknown> | undefined} action @param {boolean} [fixtureOnly] */
    const dispose = async (label, action, fixtureOnly = false) => {
      try { await action() } catch (error) {
        failures.push(error instanceof azure.SetupError || (fixtureOnly && error instanceof Error) ? error.message : `Could not ${label}.`)
      }
    }
    await dispose("stop ffmpeg", () => recording?.stop())
    // close() also reports unexpected fixture calls, which fail the capture.
    await dispose("close the TenuVault fixture", () => host?.close(), true)
    await dispose("close Chromium", () => browser?.close())
    await dispose("remove the Chromium profile", () => browserProfile ? rm(browserProfile, { recursive: true, force: true }) : undefined)
    await dispose("stop Xvfb", () => display?.stop())
    if (ctx) {
      ctx.credentials = {}
      progress("Cleaning up the Azure resources and identity this run created.")
      const context = ctx
      await dispose("clean up the Azure recording context", () => azure.cleanupDemoContext(context))
    }
  }
  try {
    if (failures.length) throw new CaptureError([...new Set(failures)].join(" "))
    if (!engine || !host) throw new CaptureError("The Azure storage capture did not start.")
    const [{ stdout }, sourceSha256] = await Promise.all([
      exec(ffprobe, ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
        "stream=nb_read_frames", "-of", "csv=p=0", raw], { signal }),
      sha256File(raw),
    ])
    const manifest = buildCaptureManifest({
      spec, sourceVideo, sourceSha256, totalFrames: Number(stdout.trim()), markers: engine.markers,
      stepCaptures: engine.stepCaptures, audit: engine.audit, appBuild, clockSeed,
      toolVersions: {
        node: process.version, electron: host.electronVersion, playwright: videoRequire("playwright/package.json").version,
        ffmpeg: toolchain.ffmpegVersion, ffprobe: toolchain.ffprobeVersion,
        ffmpegSha256: toolchain.ffmpegSha256, ffprobeSha256: toolchain.ffprobeSha256,
        toolchainPinned: String(toolchain.pinned),
        fontRegularSha256: fonts.regularSha256, fontBoldSha256: fonts.boldSha256,
      },
    })
    const seconds = projectedEditSeconds(spec, manifest.stepCaptures)
    if (seconds < spec.targetSeconds[0] || seconds > spec.targetSeconds[1]) {
      progress(`Warning: the landscape edit will run ${seconds.toFixed(1)} seconds, outside ${spec.targetSeconds.join("–")}. verify will refuse it.`)
    }
    await writeFile(join(staged, manifestName), JSON.stringify(manifest, null, 2) + "\n", { signal })
    for (const file of [sourceVideo, manifestName]) {
      signal.throwIfAborted()
      const path = join(out, file)
      await link(join(staged, file), path)
      published.push(path)
    }
    await rm(staged, { force: true, recursive: true })
    return { manifest, sourceVideoPath: join(out, sourceVideo), manifestPath: join(out, manifestName) }
  } catch (error) {
    await Promise.all([...published, staged].map(path => rm(path, { force: true, recursive: path === staged })))
    throw error
  }
}
