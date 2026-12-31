import { setImmediate } from "node:timers/promises"
import { escapeHtml as html, pageCounter } from "../../shared/oib/report-html"
import { brandName, themeCssVariables, type BrandTheme } from "../../shared/pdf/theme"
import type { FeatureDeps } from "../features/deps"
import type { LiveReport } from "./live-render"

const style = `
@page {
  size:A4; margin:19mm 16mm;
  @top-left {width:90mm; content:"Configuration documentation"; font-weight:bold; color:var(--strong)}
  @top-right {width:88mm; text-align:right; content:var(--tenant)}
  @bottom-left {width:138mm; content:var(--footer)}
  @bottom-right {content:var(--pages); width:40mm; text-align:right}
  font:8pt "Segoe UI", Arial, sans-serif; color:var(--body);
}
@page :first {
  margin:0;
  @top-left {content:none} @top-right {content:none}
  @bottom-left {content:none} @bottom-right {content:none}
}
* {box-sizing:border-box}
body {margin:0; font:10pt/1.4 "Segoe UI", -apple-system, Arial, sans-serif; color:var(--ink);
  overflow-wrap:anywhere; -webkit-print-color-adjust:exact}
h1,h2,h3,p {margin:0}
header {position:relative; isolation:isolate; overflow:hidden; background:var(--primary); color:var(--on-band); padding:16mm}
header::before {content:""; position:absolute; z-index:-1; width:99mm; height:99mm; border-radius:50%;
  right:-20mm; top:-10mm; border:10mm solid var(--ring-soft); outline:1px solid var(--ring-strong); outline-offset:8mm}
.brand {font-size:13pt; font-weight:650; display:flex; align-items:center; gap:4mm}
img {max-width:42mm; max-height:14mm; background:white; padding:1mm}
h1 {font-size:30pt; letter-spacing:-.7pt; line-height:1.13; margin:23mm 0 2mm; max-width:137mm; text-wrap:balance}
h1::before {display:block; content:""; width:17mm; height:1.4mm; margin-bottom:5mm; background:var(--band-accent)}
.subtitle {font-size:16pt; color:var(--band-muted)}
.tenant {margin-top:19mm; padding-top:5mm; border-top:1px solid var(--band-rule); font-size:15pt; font-weight:600}
small,th {display:block; font-size:8pt; text-transform:uppercase; font-weight:bold; letter-spacing:.8pt; color:var(--accent-text)}
header small {color:var(--band-muted); margin-bottom:1mm}
aside {padding:12mm 16mm; break-after:page}
.metrics {display:flex; margin:3mm 0 10mm; border-top:2px solid var(--accent)}
.metric {flex:1; padding:4mm 3mm; background:var(--zebra); color:var(--body); font-size:9pt}
.metric b {display:block; font-size:21pt; color:var(--strong)}
.fact {display:flex; gap:4mm; padding:2mm 0; border-bottom:1px solid var(--rule)}
.fact span {width:35mm; flex:none; color:var(--body)}
h2 {font-size:19pt; color:var(--strong); letter-spacing:-.3pt}
h3 {font-size:13pt; line-height:1.3; color:var(--strong); margin-top:5mm}
h2,h3,.identity,.section-title,small {break-inside:avoid; break-after:avoid}
.section-title {margin:8mm 0 3mm; border-bottom:2px solid var(--accent); padding-bottom:2mm}
.identity {font-size:8.5pt; color:var(--body); margin:1mm 0 2mm}
table {border-collapse:collapse; width:100%; table-layout:fixed; margin-top:2mm}
th,td {display:table-cell; padding:1.7mm 2.5mm; text-align:left; vertical-align:top}
th {border-bottom:1px solid var(--accent)}
thead {break-inside:avoid; break-after:avoid}
tr {break-inside:avoid}
tr.long {break-inside:auto}
.targets {break-inside:avoid}
.compact p {padding:1.5mm 2mm; font-size:9.5pt; line-height:1.5; white-space:pre-wrap; background:var(--zebra)}
.compact small {margin-top:2mm}
td {white-space:pre-wrap; font-size:9.5pt}
td:first-child {font-weight:550}
tbody tr:nth-child(even) {background:var(--zebra)}
a {color:var(--strong); text-decoration:none; display:block}
a span {display:block; color:var(--body); font-size:8pt; font-weight:400}
.number {text-align:right; font-variant-numeric:tabular-nums}
.warning {color:var(--warn-text); background:var(--warn-fill); margin:2mm 0; padding:2mm 3mm; break-inside:avoid}
`

// A CSS string is a separate context from HTML. Encode every code point,
// including angle brackets, so a label can never terminate the style element.
function cssString(value: string) {
  return '"' + Array.from(value, c => "\\" + c.codePointAt(0)!.toString(16) + " ").join("") + '"'
}

function shorten(value: string, limit: number) {
  const chars = Array.from(value.replace(/\s+/gu, " "))
  return chars.length > limit ? chars.slice(0, limit).join("") + "…" : chars.join("")
}

type Section = LiveReport["sections"][number]

