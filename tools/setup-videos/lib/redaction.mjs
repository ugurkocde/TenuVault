import { execFile, spawn } from "node:child_process"
import { open } from "node:fs/promises"
import { promisify } from "node:util"

/** @import { CanvasSize, LeakScanOptions, Rect, ResolvedMask, VideoTransform } from "../types.ts" */

export const ALLOWED_SYNTHETIC_DOMAINS = Object.freeze(["contoso.example", "fabrikam.example", "northwind.example"])
export const ALLOWED_SYNTHETIC_EMAILS = Object.freeze(["admin@contoso.example", "operator@contoso.example", "demo@fabrikam.example"])

const DEFAULT_DENYLIST = ["Amazon Web Services", "Apple Inc", "Google LLC", "Meta Platforms", "Walmart", "Shell plc"]
const ALLOWED_GUID = "00000000-0000-0000-0000-000000000000"
const exec = promisify(execFile)

export class MissingMandatoryMaskError extends Error {
  /** @param {string} maskId @param {string} detail */
  constructor(maskId, detail) {
    super("Mandatory mask " + maskId + ": " + detail)
    this.name = "MissingMandatoryMaskError"
    this.maskId = maskId
    this.code = "MISSING_MANDATORY_MASK"
  }
}

/** @param {unknown} value @param {number} [minimum] @returns {value is Rect} */
export function isRect(value, minimum = Number.MIN_VALUE) {
  if (!value || typeof value !== "object") return false
  const { x, y, width, height } = /** @type {Rect} */ (value)
  return [x, y, width, height, x + width, y + height].every(Number.isFinite)
    && width >= minimum && height >= minimum
}

/** @param {Rect} rect @param {number} width @param {number} height */
export function clampRect(rect, width, height) {
  const x = Math.max(0, Math.min(rect.x, width))
  const y = Math.max(0, Math.min(rect.y, height))
  return {
    x, y,
    width: Math.max(0, Math.min(rect.x + rect.width, width) - x),
    height: Math.max(0, Math.min(rect.y + rect.height, height) - y),
  }
}

/** @param {Rect} rect @param {number} padding @param {number} width @param {number} height */
export function expandRect(rect, padding, width, height) {
  return clampRect({
    x: rect.x - padding, y: rect.y - padding, width: rect.width + 2 * padding, height: rect.height + 2 * padding,
  }, width, height)
}

/** @param {Rect} rect @param {CanvasSize} size */
export function isInsideCanvas(rect, size) {
  return rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= size.width && rect.y + rect.height <= size.height
}

