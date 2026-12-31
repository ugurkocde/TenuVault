import { DocumentationError } from "./errors"
import type { DocumentItem, DocumentSection, TenantDocument } from "../../shared/documentation"

import { SERVICE_REDACTED } from "../../shared/redaction"
import { REDACTED } from "./credential-filter"

const hidden = (value: string) => value === REDACTED || value.includes(SERVICE_REDACTED)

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

/** Catalog settings are compared as trees below. */
function values(item: DocumentItem) {
  const fields = new Map<string, DocumentItem["fields"]>()
  fields.set("Display name", [{ label: "Display name", value: item.name }])
  for (const field of item.fields) {
    if (field.setting || field.coverage) continue
    const key = "Setting · " + (field.countOf ?? field.label)
    const entries = fields.get(key) ?? []
    entries.push(field)
    fields.set(key, entries)
  }
  // Sort comparison keys only. Keep the report in the captured order.
  return new Map([...fields].map(([label, entries]) => [label, {
    keys: entries.map(entry => entry.referenceId ?? entry.value).sort(),
    display: entries.map(entry => entry.value),
    empty: entries.every(entry => entry.empty),
    count: entries.some(entry => entry.countOf),
  }]))
}

function assignmentDelta(before: DocumentItem, after: DocumentItem, projected: boolean) {
  if (projected && [before, after].some(item => item.assignments.some(value => value.includes(SERVICE_REDACTED)) || item.assignmentKeys?.some(value => value.includes(SERVICE_REDACTED)))) return []
  const targets = new Map<string, { count: number; display: string }>()
  function count(item: DocumentItem, direction: number) {
    item.assignments.forEach((display, index) => {
      const key = item.assignmentKeys?.[index] ?? display
      const previous = targets.get(key)
      // Keep the original display for removals and the new one for additions.
      const count = (previous?.count ?? 0) + direction
      targets.set(key, { count, display: count < 0 && previous ? previous.display : display })
    })
  }
  count(before, -1)
  count(after, 1)
  const assignments = []
  for (const key of [...targets.keys()].sort()) {
    const { count, display } = targets.get(key)!
    for (let i = 0; i < Math.abs(count); i++) assignments.push((count > 0 ? "Added · " : "Removed · ") + display)
  }
  return assignments
}

interface SettingNode {
  definition: string
  label: string
  value: string
  children: SettingNode[]
  signature: number
}

function settingTree(item: DocumentItem, signatures: Map<string, number>) {
  const roots: SettingNode[] = []
  const nodes = new Map<number, SettingNode>()
  item.fields.forEach(({ setting, label, value }, index) => {
    if (!setting) return
    const node: SettingNode = { definition: setting.definitionId, label, value, children: [], signature: 0 }
    const siblings = setting.parent === undefined ? roots : nodes.get(setting.parent)!.children
    siblings.push(node)
    nodes.set(index, node)
  })
  // Intern bottom-up across both documents. Sorting retains duplicate children
  // and their group boundaries without encoding presentation order in the key.
  for (const node of [...nodes.values()].reverse()) {
    const key = JSON.stringify([node.definition, node.value, node.children.map(c => c.signature).sort()])
    node.signature = signatures.get(key) ?? signatures.size
    signatures.set(key, node.signature)
  }
  return roots
}

function overlap(a: SettingNode, b: SettingNode) {
  const remaining = b.children.map(c => c.signature)
  let score = Number(a.value === b.value)
  for (const child of a.children) {
    const index = remaining.indexOf(child.signature)
    if (index < 0) continue
    remaining.splice(index, 1)
    score++
  }
  return score
}

function compareSettings(before: SettingNode[], after: SettingNode[], fields: DocumentItem["fields"], projected: boolean) {
  const remaining = [...after]
  // Cancel equal instances before pairing edits, so inserts cannot displace a match.
  const changed = before.filter(a => {
    const index = remaining.findIndex(b => a.signature === b.signature)
    if (index < 0) return true
    remaining.splice(index, 1)
    return false
  })
  function difference(a?: SettingNode, b?: SettingNode) {
    if (projected && (a && hidden(a.value) || b && hidden(b.value))) return
    if (a?.value !== b?.value) {
      fields.push({ label: "Setting · " + (a ?? b)!.label + " · Before", value: a?.value ?? "Not present" })
      fields.push({ label: "Setting · " + (b ?? a)!.label + " · After", value: b?.value ?? "Not present" })
    }
    if (a?.children.length || b?.children.length) compareSettings(a?.children ?? [], b?.children ?? [], fields, projected)
  }
  // Repeated groups have no immutable instance ID. Pair the strongest
  // content matches first so a removed group cannot steal an edited one.
  const candidates: Array<{ a: SettingNode; b: SettingNode; score: number }> = []
  for (const a of changed) {
    if (!a.children.length) continue
    for (const b of remaining) {
      if (a.definition !== b.definition || !b.children.length) continue
      const score = overlap(a, b)
      if (score) candidates.push({ a, b, score })
    }
  }
  const pairs = new Map<SettingNode, SettingNode>()
  for (const { a, b } of candidates.sort((x, y) => y.score - x.score)) {
    if (pairs.has(a)) continue
    const index = remaining.indexOf(b)
    if (index < 0) continue
    pairs.set(a, b)
    remaining.splice(index, 1)
  }
  for (const a of changed) {
    const paired = pairs.get(a)
    if (paired) difference(a, paired)
    else {
      const index = remaining.findIndex(b => a.definition === b.definition)
      difference(a, index < 0 ? undefined : remaining.splice(index, 1)[0])
    }
  }
  for (const b of remaining) difference(undefined, b)
}

function compareItem(before: DocumentItem, after: DocumentItem, projected: boolean): DocumentItem | undefined {
  const old = values(before)
  const current = values(after)
  const fields = []
  for (const key of new Set([...old.keys(), ...current.keys()])) {
    const a = old.get(key), b = current.get(key)
    // Missing, null, blank and [] are equivalent for optional inventory properties.
    // Keep the captured representation when the other side has a real value.
    if (projected && (a?.display.some(hidden) || b?.display.some(hidden))) continue
    if ((a?.empty ?? true) && (b?.empty ?? true)) continue
    if (JSON.stringify(a?.keys) === JSON.stringify(b?.keys)) continue
    const label = a?.count || b?.count ? key + " (count)" : key
    for (const value of a?.display ?? ["Not captured"]) fields.push({ label: label + " · Before", value })
    for (const value of b?.display ?? ["Not captured"]) fields.push({ label: label + " · After", value })
  }
  const signatures = new Map<string, number>()
  compareSettings(settingTree(before, signatures), settingTree(after, signatures), fields, projected)
  const assignments = assignmentDelta(before, after, projected)
  if (fields.length || assignments.length) return { id: after.id, name: "Changed · " + after.name, fields, assignments }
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
    const change = prior ? compareItem(prior, item, !!(a.projected || b.projected)) : { ...item, name: "Added · " + item.name }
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
