import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { constants } from "node:fs"
import { copyFile, link, lstat, mkdir, mkdtemp, rename, rm, rmdir, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { assertValidScenarioContract, FLAGSHIP_VERTICAL_IDS, validateCaptureManifest } from "./contract.mjs"
import { clearDefaultTrackLanguage } from "./mp4-boxes.mjs"
import { clampRect, drawBox, expandRect, resolveMasksForCanvas, scanTextForLeaks } from "./redaction.mjs"
import { escapeDrawtext, getTheme, resolvePinnedFonts } from "./theme-tokens.mjs"

/** @import { AspectRatio, CanvasSize, CaptureManifest, CardSpec, EditTimeline, EvidenceStill, ExportManifest, FocusAnchor, PinnedFonts, Rect, ScenarioSpec, ScenarioStep, StepCapture, TimelineSegment, VideoTransform } from "../types.ts" */
/** @typedef {ReturnType<typeof getTheme>} Theme */
/** @typedef {NonNullable<Extract<TimelineSegment, { kind: "step" }>>} StepSegment */
/** @typedef {{
 *   sourceVideoPath: string,
 *   expectedSourceSha256?: string,
 *   outputDir: string,
 *   baseName: string,
 *   extractCutBoundaries?: boolean,
 *   evidenceStills?: EvidenceStill[],
 *   abortSignal?: AbortSignal,
 *   simulateInterruptStage?: "before-encode" | "mid-encode" | "before-commit",
 * }} RenderOptions */

const exec = promisify(execFile)
const FPS = 30
const SOURCE_SIZE = { width: 1920, height: 1080 }
const PORTRAIT_SIZE = { width: 1080, height: 1920 }
const RENDER_REGULAR = "font-regular.ttf"
const RENDER_BOLD = "font-bold.ttf"

/** @param {string} filePath */
export async function sha256File(filePath) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest("hex")
}

/** @param {number} seconds */
function toFrames(seconds) {
  const frames = Math.round(seconds * FPS)
  if (!Number.isSafeInteger(frames)) throw new Error("Timeline duration cannot be represented in frames.")
  return frames
}

/** @param {string} text @param {number} preferred @param {number} width */
function fitText(text, preferred, width) {
  return Math.max(1, Math.min(preferred, Math.floor(width / Math.max(1, Array.from(text).length))))
}

/** @param {string} value @param {number | string} x @param {number | string} y @param {number} size @param {string} color @param {boolean} [bold] */
function drawText(value, x, y, size, color, bold = false) {
  return "drawtext=fontfile=" + (bold ? RENDER_BOLD : RENDER_REGULAR) + ":text='" + escapeDrawtext(value)
    + "':expansion=none:x=" + x + ":y=" + y + ":fontsize=" + size + ":fontcolor=" + color
}

/** @param {Rect} a @param {Rect} b */
function intersects(a, b) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/**
 * Leave the lower caption area clear on landscape frames. Portrait steps
 * reserve space below the UI for the disclosure.
 * @param {string} label @param {CanvasSize} canvas @param {Theme} theme @param {Rect[]} [occupied]
 * @param {Rect} [crop]
 */
export function badgeFilters(label, canvas, theme, occupied = [], crop) {
  const margin = 52
  const height = 46
  const size = fitText(label, 22, canvas.width - 2 * margin - 48)
  const width = Math.min(canvas.width - 2 * margin, Math.ceil(size * 0.62 * Array.from(label).length) + 48)
  const right = canvas.width - margin - width
  const bottom = canvas.height - margin - height
  const bottomCorners = [{ x: right, y: bottom }, { x: margin, y: bottom }]
  const topLeft = { x: margin, y: 20 }
  const topRight = { x: right, y: 20 }
  const topCenter = { x: Math.floor((canvas.width - width) / 2), y: 20 }
  const topPositions = crop ? [topRight, topLeft, topCenter] : [topCenter, topLeft, topRight]
  const positions = canvas.width > canvas.height
    ? [...topPositions, ...bottomCorners]
    : [...bottomCorners, { x: right, y: margin }, { x: margin, y: margin }]
  const bounds = positions.map(position => ({ ...position, width, height }))
    .find(rect => occupied.every(mask => !intersects(rect, mask)))
  if (!bounds) throw new Error("No simulated disclosure badge position clears the redactions.")
  return [
    drawBox(bounds, theme.badgeBgFfmpeg),
    drawBox(bounds, theme.badgeBorderFfmpeg, 2),
    drawText(label, bounds.x + "+" + Math.floor(width / 2) + "-tw/2", bounds.y + "+(" + height + "-th)/2", size, theme.textFfmpeg, true),
  ]
}