// Chromium moves a break-avoiding row to a fresh page even when it is
// taller than a page. Allow long values to flow from the current page.
function row(...cells: string[]) {
  const long = cells.some(cell => cell.length > 700 || cell.split("\n").length > 15)
  return `<tr${long ? ' class="long"' : ""}>${cells.map(cell => `<td>${html(cell)}</td>`).join("")}</tr>`
}

function configuration(item: Section["items"][number], compact: boolean) {
  const heading = `<h3>${html(item.name)}</h3><div class="identity">ID: ${html(item.id)}</div>`
  // Thousands of tagged tables make the viewer build a large accessibility
  // tree. Keep the same headings and text in a more compact reading order.
  if (compact) {
    const fields = item.fields.map(([label, value]) => `${label}: ${value}`).join("\n")
    const targets = item.assignments.join("\n")
    return `${heading}<div class="compact">${fields ? `<p>${html(fields)}</p>` : ""}
      ${targets ? `<small>Assignments (${item.assignments.length})</small><p>${html(targets)}</p>` : ""}</div>`
  }
  const fields = item.fields.map(([label, value]) => row(label, value)).join("")
  const targets = item.assignments.map(value => row(value)).join("")
  return `${heading}
    ${fields ? `<table><thead><tr><th style="width:37%">Setting</th><th>Value</th></tr></thead><tbody>${fields}</tbody></table>` : ""}
    ${targets ? `<table class="${item.assignments.length <= 4 && targets.length < 700 ? "targets" : ""}"><thead><tr><th>Assignments (${item.assignments.length})</th></tr></thead><tbody>${targets}</tbody></table>` : ""}`
}

async function section(s: Section, index: number, compact: boolean, signal: AbortSignal) {
  const items: string[] = []
  for (const item of s.items) {
    items.push(configuration(item, compact))
    if (items.length % 64 === 0) await setImmediate(undefined, { signal })
  }
  return `<section id="section-${index}"><div class="section-title">
    <small>${s.product} &nbsp; / &nbsp; ${s.status} &nbsp; / &nbsp; Configurations: ${s.count}</small>
    <h2>${html(s.label)}</h2></div>
    ${s.notes.map(note => `<p class="warning">${html(note)}</p>`).join("")}
    ${items.join("")}
    ${!s.items.length && s.status === "Complete" ? "<p>No configurations found.</p>" : ""}
  </section>`
}

export async function printLivePdf(data: LiveReport, theme: BrandTheme, print: NonNullable<FeatureDeps["printPdf"]>, signal: AbortSignal) {
  const rows = data.sections.reduce((sum, s) => sum + s.items.reduce((n, item) => n + item.fields.length + item.assignments.length + 1, 0), 0)
  const sections: string[] = []
  for (const [index, entry] of data.sections.entries()) {
    sections.push(await section(entry, index, rows > 20_000, signal))
  }
  signal.throwIfAborted()
  const brand = brandName(theme)
  const vars = Object.entries(themeCssVariables(theme)).map(([key, value]) => key + ":" + value).join(";")
  const tenant = shorten(data.tenant, 90)
  const footer = theme.footerText ?? brand
  const facts = data.facts.slice()
  if (theme.preparedBy) facts.push(["Prepared by", theme.preparedBy])
  if (theme.classification) facts.push(["Classification", theme.classification])
  const limitations = data.sections.filter(s => s.status !== "Complete" || s.notes.length).length
  const contents = data.sections.map((s, i) => `<tr>
    <td><a href="#section-${i}">${html(s.label)}<span>${s.product}</span></a></td>
    <td>${s.status}</td><td class="number">${s.count}</td></tr>`).join("")
  const source = `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
    <title>Configuration documentation</title>
    <style>:root{${vars};--tenant:${cssString(shorten(data.tenant, 28))};--footer:${cssString(shorten(footer, 46))};--pages:${pageCounter()}}
    ${style}</style></head><body>
    <header><div class="brand">${theme.logoDataUrl ? `<img alt="" src="${html(theme.logoDataUrl)}">` : ""}${html(brand)}</div>
      <h1>${html(data.title)}</h1><p class="subtitle">Configuration documentation</p>
      <div class="tenant"><small>Tenant</small>${html(tenant)}</div></header>
    <aside><small>At a glance</small>
      <div class="metrics">${data.totals.map(([key, count]) => `<div class="metric"><b>${count}</b>${key}</div>`).join("")}</div>
      ${facts.map(([key, value]) => `<div class="fact"><span>${key}</span><div>${html(value)}</div></div>`).join("")}
      ${limitations ? `<p class="warning">Sections with collection limitations: ${limitations}. See the section details.</p>` : ""}
    </aside>
    <small>Contents</small><h2>Configuration summary</h2>
    <p class="identity">${html(data.coverage)}</p>
    ${tenant !== data.tenant ? `<p>${html(data.tenant)}</p>` : ""}
    <table><thead><tr><th style="width:54%">Section</th><th style="width:20%">Collection</th><th class="number">Configurations</th></tr></thead>
    <tbody>${contents}</tbody></table>
    ${sections.join("")}
    </body></html>`
  return Buffer.from(await print(source, {
    pageSize: "A4", printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false,
    generateDocumentOutline: true, generateTaggedPDF: true,
    margins: { top: 19 / 25.4, bottom: 19 / 25.4, left: 16 / 25.4, right: 16 / 25.4 },
  }, signal))
}
