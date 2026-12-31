import { DocumentationError } from "./errors"
import { setImmediate } from "node:timers/promises"
import { jsPDF } from "jspdf"
import { drawRule, PALETTE, setFont } from "../../shared/pdf/kit"
import { PAGE, useArimoFont } from "../../shared/pdf/layout"
import { typography, type Report } from "./render-style"

type FontFace = { characterToGlyph(code: number): number }

function printable(face: FontFace, char: string) {
  return char.length === 1 && !/[\p{Mark}\p{Cf}]/u.test(char) && !!face.characterToGlyph(char.charCodeAt(0))
}

// The evidence ZIP always needs a PDF. Check its tenant line with the exact
// embedded face at preview, before deciding how to identify the tenant.
export function canPrintTenantName(name: string) {
  if (!name.trim() || name.length > 1024 || /\p{Cc}/u.test(name)) return false
  const doc = new jsPDF()
  useArimoFont(doc)
  setFont(doc, 11, "bold")
  const face = doc.getFont().metadata as FontFace
  for (const char of name.normalize("NFC")) if (!printable(face, char)) return false
  return true
}

// Measure once per character, including spaces. jsPDF's default wrapping
// collapses whitespace and can split or lose long technical identifiers.
function* wrap(text: string, widths: Map<string, number>, available: number) {
  for (const row of text.split("\n")) {
    let start = 0
    while (start < row.length) {
      let width = 0
      let end = start
      let space = start
      while (end < row.length && (width += widths.get(row[end]!)!) <= available) {
        if (row[end++] === " ") space = end
      }
      if (end < row.length && space > start) end = space
      yield row.slice(start, end)
      start = end
    }
    if (!row.length) yield ""
  }
}

export async function renderPdf({ theme, logo, paragraphs, signal }: Report, live = false): Promise<Buffer> {
  const doc = new jsPDF({ compress: true, putOnlyUsedFonts: true, unit: "mm", format: "a4" })
  useArimoFont(doc)
  const { margin, right, contentWidth, contentTop, contentBottom } = PAGE
  const metrics = new Map<string, Map<string, number>>()
  // jsPDF's Identity-H encoder stops at the first missing glyph. Check
  // against the actual bundled subset in the exact face before drawing.
  for (const [i, p] of paragraphs.entries()) {
    if (i % 128 === 0) await setImmediate(undefined, { signal })
    p.text = p.text.normalize("NFC")
    const { size, font } = typography(p.kind, theme)
    setFont(doc, size, font)
    const widths = metrics.get(p.kind) ?? new Map<string, number>()
    const face = doc.getFont().metadata as FontFace
    for (const char of p.text) {
      if (char === "\n" || widths.has(char)) continue
      if (!printable(face, char)) {
        throw new DocumentationError(`The PDF font cannot display text in “${p.section}”. Export as Word instead.`)
      }
      widths.set(char, doc.getTextWidth(char))
    }
    metrics.set(p.kind, widths)
  }

  let page = 0
  function newPage() {
    if (++page > (live ? 5000 : 1000)) throw new DocumentationError(live
      ? "Report exceeds 5,000 PDF pages. Select fewer sections."
      : "Report exceeds 1,000 PDF pages. Select fewer sections.")
    if (page > 1) doc.addPage()
    drawRule(doc, margin, 13, right, theme.primary, 1)
    drawRule(doc, margin, 13, margin + 32, theme.accent, 1)
    drawRule(doc, margin, 280, right)
    setFont(doc, 8, "normal", PALETTE.body)
    doc.text("Redacted export", margin, 286)
    doc.text(`Page ${page}`, right, 286, { align: "right" })
    return Number(contentTop)
  }
  let y = newPage()
  if (logo) {
    doc.addImage(logo.bytes, logo.format, margin, y, logo.width, logo.height)
    y += logo.height + 3
  }
  for (const [i, p] of paragraphs.entries()) {
    if (i % 64 === 0) await setImmediate(undefined, { signal })
    const { size, font, color, gap, keep } = typography(p.kind, theme)
    const height = size * 0.51
    const inset = p.kind === "warning" ? 3 : 0
    y += gap
    for (const line of wrap(p.text, metrics.get(p.kind)!, contentWidth - inset * 2 - 1)) {
      if (y + height + (keep ? 7 : 0) > contentBottom) y = newPage()
      if (inset) {
        doc.setFillColor(...theme.accentWash).rect(margin, y, contentWidth, height, "F")
        doc.setFillColor(...theme.accent).rect(margin, y, 0.8, height, "F")
      }
      setFont(doc, size, font, color)
      if (line) doc.text(line, margin + inset, y + height * 0.74)
      y += height
    }
  }
  signal?.throwIfAborted()
  return Buffer.from(doc.output("arraybuffer"))
}