/** @param {CardSpec} card @param {CanvasSize} size @param {Theme} theme @param {string} [badge] */
function cardFilters(card, size, theme, badge) {
  const margin = Math.round(size.width * 0.09)
  const available = size.width - 2 * margin
  const top = Math.round(size.height * 0.32)
  const subtitleSpacing = Math.min(60, Math.floor((size.height - top - 250) / Math.max(1, card.subtitleLines.length)))
  if (subtitleSpacing < 14) throw new Error("Card subtitle copy cannot fit inside the canvas.")
  return [
    drawBox({ x: margin, y: top, width: 92, height: 8 }, theme.accentFfmpeg),
    drawText(card.eyebrow, margin, top + 44, fitText(card.eyebrow, 36, available), theme.accentFfmpeg, true),
    drawText(card.title, margin, top + 103, fitText(card.title, 76, available), theme.textFfmpeg, true),
    ...card.subtitleLines.map((line, index) => drawText(
      line, margin, top + 209 + index * subtitleSpacing, fitText(line, Math.min(40, subtitleSpacing - 4), available), theme.mutedFfmpeg,
    )),
    ...(badge ? badgeFilters(badge, size, theme) : []),
  ]
}

/** @param {number} value */
function evenFloor(value) {
  return Math.floor(value / 2) * 2
}

/** @param {number} center @param {number} extent @param {number} limit */
function centeredOrigin(center, extent, limit) {
  return Math.max(0, Math.min(evenFloor(center - extent / 2), limit - extent))
}

/** @param {Rect} focus @param {FocusAnchor} anchor */
function landscapeTransform(focus, anchor) {
  const area = expandRect(focus, anchor.padding ?? 64, SOURCE_SIZE.width, SOURCE_SIZE.height)
  let units = Math.min(60, Math.ceil(Math.max((anchor.zoomScale ? 60 / anchor.zoomScale : 22), area.width / 32, area.height / 18)))
  let x = 0
  let y = 0
  for (; units <= 60; units++) {
    x = centeredOrigin(area.x + area.width / 2, units * 32, SOURCE_SIZE.width)
    y = centeredOrigin(area.y + area.height / 2, units * 18, SOURCE_SIZE.height)
    if (x <= area.x && y <= area.y && x + units * 32 >= area.x + area.width && y + units * 18 >= area.y + area.height) break
  }
  return { crop: { x, y, width: units * 32, height: units * 18 }, scale: { ...SOURCE_SIZE } }
}

/** @param {Rect | undefined} focus @param {FocusAnchor | undefined} anchor */
function portraitTransform(focus, anchor) {
  const { width, height } = PORTRAIT_SIZE
  const panel = { top: 210, height: 1540 }
  const area = focus && anchor?.crop9x16 !== false
    ? expandRect(focus, anchor?.padding ?? 56, SOURCE_SIZE.width, SOURCE_SIZE.height)
    : { x: 0, y: 0, ...SOURCE_SIZE }
  const zoom = anchor?.zoomScale
  const cropWidth = Math.min(SOURCE_SIZE.width, Math.ceil(Math.max(area.width + 2, zoom ? SOURCE_SIZE.width / zoom : 300) / 2) * 2)
  const cropHeight = Math.min(SOURCE_SIZE.height, Math.ceil(Math.max(area.height + 2, zoom ? SOURCE_SIZE.height / zoom : 260) / 2) * 2)
  const crop = {
    x: centeredOrigin(area.x + area.width / 2, cropWidth, SOURCE_SIZE.width),
    y: centeredOrigin(area.y + area.height / 2, cropHeight, SOURCE_SIZE.height),
    width: cropWidth, height: cropHeight,
  }
  const ratio = Math.min(width / crop.width, panel.height / crop.height)
  const scale = { width: evenFloor(crop.width * ratio), height: evenFloor(crop.height * ratio) }
  const pad = { width, height, x: evenFloor((width - scale.width) / 2), y: panel.top + evenFloor((panel.height - scale.height) / 2) }
  return { crop, scale, pad }
}

