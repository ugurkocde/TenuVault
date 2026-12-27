import { DocumentationError } from "./errors"
import JSZip from "jszip"
import type { DocumentSection, DocumentSource, TenantDocument } from "../../shared/documentation"
import { isBackupName, isFailedItemBackup } from "../../shared/intune/backup-names"
import { auditHistory, intuneHistory } from "./evidence-audit"
import { Chapter, Period, capacity, check, governance, iso, nativeHistory, sha, time, type EvidenceInput } from "./evidence-history"
import { compareDocuments } from "./compare"
import { canPrintTenantName } from "./render-pdf"

type Evidence = { document: TenantDocument; files: Record<string, string> }
const limit = 32 * 1024 * 1024
const completed = /^(success|succeeded|completed|completedwithwarnings)$/i

async function snapshots(p: Period, eligible: DocumentSource[]) {
  const configuration = new Chapter(
    "Configuration boundaries",
    "Snapshots show documented fields at capture only. Changes reversed between captures and redacted values may be invisible.",
  )
  const cache = new Map<string, TenantDocument>()
  const excludedBoundaries: Array<{ position: string; backupId: string; capturedAt: string }> = []
  async function boundary(at: number, inclusive: boolean) {
    // Listing timestamps can precede completion. Never move a later completion
    // backwards across a period boundary because of the folder name.
    for (const source of eligible.toReversed()) {
      if (time(source.capturedAt) > at || (!inclusive && time(source.capturedAt) === at)) continue
      p.input.storage.signal.throwIfAborted()
      let doc = cache.get(source.id)
      if (!doc) {
        capacity(cache.size < 6)
        doc = await p.input.read(source.id)
        p.owner(doc.tenantId)
        check(doc.backupId === source.id)
        cache.set(source.id, doc)
      }
      const captured = time(doc.capturedAt)
      if (captured > at || (!inclusive && captured === at)) continue
      const position = inclusive ? "start" : "end"
      if (doc.unverified) {
        // Never substitute a different snapshot or compare an unverified one.
        // Other chapters have their own provenance and can still be exported.
        excludedBoundaries.push({ position, backupId: source.id, capturedAt: iso(captured) })
        configuration.warnings.add(inclusive
          ? "The start backup could not be verified and was excluded from the comparison."
          : "The end backup could not be verified and was excluded from the comparison.")
        return
      }
      if (captured < p.start) configuration.warnings.add("A pre-period backup provides context only.")
      if (doc.warnings.length || doc.sections.some((s) => s.status !== "complete"))
        configuration.warnings.add("A boundary backup has incomplete coverage.")
      configuration.add({
        id: position,
        at: iso(captured),
        backupId: source.id,
        distanceMs: at - captured,
        sections: doc.sections.map((s) => ({ folder: s.folder, status: s.status, count: s.items.length })),
        projectionSha256: sha(JSON.stringify(doc.sections)),
      })
      return doc
    }
    configuration.warnings.add(inclusive ? "No retained start baseline." : "No retained end snapshot.")
  }
  const first = await boundary(p.start, true)
  const last = await boundary(p.end, false)
  const comparison = []
  if (first && last) {
    if (first.backupId === last.backupId)
      configuration.warnings.add("The same snapshot serves both boundaries. No comparison is possible.")
    else {
      let diff
      try {
        diff = compareDocuments(first, last)
      } catch {
        configuration.warnings.add("No comparable boundary sections.")
      }
      for (const section of diff?.sections.slice(1) ?? []) {
        if (section.status !== "complete")
          configuration.warnings.add("Some collections could not be compared across both captures.")
        comparison.push({
          folder: section.folder,
          status: section.status,
          changes: section.items.map((i) => ({
            id: p.ref(i.id),
            change: i.name.startsWith("Added · ") ? "added" : i.name.startsWith("Removed · ") ? "removed" : "changed",
          })),
        })
      }
    }
  }
  return { configuration, comparison, excludedBoundaries, last }
}

