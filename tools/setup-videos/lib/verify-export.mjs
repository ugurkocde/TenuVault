import { execFile } from "node:child_process"
import { readFile, readdir, realpath, stat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { isDeepStrictEqual, promisify } from "node:util"
import { assertExpectedCaptureText } from "./capture-state.mjs"
import { allowsVerticalCut, MAX_HOLD_SECONDS, validateCaptureManifest, validateScenarioContract } from "./contract.mjs"
import { verifyFastStart } from "./mp4-boxes.mjs"
import { compareStillFilesToVideoFrames, drawBox, isInsideCanvas, isOpaqueFill, isRect, resolveMasksForCanvas, scanTextForLeaks, verifyMaskPixelsInPng, verifyMaskPixelsInVideoFrames } from "./redaction.mjs"
import { getTheme } from "./theme-tokens.mjs"
import { buildStepSegments, cardFilters, clickFramingProblem, escapeVtt, outputStills, stepClicks, timestamp, transformFilters } from "./timeline-editor.mjs"

/** @import { AspectRatio, CanvasSize, CaptureManifest, EditTimeline, ResolvedMask, ScenarioSpec, VerificationReport } from "../types.ts" */
/** @typedef {{ spec: ScenarioSpec, outputDir: string, baseName: string, aspectRatio?: AspectRatio,
 *   captureManifestPath?: string, skipDurationBounds?: boolean, verifyEmbed?: boolean,
 *   desktopStillPath?: string, mobileStillPath?: string, desktopCuesDir?: string, mobileCuesDir?: string,
 *   sampleTimeSeconds?: number }} VerifyOptions */
/** @typedef {Extract<EditTimeline["segments"][number], { kind: "step" }>} StepSegment */
/** @typedef {{ codec_name: string, codec_type: string, width: number, height: number,
 *   pix_fmt: string, r_frame_rate: string, nb_frames?: string, tags?: Record<string, string> }} Stream */
/** @typedef {{ streams: Stream[], chapters: unknown[], format: { format_name: string, tags?: Record<string, string> } }} Probe */

const exec = promisify(execFile)
const mediaTags = new Set(["major_brand", "minor_version", "compatible_brands", "encoder", "handler_name", "vendor_id"])
const textSuffixes = [".vtt", ".srt", "-chapters.txt", "-transcript.md", "-timeline.json"]

/** @param {"ffmpeg" | "ffprobe"} name */
function executable(name) {
  const override = process.env[name.toUpperCase() + "_PATH"]
  return override ? resolve(override) : name
}

/** @param {string} path @param {string[]} fields @returns {Promise<Probe>} */
async function probe(path, fields) {
  const { stdout } = await exec(executable("ffprobe"), [
    "-v", "error", "-protocol_whitelist", "file", ...fields, "-of", "json", path,
  ])
  return JSON.parse(stdout)
}

/** @param {string} path @param {CanvasSize} size */
export async function verifyPng(path, { width, height }) {
  // Probe a decoded frame to reject headers copied onto a damaged PNG.
  const { stdout, stderr } = await exec(executable("ffprobe"), [
    "-v", "error", "-protocol_whitelist", "file", "-show_frames", "-show_entries",
    "stream=codec_name:frame=width,height", "-of", "json", path,
  ])
  const { streams, frames } = /** @type {{ streams: Stream[], frames: CanvasSize[] }} */ (JSON.parse(stdout))
  if (stderr.trim() || streams?.length !== 1 || streams[0].codec_name !== "png" || frames?.length !== 1
      || frames[0].width !== width || frames[0].height !== height) {
    throw new Error("Expected one valid " + width + "×" + height + " PNG frame.")
  }
}

/** @param {string} video @param {number} frame @param {string} path */
export async function extractVideoFrame(video, frame, path) {
  if (!Number.isSafeInteger(frame) || frame < 0) throw new Error("Invalid evidence frame index.")
  // Seek just before the frame timestamp so FFmpeg's time-base rounding cannot skip it.
  const seconds = Math.max(0, frame / 30 - 0.001)
  await exec(executable("ffmpeg"), [
    "-v", "error", "-nostdin", "-y", "-threads", "2", "-protocol_whitelist", "file", "-ss", seconds.toFixed(6),
    "-i", video, "-map", "0:v:0", "-frames:v", "1", "-threads", "1", "-c:v", "png", path,
  ])
}

/** @param {string} video @param {EditTimeline} timeline */
async function verifyVideo(video, timeline) {
  const { streams, chapters, format } = await probe(video, ["-show_streams", "-show_chapters", "-show_format"])
  const [stream] = streams
  if (streams.length !== 1 || stream.codec_type !== "video" || stream.codec_name !== "h264"
      || stream.pix_fmt !== "yuv420p" || stream.r_frame_rate !== "30/1"
      || stream.width !== timeline.width || stream.height !== timeline.height
      || Number(stream.nb_frames) !== timeline.totalFrames || chapters.length > 0) {
    throw new Error("MP4 must have one matching H.264 yuv420p video stream at 30 fps, with no audio, other streams, or chapters.")
  }
  await verifyFastStart(video)
  for (const tags of [format.tags, stream.tags]) {
    const disallowed = Object.keys(tags ?? {}).filter(tag => !mediaTags.has(tag))
    if (disallowed.length) throw new Error("MP4 contains a non-allowlisted metadata tag.")
  }
}

/** @param {EditTimeline} timeline @param {VerifyOptions} options @param {boolean} needsDisclosure */
function verifyTimeline(timeline, { spec, aspectRatio = "16:9", skipDurationBounds }, needsDisclosure) {
  const [width, height] = aspectRatio === "16:9" ? [1920, 1080] : [1080, 1920]
  if (timeline.schemaVersion !== 1 || timeline.scenarioId !== spec.id || timeline.aspectRatio !== aspectRatio
      || timeline.title !== spec.title || timeline.theme !== spec.theme || timeline.fps !== 30 || timeline.width !== width || timeline.height !== height
      || typeof timeline.sourceSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(timeline.sourceSha256)
      || !Number.isSafeInteger(timeline.totalFrames) || timeline.totalFrames <= 0) {
    throw new Error("Timeline identity, source SHA-256, frame count, or export canvas is invalid.")
  }
  if (needsDisclosure && (!timeline.disclosure?.badgeText || !timeline.disclosure.transcriptLine
      || timeline.disclosure.badgeText !== spec.disclosure?.badgeText || timeline.disclosure.transcriptLine !== spec.disclosure?.transcriptLine)) {
    throw new Error("Timeline simulated disclosure is missing or differs from the scenario.")
  }
  const vertical = aspectRatio === "9:16" ? spec.verticalCut : undefined
  if (aspectRatio === "9:16" && (!vertical?.enabled || !allowsVerticalCut(spec.id, spec.mode, vertical.internalOnly))) {
    throw new Error("Scenario does not define an authorized vertical cut.")
  }
  const bounds = vertical?.targetSeconds ?? spec.targetSeconds
  if (!skipDurationBounds && (timeline.totalFrames / 30 < bounds[0] || timeline.totalFrames / 30 > bounds[1])) {
    throw new Error("Export duration is outside the scenario target bounds.")
  }
  const steps = vertical ? vertical.stepIds.map(id => spec.steps.find(step => step.id === id)) : spec.steps
  if (!Array.isArray(timeline.evidenceStills) || !Array.isArray(timeline.segments) || !Array.isArray(timeline.cues) || !Array.isArray(timeline.chapters)
      || !Array.isArray(timeline.cutBoundaries) || timeline.segments.length < steps.length + 2
      || timeline.cues.length !== steps.length) throw new Error("Timeline segments, cues, chapters, or cuts are incomplete.")
  const sourceSize = { width: 1920, height: 1080 }
  const size = { width, height }
  const badge = needsDisclosure ? spec.disclosure?.badgeText : undefined
  let previousEnd = 0
  let stepCursor = -1
  /** @type {string | undefined} */
  let previousStepId
  /** @type {number[]} */
  const stepEnds = []
  const chapters = [{ frame: 0, title: spec.intro.title }]
  const cuts = []
  const theme = getTheme(spec.theme)
  for (const [index, segment] of timeline.segments.entries()) {
    if (segment.startFrame !== previousEnd || !Number.isSafeInteger(segment.endFrame) || segment.endFrame <= segment.startFrame
        || !Array.isArray(segment.filters) || segment.filters.some(filter => typeof filter !== "string")) {
      throw new Error("Timeline segments must be contiguous, nonempty frame ranges with valid filters.")
    }
    previousEnd = segment.endFrame
    if (index !== 0) cuts.push({ beforeFrame: segment.startFrame - 1, afterFrame: segment.startFrame })
    if (index === 0 || index === timeline.segments.length - 1) {
      const expectedKind = index === 0 ? "intro" : "outro"
      if (segment.kind !== expectedKind) throw new Error("Timeline is missing its " + expectedKind + " card.")
      if (!isDeepStrictEqual(segment.filters, cardFilters(spec[expectedKind], size, theme, badge))) {
        throw new Error("Timeline " + expectedKind + " card filters differ from the scenario.")
      }
      continue
    }
    // A portrait step can span several consecutive segments (one per click window).
    const continuing = segment.kind === "step" && segment.stepId === previousStepId
    if (!continuing) stepCursor++
    previousStepId = segment.kind === "step" ? segment.stepId : undefined
    const step = steps[stepCursor]
    const cue = timeline.cues[stepCursor]
    stepEnds[stepCursor] = segment.endFrame
    if (segment.kind !== "step" || !step || !cue || segment.stepId !== step.id || segment.resultProvenance !== step.resultProvenance
        || cue.stepId !== step.id || cue.text !== step.caption || (!continuing && cue.startFrame !== segment.startFrame)
        || ![segment.sourceStartFrame, segment.sourceEndFrame, segment.holdFrames].every(Number.isSafeInteger)
        || segment.sourceStartFrame < 0 || segment.sourceEndFrame <= segment.sourceStartFrame || segment.holdFrames < 0
        || segment.holdFrames > MAX_HOLD_SECONDS * 30
        || segment.sourceEndFrame - segment.sourceStartFrame + segment.holdFrames !== segment.endFrame - segment.startFrame) {
      throw new Error("Timeline step, provenance, source frames, or caption cue differs from the scenario.")
    }
    if (!Array.isArray(segment.outputMasks) || !segment.transform || segment.outputMasks.some(mask =>
      !mask || !isRect(mask.rect) || !isInsideCanvas(mask.rect, timeline) || !isOpaqueFill(mask.fill)
      || !segment.filters.includes(drawBox(mask.rect, mask.fill)))) {
      throw new Error("Timeline has an invalid output mask or mask filter.")
    }
    const { transform } = segment
    resolveMasksForCanvas([], sourceSize, transform)
    const canvas = transform.pad ?? transform.scale ?? transform.crop ?? sourceSize
    if (canvas.width !== width || canvas.height !== height
        || !transformFilters(transform, theme).every(filter => segment.filters.includes(filter))
        || (aspectRatio === "9:16" && (!transform.crop || !transform.pad))) {
      throw new Error("Timeline crop, scale, or pad differs from its export canvas or filters.")
    }
    if (!transform.crop) {
      for (const mask of [...(spec.mandatoryMasks ?? []), ...(step.masks ?? [])]) {
        if (mask.required && !segment.outputMasks.some(resolved => resolved.id === mask.id && resolved.selector === mask.selector)) {
          throw new Error("Timeline is missing required output mask " + mask.id + ".")
        }
      }
    }
    if (step.chapter && !continuing) chapters.push({ frame: segment.startFrame, title: step.chapter })
  }
  if (stepCursor !== steps.length - 1 || timeline.cues.some((cue, index) => cue.endFrame !== stepEnds[index])) {
    throw new Error("Timeline segments, cues, chapters, or cuts are incomplete.")
  }
  for (const still of timeline.evidenceStills) {
    if (typeof still?.name !== "string" || !/^[a-z0-9][a-z0-9_-]*(?:\.png)?$/i.test(still.name)
        || !Number.isSafeInteger(still.frame) || still.frame < 0 || still.frame >= timeline.totalFrames) {
      throw new Error("Timeline evidence still has an invalid filename or frame.")
    }
  }
  chapters.push({ frame: timeline.segments.at(-1)?.startFrame ?? 0, title: spec.outro.title })
  const posterStep = timeline.segments.find(segment => segment.kind === "step" && segment.stepId === spec.posterStep)
    ?? timeline.segments[1]
  if (previousEnd !== timeline.totalFrames || !Number.isSafeInteger(timeline.posterFrame)
      || timeline.posterFrame < posterStep.startFrame || timeline.posterFrame >= posterStep.endFrame
      || !isDeepStrictEqual(timeline.cutBoundaries, cuts) || !isDeepStrictEqual(timeline.chapters, chapters)) {
    throw new Error("Timeline total frames, poster frame, cut boundaries, or chapters are inconsistent.")
  }
}

/** @param {string} text @param {EditTimeline} timeline @param {boolean} srt */
function verifyCaptions(text, timeline, srt) {
  const blocks = text.replaceAll("\r\n", "\n").trimEnd().split(/\n\n+/)
  if (!srt && blocks.shift() !== "WEBVTT") throw new Error("Missing WEBVTT header.")
  if (blocks.length !== timeline.cues.length) throw new Error("Caption cue count differs from the timeline.")
  for (const [index, cue] of timeline.cues.entries()) {
    const lines = blocks[index].split("\n")
    if (srt && lines.shift() !== String(index + 1)) throw new Error("SRT cue numbers must be sequential.")
    const expected = timestamp(cue.startFrame) + " --> " + timestamp(cue.endFrame)
    // The validated timeline already guarantees increasing, non-overlapping frame ranges.
    if (lines.shift() !== (srt ? expected.replaceAll(".", ",") : expected)) {
      throw new Error("Caption cue " + (index + 1) + " overlaps, is out of order, or differs from its start/end frames.")
    }
    if (lines.join("\n") !== (srt ? cue.text : escapeVtt(cue.text))) throw new Error("Caption cue text differs from the timeline.")
  }
}

/** @param {string} text @param {string} label */
function verifyPrivacy(text, label) {
  const result = scanTextForLeaks(text)
  if (!result.ok) {
    const kinds = new Set(result.findings.map(finding => finding.kind))
    throw new Error(label + " contains a privacy violation (" + [...kinds].join(", ") + ").")
  }
}

/** @param {StepSegment[]} segments @param {CaptureManifest} manifest @param {EditTimeline} timeline @param {ScenarioSpec} spec @param {string} [badge] */
function verifyStepCapture(segments, manifest, timeline, spec, badge) {
  const [{ stepId, startFrame }] = segments
  const capture = manifest.stepCaptures.find(step => step.stepId === stepId)
  const step = spec.steps.find(step => step.id === stepId)
  if (!step || !capture) throw new Error("Timeline step has no matching capture.")
  const theme = getTheme(spec.theme)
  // buildStepSegments reconstructs the crops, badge and click windows from the capture's focus, masks and click markers.
  const expected = buildStepSegments(step, capture, timeline.aspectRatio, { width: timeline.width, height: timeline.height },
    theme, badge, startFrame, stepClicks(manifest, stepId))
  if (!isDeepStrictEqual(segments, expected)) {
    throw new Error("Timeline step frames, crop, resolved masks, or filters differ from the capture.")
  }
}

/**
 * Every captured click inside the portrait output must have its target and cursor in the visible video
 * panel of the segment that covers the click frame. Clicks outside the cut (other steps, trimmed frames) are skipped.
 * @param {EditTimeline} timeline @param {CaptureManifest} manifest
 */
function verifyClickTargets(timeline, manifest) {
  if (timeline.aspectRatio !== "9:16") return
  for (const segment of timeline.segments) {
    if (segment.kind !== "step") continue
    for (const click of stepClicks(manifest, segment.stepId)) {
      if (click.frame < segment.sourceStartFrame || click.frame >= segment.sourceEndFrame) continue
      const problem = clickFramingProblem(segment, click)
      if (problem) throw new Error("Step " + segment.stepId + " click at source frame " + click.frame + ": " + problem + ".")
    }
  }
}

/** @param {string} path @param {ResolvedMask[]} masks @param {string} label */
export async function verifyStillMasks(path, masks, label) {
  const { ok, results } = await verifyMaskPixelsInPng(executable("ffmpeg"), path, masks)
  if (!ok) {
    throw new Error(label + " failed mask pixel verification (" + results.filter(mask => !mask.ok).map(mask => mask.id).join(", ") + ").")
  }
}

/** @param {string} root @param {string} candidate */
function isWithin(root, candidate) {
  const offset = relative(root, candidate)
  return !isAbsolute(offset) && offset !== ".." && !offset.startsWith(".." + sep)
}

/** @param {string} path @returns {Promise<string>} */
async function prospectiveRealpath(path) {
  try {
    return await realpath(path)
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT" || dirname(path) === path) throw error
    return join(await prospectiveRealpath(dirname(path)), basename(path))
  }
}

/** @param {string} dir @param {Set<string>} allowed @param {string} [prefix] */
async function verifyBundleContents(dir, allowed, prefix = "") {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && !prefix && entry.name === "boundaries") {
      await verifyBundleContents(path, allowed, "boundaries/")
      continue
    }
    if (!entry.isFile() || !allowed.has(prefix + entry.name)) {
      throw new Error("Unexpected entry in publishable bundle: " + prefix + entry.name)
    }
    if (/\.json$/i.test(entry.name)) {
      const contents = await readFile(path, "utf8")
      let hasDomAudit = false
      try {
        JSON.parse(contents, (key, value) => {
          if (key === "domAuditText") hasDomAudit = true
          return value
        })
      } catch {
        throw new Error("Invalid JSON in publishable bundle: " + entry.name)
      }
      if (hasDomAudit) throw new Error("DOM audit key in publishable JSON: " + entry.name)
    }
  }
}

