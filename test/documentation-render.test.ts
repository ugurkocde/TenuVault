import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Item } from "../src/shared/intune/registry"
import { projectSections } from "../src/main/documentation/projection"
import { inflateSync } from "node:zlib"
import { DOMParser } from "@xmldom/xmldom"
import JSZip from "jszip"
import { describe, expect, it } from "vitest"
import { compareDocuments } from "../src/main/documentation/compare"
import { renderLiveDocument } from "../src/main/documentation/live-render"
import { renderDocument } from "../src/main/documentation/render"
import { checkReportOutput, createReportText } from "../src/main/documentation/report"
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

describe("report limits", () => {
  it.each([["paragraph", 25_000], ["value", 320_000]] as const)("accepts exactly the %s limit", (mode, limit) => {
    const clean = createReportText(mode)
    for (let i = 0; i < limit; i++) clean("x")
    expect(() => clean("x")).toThrow("Report is too large")
  })

  it("counts the first line of each paragraph toward 40,000 lines", () => {
    const clean = createReportText("paragraph")
    clean("\n".repeat(19_999))
    clean("\n".repeat(19_999))
    expect(() => clean("")).toThrow("Report has too many lines")
  })

  it.each([["paragraph", 2_000_000], ["value", 12_000_000]] as const)("allows 30,000 characters per %s up to its total limit", (mode, limit) => {
    const clean = createReportText(mode)
    const chunk = "x".repeat(30_000)
    for (let i = 0; i < Math.floor(limit / chunk.length); i++) clean(chunk)
    clean("x".repeat(limit % chunk.length))
    expect(() => clean("x")).toThrow("Report is too large")
  })

  it("accepts nonempty output up to 32 MB and requires a PDF header", () => {
    const bytes = Buffer.alloc(32 * 1024 * 1024 + 1)
    const docx = bytes.subarray(0, -1)
    const pdf = Buffer.from("%PDF-1.7")
    expect(checkReportOutput(docx, "docx")).toBe(docx)
    expect(checkReportOutput(pdf, "pdf")).toBe(pdf)
    expect(() => checkReportOutput(Buffer.alloc(0), "docx")).toThrow("Invalid report size")
    expect(() => checkReportOutput(bytes, "docx")).toThrow("Invalid report size")
    expect(checkReportOutput(bytes, "docx", true)).toBe(bytes)
    expect(() => checkReportOutput(Buffer.from("invalid"), "pdf")).toThrow("Invalid report size")
  })
})