/** @param {VideoTransform} transform @param {Theme} theme */
export function transformFilters({ crop, scale, pad }, theme) {
  return [
    ...(crop ? ["crop=" + [crop.width, crop.height, crop.x, crop.y].join(":") + ":exact=1"] : []),
    ...(scale ? ["scale=" + scale.width + ":" + scale.height + ":flags=lanczos"] : []),
    ...(pad ? ["pad=" + [pad.width, pad.height, pad.x, pad.y, theme.bgFfmpeg].join(":")] : []),
  ]
}

/** @param {Rect} focus @param {VideoTransform} transform @param {Theme} theme */
function focusBounds(focus, transform, theme) {
  const mask = { id: "focus", selector: "", reason: "", rect: focus, required: false, fill: theme.highlightBorderFfmpeg }
  return resolveMasksForCanvas([mask], SOURCE_SIZE, transform).outputMasks[0]?.rect
}

/**
 * @param {ScenarioStep} step @param {StepCapture} capture @param {AspectRatio} aspectRatio @param {CanvasSize} size
 * @param {Theme} theme @param {string | undefined} badge @param {number} startFrame
 * @returns {StepSegment}
 */
export function buildStep(step, capture, aspectRatio, size, theme, badge, startFrame) {
  const vertical = aspectRatio === "9:16"
  const region = capture.focusRect ?? step.focus?.fallbackRect
  const focus = region && clampRect(region, SOURCE_SIZE.width, SOURCE_SIZE.height)
  if (focus && (!focus.width || !focus.height)) throw new Error("Focus rectangle is outside the capture canvas.")
  /** @type {VideoTransform} */
  const transform = vertical ? portraitTransform(focus, step.focus)
    : focus && step.focus?.crop16x9 ? landscapeTransform(focus, step.focus) : {}
  const sourceMasks = resolveMasksForCanvas(capture.masks, SOURCE_SIZE)
  const { outputMasks, filterExpressions } = resolveMasksForCanvas(capture.masks, SOURCE_SIZE, transform)
  const highlight = focus && focusBounds(focus, transform, theme)
  if (!vertical && step.focus?.minReadableWidth !== undefined && (!highlight || highlight.width < step.focus.minReadableWidth)) {
    throw new Error("Focus rectangle is too narrow after reframing for step " + step.id + ".")
  }

  const filters = [
    // Paint before Lanczos samples nearby pixels, then repaint exact output bounds.
    ...(transform.scale ? sourceMasks.filterExpressions : []),
    ...transformFilters(transform, theme),
    ...(highlight && step.focus?.highlight ? [drawBox(highlight, theme.highlightBorderFfmpeg, 4)] : []),
    ...filterExpressions,
  ]
  if (vertical) {
    filters.push(
      drawBox({ x: 52, y: 58, width: 80, height: 8 }, theme.accentFfmpeg),
      drawText(step.chapter ?? step.caption, 52, 94, fitText(step.chapter ?? step.caption, 52, size.width - 104), theme.textFfmpeg, true),
    )
  }
  if (badge && step.resultProvenance === "fixture") {
    filters.push(...badgeFilters(badge, size, theme, outputMasks.map(mask => mask.rect), transform.crop))
  }
  const holdFrames = toFrames((vertical ? step.verticalHoldSeconds ?? step.holdSeconds : step.holdSeconds) ?? 0)
  return {
    kind: "step", stepId: step.id, resultProvenance: capture.resultProvenance, transform, outputMasks, filters,
    sourceStartFrame: capture.readyFrame, sourceEndFrame: capture.endFrame, holdFrames,
    startFrame, endFrame: startFrame + capture.endFrame - capture.readyFrame + holdFrames,
  }
}

/**
 * @param {ScenarioSpec} spec @param {CaptureManifest} captureManifest
 * @param {import("./contract.mjs").ContractOptions & { aspectRatio?: AspectRatio, fontOverrides?: Parameters<typeof resolvePinnedFonts>[0] }} [options]
 * @returns {EditTimeline}
 */
