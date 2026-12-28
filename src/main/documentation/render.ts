import { setImmediate } from "node:timers/promises"
import type { DocumentFormat, TenantDocument } from "../../shared/documentation"
import type { Paragraph, Report } from "./render-style"
import { brandName, type BrandTheme, type PdfBranding } from "../../shared/pdf/theme"
import { checkReportOutput, createReportText, prepareReport } from "./report"
import { renderPdf } from "./render-pdf"
import { renderWord } from "./render-word"

// Only project printable properties of the already redacted model. Never serialize
// the source object, including in file metadata or error messages.
function* content(doc: TenantDocument, theme: BrandTheme, title: string): Generator<Paragraph> {
  let section = "Report overview"
  const line = (kind: Paragraph["kind"], text: string) => ({ kind, text, section })
  yield line("brand", brandName(theme))
  yield line("title", title)
  yield line("summary", doc.tenantName)
  yield line("detail", `Tenant ID: ${doc.tenantId}`)
  yield line("detail", `Captured: ${doc.capturedAt}     Generated: ${doc.generatedAt}`)
  yield line("detail", `Backup: ${doc.backupId}`)
  yield line("detail", `Version: ${doc.version}`)
  if (doc.catalogHash) yield line("detail", `Catalog hash: ${doc.catalogHash}`)
  if (theme.preparedBy) yield line("note", `Prepared by ${theme.preparedBy}`)
  if (theme.classification) yield line("note", theme.classification)
  yield line("note", "Redacted export. Treat this file as sensitive. Backup encryption and retention do not apply.")
  // Backup previews already include qualified section warnings. Evidence
  // chapters can supply their warnings only on the section.
  const reported = new Set<string>()
  for (const warning of doc.warnings) {
    reported.add(warning)
    yield line("warning", `Warning: ${warning}`)
  }
  for (const entry of doc.sections) {
    section = entry.label
    for (const warning of entry.warnings) {
      const qualified = `${entry.label} — ${warning}`
      if (!reported.has(qualified)) yield line("warning", qualified)
    }
  }
  section = "Coverage"
  yield line("heading", "Coverage")
  yield line("note", "Complete covers documented fields only. Other captured properties may be omitted.")
  const count = doc.sections.reduce((n, s) => n + (s.observations?.count ?? s.items.length), 0)
  const unit = doc.sections.some(s => s.observations) ? "Observations" : "Items"
  yield line("summary", `Sections: ${doc.sections.length}     ${unit}: ${count}`)
  for (const entry of doc.sections) {
    section = entry.label
    yield line("detail", `${entry.label}  |  ${entry.status}  |  ${unit}: ${entry.observations?.count ?? entry.items.length}`)
  }
  for (const entry of doc.sections) {
    section = entry.label
    yield line("heading", entry.label)
    yield line("summary", `${entry.folder}  |  ${entry.status}  |  ${unit}: ${entry.observations?.count ?? entry.items.length}`)
    for (const warning of entry.warnings) yield line("warning", `Warning: ${warning}`)
    for (const item of entry.items) {
      yield line("item", item.name)
      yield line("note", `ID: ${item.id}`)
      for (const field of item.fields) yield line("detail", `${field.label}: ${field.value}`)
      if (item.assignments.length) {
        yield line("assignments", `Assignments: ${item.assignments.length}`)
        for (const assignment of item.assignments) yield line("detail", `•  ${assignment}`)
      }
    }
  }
  if (theme.footerText) yield line("note", theme.footerText)
}

export async function renderDocument(document: TenantDocument, format: DocumentFormat, branding?: PdfBranding, signal?: AbortSignal, title = "Tenant documentation"): Promise<Buffer> {
  signal?.throwIfAborted()
  const { theme, logo } = prepareReport(format, branding)
  const report: Report = { theme, logo, paragraphs: [], signal }
  const clean = createReportText("paragraph")
  for (const paragraph of content(document, theme, title)) {
    paragraph.text = clean(paragraph.text)
    report.paragraphs.push(paragraph)
    if (report.paragraphs.length % 256 === 0) await setImmediate(undefined, { signal })
  }
  const bytes = format === "pdf" ? await renderPdf(report) : await renderWord(report)
  signal?.throwIfAborted()
  return checkReportOutput(bytes, format)
}