/** @param {VerifyOptions} options @param {string | undefined} manifestPath @param {CaptureManifest | undefined} capture */
async function verifyBundleBoundary(options, manifestPath, capture) {
  const out = resolve(options.outputDir)
  const realOut = await realpath(out)
  for (const evidence of [options.desktopStillPath, options.mobileStillPath, options.desktopCuesDir, options.mobileCuesDir]) {
    if (!evidence) continue
    const target = resolve(evidence)
    if (isWithin(out, target) || isWithin(realOut, await prospectiveRealpath(target))) {
      throw new Error("Docs evidence must be outside the publishable bundle.")
    }
  }
  if (manifestPath) {
    const manifest = resolve(manifestPath)
    if (isWithin(out, manifest) || isWithin(realOut, await realpath(manifest))) {
      throw new Error("Capture manifest must be outside the publishable bundle.")
    }
    if (capture) {
      const source = resolve(dirname(manifest), capture.sourceVideo)
      const realSource = await realpath(source).catch(error => {
        if (error.code !== "ENOENT") throw error
        return source
      })
      if (isWithin(out, source) || isWithin(realOut, realSource)) {
        throw new Error("Source capture video must be outside the publishable bundle.")
      }
    }
  }
  const allowed = new Set()
  // A directory can contain both cuts (including custom base names). Only validated
  // timelines for this scenario and capture can authorize files in that directory.
  for (const entry of await readdir(out, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-z0-9][a-z0-9_-]*-timeline\.json$/i.test(entry.name)) continue
    const baseName = entry.name.slice(0, -"-timeline.json".length)
    const timeline = /** @type {EditTimeline} */ (JSON.parse(await readFile(join(out, entry.name), "utf8")))
    if (typeof timeline?.sourceSha256 !== "string" || timeline.sourceSha256.toLowerCase() !== capture?.sourceSha256.toLowerCase()
        || !["16:9", "9:16"].includes(timeline.aspectRatio)) {
      throw new Error("Publish timeline must use the verified capture and a supported ratio: " + entry.name)
    }
    verifyTimeline(timeline, { ...options, aspectRatio: timeline.aspectRatio, skipDurationBounds: true },
      validateScenarioContract(options.spec).requiresSimulatedDisclosure)
    const declaredStills = new Set(options.spec.steps.map(step => step.stillName).filter(Boolean))
    if (timeline.evidenceStills.some(still => !declaredStills.has(still.name))) {
      throw new Error("Publish timeline contains an undeclared still: " + entry.name)
    }
    for (const suffix of [".mp4", ...textSuffixes]) allowed.add(baseName + suffix)
    for (const still of outputStills(baseName, timeline, { extractCutBoundaries: true })) allowed.add(still.name)
  }
  await verifyBundleContents(out, allowed)
}

