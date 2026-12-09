import { execFile } from "node:child_process"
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
    const safeRect = integerRect(rect)
    const insetX = Math.min(2, Math.floor((safeRect.width - 1) / 2))
    const insetY = Math.min(2, Math.floor((safeRect.height - 1) / 2))
    const width = safeRect.width - 2 * insetX
    const height = safeRect.height - 2 * insetY
    const filter = "format=rgba,crop=" + [width, height, safeRect.x + insetX, safeRect.y + insetY].join(":") + ":exact=1"
    const { stdout } = await exec(ffmpegPath, [
      "-v", "error", "-filter_threads", "1", "-i", pngPath, "-vf", filter,
      "-frames:v", "1", "-c:v", "rawvideo", "-threads", "1", "-f", "rawvideo", "pipe:1",
    ], { encoding: "buffer", maxBuffer: width * height * 4 + 16384 })
    const expected = Buffer.from(fill.replace(/^(?:#|0x)/i, ""), "hex")
    let matches = 0
    for (let i = 0; i + 3 < stdout.length; i += 4) {
      if (stdout[i + 3] === 255 && expected.every((channel, offset) => Math.abs(channel - stdout[i + offset]) <= 18)) matches++
    }
    const matchRatio = matches / (width * height)
    results.push({ id, ok: stdout.length === width * height * 4 && matchRatio > 0.95, matchRatio })
  }
  return { ok: results.every(result => result.ok), results }
}
