import { DocumentationError } from "./errors"
import type { DocumentItem, DocumentSection, TenantDocument } from "../../shared/documentation"

export function documentPartial(document: TenantDocument): boolean {
  return !!document.warnings.length || document.sections.some(section => section.status !== "complete" || section.warnings.length > 0)
}

function byId(section: DocumentSection) {
  const items = new Map<string, DocumentItem>()
  for (const item of section.items) {
    if (!item.id || items.has(item.id)) return null
    items.set(item.id, item)
  }
  return items
}

/** Preserve repeated fields such as nested Settings Catalog choices. No live actor lookup. */
function values(item: DocumentItem) {
  const fields = new Map<string, string[]>()
  fields.set("Display name", [item.name])
  for (const { label, value } of item.fields) {
    const key = "Setting · " + label
    const entries = fields.get(key) ?? []
    entries.push(value)
    fields.set(key, entries)
  }
  fields.set("Assignments", [...item.assignments].sort())
  return fields
}

function compareItem(before: DocumentItem, after: DocumentItem): DocumentItem | undefined {
  const old = values(before)
  const current = values(after)
  const fields = []
  for (const key of new Set([...old.keys(), ...current.keys()])) {
    const a = old.get(key), b = current.get(key)
    if (JSON.stringify(a) === JSON.stringify(b)) continue
    fields.push({ label: key + " · Before", value: a?.join("\n") ?? "Not captured" })
    fields.push({ label: key + " · After", value: b?.join("\n") ?? "Not captured" })
  }
  if (fields.length) return { id: after.id, name: "Changed · " + after.name, fields, assignments: [] }
}

function compareSection(folder: string, a?: DocumentSection, b?: DocumentSection): DocumentSection {
  const label = a?.label ?? b?.label ?? folder
  const old = a && byId(a), current = b && byId(b)
  if (!old || !current || a?.status !== "complete" || b?.status !== "complete" || a.warnings.length || b.warnings.length) {
    return { folder, label, status: "unavailable", warnings: ["Not compared. Complete, uniquely identified items are required in both backups."], items: [] }
  }
  const items: DocumentItem[] = []
  for (const [id, item] of current) {
    const prior = old.get(id)
    const change = prior ? compareItem(prior, item) : { ...item, name: "Added · " + item.name }
    if (change) items.push(change)
  }
  for (const [id, item] of old) if (!current.has(id)) items.push({ ...item, name: "Removed · " + item.name })
  return { folder, label, status: "complete", warnings: [], items }
}

export function compareDocuments(before: TenantDocument, after: TenantDocument): TenantDocument {
  if (before.tenantId !== after.tenantId || before.backupId === after.backupId || !(Date.parse(before.capturedAt) < Date.parse(after.capturedAt))) {
    throw new DocumentationError("Choose an earlier backup from this tenant for comparison.")
  }
  const a = new Map(before.sections.map(section => [section.folder, section]))
  const b = new Map(after.sections.map(section => [section.folder, section]))
  const sections = [...new Set([...a.keys(), ...b.keys()])].map(folder => compareSection(folder, a.get(folder), b.get(folder)))
  if (!sections.some(section => section.status === "complete")) throw new DocumentationError("No complete sections are shared by these backups.")
  return {
    ...after,
    sections: [{
      folder: "comparison", label: "Comparison scope", status: "complete", warnings: [],
      items: [{
        name: "Earlier backup", id: before.backupId, assignments: [],
        fields: [{ label: "Captured", value: before.capturedAt }, { label: "Scope", value: "Only differences in documented fields and assignments at the two capture times. Changes reversed in between and changes to redacted values may be invisible." }],
      }],
    }, ...sections],
    warnings: [...before.warnings.map(warning => "Earlier backup · " + warning), ...after.warnings],
  }
}