export async function buildEvidence(input: EvidenceInput): Promise<Evidence> {
  const p = new Period(input)
  const { storage, request, generatedAt, sources } = input
  storage.signal.throwIfAborted()
  capacity(sources.length <= 10_000 && request.frameworks.length <= 32)
  const { chapters, controls, checks } = nativeHistory(p)
  const retained = governance(p)
  const runs = new Chapter(
    "Backup history",
    "Only retained runs are visible. Missing or pruned runs and inactive services cannot be ruled out.",
  )
  const ids = new Set<string>()
  const eligible = []
  for (const s of sources.toSorted((a, b) => time(a.capturedAt) - time(b.capturedAt) || a.id.localeCompare(b.id))) {
    check(isBackupName(s.id) && !ids.has(s.id))
    ids.add(s.id)
    if (time(s.capturedAt) > p.cutoff) continue
    const valid = completed.test(s.status) && !isFailedItemBackup(s.id)
    if (valid) eligible.push(s)
    if (p.inside(s.capturedAt))
      runs.add({
        id: s.id,
        at: iso(time(s.capturedAt)),
        scheduled: s.scheduled,
        outcome: valid
          ? s.status.toLowerCase()
          : /^(failed|cancelled|running|incomplete|unavailable)$/i.test(s.status)
            ? s.status.toLowerCase()
            : "unknown",
      })
  }
  const { configuration, comparison, excludedBoundaries, last } = await snapshots(p, eligible)
  const { trail, coverage } = await auditHistory(p)
  const { intune, windows } = await intuneHistory(p, eligible)
  storage.signal.throwIfAborted()
  const all = { configuration, runs, ...chapters, ...retained, trail, intune }
  if (!Object.values(all).some((c) => c.rows.length) && !windows.length)
    throw new DocumentationError("No usable evidence was found for this period.")
  if (runs.rows.some((row) => !completed.test(String(row.outcome))))
    runs.warnings.add("The backup list includes unsuccessful, incomplete or unknown runs.")
  if (runs.rows.some((row) => row.outcome === "completedwithwarnings"))
    runs.warnings.add("Some backups completed with warnings.")
  const version = input.deps.appVersion?.() ?? last?.version ?? "unknown"
  const printName = canPrintTenantName(storage.tenantName)
  const document: TenantDocument = {
    tenantId: p.tenant,
    tenantName: printName ? storage.tenantName : "Tenant name in coverage.json",
    version,
    generatedAt,
    backupId: last?.backupId ?? "No boundary backup",
    capturedAt: last?.capturedAt ?? "Unavailable",
    warnings: [
      `Partial evidence for ${request.start} through ${request.end} UTC. Missing records cannot establish that no activity occurred.`,
    ],
    sections: [],
  }
  if (p.end < p.requestedEnd)
    document.warnings.push(`Evidence includes activity only through the preview time of ${generatedAt}.`)
  if (!printName)
    document.warnings.push("The PDF cannot display the tenant name. The exact name is in coverage.json.")
  const files: Record<string, string> = {}
  let total = 0
  function save(name: string, value: object) {
    const json = JSON.stringify({ tenantId: p.tenant, generatedAt, version, ...value })
    total += Buffer.byteLength(json)
    capacity(total <= limit)
    files[name + ".json"] = json
  }
  const summary = []
  for (const [folder, chapter] of Object.entries(all) as [string, Chapter][]) {
    const rows = chapter.rows.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
    if (!rows.length) chapter.warnings.add("No usable observations in this period.")
    const warnings = [...chapter.warnings]
    const first = rows[0]?.at ?? null,
      latest = rows.at(-1)?.at ?? null
    const status = rows.length ? "partial" : "unavailable"
    const ageHours = latest ? Math.round(((time(generatedAt) - time(latest)) / 3600000) * 100) / 100 : null
    const facts = { folder, status, first, latest, ageHours, count: rows.length, warnings }
    summary.push(facts)
    save(folder, { ...facts, rows })
    const section: DocumentSection = {
      folder,
      label: chapter.label,
      status,
      warnings,
      observations: { count: rows.length, first, latest, ageHours },
      items: [],
    }
    if (rows.length)
      section.items.push({
        id: folder + ".json",
        name: "Retained history",
        assignments: [],
        fields: [
          { label: "Observations", value: String(rows.length) },
          { label: "Earliest", value: first! },
          { label: "Latest", value: latest! },
          { label: "Age at generation (hours)", value: String(ageHours) },
        ],
      })
    if (chapter === configuration && comparison.length)
      section.items.push({
        id: "comparison.json",
        name: "Changes in comparable collections",
        assignments: [],
        fields: ["added", "changed", "removed"].map((change) => ({
          label: change,
          value: String(comparison.reduce((total, s) => total + s.changes.filter((c) => c.change === change).length, 0)),
        })),
      })
    if (chapter === configuration)
      for (const row of rows)
        section.items.push({
          id: String(row.backupId),
          name: row.id + " boundary",
          assignments: [],
          fields: [
            { label: "Capture", value: row.at },
            { label: "Distance from boundary (hours)", value: (Number(row.distanceMs) / 3600000).toFixed(2) },
          ],
        })
    document.sections.push(section)
  }
  save("control-to-source", { controls })
  save("technical-checks", {
    limitation: "Only recorded checks are included. Policy references are tenant-specific hashes. Assignment does not establish effective coverage. Free text and unknown settings are withheld.",
    checks,
  })
  save("comparison", { boundaries: configuration.rows, comparison })
  save("coverage", {
    tenantName: storage.tenantName,
    excludedBoundaries,
    start: request.start,
    end: request.end,
    endExclusive: iso(p.requestedEnd),
    observedEndExclusive: iso(p.end),
    partial: true,
    includeActors: request.includeActors,
    sources: summary,
    audit: coverage,
    intune: windows,
    warnings: document.warnings,
  })
  return { document, files }
}

export async function packEvidence(evidence: Evidence, pdf: Buffer): Promise<{ bytes: Buffer; digest: string }> {
  const { tenantId, generatedAt } = evidence.document
  const files = Object.keys(evidence.files).sort()
  capacity(files.length <= 48 && pdf.length <= limit)
  check(files.includes("coverage.json") && files.includes("control-to-source.json") && pdf.length > 0)
  check(!files.includes("summary.pdf"))
  const zip = new JSZip()
  const date = new Date("1980-01-01T00:00:00Z")
  const inventory = []
  let size = pdf.length
  for (const path of [...files, "summary.pdf"]) {
    const bytes = path === "summary.pdf" ? pdf : evidence.files[path]!
    if (path !== "summary.pdf") {
      check(typeof bytes === "string")
      size += Buffer.byteLength(bytes)
      check(/^[a-z0-9-]+\.json$/.test(path) && path !== "manifest.json")
      capacity(size <= limit)
      const payload = JSON.parse(bytes)
      check(payload.tenantId === tenantId && payload.generatedAt === generatedAt)
    }
    inventory.push({ path, bytes: Buffer.byteLength(bytes), sha256: sha(bytes) })
    zip.file(path, bytes, { date })
  }
  const manifest = JSON.stringify({
    schemaVersion: 1,
    tenantId,
    generatedAt,
    files: inventory,
    limitation:
      "Compare the manifest SHA-256 with the independent export digest. A match cannot certify origin or completeness.",
  })
  zip.file("manifest.json", manifest, { date })
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
  capacity(bytes.length <= limit)
  return { bytes, digest: sha(manifest) }
}
