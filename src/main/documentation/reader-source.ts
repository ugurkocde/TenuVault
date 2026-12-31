import { projectedRead } from "../managed-backup/history"
import { DocumentationError } from "./errors"
import { createHash } from "node:crypto"
import { backupManifest, type ManifestEntry } from "../../portal/lib/policies/backup-manifest"
import { readOwnedBackup } from "../../portal/lib/policies/backup-owner"
import { matchingCompanions, withRunRecord, type RunManifest } from "../../shared/backup-companion"
import { isLargeBackup } from "../../shared/backup-storage"
import { readBytesCapped } from "../../shared/capped-body"
import { BACKUP_ASSIGNED_GROUPS_FILE, BACKUP_RUN_RECORD_FILE, MAX_BACKUP_ARCHIVE_BYTES, MAX_BACKUP_ARCHIVE_FILES } from "../../shared/constants"
import type { DocumentStorage } from "../../shared/documentation"
import { parseAssignedGroupsFile } from "../../shared/intune/assigned-groups"
import { isBackupName, isFailedItemBackup } from "../../shared/intune/backup-names"
import { backupReadCoverage, recordedBackupTypes } from "../../shared/intune/backup-read-coverage"
import { manifestStatus } from "../../shared/intune/backup-status"
import { typeForFolder } from "../../shared/intune/registry"
import { maskedFolders } from "../../shared/intune/scope"
import { indexPath, largeIndexes, LARGE_SHARD_ITEMS, readIndexShard } from "../../shared/large-backup"
import { isGraphId } from "../../shared/security"

export class SourceError extends DocumentationError {}
export class AccessError extends SourceError {}
export class UnavailableFile extends SourceError {}
export interface Reference { path: string; expected?: ManifestEntry; sha256?: string }

function check(valid: unknown): asserts valid {
  if (!valid) throw new SourceError("The backup inventory is invalid or incomplete.")
}

const projections = new WeakSet<Uint8Array>()
export const verifiedProjection = (bytes: Uint8Array) => projections.has(bytes)

export async function readBytes(storage: DocumentStorage, path: string, limit = MAX_BACKUP_ARCHIVE_BYTES) {
  storage.signal.throwIfAborted()
  const response = await storage.read(path)
  if (response.status === 401 || response.status === 403) throw new AccessError("Access to backup storage was denied.")
  if (response.status === 404 || response.status >= 500) throw new UnavailableFile("The backup inventory is invalid or incomplete.")
  check(response.ok)
  const bytes = await readBytesCapped(response, limit)
  storage.signal.throwIfAborted()
  check(bytes)
  if (projectedRead(response)) projections.add(bytes)
  return bytes
}

export function decode(bytes: Uint8Array, sha256?: string) {
  if (sha256 !== undefined && !verifiedProjection(bytes)) check(createHash("sha256").update(bytes).digest("hex") === sha256)
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
}

const finished = (value: unknown) => typeof value === "string" && /^(success|succeeded|completed|completedwithwarnings)$/i.test(value)
async function metadata(storage: DocumentStorage, id: string) {
  check(isBackupName(id))
  storage.signal.throwIfAborted()
  const result = await readOwnedBackup(path => storage.read(path), id, storage.tenantId, storage.storageAccountName)
  storage.signal.throwIfAborted()
  if (!result.ok || !result.owned || !result.metadata) throw new SourceError("Backup ownership and metadata could not be verified for this tenant.")
  let data = result.metadata
  check(data.BackupFolder === undefined || data.BackupFolder === id)
  check(data.SourceTenantId === undefined || data.SourceTenantId.toLowerCase() === storage.tenantId.toLowerCase())
  check(data.FormatVersion === undefined || [1, 2].includes(data.FormatVersion))
  check(data.CompletedAt === undefined || (typeof data.CompletedAt === "string" && Number.isFinite(Date.parse(data.CompletedAt))))
  check(data.Failures === undefined || (Number.isSafeInteger(data.Failures) && data.Failures >= 0))
  check(data.RunId === undefined || (typeof data.RunId === "string" && data.RunId.trim()))
  if (data.CompanionBackup !== undefined && !isLargeBackup(id) && data.RunStatus === undefined) {
    const record = decode(await readBytes(storage, `${id}/${BACKUP_RUN_RECORD_FILE}`, 1024 * 1024))
    data = withRunRecord(id, data, record)!
    check(data.RunStatus !== undefined)
  }
  if (!finished(manifestStatus(data)) || (data.RunStatus !== undefined && !finished(data.RunStatus)) || isFailedItemBackup(id, data)) {
    throw new SourceError("Choose a completed backup of the selected collections.")
  }
  return data
}

export async function readSources(storage: DocumentStorage, backupId: string) {
  const first = await metadata(storage, backupId)
  const sources = [{ id: backupId, data: first }]
  const id = first.CompanionBackup
  if (id !== undefined) {
    check(isBackupName(id) && isLargeBackup(id) !== isLargeBackup(backupId))
    const other = await metadata(storage, id)
    if (!matchingCompanions(backupId, first, id, other) || other.AuthMode !== first.AuthMode) {
      throw new SourceError("The companion backup does not match this run.")
    }
    sources.push({ id, data: other })
    if (isLargeBackup(backupId)) sources.reverse()
  }
  const groupNames = new Map<string, string>()
  const parts = []
  for (const { id, data } of sources) {
    if (data.AssignedGroups !== undefined) {
      const entry = data.AssignedGroups
      check(entry?.file === BACKUP_ASSIGNED_GROUPS_FILE && typeof entry.sha256 === "string" && !isLargeBackup(id))
      const parsed = parseAssignedGroupsFile(decode(await readBytes(storage, `${id}/${BACKUP_ASSIGNED_GROUPS_FILE}`), entry.sha256))
      if (!parsed || Object.keys(parsed.groups).length !== entry.count) throw new SourceError("The assigned group file is damaged.")
      for (const group of Object.values(parsed.groups)) groupNames.set(group.id, group.displayName)
    }
    parts.push(await inventory(storage, id, data))
  }
  return { parts, groupNames }
}

