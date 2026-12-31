import { setImmediate } from "node:timers/promises"
import type { DocumentFormat, LiveDocument } from "../../shared/documentation"
import { brandName, type PdfBranding } from "../../shared/pdf/theme"
import type { FeatureDeps } from "../features/deps"
import { printLivePdf } from "./live-render-pdf"
import { checkReportOutput, createReportText, prepareReport } from "./report"
import { renderPdf } from "./render-pdf"
import type { Paragraph, Report } from "./render-style"
import { renderWord } from "./render-word"

export interface LiveReport {
  title: string
  tenant: string
  coverage: string
  facts: Array<[string, string]>
  totals: Array<[string, number]>
  sections: Array<{
    product: string
    label: string
    status: string
    count: string
    notes: string[]
    items: Array<{ name: string; id: string; fields: Array<[string, string]>; assignments: string[] }>
  }>
}

// Keep only printable values. In particular never forward a section folder,
// reference key, setting definition or arbitrary object to either serializer.
async function project(doc: LiveDocument, signal: AbortSignal, progress?: (completed: number) => void): Promise<LiveReport> {
  const clean = createReportText("value")
  const sections: LiveReport["sections"] = []
  let configurations = 0
  let settings = 0
  let assignments = 0
  const tenant = clean(doc.tenantName)
  const timestamp = (value: string) => clean(value).replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/, "$1  $2 UTC")
  const facts: LiveReport["facts"] = [
    ["Tenant ID", clean(doc.tenantId)],
    ["Collected", timestamp(doc.collectedAt)],
    ["Generated", timestamp(doc.generatedAt)],
  ]
  for (const section of doc.sections) {
    const product = section.workload === "entra" ? "Microsoft Entra ID" : "Microsoft Intune"
    const items: LiveReport["sections"][number]["items"] = []
    const notes = section.warnings.map(clean)
    for (const item of section.items) {
      if (configurations && configurations % 128 === 0) {
        progress?.(configurations)
        await setImmediate(undefined, { signal })
      }
      configurations++
      const fields: Array<[string, string]> = []
      for (const field of item.fields) {
        const value = field.value === "true" ? "Yes" : field.value === "false" ? "No" : field.value
        fields.push([clean(field.label), clean(value)])
        if (!field.coverage) settings++
        if (fields.length % 512 === 0) await setImmediate(undefined, { signal })
      }
      // Intune uses a marker when the assignment read was incomplete.
      // Keep that limitation on the affected configuration without counting it as a target.
      const targets: string[] = []
      for (const target of item.assignments) {
        if (section.workload === "intune" && target === "Assignments not fully captured") {
          fields.push(["Assignments", clean("Some assignments could not be read.")])
        } else {
          targets.push(clean(target))
        }
      }
      assignments += targets.length
      items.push({ name: clean(item.name), id: clean(item.id), fields, assignments: targets })
    }
    const unavailable = section.status === "unavailable" || section.status === "excluded"
    const status = { complete: section.selectedFieldsOnly ? "Selected fields only" : "Complete",
      partial: "Partial", unavailable: "Unavailable", excluded: "Excluded" }[section.status]
    if (section.selectedFieldsOnly && section.status === "partial") notes.unshift("Selected fields only")
    sections.push({ product, label: clean(section.label), status, count: unavailable ? "—" : String(items.length), notes, items })
  }
  progress?.(configurations)
  const title = [...new Set(sections.map(s => s.product))].join(" & ") || "Tenant"
  const coverage = "Complete means all supported fields were collected for the selected configurations. Sensitive values and script contents are omitted."
  return { title, tenant, coverage, facts, sections, totals: [
    ["Configurations", configurations], ["Sections", sections.length], ["Settings", settings], ["Assignments", assignments],
  ] }
}

function paragraphs(data: LiveReport, theme: Report["theme"]) {
  const result: Paragraph[] = []
  let section = "Configuration documentation"
  function add(kind: Paragraph["kind"], text: string) {
    result.push({ kind, text, section })
  }
  add("brand", brandName(theme))
  add("title", data.title)
  add("summary", section)
  add("summary", data.tenant)
  for (const [label, value] of data.facts) add("detail", `${label}: ${value}`)
  if (theme.preparedBy) add("note", `Prepared by ${theme.preparedBy}`)
  if (theme.classification) add("note", theme.classification)
  add("heading", "Configuration summary")
  add("note", data.coverage)
  add("summary", data.totals.map(([key, value]) => `${key}: ${value}`).join("     "))
  for (const s of data.sections) add("detail", `${s.product}  /  ${s.label}   ·   ${s.status}   ·   ${s.count}`)
  for (const s of data.sections) {
    section = s.label
    add("heading", section)
    add("summary", `${s.product}   ·   ${s.status}   ·   Configurations: ${s.count}`)
    for (const note of s.notes) add("warning", note)
    for (const item of s.items) {
      add("item", item.name)
      add("note", `ID: ${item.id}`)
      for (const [key, value] of item.fields) add("detail", `${key}: ${value}`)
      if (item.assignments.length) add("assignments", `Assignments (${item.assignments.length})`)
      for (const value of item.assignments) add("detail", `•  ${value}`)
    }
  }
  if (theme.footerText) add("note", theme.footerText)
  return result
}

export async function renderLiveDocument(doc: LiveDocument, format: DocumentFormat, branding: PdfBranding | undefined,
  signal: AbortSignal, printPdf?: FeatureDeps["printPdf"], progress?: (completed: number) => void): Promise<Buffer> {
  signal.throwIfAborted()
  const { theme, logo } = prepareReport(format, branding)
  const data = await project(doc, signal, progress)
  signal.throwIfAborted()
  let bytes: Buffer
  if (format === "pdf" && printPdf) {
    bytes = await printLivePdf(data, theme, printPdf, signal)
  } else {
    // Headless hosts do not supply a Chromium printer.
    const report = { theme, logo, signal, paragraphs: paragraphs(data, theme) }
    bytes = format === "docx" ? await renderWord(report) : await renderPdf(report, true)
  }
  signal.throwIfAborted()
  return checkReportOutput(bytes, format, true)
}
