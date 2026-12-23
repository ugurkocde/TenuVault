import { createHash } from "node:crypto"
import { jsPDF } from "jspdf"
import type { FeatureManifest } from "../feature-manifest"
import { planLabel } from "../plans"
import { centredBaseline, drawBrandMark, drawRule, PALETTE, setFont, TONES, wrapLines } from "./kit"
import { TENUVAULT_THEME as theme } from "./theme"

export function featurePdf(manifest: FeatureManifest) {
  const doc = new jsPDF({ format: "a4", unit: "mm" })
  const title = "TenuVault features"
  const { version, releasedAt, features, coverage } = manifest
  // The publisher also reads the subject to guard the PDF alias independently of the JSON.
  doc.setProperties({ title, subject: `TenuVault v${version}`, author: manifest.product })
  doc.setCreationDate(`D:${releasedAt.replaceAll("-", "")}000000+00'00'`)
  doc.setFileId(createHash("sha256").update(JSON.stringify(manifest)).digest("hex").slice(0, 32))
  const left = 15, right = 195, bottom = 278
  let y = 0

  function page(plans: boolean) {
    if (y) doc.addPage()
    doc.setFillColor(...theme.primary).rect(0, 0, 210, 24, "F")
    drawBrandMark(doc, left, 7, 10, theme.door, theme.primary)
    setFont(doc, 16, "bold", theme.onBand)
    doc.text(title, 29, 14)
    setFont(doc, 10, "normal", theme.onBand)
    doc.text(`v${version}   /   ${releasedAt}`, right, 13.5, { align: "right" })
    drawRule(doc, left, 284, right)
    setFont(doc, 8, "normal", PALETTE.muted)
    doc.text("tenuvault.com", left, 289)
    doc.text(`Page ${doc.getNumberOfPages()}`, right, 289, { align: "right" })
    setFont(doc, 14, "bold", theme.strong)
    doc.text(plans ? "02   Features by plan" : "01   Intune coverage", left, 35)
    setFont(doc, 9, "normal", PALETTE.body)
    doc.text(plans ? "Each plan also includes the features of the plans before it."
      : "You can back up these features, compare snapshots and restore settings from a backup.", left, 41)
    y = 46
  }

  const columns = ["Backup", "Compare", "Restore"]
  const center = (i: number) => 140 + i * 22
  function group(label: string, names: string[], plans = false) {
    let header = true
    for (const [index, name] of names.entries()) {
      const lines = wrapLines(doc, name, plans ? 174 : 108, 9)
      const height = (plans ? 5.3 : 5) + lines.length * 4
      if (y + height + (header ? 11 : 0) > bottom) {
        page(plans)
        header = true
      }
      if (header) {
        doc.setFillColor(...theme.primaryTint).rect(left, y, 180, 9, "F")
        setFont(doc, 10, "bold", theme.strong)
        doc.text(label, left + 2, y + 5.8)
        if (!plans) {
          setFont(doc, 8, "bold", PALETTE.body)
          columns.forEach((column, i) => doc.text(column, center(i), y + 5.6, { align: "center" }))
        }
        drawRule(doc, left, y, left + 12, theme.accent, 0.8)
        y += 9
        header = false
      }
      if (index % 2) doc.setFillColor(...PALETTE.zebra).rect(left, y, 180, height, "F")
      setFont(doc, 9, "normal", PALETTE.ink)
      lines.forEach((line, i) => doc.text(line, left + 2, centredBaseline(y, height, 9) + (i - (lines.length - 1) / 2) * 4))
      if (!plans) {
        setFont(doc, 8, "bold", TONES.good.text)
        columns.forEach((_, i) => doc.text("Yes", center(i), centredBaseline(y, height, 8), { align: "center" }))
      }
      y += height
    }
    y += 5
  }

  page(false)
  for (const area of new Set(coverage.map(row => row.area))) {
    group(area, coverage.filter(row => row.area === area).map(({ section, feature }) =>
      section === "Manage" || section === "Overview" ? feature : `${section} / ${feature}`))
  }
  page(true)
  for (const plan of ["community", "pro", "msp"] as const) {
    group(planLabel(plan), features.filter(row => row.plan === plan).map(row => row.name), true)
  }
  return new Uint8Array(doc.output("arraybuffer"))
}