const canonical = (name: string) => name === "DeviceCompliancePolicies" ? "CompliancePolicies" : typeForFolder(name)?.folder ?? name
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)

async function inventory(storage: DocumentStorage, id: string, data: RunManifest) {
  for (const field of [data.Scope, data.ItemCounts, data.LargeIndexHashes]) check(field === undefined || object(field))
  for (const field of [data.Scope?.Included, data.Scope?.Excluded, data.FailedTypes, data.SkippedTypes, data.AppOnlyExcludedTypes]) {
    check(field === undefined || (Array.isArray(field) && field.every(name => typeof name === "string")))
  }
  check(data.MaskedSecretItems === undefined || Array.isArray(data.MaskedSecretItems))
  for (const count of Object.values(data.ItemCounts ?? {})) check(typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
  check(data.Outcomes === undefined || Array.isArray(data.Outcomes))
  const outcomes = new Map<string, RunManifest>()
  for (const outcome of data.Outcomes ?? []) {
    check(typeof outcome?.Folder === "string" && !outcomes.has(outcome.Folder))
    check(["saved", "skipped", "failed", "notConfigured"].includes(outcome.Outcome))
    check(outcome.Saved === undefined || (Number.isSafeInteger(outcome.Saved) && outcome.Saved >= 0))
    outcomes.set(outcome.Folder, outcome)
  }
  const indexes = largeIndexes(data)
  const manifest = backupManifest(data, id)
  const files = new Map<string, Reference[]>()
  const names = new Set<string>(), identities = new Set<string>()
  check(manifest || (!isLargeBackup(id) && !Object.keys(indexes).length && !data.CompanionBackup))
  const paths = manifest ? [...manifest.keys()] : await storage.list(id)
  storage.signal.throwIfAborted()
  check(paths.length <= MAX_BACKUP_ARCHIVE_FILES)
  for (const path of paths) {
    const pieces = path.split("/")
    check(pieces[0] === id && pieces.every(part => part && part !== "." && part !== ".." && !/[\\:?#]|%2[ef]|%5c|\p{Cc}/iu.test(part)))
    check(!names.has(path.toLowerCase()))
    names.add(path.toLowerCase())
    if (!manifest && pieces.length === 2) continue
    const [, raw, file] = pieces
    check(pieces.length === 3 && raw && /^[a-z0-9]+$/i.test(raw) && file && file.length <= 512 && file.length > 5 && file.endsWith(".json"))
    const folder = canonical(raw)
    check(!Object.hasOwn(indexes, folder))
    const expected = manifest?.get(path)
    let sha256: string | undefined
    if (manifest) {
      check(expected && isGraphId(expected.id))
      const key = `${folder}/${expected.id}`.toLowerCase()
      check(!identities.has(key))
      identities.add(key)
      sha256 = data.Items[`${raw}/${expected.id}`].sha256
    }
    const refs = files.get(folder) ?? []
    refs.push({ path, expected, sha256 })
    files.set(folder, refs)
  }
  const captured = new Set<string>([
    ...(recordedBackupTypes(data) ?? []), ...files.keys(), ...Object.keys(indexes),
    ...Object.keys(data.ItemCounts ?? {}), ...(data.FailedTypes ?? []), ...(data.SkippedTypes ?? []),
  ])
  captured.delete("TotalPolicies")
  for (const folder of Object.keys(indexes)) check(canonical(folder) === folder)
  if (data.CompanionBackup !== undefined) {
    check(isLargeBackup(id) ? files.size === 0 : !Object.keys(indexes).length)
  }
  return { id, data, files, captured, indexes, outcomes, legacy: !manifest, coverage: backupReadCoverage(data), masked: maskedFolders(data) }
}

export type Source = Awaited<ReturnType<typeof inventory>>

export async function* references(storage: DocumentStorage, source: Source, folder: string): AsyncGenerator<Reference> {
  const index = source.indexes[folder]
  if (!index) {
    yield* source.files.get(folder) ?? []
    return
  }
  let previous = ""
  for (let shard = 0; shard < index.shards; shard++) {
    const path = indexPath(folder, shard)
    const hash = source.data.LargeIndexHashes?.[path]
    check(source.data.LargeIndexHashes === undefined || typeof hash === "string")
    const value = decode(await readBytes(storage, `${source.id}/${path}`, 8 * 1024 * 1024), hash)
    const entries = readIndexShard(value, Math.min(LARGE_SHARD_ITEMS, index.count - shard * LARGE_SHARD_ITEMS), previous)
    for (const entry of entries) {
      previous = entry.id
      yield { path: `${source.id}/${folder}/${entry.file}`, expected: entry, sha256: entry.sha256 }
    }
  }
}
