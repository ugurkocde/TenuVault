import { PALETTE, TONES, type FontStyle, type RgbColor } from "../../shared/pdf/kit"
import type { BrandTheme } from "../../shared/pdf/theme"

export interface Paragraph {
  text: string
  section: string
  kind: "brand" | "title" | "heading" | "item" | "warning" | "detail" | "note" | "summary" | "assignments"
}

export interface Report {
  theme: BrandTheme
  logo?: { bytes: Buffer; format: "png" | "jpeg"; width: number; height: number }
  paragraphs: Paragraph[]
  signal?: AbortSignal
}

export function typography(kind: Paragraph["kind"], theme: BrandTheme) {
  function style(size: number, font: FontStyle, color: RgbColor, gap: number, keep = false) {
    return { size, font, color, gap, keep }
  }
  switch (kind) {
    case "brand": return style(12, "bold", theme.accentText, 0, true)
    case "title": return style(26, "bold", theme.strong, 3, true)
    case "heading": return style(17, "bold", theme.strong, 6, true)
    case "item": return style(13, "bold", theme.accentText, 4, true)
    case "warning": return style(10, "bold", TONES.warn.text, 2)
    case "note": return style(9, "italic", PALETTE.body, 1)
    case "assignments": return style(11, "bold", theme.strong, 2, true)
    case "summary": return style(11, "bold", theme.strong, 2)
    case "detail": return style(10, "normal", PALETTE.ink, 1)
  }
}