export function buildEditTimeline(spec, captureManifest, options = {}) {
  assertValidScenarioContract(spec, options)
  const capture = validateCaptureManifest(spec, captureManifest, { throwOnMissingMask: true })
  if (!capture.ok) throw new Error(capture.errors.join("\n"))
  for (const audited of captureManifest.domAuditText ?? []) {
    if (!scanTextForLeaks(audited, options).ok) throw new Error("Capture DOM audit contains a privacy violation.")
  }
  const aspectRatio = options.aspectRatio ?? "16:9"
  if (aspectRatio !== "16:9" && aspectRatio !== "9:16") throw new Error("Unsupported aspect ratio.")
  const vertical = aspectRatio === "9:16" ? spec.verticalCut : undefined
  if (aspectRatio === "9:16" && (!vertical?.enabled || !FLAGSHIP_VERTICAL_IDS.has(spec.id))) {
    throw new Error("This scenario is not authorized for a flagship vertical cut.")
  }
  const theme = getTheme(spec.theme)
  if ("readOnly" in theme) throw new Error("The legacy-navy theme is read-only. Use the existing FV-01 export.")
  const fonts = resolvePinnedFonts(options.fontOverrides)
  const size = vertical ? PORTRAIT_SIZE : SOURCE_SIZE
  const disclosure = spec.mode === "fixture" || spec.steps.some(step => step.resultProvenance === "fixture") ? spec.disclosure : undefined
  const introFrames = Math.max(1, toFrames(vertical?.introSeconds ?? spec.intro.durationSeconds))
  const outroFrames = Math.max(1, toFrames(vertical?.outroSeconds ?? spec.outro.durationSeconds))
  const selectedSteps = vertical ? vertical.stepIds.map(id => spec.steps.findIndex(step => step.id === id)) : spec.steps.map((_, index) => index)
  /** @type {TimelineSegment[]} */
  const segments = [{ kind: "intro", startFrame: 0, endFrame: introFrames, filters: cardFilters(spec.intro, size, theme, disclosure?.badgeText) }]
  /** @type {EditTimeline["chapters"]} */
  const chapters = [{ frame: 0, title: spec.intro.title }]
  /** @type {EditTimeline["cues"]} */
  const cues = []
  /** @type {EvidenceStill[]} */
  const evidenceStills = []
  let frame = introFrames
  let posterFrame = frame
  for (const [cutIndex, index] of selectedSteps.entries()) {
    const step = spec.steps[index]
    const segment = buildStep(step, captureManifest.stepCaptures[index], aspectRatio, size, theme, disclosure?.badgeText, frame)
    const stillFrame = frame + Math.min(5, segment.sourceEndFrame - segment.sourceStartFrame - 1)
    if (cutIndex === 0 || step.id === spec.posterStep) posterFrame = stillFrame
    if (step.stillName) evidenceStills.push({ name: step.stillName, frame: stillFrame })
    if (step.chapter) chapters.push({ frame, title: step.chapter })
    cues.push({ stepId: step.id, startFrame: frame, endFrame: segment.endFrame, text: step.caption })
    segments.push(segment)
    frame = segment.endFrame
  }
  chapters.push({ frame, title: spec.outro.title })
  segments.push({ kind: "outro", startFrame: frame, endFrame: frame + outroFrames, filters: cardFilters(spec.outro, size, theme, disclosure?.badgeText) })
  return {
    schemaVersion: 1, scenarioId: spec.id, title: spec.title, theme: spec.theme, fps: FPS, aspectRatio, ...size,
    sourceSha256: captureManifest.sourceSha256.toLowerCase(), totalFrames: frame + outroFrames, fonts,
    segments, cues, chapters, posterFrame, evidenceStills, disclosure,
    cutBoundaries: segments.slice(1).map(segment => ({ beforeFrame: segment.startFrame - 1, afterFrame: segment.startFrame })),
  }
}

/** @param {number} frame */
export function timestamp(frame) {
  const ms = Math.round(frame * 1000 / FPS)
  const hours = String(Math.floor(ms / 3600000)).padStart(2, "0")
  const minutes = String(Math.floor(ms / 60000) % 60).padStart(2, "0")
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, "0")
  return hours + ":" + minutes + ":" + seconds + "." + String(ms % 1000).padStart(3, "0")
}

