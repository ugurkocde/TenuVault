import { GuardedRunJournal } from '../restore/guarded-run'
import { createHash } from 'node:crypto'
import { isGuid, normalizeGuid } from '../../shared/security'
import type { KeyValueStore } from './secure-store'
export interface WriteRecord { key: string; tenant: string; method: string; path: string; at: string; state: 'uncertain' | 'complete' | 'reconciled'; objectId?: string; label?: string; /** Snapshot object ID this creation restores, when known. Binds a recreation to its source. */ sourceId?: string; copy?: boolean }
const memory = new Map<string, string>()
let store: KeyValueStore = { get: key => memory.get(key) ?? null, set: (key, value) => { memory.set(key, value) }, delete: key => { memory.delete(key) } }
let guardedJournal: GuardedRunJournal | undefined
export function setRestoreJournalStore(value: KeyValueStore): void { store = value; guardedJournal = new GuardedRunJournal(value) }
/** New-service restores never fall back to process memory if encrypted app state is unavailable. */
export function guardedRestoreJournal(): GuardedRunJournal {
  if (!guardedJournal) throw new Error('Encrypted restore history is unavailable. Nothing was written.')
  return guardedJournal
}
export function writeKey(tenant: string, method: string, path: string, body: unknown): string {
  return createHash('sha256').update(JSON.stringify([tenant.toLowerCase(), method, path, body])).digest('hex')
}
const JOURNAL_KEY = 'restore.write-journal'
export function writeRecords(): WriteRecord[] {
  const raw = store.get(JOURNAL_KEY)
  if (!raw) return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { parsed = null }
  if (Array.isArray(parsed)) return parsed as WriteRecord[]
  // An unreadable journal must not throw a raw parse error into every restore, and must not
  // be silently overwritten either: the raw value is set aside so it can still be recovered.
  store.set(`${JOURNAL_KEY}.unreadable.${Date.now()}`, raw)
  store.delete(JOURNAL_KEY)
  console.warn('[restore-journal] Set aside an unreadable write journal.')
  return []
}
// Group identity must outlive the rolling write history. Keep one destination per
// tenant and source after eviction, including creations made by older versions.
function groupKey(tenant: string, sourceId: string): string {
  return `restore.created-group.${tenant.toLowerCase()}.${normalizeGuid(sourceId)}`
}

function isGroupCreation(record: WriteRecord): record is WriteRecord & { sourceId: string; objectId: string } {
  return record.method === 'POST' && record.path === 'groups' &&
    (record.state === 'complete' || record.state === 'reconciled') && isGuid(record.sourceId) && isGuid(record.objectId)
}

/** Newest first. Callers must still prove that a recorded destination is live. */
export function recordedGroupIds(tenant?: string): (sourceId: string) => string[] {
  if (!tenant) return () => []
  const recent = new Map<string, string[]>()
  for (const record of writeRecords()) {
    if (!isGroupCreation(record) || record.tenant.toLowerCase() !== tenant.toLowerCase()) continue
    const id = normalizeGuid(record.sourceId)
    const targets = recent.get(id) ?? []
    targets.unshift(normalizeGuid(record.objectId))
    recent.set(id, targets)
  }
  return sourceId => {
    const targets = recent.get(normalizeGuid(sourceId)) ?? []
    const saved = store.get(groupKey(tenant, sourceId))
    if (saved === null) return targets
    if (!isGuid(saved)) throw new Error('The saved group ID could not be verified.')
    return [...new Set([...targets, normalizeGuid(saved)])]
  }
}

// Like group bindings, a replacement must survive the rolling history. Store only
// the destination ID under a tenant, collection and source-specific key.
function policyKey(tenant: string, path: string, sourceId: string, legacyLabel?: string): string {
  const id = isGuid(sourceId) ? normalizeGuid(sourceId) : sourceId
  return 'restore.recreated-policy.' + writeKey(tenant, 'POST', path, legacyLabel ? [id, legacyLabel] : id)
}

export function savedPolicyId(tenant: string, path: string, sourceId: string, legacyLabel?: string): string | null {
  const result = store.get(policyKey(tenant, path, sourceId, legacyLabel))
  if (result !== null && !result.trim()) throw new Error('The saved policy replacement could not be verified.')
  return result
}

export function saveWrite(record: WriteRecord): void {
  const entries = writeRecords().filter(entry => entry.key !== record.key)
  let evicted: WriteRecord | undefined
  if (entries.length >= 1000) {
    const index = entries.findIndex(entry => entry.state === 'complete' || (entry.state === 'reconciled' && Date.parse(entry.at) < Date.now() - 60 * 60 * 1000))
    if (index < 0) throw new Error('Restore journal is full. Review write history in Settings before continuing; recent reconciliations stay protected for one hour.')
    evicted = entries.splice(index, 1)[0]
  }
  entries.push(record)
  const journal = JSON.stringify(entries)
  // A legacy policy write without a creation label cannot distinguish a
  // replacement from a copy. Never promote it to a confirmed replacement.
  if (evicted && evicted.sourceId && evicted.objectId && evicted.method === 'POST' && !evicted.copy &&
      (isGroupCreation(evicted) || evicted.copy === false || evicted.label?.trim())) {
    const key = isGroupCreation(evicted) ? groupKey(evicted.tenant, evicted.sourceId)
      : policyKey(evicted.tenant, evicted.path, evicted.sourceId, evicted.copy === undefined ? evicted.label : undefined)
    if (store.setMany) return store.setMany({ [key]: evicted.objectId, [JOURNAL_KEY]: journal })
    // With no atomic batch, save the binding first so a failure cannot lose it.
    store.set(key, evicted.objectId)
  }
  store.set(JOURNAL_KEY, journal)
}
export function removeWrite(key: string): void { store.set(JOURNAL_KEY, JSON.stringify(writeRecords().filter(entry => entry.key !== key))) }

let authorize: ((tenantId: string) => Promise<void>) | undefined
export function setRestoreJournalAuthorization(value: (tenantId: string) => Promise<void>): void { authorize = value }
export async function authorizeRestoreJournal(tenantId: string): Promise<void> {
  if (!authorize) throw new Error('Sign in to this tenant before opening restore history.')
  await authorize(tenantId)
}
