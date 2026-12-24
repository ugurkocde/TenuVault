import { readFileSync } from "node:fs"
import { jsPDF } from "jspdf"
import { expect, it } from "vitest"
import { withSpeaker } from "../src/shared/localize"
import { createLayout } from "../src/shared/pdf/layout"
import { TENUVAULT_THEME } from "../src/shared/pdf/theme"
import { pageStreams } from "./pdf-text"

const WIN_ANSI = Buffer.from(Array.from({ length: 224 }, (_, index) => index + 32).filter((byte) => ![0x7f, 0x81, 0x8d, 0x8f, 0x90, 0x9d].includes(byte)))
const TURKISH = "ğĞışŞİçÇöÖüÜ"

it.each(["Regular", "Bold", "Italic"])("Arimo %s has every character of the built-in PDF font and the Turkish letters", (style) => {
  const doc = new jsPDF()
  doc.addFileToVFS("Arimo.ttf", readFileSync(`resources/fonts/Arimo-${style}.ttf`).toString("base64"))
  doc.addFont("Arimo.ttf", "Arimo", "normal")
  doc.setFont("Arimo", "normal")
  const font = doc.getFont() as unknown as { metadata: { characterToGlyph(code: number): number } }
  // A policy can be called "Client † WiFi". A missing character would disappear from the report.
  const missing = [...new TextDecoder("windows-1252").decode(WIN_ANSI) + TURKISH].filter((character) => !font.metadata.characterToGlyph(character.codePointAt(0)!))
  expect(missing).toEqual([])
})

it("draws italic Turkish text with the Arimo Italic face", () => {
  const layout = withSpeaker([null, "tr"], () => createLayout({
    shortName: "Test", footer: "Test", sanitize: value => value, theme: TENUVAULT_THEME,
    properties: { title: "Test", subject: "", keywords: "" }, exportedAt: "2026-01-01T00:00:00Z", identity: [],
  }))
  layout.paragraph([{ text: TURKISH, style: "italic", size: 12 }])
  const font = layout.doc.getFont()
  expect(font).toMatchObject({
    fontName: "Arimo", fontStyle: "italic", metadata: { name: { postscriptName: "Arimo-Italic" } },
  })
  const [page] = pageStreams(new Uint8Array(layout.doc.output("arraybuffer")))
  expect(page).toContain(`/${font.id} 12 Tf`)
})