/** @param {string} value */
export function escapeVtt(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

/** @param {EditTimeline} timeline */
function companionFiles(timeline) {
  const { family, regularSha256, boldSha256 } = timeline.fonts
  const portableTimeline = { ...timeline, fonts: { family, regularSha256, boldSha256 } }
  const vtt = timeline.cues.map(cue => timestamp(cue.startFrame) + " --> " + timestamp(cue.endFrame) + "\n" + escapeVtt(cue.text))
  const srt = timeline.cues.map((cue, index) => (index + 1) + "\n"
    + timestamp(cue.startFrame).replace(".", ",") + " --> " + timestamp(cue.endFrame).replace(".", ",") + "\n" + cue.text)
  const chapters = timeline.chapters.map(chapter => timestamp(chapter.frame) + " " + chapter.title)
  const transcript = [
    "# " + timeline.title,
    ...(timeline.disclosure ? [timeline.disclosure.transcriptLine] : []),
    ...timeline.cues.map(cue => "**" + timestamp(cue.startFrame) + "** " + cue.text),
  ]
  return {
    ".vtt": "WEBVTT\n\n" + vtt.join("\n\n") + "\n",
    ".srt": srt.join("\n\n") + "\n",
    "-chapters.txt": chapters.join("\n") + "\n",
    "-transcript.md": transcript.join("\n\n") + "\n",
    "-timeline.json": JSON.stringify(portableTimeline, null, 2) + "\n",
  }
}

/** @param {string} baseName @param {EditTimeline} timeline @param {RenderOptions} options */
function outputStills(baseName, timeline, options) {
  /** @type {EvidenceStill[]} */
  const stills = [{ name: baseName + "-poster.png", frame: timeline.posterFrame }]
  if (options.extractCutBoundaries) {
    for (const [index, boundary] of timeline.cutBoundaries.entries()) {
      const prefix = "boundaries/" + baseName + "-cut-" + String(index + 1).padStart(2, "0")
      stills.push({ name: prefix + "-before.png", frame: boundary.beforeFrame }, { name: prefix + "-after.png", frame: boundary.afterFrame })
    }
  }
  for (const still of [...timeline.evidenceStills, ...(options.evidenceStills ?? [])]) {
    if (!/^[a-z0-9][a-z0-9_-]*(?:\.png)?$/i.test(still.name)) throw new Error("Invalid evidence still filename.")
    stills.push({ name: still.name.endsWith(".png") ? still.name : still.name + ".png", frame: still.frame })
  }
  const names = new Set()
  for (const still of stills) {
    if (!Number.isSafeInteger(still.frame) || still.frame < 0 || still.frame >= timeline.totalFrames) throw new Error("Still frame is outside the timeline.")
    const name = still.name.toLowerCase()
    if (names.has(name)) throw new Error("Duplicate still filename: " + name)
    names.add(name)
  }
  return stills
}

/** @param {string} stage @param {RenderOptions} options */
function checkpoint(stage, options) {
  options.abortSignal?.throwIfAborted()
  if (options.simulateInterruptStage === stage) throw new Error("Simulated export interruption at " + stage + ".")
}

/** @param {"ffmpeg" | "ffprobe"} tool */
function executable(tool) {
  const override = process.env[tool.toUpperCase() + "_PATH"]
  return override ? resolve(override) : tool
}

/**
 * Wait until the child closes before the caller can clean up its staging files.
 * @param {string[]} args @param {string} cwd @param {AbortSignal} [signal] @param {boolean} [interrupt]
 */
async function runFfmpeg(args, cwd, signal, interrupt = false) {
  signal?.throwIfAborted()
  await new Promise((done, reject) => {
    const child = spawn(executable("ffmpeg"), ["-hide_banner", "-v", "error", "-nostdin", ...args], {
      cwd, stdio: ["ignore", interrupt ? "pipe" : "ignore", "pipe"], signal, killSignal: "SIGKILL",
    })
    let stderr = ""
    /** @type {Error | undefined} */
    let failure
    child.stderr?.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-16000) })
    child.stdout?.once("data", () => { child.kill("SIGKILL") })
    child.once("error", error => { failure = error })
    child.once("close", code => {
      if (failure) reject(failure)
      else if (interrupt) reject(new Error("Simulated export interruption at mid-encode."))
      else if (code !== 0) reject(new Error("FFmpeg failed (" + code + "): " + stderr.trim()))
      else done(undefined)
    })
  })
}