/**
 * @param {EditTimeline} timeline @param {string} video @param {string} basePath
 * @param {(label: string, run: () => void | Promise<void>) => Promise<void>} check
 * @param {boolean} videoValid
 */
async function verifyStills(timeline, video, basePath, check, videoValid) {
  const { width, height, posterFrame } = timeline
  const root = dirname(basePath)
  const baseName = basename(basePath)
  const poster = { label: "Poster PNG", pngPath: basePath + "-poster.png", frame: posterFrame, width, height }
  const targets = [poster]
  const maskTargets = [poster]
  for (const [index, boundary] of timeline.cutBoundaries.entries()) {
    for (const [frame, side] of /** @type {const} */ ([[boundary.beforeFrame, "before"], [boundary.afterFrame, "after"]])) {
      const label = baseName + "-cut-" + String(index + 1).padStart(2, "0") + "-" + side + ".png"
      targets.push({ label, frame, pngPath: join(root, "boundaries", label), width, height })
    }
  }
  for (const still of timeline.evidenceStills) {
    const name = still.name.endsWith(".png") ? still.name : still.name + ".png"
    const target = { label: "Evidence " + name, frame: still.frame, pngPath: join(root, name), width, height }
    targets.push(target)
    maskTargets.push(target)
  }
  /** @type {typeof targets} */
  const validated = []
  for (const target of targets) {
    await check(target.label, async () => {
      await verifyPng(target.pngPath, timeline)
      validated.push(target)
    })
  }
  if (videoValid && validated.length === targets.length) {
    await check("Stills match MP4", async () => {
      const comparison = await compareStillFilesToVideoFrames(executable("ffmpeg"), video, targets)
      if (!comparison.ok) throw new Error(comparison.mismatches.map(({ label, frame, reason }) =>
        `${label} frame ${frame}: ${reason}`).join("\n"))
    })
  }
  for (const target of maskTargets) {
    if (!validated.includes(target)) continue
    const segment = timeline.segments.find(segment => segment.startFrame <= target.frame && target.frame < segment.endFrame)
    if (segment?.kind !== "step" || !segment.outputMasks.length) continue
    const label = target === poster ? "Poster" : target.label
    await check(label + " mask pixels", () => verifyStillMasks(target.pngPath, segment.outputMasks, label))
  }
}

