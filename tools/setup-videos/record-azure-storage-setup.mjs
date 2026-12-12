#!/usr/bin/env node
import { randomBytes } from "node:crypto"
import { access, chmod, link, mkdir, mkdtemp, readdir, rename, rm, unlink, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { chromium } from "playwright"
import {
  assertResourceGroupAbsent, cleanupDemoContext, findCaptureLeaks, inspectAzure, provisionDemoContext, resolveAzureRegion, SetupError, verifyStorageAccount,
} from "./lib/azure-env.mjs"
import { buildOverlayInitScript, pause } from "./lib/overlay.mjs"
import { signInToAzurePortal } from "./lib/portal-auth.mjs"
import { recordPortalStorage } from "./lib/portal-storage.mjs"
import { extractStills, findVideoTools, HEIGHT, startDisplay, startRecording, WIDTH } from "./lib/recorder.mjs"
import { assertBuiltApp, openTenuVault, recordTenuVaultStorage } from "./lib/tenuvault-app.mjs"

const defaultDir = join(homedir(), "tenuvault-videos")
const usage = `Usage: node tools/setup-videos/record-azure-storage-setup.mjs [options]

  --output PATH      MP4 output (default: ~/tenuvault-videos/azure-storage-setup-v1.mp4)
  --stills-dir PATH  New stills directory (default: ~/tenuvault-videos/stills)
  --fps FPS          Integer from 1 to 60 (default: 30)
  --location REGION  Azure region name (default: westeurope)
  --rg NAME          New demo resource group (default: tenuvault-demo-rg)
  --keep-rg          Preserve the tagged resource group
  --verify-real      Also attempt an Azure CLI container creation with Entra auth
  --help             Show this help
`

function options() {
  let values
  try {
    values = parseArgs({ options: {
      output: { type: "string", default: join(defaultDir, "azure-storage-setup-v1.mp4") },
      "stills-dir": { type: "string", default: join(defaultDir, "stills") },
      fps: { type: "string", default: "30" },
      location: { type: "string", default: "westeurope" },
      rg: { type: "string", default: "tenuvault-demo-rg" },
      "keep-rg": { type: "boolean", default: false },
      "verify-real": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    } }).values
  } catch {
    throw new SetupError("Invalid arguments. Run with --help for usage.")
  }
  if (values.help) return null
  const path = value => resolve(value.startsWith("~/") ? join(homedir(), value.slice(2)) : value)
  const output = path(values.output)
  const stillsDir = path(values["stills-dir"])
  const fps = Number(values.fps)
  if (!values.output || !values["stills-dir"] || !/\.mp4$/i.test(output) || output === stillsDir || output.startsWith(stillsDir + "/")) {
    throw new SetupError("Use an MP4 output path outside the new stills directory.")
  }
  if (!/^\d+$/.test(values.fps) || fps < 1 || fps > 60) throw new SetupError("FPS must be an integer from 1 to 60.")
  if (!/^[\w().-]{1,90}$/.test(values.rg) || values.rg.endsWith(".")) throw new SetupError("The resource group name is invalid.")
  if (!/^[a-z0-9]+$/i.test(values.location)) throw new SetupError("Use an Azure region name such as westeurope.")
  return { output, stillsDir, fps, location: values.location.toLowerCase(), rg: values.rg, keep: values["keep-rg"], verifyReal: values["verify-real"] }
}

async function ensureNew(path, label) {
  try {
    await access(path)
  } catch (error) {
    if (error.code === "ENOENT") return
    throw new SetupError(`Could not check the ${label} path.`)
  }
  throw new SetupError(`The ${label} already exists. Use a new path.`)
}

const progress = message => process.stdout.write(`${message}\n`)

async function protectPortalFrames(page, script) {
  await page.context().addInitScript({ content: script })
  // Documents that predate addInitScript need the same first redaction pass.
  for (const frame of page.frames()) {
    try {
      await frame.evaluate(script)
    } catch (error) {
      if (!frame.isDetached() && !/execution context was destroyed|cannot find context/i.test(String(error))) throw error
    }
  }
  await page.waitForFunction(() => window.__tvOverlay && location.origin === "https://portal.azure.com", undefined, { timeout: 15_000 })
  await pause(650)
}

async function ensureFullscreen(page, name) {
  // On bare Xvfb, Chromium can reserve one pixel at the right and bottom.
  // Capture always uses the entire 1920 x 1080 display.
  await page.waitForFunction(({ width, height }) =>
    screen.width === width && screen.height === height && innerWidth >= width - 1 && innerHeight >= height - 1,
  { width: WIDTH, height: HEIGHT }, { timeout: 8000 }).catch(() => {
    throw new SetupError(`${name} did not fill the recording display.`)
  })
}

async function showCard(page, data) {
  await page.evaluate(card => window.__tvOverlay.showCard(card), data)
}

async function hideCard(page) {
  await page.evaluate(() => window.__tvOverlay.hideCard())
}

async function publishCapture(videoPath, stagedStills, config) {
  try {
    await mkdir(config.stillsDir, { mode: 0o700 })
  } catch {
    throw new SetupError("Could not create the final stills directory. Use a new writable path.")
  }
  try {
    for (const name of await readdir(stagedStills)) await rename(join(stagedStills, name), join(config.stillsDir, name))
    await chmod(videoPath, 0o600)
    await link(videoPath, config.output)
  } catch {
    await rm(config.stillsDir, { recursive: true, force: true })
    throw new SetupError("Could not publish the recording and stills to their final paths.")
  }
}

async function run(config) {
  const chapters = []
  const auditText = []
  const accountName = `tenuvaultdemostore${randomBytes(3).toString("hex")}`
  let ctx
  let display
  let browser
  let browserProfile
  let app
  let capture
  let interrupted = false
  let videoWork
  let stillsWork
  let outputLinked = false
  let finalMedia
  let stage = "checking prerequisites"
  const failures = []
  const onSignal = () => {
    interrupted = true
    if (browser) void browser.close().catch(() => {})
    if (app) void app.close().catch(() => {})
  }
  const checkSignal = () => {
    if (interrupted) throw new SetupError("Recording interrupted.")
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)
  process.on("SIGHUP", onSignal)
  const dispose = async (label, action) => {
    try { await action() } catch (error) {
      failures.push(error instanceof SetupError ? error.message : `Could not ${label}.`)
    }
  }
  try {
    const [tools] = await Promise.all([
      findVideoTools(), assertBuiltApp(), ensureNew(config.output, "MP4"), ensureNew(config.stillsDir, "stills directory"),
      access(chromium.executablePath()).catch(() => { throw new SetupError("Install the Playwright Chromium browser before running the recorder.") }),
    ])
    await Promise.all([mkdir(dirname(config.output), { recursive: true }), mkdir(dirname(config.stillsDir), { recursive: true })])
    videoWork = await mkdtemp(join(dirname(config.output), ".tenuvault-video-"))
    stillsWork = await mkdtemp(join(dirname(config.stillsDir), ".tenuvault-stills-"))
    const videoPath = join(videoWork, "setup.mp4")
    display = await startDisplay()
    checkSignal()

    stage = "checking the Azure context"
    progress("Checking the Azure CLI context and resource group availability.")
    ctx = await inspectAzure(config.rg)
    ctx.keepResourceGroup = config.keep
    await assertResourceGroupAbsent(ctx)
    const azureRegion = await resolveAzureRegion(ctx, config.location)
    const regionName = azureRegion.displayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const region = new RegExp(`^(?:\\([^)]*\\)\\s*)?${regionName}$`, "i")
    checkSignal()

    stage = "provisioning the recorder identity"
    progress("Preparing the demo identity and admin group.")
    await provisionDemoContext(ctx)
    checkSignal()

    stage = "signing in to Azure Portal"
    progress("Signing in to Azure Portal with recording off.")
    browserProfile = await mkdtemp(join(tmpdir(), "tenuvault-recorder-browser-"))
    const chromiumDefaults = join(browserProfile, "Default")
    await mkdir(chromiumDefaults, { mode: 0o700 })
    await writeFile(join(chromiumDefaults, "Preferences"), JSON.stringify({
      credentials_enable_service: false,
      profile: { password_manager_enabled: false },
    }), { mode: 0o600 })
    browser = await chromium.launchPersistentContext(browserProfile, {
      headless: false, env: display.env, viewport: null, locale: "en-US",
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      args: ["--window-position=0,0", `--window-size=${WIDTH},${HEIGHT}`, "--kiosk", "--disable-infobars", "--no-first-run",
        "--no-default-browser-check", "--ozone-platform=x11", "--force-device-scale-factor=1", "--lang=en-US"],
    })
    const page = browser.pages()[0] ?? await browser.newPage()
    let activePage = page
    page.setDefaultTimeout(12_000)
    await signInToAzurePortal(page, { tenantId: ctx.tenantId, ...ctx.credentials })
    ctx.credentials = {}
    await protectPortalFrames(page, buildOverlayInitScript(ctx.maskTargets))
    await ensureFullscreen(page, "Chromium")

    stage = "recording the Azure Portal workflow"
    checkSignal()
    await showCard(page, { eyebrow: "TenuVault setup", title: "Back up to Azure Storage",
      subtitle: "Create a storage account, grant access, and connect it in TenuVault." })
    capture = await startRecording({ ...display, fps: config.fps, outputPath: videoPath, ffmpeg: tools.ffmpeg })
    const mark = async id => {
      chapters.push({ id, seconds: Number(capture.timestamp().toFixed(3)) })
      for (const frame of activePage.frames()) {
        try {
          auditText.push(await frame.evaluate(() => document.body?.innerText ?? ""))
        } catch (error) {
          if (!frame.isDetached() && !/execution context was destroyed|cannot find context/i.test(String(error))) throw error
        }
      }
      // Keep the chapter on screen while mouse movement and captured frames settle.
      await pause(900)
    }
    await mark("intro")
    await pause(1450)
    await hideCard(page)
    await recordPortalStorage(page, { ctx, accountName, region, mark, progress: message => { stage = message; progress(message) } })
    checkSignal()

    stage = "launching TenuVault for the Settings workflow"
    progress("10 · Connect the storage account in TenuVault Settings")
    await showCard(page, { eyebrow: "TenuVault desktop", title: "Connect your backups",
      subtitle: "Open Settings, choose the storage account, and check access." })
    app = await openTenuVault({ env: display.env, ctx, storageAccountName: accountName, location: config.location })
    checkSignal()
    await app.show()
    const { page: desktop } = app
    activePage = desktop
    await ensureFullscreen(desktop, "TenuVault")
    await desktop.evaluate(() => window.__tvOverlay.setCaption({ step: "Step 10 of 10", title: "Choose Azure storage in TenuVault",
      detail: "Open Sign-in, change storage, and confirm access.", position: "bottom-center" }))
    const { realCheck } = await recordTenuVaultStorage(desktop, { ctx, storageAccountName: accountName, verifyReal: config.verifyReal, mark })
    await pause(1000)

    stage = "finalizing the video"
    progress("11 · Record the outro and finalize the capture")
    await showCard(desktop, { eyebrow: "Setup complete", title: "Azure storage is connected",
      subtitle: "Your backup administrators can now use the same storage account in TenuVault." })
    await pause(800)
    await mark("outro")
    await pause(1700)
    await capture.stop()
    capture = null
    checkSignal()

    stage = "verifying the storage account and writing stills"
    progress("Verifying Azure storage settings and exporting chapter stills.")
    const verification = await verifyStorageAccount(ctx.resourceGroupName, accountName, ctx.groupId, ctx.subscriptionId)
    const media = await extractStills(videoPath, chapters, stillsWork, tools)
    const containerCheck = realCheck ? (await realCheck ? "created-or-present" : "unconfirmed") : "not-requested"
    const metadata = JSON.stringify({
      ...media, fps: config.fps, chapters, verification, desktopAccessCheck: "fixture", containerCheck,
    }, null, 2) + "\n"
    await writeFile(join(stillsWork, "recording-metadata.json"), metadata, { mode: 0o600 })
    if (findCaptureLeaks(auditText.join("\n"), ctx.maskTargets).length || findCaptureLeaks(metadata, ctx.maskTargets).length) {
      throw new SetupError("The capture leak check found unredacted tenant details. Nothing was published.")
    }
    checkSignal()
    finalMedia = { videoPath, media }
  } catch (error) {
    failures.push(interrupted ? "Recording interrupted." : error instanceof SetupError ? error.message : `Recording stopped while ${stage}.`)
  } finally {
    await dispose("stop ffmpeg", () => capture?.stop())
    await dispose("close the TenuVault fixture", () => app?.close())
    await dispose("close Chromium", () => browser?.close())
    await dispose("remove the Chromium profile", () => browserProfile && rm(browserProfile, { recursive: true, force: true }))
    await dispose("stop Xvfb", () => display?.stop())
    if (ctx) {
      ctx.credentials = {}
      progress("Cleaning up resources owned by this run.")
      await dispose("clean up the demo context", () => cleanupDemoContext(ctx))
    }
    if (interrupted && !failures.includes("Recording interrupted.")) failures.push("Recording interrupted.")
    if (!failures.length && finalMedia) {
      await dispose("publish the recording", async () => {
        await publishCapture(finalMedia.videoPath, stillsWork, config)
        outputLinked = true
      })
    }
    await dispose("remove temporary recording files", () => videoWork && rm(videoWork, { recursive: true, force: true }))
    await dispose("remove temporary stills", () => stillsWork && rm(stillsWork, { recursive: true, force: true }))
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    process.off("SIGHUP", onSignal)
  }
  if (failures.length) {
    if (outputLinked) {
      await unlink(config.output).catch(() => {})
      await rm(config.stillsDir, { recursive: true, force: true }).catch(() => {})
    }
    throw new SetupError(failures.join(" "))
  }
  progress(`Published the ${WIDTH} × ${HEIGHT} MP4 and ${chapters.length} stills (${finalMedia.media.duration.toFixed(1)} seconds).`)
}

try {
  const config = options()
  if (!config) process.stdout.write(usage)
  else await run(config)
} catch (error) {
  // Playwright and Azure CLI errors can embed inputs, URLs and command bodies.
  process.stderr.write((error instanceof SetupError ? error.message : "The recording tool could not start.") + "\n")
  process.exitCode = 1
}
