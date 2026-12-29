import { DocumentationError } from "./errors"
import { verifySnapshot } from "../../portal/lib/policies/backup-manifest"
import type { DocumentSection, DocumentStorage, TenantDocument } from "../../shared/documentation"
import { parseBackupName } from "../../shared/intune/backup-names"
import { INTUNE_TYPES, typeForFolder, type Item } from "../../shared/intune/registry"
import { isGraphId } from "../../shared/security"
import { projectSections } from "./projection"
import { AccessError, verifiedProjection, decode, readBytes, readSources, references, SourceError, UnavailableFile, type Source } from "./reader-source"

// Bound both retained JSON and failed read attempts. Large directory sections
// must leave space for policies, including when a tenant has 500,000 groups.
const MAX_ITEMS = 3000
const MAX_LARGE_SECTION = 500
const MAX_BYTES = 64 * 1024 * 1024
const MAX_ITEM = 8 * 1024 * 1024
const sizeLimit = "The report size limit was reached. Some items were omitted."
const caSupport = ["NamedLocations", "AuthenticationStrengths", "Groups", "TermsOfUseAgreements", "AuthenticationContexts"]

class DuplicateIdentity extends SourceError {}

function usesAssignments(folder: string) {
  const type = typeForFolder(folder)
  return type?.expand?.includes("assignments") || type?.extras?.some(extra => extra.property === "assignments")
}

function groupReferences(snapshots: Map<string, Item[]>) {
  const ids = new Set<string>()
  for (const [folder, items] of snapshots) for (const item of items) {
    if (folder === "MdmEnrollmentPolicies" || folder === "MamEnrollmentPolicies") {
      if (Array.isArray(item.includedGroups)) for (const id of item.includedGroups) if (isGraphId(id)) ids.add(id.toLowerCase())
    }
    if (folder !== "ConditionalAccessPolicies") continue
    const users = (item.conditions as Item | undefined)?.users as Item | undefined
    for (const targets of [users?.includeGroups, users?.excludeGroups]) {
      if (Array.isArray(targets)) for (const id of targets) if (isGraphId(id)) ids.add(id.toLowerCase())
    }
  }
  return ids
}

function evidence(source: Source, folder: string, count: number) {
  const { data, outcomes, coverage, masked, legacy } = source
  const outcome = outcomes.get(folder)
  const recorded = data.ItemCounts?.[folder]
  const warnings: string[] = []
  const denied = ["role", "permission"].includes(outcome?.Cause) || data.AppOnlyExcludedTypes?.includes(folder)
  const skipped = outcome?.Outcome === "skipped" || data.SkippedTypes?.includes(folder)
  const failed = outcome?.Outcome === "failed" || data.FailedTypes?.includes(folder)
  if (denied) warnings.push("Access was denied during capture.")
  else if (skipped) warnings.push("This collection was skipped during capture.")
  else if (failed || coverage.legacyReadFailure) warnings.push("Some reads failed during capture.")
  else if (!coverage.readable.has(folder) && (data.Scope?.Included || data.Outcomes || data.Coverage === "Incomplete")) {
    warnings.push("The backup does not confirm a complete read.")
  }
  if (masked.has(folder)) warnings.push("Some values were masked at capture.")
  if ((recorded !== undefined && recorded !== count) || (outcome?.Saved !== undefined && outcome.Saved !== count)
    || (outcome?.Outcome === "notConfigured" && count) || source.indexes[folder]?.complete === false) {
    warnings.push("The captured inventory is incomplete.")
  }
  const empty = !count && !warnings.length && (outcome?.Saved === 0 || outcome?.Outcome === "notConfigured"
    || recorded === 0 || source.indexes[folder]?.complete === true)
  if (!count && !empty && !warnings.length) warnings.push("No confirmed capture was found.")
  if (legacy && count) warnings.push("Legacy files have no recorded fingerprints.")
  return { warnings, empty }
}

type Purpose = "document" | "evidence"