/** @param {VerifyOptions} options @returns {Promise<VerificationReport>} */
export async function verifyExport(options) {
  const { spec, outputDir, baseName, aspectRatio = "16:9", captureManifestPath } = options
  /** @type {NonNullable<VerificationReport["checks"]>} */
  const checks = {}
  /** @type {VerificationReport} */
  const report = { ok: false, errors: [], warnings: [], checks }
  /** @param {string} label @param {() => void | Promise<void>} run */
  const check = async (label, run) => {
    try {
      await run()
      checks[label] = true
    } catch (error) {
      checks[label] = false
      report.errors.push(label + ": " + (error instanceof Error ? error.message : String(error)))
    }
  }
  const manifestPath = captureManifestPath?.trim() ? captureManifestPath : undefined
  if (!manifestPath) await check("Capture manifest", () => {
    throw new Error("Capture manifest path is required for acceptance verification.")
  })
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(baseName) || (aspectRatio !== "16:9" && aspectRatio !== "9:16")) {
    report.errors.push("Invalid export base name or aspect ratio.")
    return report
  }
  const contract = validateScenarioContract(spec)
  if (!contract.ok) {
    report.errors.push(...contract.errors)
    return report
  }
  report.warnings.push(...contract.warnings)
  /** @type {CaptureManifest | undefined} */
  let capture
  if (manifestPath) {
    await check("Capture manifest", async () => {
      const parsed = /** @type {CaptureManifest} */ (JSON.parse(await readFile(resolve(manifestPath), "utf8")))
      const validation = validateCaptureManifest(spec, parsed)
      if (!validation.ok) throw new Error(validation.errors.join("\n"))
      if (typeof parsed.sourceVideo !== "string" || !parsed.sourceVideo.trim()) {
        throw new Error("Capture manifest sourceVideo is required.")
      }
      capture = parsed
      if (parsed.domAuditText !== undefined && (!Array.isArray(parsed.domAuditText)
          || parsed.domAuditText.some(line => typeof line !== "string"))) throw new Error("Capture DOM audit must be an array of strings.")
      for (const line of parsed.domAuditText ?? []) {
        assertExpectedCaptureText(line)
        verifyPrivacy(line, "Capture DOM audit")
      }
    })
  }
  await check("Bundle boundary", () => verifyBundleBoundary(options, manifestPath, capture))
  if (!checks["Capture manifest"] || !checks["Bundle boundary"]) return report
  const basePath = resolve(outputDir, baseName)
  const video = basePath + ".mp4"
  const poster = basePath + "-poster.png"
  for (const suffix of [".mp4", ...textSuffixes, "-poster.png"]) {
    await check(baseName + suffix, async () => {
      if (!(await stat(basePath + suffix)).isFile()) throw new Error("Required export file must be a regular file.")
    })
  }
  /** @type {Map<string, string>} */
  const text = new Map()
  for (const suffix of textSuffixes) {
    if (!checks[baseName + suffix]) continue
    await check(suffix + " privacy", async () => {
      const content = await readFile(basePath + suffix, "utf8")
      text.set(suffix, content)
      verifyPrivacy(content, baseName + suffix)
    })
  }
  /** @type {EditTimeline | undefined} */
  let timeline
  const serializedTimeline = text.get("-timeline.json")
  if (serializedTimeline !== undefined) {
    await check("Timeline and contract", () => {
      const parsed = /** @type {EditTimeline} */ (JSON.parse(serializedTimeline))
      verifyTimeline(parsed, options, contract.requiresSimulatedDisclosure)
      timeline = parsed
    })
  }
  if (!timeline) return report
  const edit = timeline
  const disclosureBadge = contract.requiresSimulatedDisclosure ? spec.disclosure?.badgeText : undefined
  if (capture) {
    const manifest = capture
    await check("Timeline matches capture", () => {
      if (edit.sourceSha256.toLowerCase() !== manifest.sourceSha256.toLowerCase()) throw new Error("Capture source SHA-256 differs from the timeline.")
      /** @type {Map<string, StepSegment[]>} */
      const groups = new Map()
      for (const segment of edit.segments) if (segment.kind === "step") groups.set(segment.stepId, [...groups.get(segment.stepId) ?? [], segment])
      for (const segments of groups.values()) verifyStepCapture(segments, manifest, edit, spec, disclosureBadge)
    })
    await check("Click targets in frame", () => verifyClickTargets(edit, manifest))
  }
  if (checks[baseName + ".mp4"]) await check("MP4 hygiene", () => verifyVideo(video, edit))
  for (const [suffix, srt] of /** @type {const} */ ([[".vtt", false], [".srt", true]])) {
    const captions = text.get(suffix)
    if (captions !== undefined) await check(suffix + " sync", () => verifyCaptions(captions, edit, srt))
  }
  await check("Chapters", () => {
    const chapters = text.get("-chapters.txt")?.trimEnd().split(/\r?\n/)
    const expected = edit.chapters.map(chapter => timestamp(chapter.frame) + " " + chapter.title)
    if (!isDeepStrictEqual(chapters, expected)) throw new Error("Chapter timestamps or text differ from the timeline.")
  })
  const transcript = text.get("-transcript.md")
  const disclosureLine = contract.requiresSimulatedDisclosure ? spec.disclosure?.transcriptLine : undefined
  await check("Transcript", () => {
    if (!transcript?.trim()) throw new Error("Transcript must be nonempty.")
    if (disclosureLine && !transcript.split(/\r?\n/).some(line => line.trim() === disclosureLine)) {
      throw new Error("Transcript is missing the simulated disclosure line.")
    }
    for (const cue of edit.cues) {
      if (!transcript.includes(cue.text)) throw new Error("Transcript is missing a timeline cue.")
    }
  })
  if (checks["MP4 hygiene"]) {
    await check("MP4 masked segments", async () => {
      const maskedSegments = edit.segments.filter(
        /** @returns {segment is StepSegment} */
        segment => segment.kind === "step" && segment.outputMasks.length > 0,
      )
      const verification = await verifyMaskPixelsInVideoFrames(executable("ffmpeg"), video, maskedSegments)
      if (!verification.ok) throw new Error(verification.failures.map(({ stepId, frame, maskId, reason }) =>
        `${stepId} frame ${frame} mask ${maskId}: ${reason}`).join("\n"))
    })
  }
  await verifyStills(edit, video, basePath, check, checks["MP4 hygiene"] === true)
  if (report.errors.length === 0 && options.verifyEmbed !== false) {
    await check("Docs embed", async () => {
      const { verifyDocsEmbed } = await import("./verify-embed.mjs")
      const embed = await verifyDocsEmbed({
        videoPath: video, posterPath: poster, vttPath: basePath + ".vtt", transcriptPath: basePath + "-transcript.md",
        timeline: edit, disclosureLine, disclosureBadge, desktopStillPath: options.desktopStillPath, mobileStillPath: options.mobileStillPath,
        desktopCuesDir: options.desktopCuesDir, mobileCuesDir: options.mobileCuesDir,
        sampleTimeSeconds: options.sampleTimeSeconds,
      })
      report.embed = embed.metrics
      report.warnings.push(...embed.warnings)
      if (!embed.ok) throw new Error(embed.errors.join("\n"))
    })
    if (options.desktopStillPath || options.mobileStillPath || options.desktopCuesDir || options.mobileCuesDir) {
      await check("Bundle boundary", () => verifyBundleBoundary(options, manifestPath, capture))
    }
  }
  report.ok = report.errors.length === 0
  return report
}