/** @param {string} path @param {AbortSignal} [signal] */
async function probeVideo(path, signal) {
  const { stdout } = await exec(executable("ffprobe"), [
    "-v", "error", "-protocol_whitelist", "file", "-show_entries", "stream=codec_name,codec_type,width,height,r_frame_rate,nb_frames",
    "-of", "json", path,
  ], { signal })
  /** @type {{ streams: Array<{ codec_name: string, codec_type: string, width: number, height: number, r_frame_rate: string, nb_frames?: string }> }} */
  const report = JSON.parse(stdout)
  return report.streams
}

/** @param {EditTimeline} timeline @param {string} staged @param {string} destination @param {RenderOptions} options */
async function encodeTimeline(timeline, staged, destination, options) {
  const theme = getTheme(timeline.theme)
  const signal = options.abortSignal
  const files = []
  for (const [index, segment] of timeline.segments.entries()) {
    const filename = "segment-" + index + ".mp4"
    const interrupt = index === 0 && options.simulateInterruptStage === "mid-encode"
    const filters = [...segment.filters]
    const input = segment.kind === "step"
      ? ["-protocol_whitelist", "file", "-i", "source-capture"]
      : ["-f", "lavfi", "-i", "color=c=" + theme.bgFfmpeg + ":s=" + timeline.width + "x" + timeline.height + ":r=30"]
    if (segment.kind === "step") {
      filters.unshift("trim=start_frame=" + segment.sourceStartFrame + ":end_frame=" + segment.sourceEndFrame)
      if (segment.holdFrames) filters.push("tpad=stop_mode=clone:stop=" + segment.holdFrames)
    }
    filters.push("setsar=1", "settb=1/30", "setpts=N")
    const frames = segment.endFrame - segment.startFrame
    await runFfmpeg([
      "-n", "-filter_threads", "2", ...input, "-map", "0:v:0", "-map_metadata", "-1", "-map_chapters", "-1",
      "-vf", filters.join(","), "-frames:v", String(frames),
      "-an", "-r", "30", "-c:v", "libx264", "-threads", "4", "-preset", "medium", "-crf", "18",
      "-g", "60", "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
      ...(interrupt ? ["-progress", "pipe:1"] : []), filename,
    ], staged, signal, interrupt)
    files.push("file " + filename, "duration " + (frames / FPS).toFixed(9))
  }
  await writeFile(join(staged, "segments.ffconcat"), files.join("\n") + "\n")
  await runFfmpeg([
    "-n", "-f", "concat", "-safe", "1", "-i", "segments.ffconcat", "-c:v", "copy", "-an",
    "-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart", destination,
  ], staged, signal)
  await clearDefaultTrackLanguage(destination)
  const [video, ...other] = await probeVideo(destination, signal)
  if (other.length || video?.codec_name !== "h264" || video.width !== timeline.width || video.height !== timeline.height
      || video.r_frame_rate !== "30/1" || Number(video.nb_frames) !== timeline.totalFrames) {
    throw new Error("Encoded video failed format or frame count verification.")
  }
}

/** @param {string} video @param {EvidenceStill[]} stills @param {string} staged @param {AbortSignal} [signal] */
async function extractStills(video, stills, staged, signal) {
  const frames = [...new Set(stills.map(still => still.frame))].sort((a, b) => a - b)
  const expression = frames.map(frame => "eq(n\\," + frame + ")").join("+")
  await runFfmpeg([
    "-n", "-filter_threads", "1", "-i", video, "-vf", "select=" + expression,
    "-fps_mode", "passthrough", "-frames:v", String(frames.length),
    "-c:v", "png", "-threads", "1", "still-%05d.png",
  ], staged, signal)
  for (const still of stills) {
    await mkdir(dirname(join(staged, "export", still.name)), { recursive: true })
    const index = frames.indexOf(still.frame) + 1
    await copyFile(join(staged, "still-" + String(index).padStart(5, "0") + ".png"), join(staged, "export", still.name), constants.COPYFILE_EXCL)
  }
}

/**
 * Preserve an earlier export if a promotion fails. Each rename stays on the
 * output filesystem and readers opening a file see a complete version.
 * @param {string} staged @param {string} outputDir @param {string[]} files @param {AbortSignal} [signal]
 */
