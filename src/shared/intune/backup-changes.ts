import { categoryBaselineSearch } from "./category-baselines"
import { comparisonCoverage, type BackupReadMetadata } from "./backup-read-coverage"
import { stoppedEarly } from "./backup-status"
import { isFailedItemBackup } from "./backup-names"

/** Per item fingerprints a backup's metadata.json holds, keyed by "<type folder>/<Intune ID>". */
export type BackupItems = Record<string, {
  file: string
  displayName?: string
  hash: string
  sha256?: string
  /**
   * For types whose assignments earlier versions could not read (assignmentsFormerlyExpanded): the hash
   * with `assignments: []`, as those versions recorded it.
   */
  hashWithEmptyAssignments?: string
  hashWithoutTokenSync?: string
  /** The hash of an Intune role with assignment arrays written as in the 0.5 cloud runbook. */
  hashWithLegacyRoleAssignments?: string
  /** For objects with encrypted values: the hash with every encrypted value masked (****). */
  hashWithMaskedSecrets?: string
  /** The encrypted values could not be read in plain text, so the file holds ****. */
  secretsMasked?: true
}>

export interface BackupFingerprint extends BackupReadMetadata {
  RedactedFolders?: string[]
  Items?: unknown
  Profile?: unknown
}

export interface ItemChange {
  /** Registry folder of the item's type. */
  folder: string
  id: string
  change: "added" | "modified" | "removed"
  /** File name in the newer backup, or in the older one for removed items. */
  file: string
  /** File name in the older backup, for modified items. */
  previousFile?: string
}

export interface ChangeSummary {
  added: number
  modified: number
  removed: number
}

export function itemsOf(metadata: BackupFingerprint | null | undefined): BackupItems | null {
  const items = metadata?.Items
  return items && typeof items === "object" && !Array.isArray(items) ? (items as BackupItems) : null
}

/** Whether a backup can be compared: it finished (it did not fail and was not cancelled), and it was made by a version that records fingerprints. */
export function comparable(metadata: BackupFingerprint | null | undefined): boolean {
  return itemsOf(metadata) !== null && !stoppedEarly(metadata?.Status) && !isFailedItemBackup(metadata?.BackupFolder, metadata)
}

/**
 * Items added, changed and removed between an older and a newer backup. Only types both backups hold a
 * complete copy of are compared, so a backup that left apps out does not report every app as removed.
 */
export function compareBackups(older: BackupFingerprint, newer: BackupFingerprint, folders?: ReadonlySet<string>): ItemChange[] {
  const before = itemsOf(older)
  const after = itemsOf(newer)
  if (!before || !after) return []
  const shared = folders ?? comparisonCoverage(older, newer).shared
  const inScope = (key: string) => shared.has(key.slice(0, key.indexOf("/")))
  const split = (key: string) => ({ folder: key.slice(0, key.indexOf("/")), id: key.slice(key.indexOf("/") + 1) })

  const changes: ItemChange[] = []
  for (const [key, item] of Object.entries(after)) {
    if (!inScope(key)) continue
    const previous = before[key]
    if (!previous) changes.push({ ...split(key), change: "added", file: item.file })
    else if (!sameItem(previous, item)) changes.push({ ...split(key), change: "modified", file: item.file, previousFile: previous.file })
  }
  for (const [key, item] of Object.entries(before)) {
    if (inScope(key) && !after[key]) changes.push({ ...split(key), change: "removed", file: item.file })
  }
  return changes
}

export function backupChangeSearch(current: BackupFingerprint) {
  const search = categoryBaselineSearch(current)
  const redacted = new Set(Array.isArray(current.RedactedFolders) ? current.RedactedFolders : [])
  const changes: ItemChange[] = []
  let first: { id: string; metadata: BackupFingerprint } | undefined
  let previous: string | undefined
  return {
    add(candidate: { id: string; metadata: BackupFingerprint }): boolean {
      first ??= candidate
      const assigned = search.add(candidate)
      for (const folder of assigned) if (Array.isArray(candidate.metadata.RedactedFolders) && candidate.metadata.RedactedFolders.includes(folder)) redacted.add(folder)
      if (assigned.length) {
        previous ??= candidate.id
        changes.push(...compareBackups(candidate.metadata, current, new Set(assigned)))
      }
      return search.complete || search.exhausted
    },
    result() {
      const legacy = first && !first.metadata.Profile && !current.Profile ? comparisonCoverage(first.metadata, current) : undefined
      return {
        changes, redacted,
        comparedWith: previous ?? first?.id ?? null,
        baselineByFolder: Object.fromEntries(search.baselines),
        unknownTypes: [...new Set([...search.unknownTypes, ...(legacy?.unknown.filter(folder => !search.baselines.has(folder)) ?? [])])],
        legacyReadFailure: search.legacyReadFailure || legacy?.legacyReadFailure === true,
      }
    },
  }
}

/**
 * A backup with masked values counts as the same object when only the values it could not read differ.
 * An older backup without hashWithEmptyAssignments was made by a version that could not read the item's
 * assignments, so the newer item is compared as that version would have recorded it: reading the
 * assignments now is not a change.
 */
export function sameItem(previous: BackupItems[string], item: BackupItems[string]): boolean {
  if (previous.hash === item.hash) return true
  if (previous.hashWithoutTokenSync && previous.hashWithoutTokenSync === item.hashWithoutTokenSync) return true
  const previousLegacyRole = previous.hashWithLegacyRoleAssignments
  const legacyRole = item.hashWithLegacyRoleAssignments
  if (previousLegacyRole === undefined && legacyRole !== undefined && legacyRole === previous.hash) return true
  if (legacyRole === undefined && previousLegacyRole !== undefined && previousLegacyRole === item.hash) return true
  // A backup that could not decrypt a value is compared with the value masked on both sides.
  if ((previous.secretsMasked || item.secretsMasked) && previous.hashWithMaskedSecrets !== undefined) return previous.hashWithMaskedSecrets === item.hashWithMaskedSecrets
  return previous.hashWithEmptyAssignments === undefined && item.hashWithEmptyAssignments !== undefined && previous.hash === item.hashWithEmptyAssignments
}

export function summarize(changes: ItemChange[]): ChangeSummary {
  return {
    added: changes.filter((change) => change.change === "added").length,
    modified: changes.filter((change) => change.change === "modified").length,
    removed: changes.filter((change) => change.change === "removed").length,
  }
}
