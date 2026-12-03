import { backupReadCoverage, type BackupReadMetadata } from "./backup-read-coverage"

export interface CategoryBaselineCandidate {
  id: string
  metadata: BackupReadMetadata
}

/** Feed owned, comparable backups newest first. Empty but readable folders are valid baselines. */
export function categoryBaselineSearch(current: BackupReadMetadata) {
  const coverage = backupReadCoverage(current)
  const remaining = new Set(coverage.readable)
  const baselines = new Map<string, string>()
  let legacyReadFailure = coverage.legacyReadFailure

  return {
    baselines,
    get complete() { return remaining.size === 0 },
    get unknownTypes() { return coverage.selected.filter(folder => !baselines.has(folder)) },
    get legacyReadFailure() { return legacyReadFailure },
    add({ id, metadata }: CategoryBaselineCandidate): string[] {
      const earlier = backupReadCoverage(metadata)
      const assigned = [...remaining].filter(folder => earlier.readable.has(folder))
      for (const folder of assigned) {
        remaining.delete(folder)
        baselines.set(folder, id)
      }
      if (assigned.length) legacyReadFailure ||= earlier.legacyReadFailure
      return assigned
    },
  }
}

export function selectCategoryBaselines(current: BackupReadMetadata, older: Iterable<CategoryBaselineCandidate>): Map<string, string> {
  const search = categoryBaselineSearch(current)
  for (const candidate of older) {
    search.add(candidate)
    if (search.complete) break
  }
  return search.baselines
}