async function promoteFiles(staged, outputDir, files, signal) {
  const backups = join(staged, "backups")
  await mkdir(backups)
  const prepared = []
  const createdDirs = new Set()
  let committed = 0
  try {
    for (const [index, name] of files.entries()) {
      signal?.throwIfAborted()
      const destination = join(outputDir, name)
      const folder = dirname(destination)
      if (folder !== outputDir) {
        const created = await mkdir(folder, { recursive: true })
        if (created) createdDirs.add(created)
        if (!(await lstat(folder)).isDirectory()) throw new Error("Invalid output subdirectory.")
      }
      const backup = join(backups, String(index))
      const existing = await lstat(destination).catch(error => {
        if (error?.code === "ENOENT") return undefined
        throw error
      })
      if (existing) {
        if (!existing.isFile()) throw new Error("Output destination must be a regular file: " + name)
        await link(destination, backup)
      }
      prepared.push({ name, destination, backup: existing ? backup : undefined })
    }
    for (const { name, destination } of prepared) {
      signal?.throwIfAborted()
      await rename(join(staged, "export", name), destination)
      committed++
    }
    signal?.throwIfAborted()
  } catch (error) {
    for (const { destination, backup } of prepared.slice(0, committed).reverse()) {
      if (backup) await rename(backup, destination)
      else await rm(destination)
    }
    for (const folder of createdDirs) {
      await rmdir(folder).catch(error => {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTEMPTY") throw error
      })
    }
    throw error
  }
}

/** @param {EditTimeline} timeline @param {RenderOptions} options @returns {Promise<ExportManifest>} */
export async function renderTimeline(timeline, options) {
  const { baseName, abortSignal } = options
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(baseName)) throw new Error("Invalid export baseName.")
  const outputDir = resolve(options.outputDir)
  const source = resolve(options.sourceVideoPath)
  const stills = outputStills(baseName, timeline, options)
  const sourceSha256 = (options.expectedSourceSha256 ?? timeline.sourceSha256).toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(sourceSha256)) throw new Error("Invalid source SHA-256 pin.")
  abortSignal?.throwIfAborted()
  if (!(await stat(source)).isFile()) throw new Error("Source capture must be a regular local file.")
  await mkdir(outputDir, { recursive: true })
  const lock = join(outputDir, ".tenuvault-export-lock")
  await mkdir(lock)
  try {
    const staged = await mkdtemp(join(outputDir, ".tenuvault-staging-"))
    try {
      const assets = join(staged, "export")
      await mkdir(assets)
      const stagedSource = join(staged, "source-capture")
      await copyFile(source, stagedSource, constants.COPYFILE_FICLONE)
      if (await sha256File(stagedSource) !== sourceSha256) throw new Error("Source SHA-256 does not match the capture pin.")
      checkpoint("before-encode", options)
      const [capture] = (await probeVideo(stagedSource, abortSignal)).filter(stream => stream.codec_type === "video")
      if (!capture || capture.width !== SOURCE_SIZE.width || capture.height !== SOURCE_SIZE.height || capture.r_frame_rate !== "30/1") {
        throw new Error("Source media must have a 1920×1080 video stream at 30 fps.")
      }
      const { regularPath, boldPath, regularSha256, boldSha256 } = timeline.fonts
      const localFonts = regularPath && boldPath ? { regularPath, boldPath } : resolvePinnedFonts({ regularPath, boldPath })
      for (const [path, name, hash] of [
        [localFonts.regularPath, RENDER_REGULAR, regularSha256],
        [localFonts.boldPath, RENDER_BOLD, boldSha256],
      ]) {
        const font = join(staged, name)
        await copyFile(path, font)
        if (await sha256File(font) !== hash) throw new Error("Pinned font SHA-256 mismatch: " + name)
      }
      const video = join(assets, baseName + ".mp4")
      await encodeTimeline(timeline, staged, video, options)
      await extractStills(video, stills, staged, abortSignal)
      const files = [baseName + ".mp4", ...stills.map(still => still.name)]
      for (const [suffix, content] of Object.entries(companionFiles(timeline))) {
        const filename = baseName + suffix
        await writeFile(join(assets, filename), content)
        files.push(filename)
      }
      checkpoint("before-commit", options)
      await promoteFiles(staged, outputDir, files, abortSignal)
      return {
        schemaVersion: 1, scenarioId: timeline.scenarioId, aspectRatio: timeline.aspectRatio, sourceSha256,
        width: timeline.width, height: timeline.height, fps: timeline.fps, totalFrames: timeline.totalFrames, files,
      }
    } finally {
      await rm(staged, { recursive: true, force: true })
    }
  } finally {
    await rm(lock, { recursive: true, force: true })
  }
}
