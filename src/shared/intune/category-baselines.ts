import { backupReadCoverage, type BackupReadMetadata } from "./backup-read-coverage"

/** Additional manifests after the first baseline candidate. */
export const MAX_CATEGORY_BASELINE_MANIFESTS = 30

export interface CategoryBaselineCandidate {
  id: string
  metadata: BackupReadMetadata
}

/** Feed owned, comparable backups newest first. Empty but readable folders are valid baselines. */
export function categoryBaselineSearch(current: BackupReadMetadata) {
  const coverage = backupReadCoverage(current)
  const remaining = new Set(coverage.readable)
  const baselines = new Map<string, string>()
  let examined = 0
  let legacyReadFailure = coverage.legacyReadFailure

  return {
    baselines,
    get complete() { return remaining.size === 0 },
    get exhausted() { return examined >= 1 + MAX_CATEGORY_BASELINE_MANIFESTS },
    get unknownTypes() { return coverage.selected.filter(folder => !baselines.has(folder)) },
    get legacyReadFailure() { return legacyReadFailure },
    add({ id, metadata }: CategoryBaselineCandidate): string[] {
      if (this.exhausted) return []
      examined++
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
    if (search.complete || search.exhausted) break
  }
  return search.baselines
}
