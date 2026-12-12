import { execFile } from "node:child_process"
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises"
import { hostname, release } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { scenario } from "../scenarios/fv-09-app-backup.mjs"
import { validateCaptureManifest } from "./contract.mjs"
import { isInsideCanvas, isRect, scanTextForLeaks } from "./redaction.mjs"
import { THEMES } from "./theme-tokens.mjs"
import { buildEditTimeline, renderTimeline, sha256File } from "./timeline-editor.mjs"
import { verifyMediaToolchain } from "./toolchain.mjs"
import { verifyExport } from "./verify-export.mjs"

/** @import { AspectRatio, CaptureManifest, Rect, ResolvedMask, ScenarioStep, StepCapture } from "../types.ts" */

const exec = promisify(execFile)
const frameSize = Object.freeze({ width: 1920, height: 1080 })
const fps = 30
const sha256 = /^[0-9a-f]{64}$/i
const guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const maskAnchor = /** @type {NonNullable<typeof scenario.mandatoryMasks>[number]} */ (scenario.mandatoryMasks?.[0])

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** @param {unknown} rect @param {number} [minimum] @returns {rect is Rect} */
function integerRect(rect, minimum) {
  return isRect(rect, minimum) && [rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger)
}

/** @param {unknown} rect @returns {rect is Rect} */
function captureRegion(rect) {
  return integerRect(rect) && rect.width === frameSize.width && rect.height === frameSize.height
}

/** @param {unknown} regions @returns {regions is Rect[]} */
function validRedactions(regions) {
  return Array.isArray(regions) && regions.length > 0
    && regions.every(rect => integerRect(rect, 4) && isInsideCanvas(rect, frameSize))
}

/** @param {string} text @param {string} field */
function dsregField(text, field) {
  const rows = [...text.matchAll(new RegExp("^[ \\t]*" + field + "[ \\t]*:[ \\t]*([^\\r\\n]*)", "gim"))]
  return rows.length === 1 ? rows[0][1].trim() : undefined
}

const displayCommand = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Windows.Forms",
  `$screens = @([Windows.Forms.Screen]::AllScreens | ForEach-Object {
    $b = $_.Bounds
    @{ x = $b.X; y = $b.Y; width = $b.Width; height = $b.Height }
  })`,
  "ConvertTo-Json -InputObject $screens -Compress",
].join("; ")

/**
 * Capture coordinates are desktop pixels. Mask coordinates are relative to the raw frame.
 * The report contains only check states and the OS build, never join output or identity values.
 * @param {{
 *   region?: unknown, redactionRegions?: unknown, platform?: string, osRelease?: string, machineName?: string,
 *   env?: NodeJS.ProcessEnv,
 *   run?: (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>,
 *   verifyToolchain?: typeof verifyMediaToolchain,
 * }} [options]
 */
