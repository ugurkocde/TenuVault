import JSZip from "jszip"
import { describe, expect, it } from "vitest"
import { renderLiveDocument } from "../src/main/documentation/live-render"
import type { LiveDocument } from "../src/shared/documentation"

function fixture(): LiveDocument {
  const item = {
    id: "policy-42", name: "Device access", raw: "SECRET-CANARY",
    fields: [
      { label: "Enabled", value: "false", referenceId: "SECRET-CANARY" },
      { label: "Grace period", value: "0" },
    ],
    assignments: ["Include Engineering", "Exclude Pilot"], assignmentKeys: ["SECRET-CANARY"],
  }
  return {
    tenantId: "tenant-1", tenantName: "東京 & Köln",
    collectedAt: "2026-12-27T13:03:00.000Z", generatedAt: "2026-12-27T13:10:00.000Z",
    sections: [
      { workload: "intune", label: "Settings catalog", folder: "SECRET-CANARY", status: "complete", warnings: [], items: [item] },
      { workload: "entra", label: "Conditional Access", folder: "SECRET-CANARY", status: "unavailable", warnings: ["Access denied"], items: [] },
    ],
  }
}

const signal = new AbortController().signal
const pdf = Buffer.from("%PDF-1.7")

describe("live configuration documentation", () => {
  it("prints linked, branded, isolated HTML and preserves only printable data", async () => {
    const doc = fixture()
    doc.tenantName += "</style><script>alert()</script>"
    const value = "π".repeat(9000) + "<img src='https://invalid'>"
    doc.sections[0]!.items[0]!.fields.push({ label: "Long setting", value })
    const bytes = await renderLiveDocument(doc, "pdf", { companyName: "Example & Co", footerText: "</style>" }, signal,
      async (html, options, printSignal) => {
        expect(printSignal).toBe(signal)
        expect(options).toMatchObject({ generateDocumentOutline: true, generateTaggedPDF: true, printBackground: true })
        expect(html).toContain("default-src 'none'")
        expect(html).toContain("Example &amp; Co")
        expect(html).toContain("Microsoft Intune &amp; Microsoft Entra ID")
        expect(html).toContain("東京 &amp; Köln&lt;/style&gt;")
        expect(html).toContain("π".repeat(9000) + "&lt;img")
        expect(html.match(/<\/style>/g)).toHaveLength(1)
        expect(html).not.toMatch(/<script|<img|SECRET-CANARY|backup|restore|TenuVault|audit/i)
        expect(html).toContain('href="#section-1"')
        expect(html).toContain('id="section-1"')
        expect(html).toContain("Unavailable</td><td class=\"number\">—")
        expect(html).toContain("Access denied")
        expect(html).toContain("all supported fields")
        expect(html).toContain("Exclude Pilot")
        expect(html).toContain("policy-42")
        expect(html).toContain("<td>Enabled</td><td>No</td>")
        expect(html).toContain("<td>Grace period</td><td>0</td>")
        return pdf
      })
    expect(bytes).toEqual(pdf)
  })

  it("produces editable Word headings, counts, settings, limitations and assignments without internal keys", async () => {
    const doc = fixture()
    doc.sections[0]!.items[0]!.name += "\u0001<script>"
    const zip = await JSZip.loadAsync(await renderLiveDocument(doc, "docx", undefined, signal))
    const xml = await zip.file("word/document.xml")!.async("string")
    expect(xml).toContain("all supported fields")
    for (const text of ["東京 &amp; Köln", "Configurations: 1", "Settings: 2", "Assignments: 2", "Access denied",
      "policy-42", "Enabled: No", "Grace period: 0", "Exclude Pilot", "Device access�&lt;script&gt;"]) expect(xml).toContain(text)
    expect(xml).not.toMatch(/SECRET-CANARY|backup|restore|<script|audit/i)
    expect(await zip.file("word/styles.xml")!.async("string")).toContain("w:outlineLvl")
  })

  it("keeps unread targets visible on the affected configuration without inflating the total", async () => {
    const doc = fixture()
    doc.sections.pop()
    doc.sections[0]!.status = "partial"
    doc.sections[0]!.items[0]!.assignments = ["Assignments not fully captured"]
    await renderLiveDocument(doc, "pdf", undefined, signal, async source => {
      expect(source).toContain("<b>0</b>Assignments")
      expect(source).toContain("Some assignments could not be read.")
      expect(source).not.toContain("Microsoft Entra ID")
      return pdf
    })
  })

  it("renders a PDF in a headless host without a printer", async () => {
    const doc = fixture()
    doc.tenantName = "Fabrikam"
    doc.sections.pop()
    expect((await renderLiveDocument(doc, "pdf", undefined, signal)).subarray(0, 5).toString()).toBe("%PDF-")
  })

  it("rejects oversized fields, invalid print results and cancellations during printing", async () => {
    const doc = fixture()
    const controller = new AbortController()
    await expect(renderLiveDocument(doc, "pdf", undefined, controller.signal, async () => {
      controller.abort()
      return pdf
    })).rejects.toMatchObject({ name: "AbortError" })
    await expect(renderLiveDocument(doc, "pdf", undefined, signal, async () => Buffer.from("oops"))).rejects.toThrow("Invalid report size")
    doc.sections[0]!.items[0]!.fields[0]!.value = "x".repeat(30_001)
    await expect(renderLiveDocument(doc, "docx", undefined, signal)).rejects.toThrow("Report is too large")
  })
})