/** @param {unknown} fill @returns {fill is string} */
export function isOpaqueFill(fill) {
  return typeof fill === "string" && /^(?:#|0x)?[0-9a-f]{6}$/i.test(fill)
}

/** @param {Rect} rect @param {string} fill @param {"fill" | number} [thickness] */
export function drawBox({ x, y, width, height }, fill, thickness = "fill") {
  if (!isOpaqueFill(fill)) throw new Error("Drawbox requires a solid six-digit RGB fill.")
  return "drawbox=x=" + x + ":y=" + y + ":w=" + width + ":h=" + height
    + ":color=0x" + fill.replace(/^(?:#|0x)/i, "") + ":t=" + thickness
}

/** @param {CanvasSize} size */
function validSize(size) {
  return [size.width, size.height].every(dimension => Number.isSafeInteger(dimension) && dimension > 0)
}

/** @param {Rect} rect */
function integerRect(rect) {
  const x = Math.floor(rect.x)
  const y = Math.floor(rect.y)
  return { x, y, width: Math.ceil(rect.x + rect.width) - x, height: Math.ceil(rect.y + rect.height) - y }
}

/**
 * Use the same crop, scale and pad coordinates as the video filters. Round
 * outward so fractional DOM edges remain fully covered after scaling.
 * @param {ResolvedMask[]} masks @param {CanvasSize} sourceSize @param {VideoTransform} [transform]
 */
export function resolveMasksForCanvas(masks, sourceSize, transform = {}) {
  const crop = transform.crop ?? { x: 0, y: 0, ...sourceSize }
  const scale = transform.scale ?? crop
  const pad = transform.pad ?? { x: 0, y: 0, width: scale.width, height: scale.height }
  if (![sourceSize, crop, scale, pad].every(validSize) || !isInsideCanvas(crop, sourceSize)
      || !isInsideCanvas({ ...scale, x: pad.x, y: pad.y }, pad)
      || ![crop.x, crop.y, pad.x, pad.y].every(Number.isSafeInteger)) {
    throw new Error("Invalid mask canvas transform.")
  }

  /** @type {ResolvedMask[]} */
  const outputMasks = []
  for (const mask of masks) {
    const { rect } = mask
    if (!isRect(rect) || !isInsideCanvas(rect, sourceSize) || !isOpaqueFill(mask.fill)) {
      if (mask.required) throw new MissingMandatoryMaskError(mask.id, "invalid source rectangle or opaque fill")
      continue
    }
    const visible = clampRect({ ...rect, x: rect.x - crop.x, y: rect.y - crop.y }, crop.width, crop.height)
    if (!visible.width || !visible.height) continue
    const scaleX = scale.width / crop.width
    const scaleY = scale.height / crop.height
    const output = clampRect(integerRect({
      x: pad.x + visible.x * scaleX,
      y: pad.y + visible.y * scaleY,
      width: visible.width * scaleX,
      height: visible.height * scaleY,
    }), pad.width, pad.height)
    if (!isRect(output)) {
      if (mask.required) throw new MissingMandatoryMaskError(mask.id, "visible source mask has no output area")
      continue
    }
    outputMasks.push({ ...mask, rect: output })
  }
  return { outputMasks, filterExpressions: outputMasks.map(mask => drawBox(mask.rect, mask.fill)) }
}

/** @param {string} text @param {LeakScanOptions} [options] */
export function scanTextForLeaks(text, options = {}) {
  const allowedTenantDomains = new Set(options.allowedOnMicrosoftDomains?.map(domain => domain.toLowerCase()))
  /** @type {Array<{ kind: string; match: string; context: string }>} */
  const findings = []
  /** @param {string} kind @param {RegExp} pattern @param {(value: string) => boolean} [allowed] */
  const scan = (kind, pattern, allowed) => {
    for (const match of text.matchAll(pattern)) {
      if (!allowed?.(match[0])) {
        findings.push({
          kind, match: match[0],
          context: text.slice(Math.max(0, match.index - 24), match.index + match[0].length + 24),
        })
      }
    }
  }

  scan("guid", /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, value => value === ALLOWED_GUID)
  scan("email", /[\p{L}\p{N}.!#$%&'*+/=?^_\x60{|}~-]+@(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+/gu, value => {
    const email = value.toLowerCase()
    return ALLOWED_SYNTHETIC_EMAILS.includes(email) || ALLOWED_SYNTHETIC_DOMAINS.includes(email.split("@").at(-1) ?? "")
  })
  scan("secret", /(?:\b(?:sig|AccountKey|DefaultEndpointsProtocol)\s*=|\bSharedAccessSignature\b|\bBearer\s+[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+|(?<![a-z0-9+/])[a-z0-9+/]{86}==)/gi)
  scan("metadata", /(?:[\w-]+\.)*onmicrosoft\.com\b/gi, value => allowedTenantDomains.has(value.toLowerCase()))
  scan("metadata", /dev[-_]tenant|lab[-_]vm|localhost:|127\.0\.0\.1:|https?:\/\/127\.0\.0\.1\b|\/(?:home|Users)\/|[a-z]:\\Users\\/gi)
  for (const name of new Set([...DEFAULT_DENYLIST, ...(options.denylist ?? [])])) {
    const term = name.trim()
    if (!term || /^(?:Contoso Demo|Fabrikam Inc|Northwind Traders)$/i.test(term)) continue
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    scan("forbidden-name", new RegExp("(?<![\\p{L}\\p{N}])" + escaped + "(?![\\p{L}\\p{N}])", "giu"))
  }
  return { ok: findings.length === 0, findings }
}

/** @param {string} pngPath */
async function pngSize(pngPath) {
  const file = await open(pngPath)
  try {
    const header = Buffer.alloc(24)
    const { bytesRead } = await file.read(header)
    if (bytesRead !== 24 || header.toString("hex", 0, 8) !== "89504e470d0a1a0a" || header.toString("ascii", 12, 16) !== "IHDR") {
      throw new Error("Mask pixel verification requires a PNG still.")
    }
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
  } finally {
    await file.close()
  }
}

/** @param {Rect} rect */
function maskCrop(rect) {
  const safeRect = integerRect(rect)
  const insetX = Math.min(2, Math.floor((safeRect.width - 1) / 2))
  const insetY = Math.min(2, Math.floor((safeRect.height - 1) / 2))
  const width = safeRect.width - 2 * insetX
  const height = safeRect.height - 2 * insetY
  return {
    frameBytes: width * height * 4,
    filter: "format=rgba,crop=" + [width, height, safeRect.x + insetX, safeRect.y + insetY].join(":") + ":exact=1",
  }
}

/** @param {Buffer} pixels @param {Buffer} expected @param {number} [frameBytes] */
function maskMatchRatio(pixels, expected, frameBytes = pixels.length) {
  let matches = 0
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (pixels[i + 3] === 255 && Math.abs(pixels[i] - expected[0]) <= 18
        && Math.abs(pixels[i + 1] - expected[1]) <= 18 && Math.abs(pixels[i + 2] - expected[2]) <= 18) matches++
  }
  return matches / (frameBytes / 4)
}

/**
 * Sample RGB plus alpha so an invisible fill cannot pass on color alone.
 * @param {string} ffmpegPath @param {string} pngPath
 * @param {Array<{ id?: string, rect: Rect, fill: string }>} maskRects
 */
export async function verifyMaskPixelsInPng(ffmpegPath, pngPath, maskRects) {
  const canvas = await pngSize(pngPath)
  /** @type {Array<{ id?: string, ok: boolean, matchRatio: number }>} */
  const results = []
  for (const { id, rect, fill } of maskRects) {
    if (!isRect(rect) || !isInsideCanvas(rect, canvas) || !isOpaqueFill(fill)) {
      results.push({ id, ok: false, matchRatio: 0 })
      continue
    }
    const { frameBytes, filter } = maskCrop(rect)
    const { stdout } = await exec(ffmpegPath, [
      "-v", "error", "-filter_threads", "1", "-i", pngPath, "-vf", filter,
      "-frames:v", "1", "-c:v", "rawvideo", "-threads", "1", "-f", "rawvideo", "pipe:1",
    ], { encoding: "buffer", maxBuffer: frameBytes + 16384 })
    const expected = Buffer.from(fill.replace(/^(?:#|0x)/i, ""), "hex")
    const matchRatio = maskMatchRatio(stdout, expected, frameBytes)
    results.push({ id, ok: stdout.length === frameBytes && matchRatio > 0.95, matchRatio })
  }
  return { ok: results.every(result => result.ok), results }
}

/**
 * A callback sees one complete frame at a time. Awaiting callbacks applies
 * backpressure to FFmpeg while a still is decoded and compared.
 * @param {string} ffmpegPath @param {string} input @param {string} filter
 * @param {number} frameBytes @param {(pixels: Buffer) => void | Promise<void>} onFrame @param {number} [limit]
 */
async function decodeRawFrames(ffmpegPath, input, filter, frameBytes, onFrame, limit) {
  const frame = Buffer.allocUnsafe(frameBytes)
  const child = spawn(ffmpegPath, [
    "-hide_banner", "-v", "error", "-nostdin", "-filter_threads", "1", "-protocol_whitelist", "file",
    "-i", input, "-map", "0:v:0", "-vf", filter, "-fps_mode", "passthrough",
    ...(limit === undefined ? [] : ["-frames:v", String(limit)]),
    "-threads", "1", "-f", "rawvideo", "pipe:1",
  ], { stdio: ["ignore", "pipe", "ignore"] })
  /** @type {Error | undefined} */
  let failure
  const closed = new Promise(resolve => {
    child.once("error", error => { failure = error })
    child.once("close", resolve)
  })

  let frameOffset = 0
  try {
    for await (const chunk of child.stdout) {
      let chunkOffset = 0
      while (chunkOffset < chunk.length) {
        const copied = chunk.copy(frame, frameOffset, chunkOffset, chunkOffset + frameBytes - frameOffset)
        frameOffset += copied
        chunkOffset += copied
        if (frameOffset === frameBytes) {
          await onFrame(frame)
          frameOffset = 0
        }
      }
    }
  } finally {
    if (!child.stdout.readableEnded) child.kill()
    await closed
  }
  if (failure || await closed !== 0) throw new Error("FFmpeg could not decode the requested frames.")
  if (frameOffset > 0) throw new Error("FFmpeg returned a partial frame.")
}

/** @typedef {{ stepId: string, startFrame: number, endFrame: number, outputMasks: ResolvedMask[] }} MaskedSegment */
/** @typedef {{ stepId: string, frame: number, maskId: string, matchRatio: number, reason: string }} MaskFrameFailure */

/** @param {string} ffmpegPath @param {string} videoPath @param {MaskedSegment[]} segments */
export async function verifyMaskPixelsInVideoFrames(ffmpegPath, videoPath, segments) {
  /** @type {MaskFrameFailure[]} */
  const failures = []
  let checkedFrames = 0
  let checkedRegions = 0
  let coveredEnd = 0
  for (const { stepId, startFrame, endFrame, outputMasks } of [...segments].sort((a, b) => a.startFrame - b.startFrame)) {
    let segmentChecked = 0
    for (const { id: maskId, rect, fill } of outputMasks) {
      if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) || startFrame < 0 || endFrame <= startFrame
          || !isRect(rect) || rect.x < 0 || rect.y < 0 || !isOpaqueFill(fill)) {
        failures.push({ stepId, frame: startFrame, maskId, matchRatio: 0, reason: "Invalid mask or frame range." })
        continue
      }
      const { frameBytes, filter } = maskCrop(rect)
      const expected = Buffer.from(fill.replace(/^(?:#|0x)/i, ""), "hex")
      const trim = "trim=start_frame=" + startFrame + ":end_frame=" + endFrame
      let frame = startFrame
      /** @type {string | undefined} */
      let reason
      try {
        await decodeRawFrames(ffmpegPath, videoPath, trim + "," + filter, frameBytes, pixels => {
          if (frame < endFrame) {
            const matchRatio = maskMatchRatio(pixels, expected)
            if (matchRatio <= 0.95) failures.push({ stepId, frame, maskId, matchRatio, reason: "Mask fill did not cover enough pixels." })
            checkedRegions++
          }
          frame++
        })
      } catch (error) {
        reason = error instanceof Error ? error.message : "Frame decoding failed."
      }
      if (!reason && frame !== endFrame) {
        reason = "Expected " + (endFrame - startFrame) + " decoded frames, received " + (frame - startFrame) + "."
      }
      if (reason) failures.push({ stepId, frame: Math.min(frame, endFrame - 1), maskId, matchRatio: 0, reason })
      segmentChecked = Math.max(segmentChecked, Math.min(frame, endFrame) - startFrame)
    }
    if (segmentChecked) {
      const checkedEnd = startFrame + segmentChecked
      checkedFrames += Math.max(0, checkedEnd - Math.max(startFrame, coveredEnd))
      coveredEnd = Math.max(coveredEnd, checkedEnd)
    }
  }
  return { ok: failures.length === 0, checkedFrames, checkedRegions, failures }
}

/** @typedef {{ label: string, frame: number, pngPath: string, width: number, height: number }} StillTarget */
/** @typedef {{ label: string, frame: number, reason: string }} StillMismatch */

/** @param {Buffer} still @param {Buffer} video */
function stillMatches(still, video) {
  let matchedPixels = 0
  let totalDifference = 0
  for (let i = 0; i < video.length; i += 3) {
    const red = Math.abs(still[i] - video[i])
    const green = Math.abs(still[i + 1] - video[i + 1])
    const blue = Math.abs(still[i + 2] - video[i + 2])
    if (red <= 2 && green <= 2 && blue <= 2) matchedPixels++
    totalDifference += red + green + blue
  }
  return matchedPixels / (video.length / 3) >= 0.9995 && totalDifference / video.length <= 0.5
}

/** @param {string} ffmpegPath @param {string} videoPath @param {StillTarget[]} targets */
export async function compareStillFilesToVideoFrames(ffmpegPath, videoPath, targets) {
  /** @type {Map<StillTarget, StillMismatch>} */
  const mismatches = new Map()
  /** @param {StillTarget} target @param {string} reason */
  const mismatch = (target, reason) => {
    if (!mismatches.has(target)) mismatches.set(target, { label: target.label, frame: target.frame, reason })
  }
  /** @type {Map<number, StillTarget[]>} */
  const grouped = new Map()
  const size = targets.find(target => validSize(target) && Number.isSafeInteger(target.frame) && target.frame >= 0)
  for (const target of targets) {
    if (!size || !Number.isSafeInteger(target.frame) || target.frame < 0
        || target.width !== size.width || target.height !== size.height) {
      mismatch(target, "Invalid frame index or inconsistent still dimensions.")
      continue
    }
    const group = grouped.get(target.frame) ?? []
    group.push(target)
    grouped.set(target.frame, group)
  }
  if (!size) return { ok: mismatches.size === 0, checked: 0, mismatches: [...mismatches.values()] }
  const frameBytes = size.width * size.height * 3
  const frames = [...grouped.keys()].sort((a, b) => a - b)
  const expression = frames.map(frame => "eq(n\\," + frame + ")").join("+")
  let index = 0
  let checked = 0
  try {
    await decodeRawFrames(ffmpegPath, videoPath, "select=" + expression + ",format=rgb24", frameBytes, async pixels => {
      const group = grouped.get(frames[index++])
      if (!group) throw new Error("FFmpeg returned extra frame data.")
      for (const target of group) {
        try {
          const png = await pngSize(target.pngPath)
          if (png.width !== target.width || png.height !== target.height) {
            mismatch(target, "PNG dimensions do not match the expected frame.")
            continue
          }
          const { stdout } = await exec(ffmpegPath, [
            "-hide_banner", "-v", "error", "-nostdin", "-filter_threads", "1", "-protocol_whitelist", "file",
            "-i", target.pngPath, "-vf", "format=rgb24", "-frames:v", "1", "-threads", "1", "-f", "rawvideo", "pipe:1",
          ], { encoding: "buffer", maxBuffer: frameBytes + 16384 })
          if (stdout.length !== frameBytes) {
            mismatch(target, "PNG returned an unexpected number of pixel bytes.")
            continue
          }
          checked++
          if (!stillMatches(stdout, pixels)) mismatch(target, "PNG pixels do not match the video frame.")
        } catch {
          mismatch(target, "FFmpeg could not decode the PNG.")
        }
      }
    }, frames.length)
    for (const frame of frames.slice(index)) {
      for (const target of grouped.get(frame) ?? []) mismatch(target, "FFmpeg did not return the requested video frame.")
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Video frame decoding failed."
    for (const target of grouped.values()) {
      for (const still of target) mismatch(still, reason)
    }
  }
  return { ok: mismatches.size === 0, checked, mismatches: [...mismatches.values()] }
}
