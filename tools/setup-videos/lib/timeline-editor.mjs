import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { constants } from "node:fs"
import { copyFile, link, lstat, mkdir, mkdtemp, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { allowsVerticalCut, assertValidScenarioContract, MAX_HOLD_SECONDS, validateCaptureManifest } from "./contract.mjs"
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
const PORTRAIT_PANEL = { top: 230, height: 1470 }
/** Zoom that renders 14 px app body text at about 22 px in the portrait export. */
const PORTRAIT_ZOOM = 1.6
/** Zoom for a focus too wide for {@link PORTRAIT_ZOOM}: the widest window that still reads at about 20 px. */
const PORTRAIT_WIDE_ZOOM = 1.5
/** Focus width above which the portrait crop stops fitting it whole. */
const PORTRAIT_WIDE_LIMIT = 900
/** Source pixels kept between a click target or cursor point and the portrait crop edge. */
const CLICK_MARGIN = 32
/** A portrait window follows a click this many frames early, so the cursor approach is visible. */
const CLICK_LEAD_FRAMES = 15
/** A click window returns to the step crop this many frames after the click, so what the click reveals is readable. */
const CLICK_RETURN_FRAMES = 30
/** Landscape steps with a disclosure badge reserve this band above the app so the badge never covers content. */
const BADGE_BAND = 64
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

/** @param {string} text @param {number} maxCharsPerLine */
export function wrapTextLines(text, maxCharsPerLine) {
  if (!Number.isSafeInteger(maxCharsPerLine) || maxCharsPerLine < 1) throw new Error("Line length must be a positive integer.")
  const clean = text.replaceAll("'", "’").replace(/[\p{Cc}\u2028\u2029]/gu, " ").trim()
  if (!clean) return []
  const lines = []
  let line = ""
  let length = 0
  for (const word of clean.split(/\s+/u)) {
    const characters = Array.from(word)
    if (length && length + 1 + characters.length <= maxCharsPerLine) {
      line += " " + word
      length += 1 + characters.length
      continue
    }
    if (length) lines.push(line)
    let offset = 0
    while (characters.length - offset > maxCharsPerLine) {
      lines.push(characters.slice(offset, offset + maxCharsPerLine).join(""))
      offset += maxCharsPerLine
    }
    line = offset ? characters.slice(offset).join("") : word
    length = characters.length - offset
  }
  lines.push(line)
  return lines
}

/** @param {string} text */
function textWidthInEm(text) {
  let width = 0
  for (const character of text) {
    if (/[ ilI.,:;!'’|]/u.test(character)) width += 0.38
    else if (/[MWmw@%&]/u.test(character)) width += 1.12
    else if (/[A-Z]/u.test(character)) width += 0.82
    else if (/[\x20-\x7e]/u.test(character)) width += 0.73
    else width += 1.05
  }
  return width
}

/** @param {string[]} copy @param {number} size @param {number} available */
function wrapAtSize(copy, size, available) {
  let maxChars = Math.max(1, Math.floor(available / (size * 0.72)))
  let lines = copy.flatMap(line => wrapTextLines(line, maxChars))
  while (maxChars > 1 && lines.some(line => textWidthInEm(line) * size > available)) {
    lines = copy.flatMap(line => wrapTextLines(line, --maxChars))
  }
  return lines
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
 * The first region the badge rectangle overlaps, if any.
 * @param {Rect} badge @param {Rect[]} regions
 */
export function badgeOverlap(badge, regions) {
  return regions.find(region => intersects(badge, region))
}

/**
 * Cards place the badge at the frame edges. Steps pass the placed `content` rectangle,
 * and the badge goes into the free band beside it. A badge that would overlap the
 * content, a mask, or the focus region is rejected.
 * @param {string} label @param {CanvasSize} canvas @param {Theme} theme @param {Rect[]} [occupied]
 * @param {Rect} [content] @param {Rect[]} [avoid]
 */
export function badgeFilters(label, canvas, theme, occupied = [], content, avoid = []) {
  const landscape = canvas.width > canvas.height
  const margin = 52
  const height = landscape ? 56 : 58
  const bottom = canvas.height - margin - height
  const blocked = [...occupied, ...avoid, ...(content ? [content] : [])]
  const topBand = landscape && content && content.y >= height ? Math.floor((content.y - height) / 2) : undefined
  for (let fontSize = 28; fontSize >= 22; fontSize--) {
    const width = Math.ceil(fontSize * textWidthInEm(label)) + 56
    if (width > canvas.width - 2 * margin) continue
    const center = Math.floor((canvas.width - width) / 2)
    const right = canvas.width - width - margin
    const candidates = [
      ...(topBand === undefined ? [] : [{ x: center, y: topBand, width, height }]),
      ...(landscape && !content ? [center, right, margin].map(x => ({ x, y: 20, width, height })) : []),
      ...(landscape && !content ? [right, center, margin] : [center]).map(x => ({ x, y: bottom, width, height })),
    ]
    const bounds = candidates.find(rect => !badgeOverlap(rect, blocked))
    if (!bounds) continue
    return [
      drawBox(bounds, theme.badgeBgFfmpeg),
      drawBox(bounds, theme.badgeBorderFfmpeg, 2),
      drawText(label, bounds.x + "+" + Math.floor(width / 2) + "-tw/2", bounds.y + "+(" + height + "-th)/2", fontSize, theme.textFfmpeg, true),
    ]
  }
  throw new Error("No readable simulated disclosure badge position clears the content, masks, and focus region.")
}

/** @param {CardSpec} card @param {CanvasSize} size @param {Theme} theme @param {string} [badge] */
export function cardFilters(card, size, theme, badge) {
  const landscape = size.width > size.height
  const margin = Math.round(size.width * 0.09)
  const available = size.width - 2 * margin
  const top = Math.round(size.height * (landscape ? 0.25 : 0.30))
  const bottom = size.height - (landscape ? 88 : 160)
  const titlePreferred = landscape ? 68 : 56
  const titleMinimum = landscape ? 48 : 42
  const subtitlePreferred = landscape ? 34 : 32
  const subtitleMinimum = landscape ? 26 : 24
  const eyebrowSize = 32
  const eyebrowLines = wrapAtSize([card.eyebrow], eyebrowSize, available)
  const eyebrowY = top + 40
  const titleY = eyebrowY + eyebrowLines.length * 44 + 20
  for (let reduction = 0; reduction <= titlePreferred - titleMinimum; reduction++) {
    const titleSize = titlePreferred - reduction
    const subtitleSize = Math.max(subtitleMinimum, subtitlePreferred - reduction)
    const titleLines = wrapAtSize([card.title], titleSize, available)
    const subtitles = wrapAtSize(card.subtitleLines, subtitleSize, available)
    const titleSpacing = titleSize + 18
    const subtitleSpacing = subtitleSize + 14
    const subtitleY = titleY + titleLines.length * titleSpacing + 22
    if (subtitleY + subtitles.length * subtitleSpacing > bottom) continue
    return [
      drawBox({ x: margin, y: top, width: 92, height: 8 }, theme.accentFfmpeg),
      ...eyebrowLines.map((line, index) => drawText(line, margin, eyebrowY + index * 44, eyebrowSize, theme.accentFfmpeg, true)),
      ...titleLines.map((line, index) => drawText(line, margin, titleY + index * titleSpacing, titleSize, theme.textFfmpeg, true)),
      ...subtitles.map((line, index) => drawText(line, margin, subtitleY + index * subtitleSpacing, subtitleSize, theme.mutedFfmpeg)),
      ...(badge ? badgeFilters(badge, size, theme) : []),
    ]
  }
  throw new Error("Card copy cannot fit inside the canvas at a readable size.")
}

/** @param {number} value */
function evenFloor(value) {
  return Math.floor(value / 2) * 2
}

/** @param {number} start @param {number} end @param {number} extent @param {number} limit @param {number} [safeInset] */
function cropOrigin(start, end, extent, limit, safeInset = 0) {
  const earliest = Math.max(0, Math.ceil((end - extent) / 2) * 2)
  const latest = Math.min(evenFloor(start), limit - extent)
  if (earliest > latest) return undefined
  const centered = (start + end - extent) / 2
  return Math.max(earliest, Math.min(evenFloor(Math.min(centered, start - safeInset)), latest))
}

/** @param {Rect} focus @param {FocusAnchor} anchor */
function landscapeTransform(focus, anchor) {
  const area = expandRect(focus, anchor.padding ?? 64, SOURCE_SIZE.width, SOURCE_SIZE.height)
  const firstUnits = Math.ceil(Math.max(anchor.zoomScale ? 60 / anchor.zoomScale : 22, area.width / 32, area.height / 18))
  /** @type {Rect | undefined} */
  let closest
  for (let units = firstUnits; units <= 60; units++) {
    const width = units * 32
    const height = units * 18
    const safeTop = 80 * height / SOURCE_SIZE.height
    const x = cropOrigin(area.x, area.x + area.width, width, SOURCE_SIZE.width)
    const y = cropOrigin(area.y, area.y + area.height, height, SOURCE_SIZE.height, Math.max(0, safeTop - (focus.y - area.y)))
    if (x === undefined || y === undefined) continue
    const crop = { x, y, width, height }
    closest ??= crop
    if (focus.y - y >= safeTop) return { crop, scale: { ...SOURCE_SIZE } }
    if (anchor.minReadableWidth !== undefined && focus.width * SOURCE_SIZE.width / (width + 32) < anchor.minReadableWidth) break
  }
  return { crop: closest ?? { x: 0, y: 0, ...SOURCE_SIZE }, scale: { ...SOURCE_SIZE } }
}

/**
 * Crop a window around the focus that has the panel's aspect ratio, so the panel is filled
 * with app content at about 1.6x zoom. A focus wider than the window keeps its left edge and
 * top at 1.5x zoom (text reads left to right). Clicks outside that window get their own window,
 * see {@link buildStepSegments}.
 * @param {Rect | undefined} focus @param {FocusAnchor | undefined} anchor
 */
function portraitCrop(focus, anchor) {
  const { width } = PORTRAIT_SIZE
  const panelRatio = PORTRAIT_PANEL.height / width
  const evenCeil = (/** @type {number} */ value) => Math.ceil(value / 2) * 2
  const area = focus && anchor?.crop9x16 !== false
    ? expandRect(focus, anchor?.padding ?? 56, SOURCE_SIZE.width, SOURCE_SIZE.height)
    : { x: 0, y: 0, ...SOURCE_SIZE }
  let cropWidth = SOURCE_SIZE.width
  let cropHeight = SOURCE_SIZE.height
  if (area.width < SOURCE_SIZE.width || area.height < SOURCE_SIZE.height) {
    const zoom = anchor?.zoomScale ?? PORTRAIT_ZOOM
    const wide = area.width > PORTRAIT_WIDE_LIMIT
    cropWidth = wide ? evenCeil(width / PORTRAIT_WIDE_ZOOM)
      : Math.min(SOURCE_SIZE.width, evenCeil(Math.max(area.width, area.height / panelRatio, width / zoom)))
    cropHeight = Math.min(SOURCE_SIZE.height, evenCeil(wide ? cropWidth * panelRatio : Math.max(area.height, cropWidth * panelRatio)))
  }
  const fitted = (/** @type {number | undefined} */ origin, /** @type {number} */ start, /** @type {number} */ extent, /** @type {number} */ limit) =>
    origin ?? Math.max(0, Math.min(evenFloor(start), limit - extent))
  return {
    x: fitted(cropOrigin(area.x, area.x + area.width, cropWidth, SOURCE_SIZE.width), area.x, cropWidth, SOURCE_SIZE.width),
    y: fitted(cropOrigin(area.y, area.y + area.height, cropHeight, SOURCE_SIZE.height), area.y, cropHeight, SOURCE_SIZE.height),
    width: cropWidth, height: cropHeight,
  }
}

/** @param {Rect} crop */
function portraitLayout(crop) {
  const { width, height } = PORTRAIT_SIZE
  const panel = PORTRAIT_PANEL
  const ratio = Math.min(width / crop.width, panel.height / crop.height)
  const scale = { width: Math.max(2, evenFloor(crop.width * ratio)), height: Math.max(2, evenFloor(crop.height * ratio)) }
  const pad = { width, height, x: evenFloor((width - scale.width) / 2), y: panel.top + evenFloor((panel.height - scale.height) / 2) }
  return { crop, scale, pad }
}

/** @param {Rect | undefined} focus @param {FocusAnchor | undefined} anchor */
function portraitTransform(focus, anchor) {
  return portraitLayout(portraitCrop(focus, anchor))
}

/** @typedef {{ frame: number, rect: Rect, point: { x: number, y: number } }} ClickTarget */

/**
 * Click targets captured for one step, in frame order.
 * @param {CaptureManifest} manifest @param {string} stepId
 * @returns {ClickTarget[]}
 */
export function stepClicks(manifest, stepId) {
  /** @type {ClickTarget[]} */
  const clicks = []
  for (const { type, stepId: id, frame, rect, point } of manifest.markers ?? []) {
    if (type === "click" && id === stepId && rect && point) clicks.push({ frame, rect, point })
  }
  return clicks.sort((a, b) => a.frame - b.frame)
}

/**
 * The source region a portrait window must hold for a click: the cursor point and the target
 * center always, and the whole target when it fits next to them.
 * @param {ClickTarget} click @param {CanvasSize} limit
 */
function clickBox(click, limit) {
  const target = clampRect(click.rect, SOURCE_SIZE.width, SOURCE_SIZE.height)
  const xs = [click.point.x, target.x + target.width / 2]
  const ys = [click.point.y, target.y + target.height / 2]
  const box = (/** @type {number[]} */ x, /** @type {number[]} */ y) => ({
    x0: Math.min(...x) - CLICK_MARGIN, x1: Math.max(...x) + CLICK_MARGIN, y0: Math.min(...y) - CLICK_MARGIN, y1: Math.max(...y) + CLICK_MARGIN,
  })
  const full = box([...xs, target.x, target.x + target.width], [...ys, target.y, target.y + target.height])
  return full.x1 - full.x0 <= limit.width && full.y1 - full.y0 <= limit.height ? full : box(xs, ys)
}

/** @param {Rect} crop @param {ReturnType<typeof clickBox>} box */
function cropHolds(crop, box) {
  return box.x0 >= crop.x && box.x1 <= crop.x + crop.width && box.y0 >= crop.y && box.y1 <= crop.y + crop.height
}

/**
 * Pick the crop origin on one axis that holds [low, high], covers the most of [focusStart, focusEnd],
 * and, on a tie, sits closest to centered on the click.
 * @param {number} low @param {number} high @param {number} extent @param {number} limit @param {number} focusStart @param {number} focusEnd
 */
function placeAxis(low, high, extent, limit, focusStart, focusEnd) {
  const earliest = Math.max(0, Math.ceil((high - extent) / 2) * 2)
  const latest = Math.min(evenFloor(low), limit - extent)
  if (earliest > latest) return undefined
  const centered = (low + high - extent) / 2
  let best = earliest
  let bestOverlap = -1
  for (const wanted of [earliest, latest, focusStart, focusEnd - extent, centered]) {
    const origin = Math.max(earliest, Math.min(evenFloor(wanted), latest))
    const overlap = Math.max(0, Math.min(focusEnd, origin + extent) - Math.max(focusStart, origin))
    if (overlap > bestOverlap || (overlap === bestOverlap && Math.abs(origin - centered) < Math.abs(best - centered))) {
      best = origin
      bestOverlap = overlap
    }
  }
  return best
}

/**
 * A window of the same size as `current` that holds the click, keeps as much of the focus as possible,
 * and is `current` itself when it already holds the click.
 * @param {Rect} current @param {Rect} focus @param {ClickTarget} click
 */
function portraitClickCrop(current, focus, click) {
  const box = clickBox(click, current)
  if (cropHolds(current, box)) return current
  const x = placeAxis(box.x0, box.x1, current.width, SOURCE_SIZE.width, focus.x, focus.x + focus.width)
  const y = placeAxis(box.y0, box.y1, current.height, SOURCE_SIZE.height, focus.y, focus.y + focus.height)
  return x === undefined || y === undefined ? current : { x, y, width: current.width, height: current.height }
}

/**
 * Why a click is not properly framed in a portrait step segment, or undefined when it is: the target
 * center and the cursor point must sit inside the cropped video panel, which keeps clear of the caption
 * above and the disclosure badge below.
 * @param {{ transform: VideoTransform }} segment @param {ClickTarget} click @param {number} [margin]
 */
export function clickFramingProblem({ transform: { crop, scale, pad } }, click, margin = 16) {
  if (!crop || !scale || !pad) return "the segment has no cropped video panel"
  const target = clampRect(click.rect, SOURCE_SIZE.width, SOURCE_SIZE.height)
  for (const [label, point] of /** @type {const} */ ([
    ["click target", { x: target.x + target.width / 2, y: target.y + target.height / 2 }], ["cursor", click.point],
  ])) {
    if (point.x - crop.x < margin || crop.x + crop.width - point.x < margin
        || point.y - crop.y < margin || crop.y + crop.height - point.y < margin) {
      return "the " + label + " at " + Math.round(point.x) + "," + Math.round(point.y) + " is outside the visible crop"
    }
    const y = pad.y + (point.y - crop.y) * scale.height / crop.height
    if (y < PORTRAIT_PANEL.top || y > PORTRAIT_PANEL.top + PORTRAIT_PANEL.height) return "the " + label + " is under the caption or badge area"
  }
  return undefined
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

/** @param {string} text @param {number} available */
function portraitHeading(text, available) {
  for (let size = 48; size >= 42; size -= 2) {
    const lines = wrapAtSize([text], size, available)
    if (lines.length <= 2) return { lines, size }
  }
  const size = 42
  const [first, second] = wrapAtSize([text], size, available)
  const characters = Array.from(second)
  while (characters.length && textWidthInEm(characters.join("") + "…") * size > available) characters.pop()
  return { lines: [first, characters.join("").trimEnd() + "…"], size }
}

/**
 * @typedef {{ sourceStartFrame?: number, sourceEndFrame?: number, holdFrames?: number, transform?: VideoTransform }} StepWindow
 */

/** @param {ScenarioStep} step @param {StepCapture} capture */
function stepFocus(step, capture) {
  const region = capture.focusRect ?? step.focus?.fallbackRect
  const focus = region && clampRect(region, SOURCE_SIZE.width, SOURCE_SIZE.height)
  if (focus && (!focus.width || !focus.height)) throw new Error("Focus rectangle is outside the capture canvas.")
  return focus
}

/** @param {ScenarioStep} step @param {boolean} vertical */
function stepHoldFrames(step, vertical) {
  const holdFrames = toFrames((vertical ? step.verticalHoldSeconds ?? step.holdSeconds : step.holdSeconds) ?? 0)
  if (holdFrames > MAX_HOLD_SECONDS * FPS) {
    throw new Error("Step " + step.id + " exceeds the maximum hold/freeze limit of " + MAX_HOLD_SECONDS + " seconds.")
  }
  return holdFrames
}

/**
 * @param {ScenarioStep} step @param {StepCapture} capture @param {AspectRatio} aspectRatio @param {CanvasSize} size
 * @param {Theme} theme @param {string | undefined} badge @param {number} startFrame
 * @returns {StepSegment}
 */
export function buildStep(step, capture, aspectRatio, size, theme, badge, startFrame) {
  return stepSegment(step, capture, aspectRatio, size, theme, badge, startFrame, {})
}

/**
 * One step segment, or one slice of a step when `view` narrows its source frames and crop.
 * @param {ScenarioStep} step @param {StepCapture} capture @param {AspectRatio} aspectRatio @param {CanvasSize} size
 * @param {Theme} theme @param {string | undefined} badge @param {number} startFrame @param {StepWindow} view
 * @returns {StepSegment}
 */
function stepSegment(step, capture, aspectRatio, size, theme, badge, startFrame, view) {
  const vertical = aspectRatio === "9:16"
  const holdFrames = view.holdFrames ?? stepHoldFrames(step, vertical)
  const sourceStartFrame = view.sourceStartFrame ?? capture.readyFrame
  const sourceEndFrame = view.sourceEndFrame ?? capture.endFrame
  const focus = stepFocus(step, capture)
  /** @type {VideoTransform} */
  const transform = view.transform ? structuredClone(view.transform) : vertical ? portraitTransform(focus, step.focus)
    : focus && step.focus?.crop16x9 ? landscapeTransform(focus, step.focus) : {}
  const showBadge = Boolean(badge && step.resultProvenance === "fixture")
  if (showBadge && !vertical) {
    // Shrink the app slightly so the disclosure badge gets its own band above it.
    const inner = { width: evenFloor(size.width * (size.height - BADGE_BAND) / size.height), height: size.height - BADGE_BAND }
    transform.scale = inner
    transform.pad = { width: size.width, height: size.height, x: evenFloor((size.width - inner.width) / 2), y: BADGE_BAND }
  }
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
    const heading = portraitHeading(step.chapter ?? step.caption, size.width - 104)
    filters.push(
      drawBox({ x: 52, y: 58, width: 80, height: 8 }, theme.accentFfmpeg),
      ...heading.lines.map((line, index) => drawText(line, 52, 86 + index * 58, heading.size, theme.textFfmpeg, true)),
    )
  }
  if (badge && showBadge) {
    const avoid = highlight ? [highlight] : []
    const content = transform.pad && transform.scale ? { x: transform.pad.x, y: transform.pad.y, ...transform.scale } : undefined
    filters.push(...badgeFilters(badge, size, theme, outputMasks.map(mask => mask.rect), content, avoid))
  }
  return {
    kind: "step", stepId: step.id, resultProvenance: capture.resultProvenance, transform, outputMasks, filters,
    sourceStartFrame, sourceEndFrame, holdFrames, startFrame, endFrame: startFrame + sourceEndFrame - sourceStartFrame + holdFrames,
  }
}

/**
 * The segments of one step. A portrait step is split where a click leaves the visible crop: from
 * {@link CLICK_LEAD_FRAMES} before the click, a window that holds the click target and cursor (and as
 * much of the focus as fits) replaces the step window, and the step crop returns {@link CLICK_RETURN_FRAMES} after the click. Windows change with a hard reframe, and each
 * has its own static masks. Landscape steps and steps without clicks are one segment.
 * @param {ScenarioStep} step @param {StepCapture} capture @param {AspectRatio} aspectRatio @param {CanvasSize} size
 * @param {Theme} theme @param {string | undefined} badge @param {number} startFrame @param {ClickTarget[]} [clicks]
 * @returns {StepSegment[]}
 */
export function buildStepSegments(step, capture, aspectRatio, size, theme, badge, startFrame, clicks = []) {
  const followed = aspectRatio === "9:16" ? clicks.filter(click => click.frame >= capture.readyFrame && click.frame < capture.endFrame) : []
  if (!followed.length) return [buildStep(step, capture, aspectRatio, size, theme, badge, startFrame)]
  const focus = stepFocus(step, capture)
  const base = portraitTransform(focus, step.focus)
  const whole = focus ?? { x: 0, y: 0, ...SOURCE_SIZE }
  const windows = [{ from: capture.readyFrame, transform: base }]
  let lastClick = -1
  /** @type {number | undefined} */
  let returnFrom
  // Go back to the step crop once the click has landed, unless the next click's window opens first.
  const returnToBase = (/** @type {number} */ before) => {
    if (returnFrom !== undefined && returnFrom < before) windows.push({ from: returnFrom, transform: base })
    returnFrom = undefined
  }
  for (const click of followed) {
    const from = Math.max(click.frame - CLICK_LEAD_FRAMES, lastClick + 1, capture.readyFrame)
    returnToBase(from)
    const current = /** @type {typeof windows[number]} */ (windows.at(-1))
    const crop = portraitClickCrop(current.transform.crop, whole, click)
    lastClick = click.frame
    if (crop !== current.transform.crop) {
      if (from <= current.from) current.transform = portraitLayout(crop)
      else windows.push({ from, transform: portraitLayout(crop) })
    }
    const held = /** @type {typeof windows[number]} */ (windows.at(-1)).transform.crop
    const home = base.crop
    returnFrom = held.x === home.x && held.y === home.y && held.width === home.width && held.height === home.height
      ? undefined : click.frame + CLICK_RETURN_FRAMES
  }
  returnToBase(capture.endFrame)
  if (windows.length === 1) return [buildStep(step, capture, aspectRatio, size, theme, badge, startFrame)]
  const segments = []
  let next = startFrame
  for (const [index, { from, transform }] of windows.entries()) {
    const last = index === windows.length - 1
    const segment = stepSegment(step, capture, aspectRatio, size, theme, badge, next, {
      sourceStartFrame: from, sourceEndFrame: last ? capture.endFrame : windows[index + 1].from,
      holdFrames: last ? stepHoldFrames(step, true) : 0, transform,
    })
    segments.push(segment)
    next = segment.endFrame
  }
  return segments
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
  if (aspectRatio === "9:16" && (!vertical?.enabled || !allowsVerticalCut(spec.id, spec.mode, vertical.internalOnly))) {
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
    const parts = buildStepSegments(step, captureManifest.stepCaptures[index], aspectRatio, size, theme, disclosure?.badgeText, frame,
      stepClicks(captureManifest, step.id))
    const [segment] = parts
    const stillFrame = frame + Math.min(5, segment.sourceEndFrame - segment.sourceStartFrame - 1)
    if (cutIndex === 0 || step.id === spec.posterStep) posterFrame = stillFrame
    if (step.stillName) evidenceStills.push({ name: step.stillName, frame: stillFrame })
    if (step.chapter) chapters.push({ frame, title: step.chapter })
    const end = /** @type {StepSegment} */ (parts.at(-1)).endFrame
    cues.push({ stepId: step.id, startFrame: frame, endFrame: end, text: step.caption })
    segments.push(...parts)
    frame = end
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

/** @param {string} baseName @param {EditTimeline} timeline @param {Pick<RenderOptions, "extractCutBoundaries" | "evidenceStills">} options */
export function outputStills(baseName, timeline, options) {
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
  const requestedOutput = resolve(options.outputDir)
  const source = await realpath(options.sourceVideoPath)
  const stills = outputStills(baseName, timeline, options)
  const sourceSha256 = (options.expectedSourceSha256 ?? timeline.sourceSha256).toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(sourceSha256)) throw new Error("Invalid source SHA-256 pin.")
  abortSignal?.throwIfAborted()
  if (!(await stat(source)).isFile()) throw new Error("Source capture must be a regular local file.")
  await mkdir(requestedOutput, { recursive: true })
  const outputDir = await realpath(requestedOutput)
  if (source.startsWith(outputDir + sep) || dirname(outputDir) === outputDir) {
    throw new Error("Publish output must be a separate directory outside the source capture.")
  }
  // Keep the lock and all temporary material in a private sibling, on the same
  // filesystem as the output so promotion can still use atomic renames.
  const lock = join(dirname(outputDir), "." + basename(outputDir) + ".tenuvault-export-lock")
  await mkdir(lock, { mode: 0o700 })
  try {
    const staged = await mkdtemp(join(lock, ".tenuvault-staging-"))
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
