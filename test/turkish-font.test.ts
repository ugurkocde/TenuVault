import { readFileSync } from "node:fs"
import { jsPDF } from "jspdf"
import { expect, it } from "vitest"

const WIN_ANSI = Buffer.from(Array.from({ length: 224 }, (_, index) => index + 32).filter((byte) => ![0x7f, 0x81, 0x8d, 0x8f, 0x90, 0x9d].includes(byte)))
const TURKISH = "ğĞışŞİçÇöÖüÜ"

it.each(["Regular", "Bold"])("Arimo %s has every character of the built-in PDF font and the Turkish letters", (style) => {
  const doc = new jsPDF()
  doc.addFileToVFS("Arimo.ttf", readFileSync(`resources/fonts/Arimo-${style}.ttf`).toString("base64"))
  doc.addFont("Arimo.ttf", "Arimo", "normal")
  doc.setFont("Arimo", "normal")
  const font = doc.getFont() as unknown as { metadata: { characterToGlyph(code: number): number } }
  // A policy can be called "Client † WiFi". A missing character would disappear from the report.
  const missing = [...new TextDecoder("windows-1252").decode(WIN_ANSI) + TURKISH].filter((character) => !font.metadata.characterToGlyph(character.codePointAt(0)!))
  expect(missing).toEqual([])
})
