import { inflateSync } from "node:zlib"
import { DOMParser } from "@xmldom/xmldom"
import JSZip from "jszip"
import { describe, expect, it } from "vitest"
import { renderDocument } from "../src/main/documentation/render"
import type { TenantDocument } from "../src/shared/documentation"
import { pageStreams } from "./pdf-text"

const brand = {
  companyName: "A & B",
  preparedBy: "João",
  classification: "Confidential",
  footerText: "For internal use",
  colors: { primary: "#123456", accent: "#345678" },
  logo: { dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" },
}

function fixture(): TenantDocument {
  const item = {
    name: "İstanbul (Köln)", id: "policy-1", secret: "never-publish",
    fields: [{ label: "Path > Option", value: "A < B & C\nhttps://example.org" }],
    assignments: ["Include All devices", "Exclude Engineering > EU (filter: laptops)"],
  }
  return {
    tenantName: "Café", tenantId: "tenant-1", backupId: "backup-1",
    capturedAt: "2026-01-01T10:00:00Z", generatedAt: "2026-01-02T10:00:00Z",
    version: "2.0", catalogHash: "abc123", warnings: ["Global warning"],
    sections: [
      { label: "Settings Catalog", folder: "Settings", status: "partial", warnings: ["Missing filters"], items: [item] },
      { label: "Apps", folder: "Apps", status: "complete", warnings: [], items: [] },
      { label: "Groups", folder: "Groups", status: "unavailable", warnings: ["Unavailable backup"], items: [] },
      { label: "Devices", folder: "Devices", status: "excluded", warnings: [], items: [] },
    ],
  }
}

// Decode jsPDF's Identity-H strings through the embedded ToUnicode map for
// each face. This catches failures that checking the PDF signature misses.
function extractPdf(bytes: Buffer) {
  const source = bytes.toString("latin1")
  const maps = new Map<string, Map<string, string>>()
  for (const [, font, id] of source.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    const object = (number: string) => source.split(`\n${number} 0 obj\n`)[1]!.split("endobj")[0]!
    const cmap = object(/\/ToUnicode (\d+) 0 R/.exec(object(id!))![1]!)
    const stream = inflateSync(Buffer.from(cmap.split("stream\n")[1]!, "latin1")).toString()
    maps.set(font!, new Map([...stream.matchAll(/<([\da-f]{4})><([\da-f]{4})>/gi)].map(m => [m[1]!, String.fromCharCode(parseInt(m[2]!, 16))])))
  }
  expect(maps.size).toBe(3)
  return pageStreams(bytes).map(page => [...page.matchAll(/BT\s+\/(F\d+) [^]*?<([\da-f]+)>\s*Tj/gi)].map(([, font, hex]) =>
    hex!.replace(/.{4}/g, glyph => maps.get(font!)!.get(glyph.toLowerCase()) ?? "�")
  ).join("\n"))
}

function verify(text: string) {
  for (const value of ["A & B", "João", "Confidential", "For internal use", "Café", "tenant-1", "backup-1",
    "2026-01-01T10:00:00Z", "2026-01-02T10:00:00Z", "Catalog hash: abc123", "Global warning",
    "partial", "complete", "excluded", "unavailable", "Items: 0", "İstanbul (Köln)", "policy-1",
    "Path > Option: A < B & C", "https://example.org", "Include All devices", "Exclude Engineering > EU (filter: laptops)"]) {
    expect(text).toContain(value)
  }
  expect(text.match(/Missing filters/g)).toHaveLength(2)
  expect(text).not.toMatch(/TenuVault|never-publish/)
}

describe("documentation exports", () => {
  it("embeds Arimo and preserves long identifiers across pages with first-page warnings", async () => {
    const doc = fixture()
    doc.warnings.push("Settings Catalog — Missing filters")
    doc.sections[0]!.items[0]!.fields.push({ label: "Long", value: "x".repeat(12000) + "END" })
    const bytes = await renderDocument(doc, "pdf", brand)
    const source = bytes.toString("latin1")
    expect(source).toContain("/BaseFont /Arimo")
    expect(source).toContain("/Subtype /Image")
    expect(source).not.toMatch(/\/Annots|\/URI|\/JavaScript/)
    const pages = extractPdf(bytes)
    expect(pages.length).toBeGreaterThan(2)
    expect(pages[0]).toContain("Missing filters")
    expect(pages[0]).toContain("Tenant documentation")
    verify(pages.join("\n"))
    expect(pages.join("").replace(/Redacted export|Page \d+|\n/g, "")).toContain("x".repeat(12000) + "END")
  })

  it("writes editable XML, confines markup to text and uses only internal relationships", async () => {
    const doc = fixture()
    doc.sections[0]!.items[0]!.fields.push({ label: "Value", value: "\0</w:t><w:hyperlink> العربية 中文 Αθήνα Привет 😀" })
    const zip = await JSZip.loadAsync(await renderDocument(doc, "docx", brand, undefined, "Audit evidence"), { checkCRC32: true })
    expect(zip.file("word/media/logo.png")).toBeTruthy()
    for (const part of ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml", "word/_rels/document.xml.rels"]) {
      expect(zip.file(part)).toBeTruthy()
    }
    for (const path of Object.keys(zip.files).filter(p => /\.(xml|rels)$/.test(p))) {
      const source = await zip.file(path)!.async("string")
      const root = new DOMParser().parseFromString(source, "application/xml").documentElement!
      expect(source).not.toMatch(/TargetMode|<w:hyperlink|<w:instrText|never-publish/)
      if (path === "word/styles.xml") expect(source).toContain("345678")
      if (path === "word/document.xml") {
        const text = root.textContent!
        verify(text)
        expect(text).toContain("Audit evidence")
        expect(text).toContain("�</w:t><w:hyperlink> العربية 中文 Αθήνα Привет 😀")
      }
    }
  })

  it("uses the default brand without a logo and retains every Word paragraph in a large section", async () => {
    const doc = fixture()
    doc.sections[0]!.items[0]!.fields = Array.from({ length: 600 }, (_, i) => ({ label: "Setting", value: String(i) }))
    const zip = await JSZip.loadAsync(await renderDocument(doc, "docx"))
    const body = await zip.file("word/document.xml")!.async("string")
    expect(body).toContain("TenuVault")
    expect(body.match(/Setting: /g)).toHaveLength(600)
    expect(body).toContain("Setting: 599")
    expect(body).not.toContain("<w:drawing>")
  })

  it.each(["Αθήνα", "Привет", "中文", "العربية", "😀"])("blocks PDF glyph loss for %s", async value => {
    const doc = fixture()
    doc.sections[0]!.items[0]!.name = value
    await expect(renderDocument(doc, "pdf")).rejects.toThrow(/Settings Catalog.*Word/)
  })

  it("rejects malformed imagery, oversized values and cancellation", async () => {
    const doc = fixture()
    await expect(renderDocument(doc, "docx", { ...brand, logo: { dataUrl: "data:image/png;base64,AAAA" } })).rejects.toThrow(/logo/)
    const controller = new AbortController()
    const pending = renderDocument(doc, "pdf", undefined, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await expect(renderDocument({ ...doc, tenantName: "x".repeat(30001) }, "docx")).rejects.toThrow(/too large/)
  })
})
