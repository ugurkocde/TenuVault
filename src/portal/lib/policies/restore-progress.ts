import { executionMetadata, type ExecutionMetadata } from "../../../main/api/execution-metadata"
import type { RestoreOutcome } from "./graph-restore"

/**
 * Progress of restores that are still running, so the page can show each item as it is restored while
 * POST /api/restore-backup is in flight. The request itself still returns the full result.
 */
export interface RestoreProgress {
  total: number
  done: number
  current: string | null
  results: Array<RestoreOutcome & { targetTenantId?: string }>
  /**
   * Objects created as soon as Graph returns their ID, before the item's later steps finish.
   * A recovery drill stores them at once, so a copy is never lost when the app closes mid-item.
   */
  created: Array<{ path: string; policyId: string; policyName?: string; targetTenantId?: string }>
  finished: boolean
  updatedAt: number
}

const KEEP_MS = 10 * 60 * 1000
const progress = new Map<string, { value: RestoreProgress; scope: ExecutionMetadata["progressScope"] }>()

export const PROGRESS_ID = /^[a-zA-Z0-9-]{8,64}$/

export function startProgress(id: string, total: number): RestoreProgress {
  for (const [key, entry] of progress) if (Date.now() - entry.value.updatedAt > KEEP_MS) progress.delete(key)
  const entry: RestoreProgress = { total, done: 0, current: null, results: [], created: [], finished: false, updatedAt: Date.now() }
  progress.set(id, { value: entry, scope: executionMetadata.getStore()?.progressScope })
  return entry
}

export function progressScope(id: string) {
  return progress.get(id)?.scope
}

export function readProgress(id: string): RestoreProgress | undefined {
  const entry = progress.get(id)
  const scope = executionMetadata.getStore()?.progressScope
  // The ID comes from the caller and can be reused between admission and read, or during a drill.
  if (!entry || scope === null || JSON.stringify(scope) !== JSON.stringify(entry.scope)) return
  return entry.value
}