export async function windowsCapturePreflight({
  region, redactionRegions, platform = process.platform, osRelease = release(), machineName = hostname(),
  env = process.env,
  run = async (file, args, commandEnv) =>
    (await exec(file, args, { env: commandEnv, windowsHide: true, timeout: 15000 })).stdout,
  verifyToolchain = verifyMediaToolchain,
} = {}) {
  const buildMatch = /^\d+\.\d+\.(\d+)$/.exec(osRelease)
  const windowsBuild = platform === "win32" && buildMatch ? Number(buildMatch[1]) : null
  const report = {
    ok: false, windowsBuild,
    checks: {
      windows: platform === "win32" && !!windowsBuild,
      labMachine: false, azureAdJoined: false, allowedTenant: false, mdmUrlPresent: false,
      captureRegion: false, redactionBounds: validRedactions(redactionRegions), mediaToolchain: false,
    },
    blockers: /** @type {string[]} */ ([]),
    warnings: ["An MDM URL is an enrollment hint. Confirm actual enrollment and app eligibility in App Backup before capturing."],
  }
  if (!report.checks.windows) {
    report.blockers.push("Run preflight on the Windows demo lab VM with a detectable Windows build.")
    return report
  }
  const { checks, blockers } = report
  const labHost = env.TV_VIDEO_WINDOWS_LAB_HOST?.trim().toLowerCase()
  const allowedTenant = env.AZURE_DEV_TENANT_ID?.trim().toLowerCase() ?? ""
  const forbiddenTenant = env.AZURE_FORBID_TENANT_ID?.trim().toLowerCase()
  checks.labMachine = !!labHost && labHost === machineName.toLowerCase()
  if (!checks.labMachine) blockers.push("TV_VIDEO_WINDOWS_LAB_HOST must name this dedicated Windows lab VM.")
  if (!guid.test(allowedTenant) || allowedTenant === forbiddenTenant) {
    blockers.push("Set AZURE_DEV_TENANT_ID to the allowed lab tenant, distinct from AZURE_FORBID_TENANT_ID.")
  }
  if (blockers.length) return report

  try {
    const status = await run("dsregcmd.exe", ["/status"], env)
    const joinedTenant = dsregField(status, "TenantId")?.toLowerCase()
    checks.azureAdJoined = dsregField(status, "AzureAdJoined")?.toUpperCase() === "YES"
    checks.allowedTenant = joinedTenant === allowedTenant && joinedTenant !== forbiddenTenant
    checks.mdmUrlPresent = /^https:\/\/\S+$/i.test(dsregField(status, "MdmUrl") ?? "")
    if (!checks.azureAdJoined) blockers.push("Windows does not report an Entra join.")
    if (!checks.allowedTenant) blockers.push("The Windows join does not identify the allowed lab tenant.")
    if (!checks.mdmUrlPresent) blockers.push("Windows does not report an MDM enrollment URL hint.")
  } catch {
    blockers.push("Unable to read Windows join status with dsregcmd /status.")
  }
  if (blockers.length) return report

  if (captureRegion(region)) {
    try {
      const displays = JSON.parse(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", displayCommand], env))
      checks.captureRegion = Array.isArray(displays) && displays.some(display =>
        integerRect(display) && isInsideCanvas({ ...region, x: region.x - display.x, y: region.y - display.y }, display))
    } catch {
      blockers.push("Unable to read Windows display bounds.")
    }
  }
  if (!checks.captureRegion) blockers.push("Provide a 1920×1080 capture region that fits on one Windows display.")
  if (!checks.redactionBounds) blockers.push("Provide opaque mask regions inside the 1920×1080 source frame for each scenario step.")
  try {
    await verifyToolchain({
      ffmpeg: env.FFMPEG_PATH || "ffmpeg", ffprobe: env.FFPROBE_PATH || "ffprobe", captureBackend: "gdigrab",
    })
    checks.mediaToolchain = true
  } catch {
    blockers.push("Windows FFmpeg/FFprobe verification failed. Check PATH or FFMPEG_PATH and FFPROBE_PATH, and FFmpeg gdigrab, libx264 and drawtext support.")
  }
  report.ok = blockers.length === 0
  return report
}

/**
 * Convert sidecar timestamps to the shared capture frame clock.
 * @param {unknown} value @param {string} label
 */
function markerFrame(value, label) {
  const frame = typeof value === "number" ? Math.round(value * fps) : NaN
  if (!Number.isSafeInteger(frame) || frame < 0 || typeof value !== "number" || value < 0) {
    throw new Error(label + " requires a nonnegative timestamp in seconds.")
  }
  return frame
}

/** @param {Rect} rect @returns {ResolvedMask} */
function resolvedMask({ x, y, width, height }) {
  const { id, selector, required, reason } = maskAnchor
  return { id, selector, required, reason, rect: { x, y, width, height }, fill: THEMES["app-charcoal-coral"].maskFillFfmpeg }
}

/** @param {ScenarioStep} step @param {Record<string, unknown>} marker @returns {StepCapture} */
function stepCapture(step, marker) {
  const readyFrame = markerFrame(marker.readySeconds, step.id + " readySeconds")
  const endFrame = markerFrame(marker.endSeconds, step.id + " endSeconds")
  if (endFrame <= readyFrame) throw new Error(step.id + " must end after its ready frame.")
  if (marker.readyVerified !== true || marker.spinnerCount !== 0) {
    throw new Error(step.id + " requires operator-verified readiness and zero readiness spinners.")
  }
  if (!validRedactions(marker.redactionRegions)) {
    throw new Error(step.id + " requires at least one valid in-frame redaction region.")
  }
  const focusRect = marker.focusRect
  if (focusRect !== undefined && (!integerRect(focusRect, 4) || !isInsideCanvas(focusRect, frameSize))) {
    throw new Error(step.id + " has an invalid focus rectangle.")
  }
  if (step.focus?.crop9x16 && focusRect === undefined) throw new Error(step.id + " requires a focus rectangle for portrait framing.")
  return {
    stepId: step.id, readyFrame, endFrame, readyVerified: true, spinnerCount: 0,
    focusRect, masks: marker.redactionRegions.map(resolvedMask), resultProvenance: step.resultProvenance,
  }
}

/**
 * Build the same manifest the Linux recorder produces. Sidecar readiness and
 * privacy review are operator attestations. Media facts come from the pinned file.
 * @param {Record<string, unknown>} sidecar @param {string} rawPath @param {number} totalFrames
 * @returns {CaptureManifest}
 */
function captureManifest(sidecar, rawPath, totalFrames) {
  if (sidecar.scenarioId !== scenario.id || sidecar.schemaVersion !== 1) {
    throw new Error("Windows ingest requires an FV-09 schema 1 sidecar.")
  }
  const metadata = sidecar.capture
  if (!record(metadata) || metadata.platform !== "win32" || typeof metadata.windowsBuild !== "number"
      || !Number.isSafeInteger(metadata.windowsBuild) || metadata.windowsBuild <= 0
      || !captureRegion(metadata.region) || typeof metadata.capturedAt !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(metadata.capturedAt)
      || !Number.isFinite(Date.parse(metadata.capturedAt)) || metadata.labCaptureReviewed !== true) {
    throw new Error("Provide reviewed Windows lab capture metadata with a build, UTC date, and 1920×1080 region.")
  }
  if (!Array.isArray(sidecar.markers)) throw new Error("Sidecar requires a markers array.")
  /** @type {Map<unknown, Record<string, unknown>>} */
  const byStep = new Map()
  for (const marker of sidecar.markers) {
    if (!record(marker) || !scenario.steps.some(step => step.id === marker.stepId)) {
      throw new Error("Sidecar contains an unknown scenario step marker.")
    }
    if (byStep.has(marker.stepId)) throw new Error("Sidecar contains a duplicate scenario step marker.")
    byStep.set(marker.stepId, marker)
  }
  const stepCaptures = scenario.steps.map(step => {
    const marker = byStep.get(step.id)
    if (!marker) throw new Error("Sidecar is missing the marker for " + step.id + ".")
    return stepCapture(step, marker)
  })
  const app = metadata.appBuild
  if (!record(app) || typeof app.packageVersion !== "string" || !scanTextForLeaks(app.packageVersion).ok) {
    throw new Error("Sidecar requires app build provenance and a privacy-safe package version.")
  }
  const manifest = /** @type {CaptureManifest} */ ({
    schemaVersion: 1, scenarioId: scenario.id, mode: scenario.mode, ...frameSize, fps, totalFrames,
    sourceVideo: rawPath, sourceSha256: sidecar.rawSha256, capturedAt: metadata.capturedAt,
    appBuild: {
      packageVersion: app.packageVersion, gitCommit: app.gitCommit, gitDirty: app.gitDirty,
      mainEntrySha256: app.mainEntrySha256, preloadEntrySha256: app.preloadEntrySha256,
      rendererIndexSha256: app.rendererIndexSha256, rendererAssetsSha256: app.rendererAssetsSha256,
    },
    toolVersions: { capturePlatform: "win32", windowsBuild: String(metadata.windowsBuild) },
    stepCaptures,
    markers: stepCaptures.flatMap(({ stepId, readyFrame, endFrame }) => [
      { type: "ready", stepId, frame: readyFrame, timeSeconds: readyFrame / fps, readyOk: true, spinnerCount: 0 },
      { type: "step-end", stepId, frame: endFrame, timeSeconds: endFrame / fps },
    ]),
  })
  const validation = validateCaptureManifest(scenario, manifest)
  if (!validation.ok) throw new Error(validation.errors.join("\n"))
  return manifest
}

/** @param {string} rawPath @param {AbortSignal} [signal] */
async function probeCapture(rawPath, signal) {
  const { stdout, stderr } = await exec(process.env.FFPROBE_PATH ? resolve(process.env.FFPROBE_PATH) : "ffprobe", [
    "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm",
    "-select_streams", "v", "-show_frames", "-show_streams", "-show_entries",
    "stream=width,height,r_frame_rate,time_base,sample_aspect_ratio:stream_side_data=rotation:frame=best_effort_timestamp,width,height",
    "-of", "json", rawPath,
  ], { signal, maxBuffer: 32 * 1024 * 1024, timeout: 120000, windowsHide: true })
  if (stderr.trim()) throw new Error("FFprobe reported errors while decoding the raw footage.")
  const { frames, streams } = JSON.parse(stdout)
  const [video] = Array.isArray(streams) ? streams : []
  if (!video || streams.length !== 1 || video.width !== frameSize.width || video.height !== frameSize.height
      || video.r_frame_rate !== "30/1" || !["1:1", "N/A", undefined].includes(video.sample_aspect_ratio)
      || video.side_data_list?.some(/** @param {{ rotation?: number }} entry */ entry => entry.rotation)
      || !Array.isArray(frames) || !frames.length) {
    throw new Error("Raw capture must have one unrotated 1920×1080 square-pixel video stream at 30 fps.")
  }
  /** @type {Array<{ best_effort_timestamp?: number, width?: number, height?: number }>} */
  const decoded = frames
  if (decoded.some(frame => frame.width !== frameSize.width || frame.height !== frameSize.height)) {
    throw new Error("Raw capture dimensions must stay fixed at 1920×1080.")
  }
  const [numerator, denominator] = String(video.time_base).split("/").map(Number)
  const ticksPerFrame = denominator / numerator / fps
  const start = Number(decoded[0].best_effort_timestamp)
  let previous = -Infinity
  if (!Number.isSafeInteger(start) || !Number.isFinite(ticksPerFrame) || ticksPerFrame < 1
      || decoded.some((frame, index) => {
        const tick = frame.best_effort_timestamp
        if (typeof tick !== "number" || !Number.isSafeInteger(tick) || tick <= previous
            || Math.abs(tick - start - index * ticksPerFrame) >= 1) return true
        previous = tick
        return false
      })) {
    throw new Error("Raw capture must use constant 30 fps presentation timestamps.")
  }
  return decoded.length
}

/** @param {{ rawPath: string, sidecarPath: string, signal?: AbortSignal }} options */
export async function prepareWindowsCapture({ rawPath, sidecarPath, signal }) {
  const sidecar = JSON.parse((await readFile(sidecarPath, { encoding: "utf8", signal })).replace(/^\uFEFF/, ""))
  const source = await realpath(rawPath)
  if (!record(sidecar) || typeof sidecar.rawSha256 !== "string" || !sha256.test(sidecar.rawSha256)) {
    throw new Error("Sidecar requires the raw capture SHA-256 pin.")
  }
  if (!(await stat(source)).isFile() || await sha256File(source) !== sidecar.rawSha256.toLowerCase()) {
    throw new Error("Raw capture SHA-256 does not match the sidecar pin.")
  }
  signal?.throwIfAborted()
  // Validate annotations before starting FFprobe. The shared validator checks
  // bounds again using the real frame count after the media check.
  const manifest = captureManifest(sidecar, source, Number.MAX_SAFE_INTEGER)
  manifest.totalFrames = await probeCapture(source, signal)
  const validation = validateCaptureManifest(scenario, manifest)
  if (!validation.ok) throw new Error(validation.errors.join("\n"))
  return manifest
}

/** @param {string} path */
async function requireEmptyOutput(path) {
  const entry = await lstat(path).catch(error => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (entry && (!entry.isDirectory() || (await readdir(path)).length)) {
    throw new Error("Ingest requires a new or empty output directory.")
  }
}

/**
 * Render privately and promote the bundle only after shared media verification passes.
 * @param {{ rawPath: string, sidecarPath: string, outputDir: string, aspectRatio?: AspectRatio,
 *   repoRoot?: string, signal?: AbortSignal }} options
 */
export async function ingestWindowsCapture({
  rawPath, sidecarPath, outputDir, aspectRatio = "16:9", repoRoot, signal,
}) {
  const manifest = await prepareWindowsCapture({ rawPath, sidecarPath, signal })
  const timeline = buildEditTimeline(scenario, manifest, { aspectRatio, repoRoot })
  const baseName = scenario.slug + (aspectRatio === "9:16" ? "-vertical" : "")
  const requested = resolve(outputDir)
  await requireEmptyOutput(requested)
  await mkdir(dirname(requested), { recursive: true })
  const parent = await realpath(dirname(requested))
  const destination = join(parent, basename(requested))
  const lock = join(parent, "." + basename(destination) + ".tenuvault-ingest-lock")
  await mkdir(lock, { mode: 0o700 })
  let retained = false
  let privateDir
  try {
    privateDir = await mkdtemp(join(dirname(await realpath(sidecarPath)), "fv-09-capture-"))
    const manifestPath = join(privateDir, "capture-manifest.json")
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, signal })
    const staged = join(lock, "bundle")
    await renderTimeline(timeline, {
      sourceVideoPath: manifest.sourceVideo, outputDir: staged, baseName, extractCutBoundaries: true, abortSignal: signal,
    })
    const report = await verifyExport({
      spec: scenario, outputDir: staged, baseName, aspectRatio, captureManifestPath: manifestPath, verifyEmbed: false,
    })
    if (!report.ok) throw new Error("FV-09 export verification failed:\n" + report.errors.join("\n"))
    signal?.throwIfAborted()
    await requireEmptyOutput(destination)
    // Windows rename cannot replace an existing directory, even when empty.
    await rmdir(destination).catch(error => {
      if (error.code !== "ENOENT") throw error
    })
    await rename(staged, destination)
    retained = true
    return { manifestPath, outputDir: destination, baseName, report }
  } finally {
    await rm(lock, { recursive: true, force: true })
    if (privateDir && !retained) await rm(privateDir, { recursive: true, force: true })
  }
}