describe("documentation exports", () => {
  it("keeps report safeguards in report.ts", () => {
    const dir = "src/main/documentation"
    const violations: string[] = []
    for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
      if (file === "report.ts" || !file.endsWith(".ts")) continue
      const source = readFileSync(join(dir, file), "utf8")
      if (/disable.*no-control-regex|Report is too large|Report has too many lines/.test(source)) violations.push(`${file}: use createReportText`)
      if (/Report logo exceeds|Unsupported document format/.test(source)) violations.push(`${file}: use prepareReport`)
      if (source.includes("Invalid report size")) violations.push(`${file}: use checkReportOutput`)
    }
    expect(violations).toEqual([])
  })

  describe.each(["backup", "live"])("%s report text", mode => {
    function render(tenantName: string, tenantId = "tenant-1") {
      const doc = { ...fixture(), tenantName, tenantId, sections: [] }
      return mode === "backup" ? renderDocument(doc, "docx")
        : renderLiveDocument({ ...doc, collectedAt: doc.capturedAt }, "docx", undefined, new AbortController().signal)
    }

    it("cleans controls and lone surrogates while preserving Unicode and line breaks", async () => {
      const zip = await JSZip.loadAsync(await render("A\u0000\u007f\u0085\u009f\ud800B\udc00\ufffe\uffff🌍\r\nC\tD"))
      const xml = await zip.file("word/document.xml")!.async("string")
      expect(xml).toContain(`A�����B���🌍</w:t><w:br/><w:t xml:space="preserve">C    D`)
    })

    it("rejects oversized raw values even when cleanup would shorten them", async () => {
      await expect(render("\r\n".repeat(15_001))).rejects.toThrow("Report is too large")
    })

    it("rechecks length after tab expansion", async () => {
      await expect(render("\t".repeat(7501))).rejects.toThrow("Report is too large")
    })

    it("counts line breaks across values", async () => {
      await expect(render("\n".repeat(20_000), "\n".repeat(20_001))).rejects.toThrow("Report has too many lines")
    })
  })

  it("prints a tab in the tenant name in a headless live PDF", async () => {
    const doc = { ...fixture(), tenantName: "First\tLast", collectedAt: "2026-01-01T10:00:00Z", sections: [] }
    const bytes = await renderLiveDocument(doc, "pdf", undefined, new AbortController().signal)
    expect(extractPdf(bytes).join("\n")).toContain("First    Last")
  })

  it("prints only changed assignment occurrences even with hundreds of long targets", async () => {
    const before = fixture()
    before.sections = before.sections.slice(0, 1)
    const section = before.sections[0]!
    section.status = "complete"
    section.warnings = []
    const targets = Array.from({ length: 480 }, (_, index) => "Include " + "group".repeat(16) + index)
    section.items[0]!.assignments = [...targets, "Repeat", "Repeat"]
    const after = structuredClone(before)
    after.backupId = "backup-2"
    after.capturedAt = "2026-01-02T10:00:00Z"
    const assignments = after.sections[0]!.items[0]!.assignments.reverse()
    expect(compareDocuments(before, after).sections[1]!.items).toHaveLength(0)
    assignments.shift()
    assignments.push("New target")
    const comparison = compareDocuments(before, after)
    expect(comparison.sections[1]!.items[0]!.assignments).toEqual(["Added · New target", "Removed · Repeat"])
    const zip = await JSZip.loadAsync(await renderDocument(comparison, "docx"))
    const xml = await zip.file("word/document.xml")!.async("string")
    expect(xml).toContain("Added · New target")
    expect(xml).toContain("Removed · Repeat")
    expect(xml).not.toContain(targets[0])
  })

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

it("renders coverage limits and literal policy names from captured configuration in both exports", async () => {
  const { sections } = await projectSections({
    snapshots: new Map<string, Item[]>([["DeviceConfigurations", [
      { id: "p", displayName: "Win <Prod> policy", cameraBlocked: true, assignments: [], clientSecret: "never-publish" },
      { id: "q", displayName: "password=never-publish", assignments: [] },
    ]], ["GroupPolicyConfigurations", [
      { id: "admx", displayName: "Administrative policy", assignments: [], definitionValues: [
        { definition: { id: "def1" }, enabled: true, presentationValues: [{ value: "never-publish" }] },
        { definition: { id: "def2" }, enabled: false, presentationValues: [{ value: "never-publish" }] },
      ] },
    ]]]),
    groupNames: new Map(), signal: new AbortController().signal,
  })
  const doc = { ...fixture(), warnings: [], sections }
  const pdf = extractPdf(await renderDocument(doc, "pdf")).join("\n")
  const zip = await JSZip.loadAsync(await renderDocument(doc, "docx"))
  const xml = await zip.file("word/document.xml")!.async("string")
  expect(xml).not.toContain("<Prod>")
  const word = new DOMParser().parseFromString(xml, "application/xml").documentElement!.textContent!
  for (const text of [pdf, word]) {
    expect(text).toContain("Complete covers documented fields only.")
    expect(text).toContain("Win <Prod> policy")
    expect(text).toContain("Name withheld")
    expect(text).toContain("Camera blocked: true")
    expect(text).toContain("Top-level properties omitted: 1")
    expect(text).toContain("Definition def1: true")
    expect(text.match(/ADMX presentation values: Not documented/g)).toHaveLength(1)
    expect(text).not.toMatch(/clientSecret|never-publish|Warning:/)
  }
})
