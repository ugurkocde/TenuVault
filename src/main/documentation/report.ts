import type { DocumentFormat } from "../../shared/documentation"
import { resolveBrandTheme, type PdfBranding } from "../../shared/pdf/theme"
import { inspectLogo, LOGO_LIMIT } from "../pdf-branding"
import { DocumentationError } from "./errors"
import type { Report } from "./render-style"

const MAX_VALUE_LENGTH = 30_000

function reportLogo(url: string): Report["logo"] {
  const format = url.startsWith("data:image/png;") ? "png" : "jpeg"
  const bytes = Buffer.from(url.slice(url.indexOf(",") + 1), "base64")
  if (bytes.length > LOGO_LIMIT) throw new DocumentationError("Report logo exceeds 1 MB.")
  const { width, height } = inspectLogo(bytes, format)
  const scale = Math.min(42 / width, 14 / height)
  return { bytes, format, width: width * scale, height: height * scale }
}

export function prepareReport(format: DocumentFormat, branding?: PdfBranding) {
  if (format !== "pdf" && format !== "docx") throw new DocumentationError("Unsupported document format.")
  if ((branding?.logo?.dataUrl?.length ?? 0) > Math.ceil(LOGO_LIMIT / 3) * 4 + 64) throw new DocumentationError("Report logo exceeds 1 MB.")
  const theme = resolveBrandTheme(branding)
  return { theme, logo: theme.logoDataUrl ? reportLogo(theme.logoDataUrl) : undefined }
}

export function createReportText(mode: "paragraph" | "value") {
  const paragraph = mode === "paragraph"
  // Live documents count both the label and the value of every setting.
  // Budget for 160,000 rows, with a separate cap on the actual text.
  const limit = paragraph ? 25_000 : 320_000
  const maxCharacters = paragraph ? 2_000_000 : 12_000_000
  let count = 0
  let characters = 0
  let lines = 0
  return (value: string) => {
    if (++count > limit || value.length > MAX_VALUE_LENGTH) throw new DocumentationError("Report is too large. Select fewer sections.")
    const text = value.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(/(?!\n)[\p{Cc}\p{Cs}\ufffe\uffff]/gu, "�")
    characters += text.length
    if (characters > maxCharacters || text.length > MAX_VALUE_LENGTH) throw new DocumentationError("Report is too large. Select fewer sections.")
    // Several live values can share a line, so only their explicit breaks count.
    lines += text.split("\n").length - (paragraph ? 0 : 1)
    if (lines > 40_000) throw new DocumentationError("Report has too many lines. Select fewer sections.")
    return text
  }
}

export function checkReportOutput(bytes: Buffer, format: DocumentFormat, live = false) {
  const limit = (live ? 128 : 32) * 1024 * 1024
  if (!bytes.length || bytes.length > limit || (format === "pdf" && bytes.toString("latin1", 0, 5) !== "%PDF-")) {
    throw new DocumentationError("Invalid report size. Select fewer sections.")
  }
  return bytes
}