async function generate(storage: DocumentStorage, backupId: string, folders: string[] | undefined, generatedAt: string, version: string, purpose: Purpose): Promise<TenantDocument> {
  const { parts, groupNames } = await readSources(storage, backupId)
  const primary = parts[0]!.data
  const timestamp = primary.CompletedAt ?? parseBackupName(backupId)!.timestamp
  if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) throw new SourceError("The capture date is invalid.")
  const sources = new Map<string, Source>()
  const warnings = new Set<string>()
  let unverified = parts.some(part => part.legacy || part.data.Import !== undefined)
  const identity = {
    tenantId: storage.tenantId, tenantName: storage.tenantName, backupId,
    capturedAt: new Date(timestamp).toISOString(), generatedAt, version,
  }
  // Return only provenance for exclusions. Ownership and the structural
  // inventory have already been checked by readSources.
  if (purpose === "evidence" && unverified) return { ...identity, unverified, warnings: [], sections: [] }
  for (const part of parts) {
    if (part.legacy) warnings.add("Legacy backup without an inventory. Item fingerprints cannot be verified.")
    if (part.data.Import !== undefined) warnings.add("Imported backup. The original source identity is unverified.")
    if (part.data.Failures > 0 || part.data.Coverage === "Incomplete" || [part.data.Status, part.data.RunStatus].some(value => value?.toLowerCase() === "completedwithwarnings")) {
      warnings.add("The backup recorded incomplete coverage or warnings.")
    }
    for (const folder of part.captured) {
      if (!typeForFolder(folder)) {
        if (!folders) warnings.add("Unsupported collections were omitted.")
        continue
      }
      if (sources.has(folder)) throw new SourceError("The backup contains overlapping inventories.")
      sources.set(folder, part)
    }
  }
  const selected = new Set(folders ?? INTUNE_TYPES.map(type => type.folder).filter(folder => sources.has(folder)))
  if (!selected.size || selected.size !== (folders?.length ?? selected.size) || [...selected].some(folder => typeForFolder(folder)?.folder !== folder)) {
    throw new SourceError("Choose supported backup collections.")
  }
  const snapshots = new Map<string, Item[]>()
  const sections = new Map<string, DocumentSection>()
  const empty = new Set<string>()
  const incompleteSupport = new Map<string, string>()
  const needed = new Set(selected)
  if ([...selected].some(usesAssignments)) needed.add("AssignmentFilters")
  if (selected.has("ConditionalAccessPolicies")) for (const folder of caSupport) needed.add(folder)
  if (selected.has("MdmEnrollmentPolicies") || selected.has("MamEnrollmentPolicies")) needed.add("Groups")
  let remaining = MAX_BYTES, attempts = 0
  // Read policies before directory indexes so a narrow report can fetch only
  // referenced groups, even if they occur at the end of a sorted inventory.
  const order = (folder: string) => folder === "Groups" ? 2 : typeForFolder(folder)?.volume === "large" ? 1 : 0
  for (const folder of [...needed].sort((a, b) => order(a) - order(b))) {
    storage.signal.throwIfAborted()
    const source = sources.get(folder)
    const excluded = parts.some(part => part.data.Scope?.Excluded?.includes(folder))
    const section: DocumentSection = { folder, label: typeForFolder(folder)!.label, status: "complete", warnings: [], items: [] }
    if (selected.has(folder)) sections.set(folder, section)
    if (excluded || !source) {
      section.status = excluded ? "excluded" : "unavailable"
      section.warnings.push(excluded ? "Outside the backup scope." : "This collection was not captured.")
      continue
    }
    const index = source.indexes[folder]
    const count = index?.count ?? source.files.get(folder)?.length ?? 0
    const facts = evidence(source, folder, count)
    if (facts.empty) empty.add(folder)
    section.warnings.push(...facts.warnings)
    const items: Item[] = []
    const ids = new Set<string>()
    const targets = folder === "Groups" && index && !selected.has(folder) ? groupReferences(snapshots) : undefined
    let omitted = 0, tried = 0
    const exhausted = attempts >= MAX_ITEMS || remaining <= 0
    if (exhausted && count && targets?.size !== 0) section.warnings.push(sizeLimit)
    const refs = exhausted || targets?.size === 0 ? [] : references(storage, source, folder)
    for await (const ref of refs) {
      if (attempts >= MAX_ITEMS || remaining <= 0 || (index && tried >= MAX_LARGE_SECTION)) {
        section.warnings.push(sizeLimit)
        break
      }
      if (targets && !targets.delete(ref.expected!.id.toLowerCase())) continue
      tried++
      attempts++
      try {
        const bytes = await readBytes(storage, ref.path, Math.min(remaining, MAX_ITEM))
        remaining -= bytes.byteLength
        const item = decode(bytes, ref.sha256)
        if (!isGraphId(item?.id)) throw new Error()
        if (verifiedProjection(bytes)) {
          section.projected = true
          if (ref.expected && item.id !== ref.expected.id) throw new Error()
        } else verifySnapshot(item, ref.expected)
        const id = item.id.toLowerCase()
        if (ids.has(id)) throw new DuplicateIdentity("Duplicate item identity in the backup.")
        ids.add(id)
        items.push(item)
      } catch (error) {
        storage.signal.throwIfAborted()
        if (error instanceof AccessError || error instanceof DuplicateIdentity) throw error
        // A missing file excludes this boundary. A failed integrity check
        // still blocks the entire evidence export, even after a missing file.
        if (purpose === "evidence" && !(error instanceof UnavailableFile)) {
          throw new SourceError("The selected backup could not be read or verified.")
        }
        unverified = true
        omitted++
      }
      if (targets && !targets.size) break
    }
    if (omitted) section.warnings.push(`${omitted} item(s) omitted because the file was unreadable or failed verification.`)
    if (items.length || facts.empty) snapshots.set(folder, items)
    if (section.warnings.length) {
      section.status = items.length ? "partial" : "unavailable"
      if (caSupport.includes(folder) || folder === "AssignmentFilters") {
        incompleteSupport.set(folder, `${section.label} references may be incomplete.`)
      }
    }
  }

  storage.signal.throwIfAborted()
  if (purpose === "evidence" && unverified) return { ...identity, unverified, warnings: [], sections: [] }
  const projected = await projectSections({ snapshots, groupNames, signal: storage.signal })
  storage.signal.throwIfAborted()
  const byFolder = new Map(projected.sections.map(section => [section.folder, section]))
  for (const section of sections.values()) {
    const safe = byFolder.get(section.folder)
    const count = snapshots.get(section.folder)?.length ?? 0
    if (safe && snapshots.has(section.folder)) {
      section.items = safe.items
      section.label = safe.label
      section.warnings.push(...safe.warnings)
      if (safe.status !== "complete") section.status = safe.status
    }
    if (section.items.length < count) {
      section.status = section.items.length ? "partial" : "unavailable"
      section.warnings.push("Some captured items could not be documented.")
    }
    for (const [folder, warning] of incompleteSupport) {
      if (!count || section.folder === folder) continue
      const affected = folder === "AssignmentFilters"
        ? usesAssignments(section.folder)
        : section.folder === "ConditionalAccessPolicies" || (folder === "Groups" && ["MdmEnrollmentPolicies", "MamEnrollmentPolicies"].includes(section.folder))
      if (affected) {
        section.warnings.push(warning)
        if (section.status === "complete") section.status = "partial"
      }
    }
    for (const warning of section.warnings) warnings.add(`${section.label} — ${warning}`)
  }
  if (![...sections.values()].some(section => section.items.length || (empty.has(section.folder) && section.status === "complete"))) {
    throw new SourceError("No usable items or confirmed empty collections remain in this selection.")
  }
  return {
    ...identity,
    catalogHash: projected.catalogHash, ...(unverified && { unverified }), warnings: [...warnings], sections: [...selected].map(folder => sections.get(folder)!),
  }
}

export async function readDocument(storage: DocumentStorage, backupId: string, folders: string[] | undefined, generatedAt: string, version: string, purpose: Purpose = "document"): Promise<TenantDocument> {
  try {
    return await generate(storage, backupId, folders, generatedAt, version, purpose)
  } catch (error) {
    if (storage.signal.aborted) throw new DOMException("Documentation cancelled.", "AbortError")
    if (error instanceof SourceError) throw error
    throw new DocumentationError("The selected backup could not be read or verified.")
  }
}
