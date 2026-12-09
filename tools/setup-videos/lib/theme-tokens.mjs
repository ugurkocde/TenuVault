import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"

/** @import { PinnedFonts, ThemeId } from "../types.ts" */

export const THEMES = Object.freeze({
  "app-charcoal-coral": Object.freeze({
    id: "app-charcoal-coral",
    bgHex: "#161514",
    bgFfmpeg: "0x161514",
    surfaceHex: "#211F1D",
    surfaceFfmpeg: "0x211F1D",
    accentHex: "#E4674B",
    accentFfmpeg: "0xE4674B",
    accentSoftHex: "#F0907A",
    accentSoftFfmpeg: "0xF0907A",
    textHex: "#F7F5F2",
    textFfmpeg: "0xF7F5F2",
    mutedHex: "#C7C0B8",
    mutedFfmpeg: "0xC7C0B8",
    badgeBgFfmpeg: "0x2A2624",
    badgeBorderFfmpeg: "0xE4674B",
    maskFillFfmpeg: "0x161514",
    highlightBorderFfmpeg: "0xE4674B",
    pinnedFontFamily: "DejaVu Sans",
  }),
  "legacy-navy": Object.freeze({
    id: "legacy-navy",
    bgHex: "#101927",
    bgFfmpeg: "0x101927",
    accentHex: "#9CCBFF",
    accentFfmpeg: "0x9CCBFF",
    textHex: "#FFFFFF",
    textFfmpeg: "0xFFFFFF",
    mutedHex: "#E0E9F8",
    mutedFfmpeg: "0xE0E9F8",
    badgeBgFfmpeg: "0x101927",
    badgeBorderFfmpeg: "0x9CCBFF",
    highlightBorderFfmpeg: "0x9CCBFF",
    readOnly: true,
    pinnedFontFamily: "DejaVu Sans",
  }),
})

/** @param {ThemeId} [themeId] */
export function getTheme(themeId = "app-charcoal-coral") {
  if (!Object.hasOwn(THEMES, themeId)) throw new Error(`Unknown video theme: ${themeId}`)
  return THEMES[themeId]
}

/** @param {string} style @param {string} filename @param {string} [override] */
function findFont(style, filename, override) {
  if (override !== undefined) return resolve(override)
  try {
    const match = execFileSync("fc-match", ["--format=%{family}\n%{file}", `DejaVu Sans:style=${style}`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    })
    const [family, file] = match.trim().split("\n")
    if (family === "DejaVu Sans" && file && statSync(file).isFile()) return resolve(file)
  } catch {
    // The pinned Linux path also works without fontconfig installed.
  }
  return `/usr/share/fonts/truetype/dejavu/${filename}`
}

/** @param {string} path */
function fontHash(path) {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`Pinned font is unavailable: ${path}`)
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

/** @param {{ regularPath?: string, boldPath?: string }} [overrides] @returns {PinnedFonts} */
export function resolvePinnedFonts(overrides = {}) {
  const regularPath = findFont("Book", "DejaVuSans.ttf", overrides.regularPath ?? process.env.TV_VIDEO_FONT_REGULAR)
  const boldPath = findFont("Bold", "DejaVuSans-Bold.ttf", overrides.boldPath ?? process.env.TV_VIDEO_FONT_BOLD)
  return {
    family: "DejaVu Sans",
    regularPath,
    boldPath,
    regularSha256: fontHash(regularPath),
    boldSha256: fontHash(boldPath),
  }
}

/**
 * Escape an option value placed inside single quotes at the filtergraph layer.
 * With expansion=none, percent signs are already literal.
 * @param {string} value
 */
export function escapeDrawtext(value) {
  if (value.includes("'")) throw new Error("Drawtext must not contain straight single quotes.")
  if (Array.from(value).some(character => {
    const code = character.charCodeAt(0)
    return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029
  })) throw new Error("Drawtext must not contain raw control characters.")
  return value.replaceAll("\\", "\\\\").replaceAll(":", "\\:")
}
