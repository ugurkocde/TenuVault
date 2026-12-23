import { expectedOptionalSkip, recordedCoverage } from "./backup-outcomes"
import { isLargeBackup } from "./backup-storage"
import { isBackupName, isFailedItemBackup } from "./intune/backup-names"

export type RunManifest = Record<string, any>

/**
 * The ordinary manifest of a split run as its final version would read. When storage refused replacing
 * the early manifest, the run's own record beside it supplies the run status, totals and large outcomes,
 * but only when it names the same folder, run, tenant and sign-in mode. Anything else returns the
 * manifest unchanged.
 */
export function withRunRecord(id: string, metadata: RunManifest | null | undefined, record: RunManifest | null | undefined): RunManifest | null | undefined {
  if (!metadata || metadata.CompanionBackup === undefined || typeof metadata.RunStatus === "string" || !record || typeof record !== "object") return metadata
  if (record.BackupFolder !== id || metadata.BackupFolder !== id || typeof record.RunStatus !== "string" || typeof metadata.RunId !== "string" || record.RunId !== metadata.RunId
    || typeof record.TenantId !== "string" || record.TenantId.toLowerCase() !== String(metadata.TenantId).toLowerCase() || record.AuthMode !== metadata.AuthMode) return metadata
  // The run ended when its record was written, so its timing replaces the early manifest's.
  const valid = (key: string) => key === "DurationSeconds" ? Number.isFinite(record[key]) && record[key] >= 0 : typeof record[key] === "string"
  const timing = Object.fromEntries(["CompletedAt", "EndTime", "Duration", "DurationSeconds"].filter(valid).map(key => [key, record[key]]))
  return { ...metadata, ...timing, RunStatus: record.RunStatus, RunCounts: record.RunCounts, ...(Array.isArray(record.LargeBackupOutcomes) ? { LargeBackupOutcomes: record.LargeBackupOutcomes } : {}) }
}

/** Links are evidence only when both manifests identify the same run and tenant. */
export function matchingCompanions(id: string, metadata: RunManifest, otherId: unknown, other: RunManifest | null | undefined): boolean {
  return typeof otherId === "string" && isBackupName(id) && isBackupName(otherId) && isLargeBackup(id) !== isLargeBackup(otherId)
    && metadata.BackupFolder === id && other?.BackupFolder === otherId
    && metadata.CompanionBackup === otherId && other.CompanionBackup === id
    && typeof metadata.RunId === "string" && metadata.RunId.trim().length > 0 && metadata.RunId === other.RunId
    && typeof metadata.TenantId === "string" && metadata.TenantId.length > 0 && typeof other.TenantId === "string" && metadata.TenantId.toLowerCase() === other.TenantId.toLowerCase()
}

function successfulHalf(metadata: RunManifest | null | undefined): metadata is RunManifest {
  return !!metadata && !isFailedItemBackup(metadata.BackupFolder, metadata) && ["success", "succeeded"].includes(String(metadata.Status).toLowerCase()) && metadata.Failures === 0
    && Object.values(metadata.LargeItems ?? {}).every((index: any) => index.complete === true)
}

export function completeHalf(metadata: RunManifest | null | undefined): boolean {
  return successfulHalf(metadata) && recordedCoverage(metadata) === "Complete"
}

// A secondary copy preserves the original coverage. Only permission exclusions declared before
// the Reader made any requests are expected. A refusal during a read is still a gap.
export function copyableHalf(metadata: RunManifest | null | undefined): boolean {
  if (!successfulHalf(metadata)) return false
  if (recordedCoverage(metadata) === "Complete") return true
  if (metadata.Coverage !== "Incomplete" || metadata.AuthMode !== "app-only" ||
      !Array.isArray(metadata.AppOnlyExcludedTypes) || !Array.isArray(metadata.Outcomes) ||
      metadata.FailedTypes?.length) return false
  // Windows 365 without a license or its permission is as expected as a permission the Reader never had.
  const optional = new Set(metadata.Outcomes.filter(expectedOptionalSkip).map(entry => entry.Folder))
  if (metadata.SkippedTypes?.some((folder: unknown) => !optional.has(folder))) return false
  const masks = metadata.MaskedSecretItems ?? []
  if (!Array.isArray(masks) || masks.some(item => item?.NeedsRestoreAccess)) return false

  const excluded = new Set(metadata.AppOnlyExcludedTypes)
  let skipped = false, read = false
  for (const entry of metadata.Outcomes) {
    if (entry?.Outcome === "saved" || entry?.Outcome === "notConfigured") read = true
    else if (optional.has(entry?.Folder)) skipped = true
    else if (entry?.Outcome === "skipped" && entry.Cause === "permission" && entry.Reader === true &&
        typeof entry.Folder === "string" && excluded.has(entry.Folder) && entry.Saved === undefined && entry.Status === undefined) skipped = true
    else return false
  }
  return read && skipped
}

/** Outcomes recorded before a companion exists still explain each selected large type. */
export function largeRunProblems(metadata: RunManifest, cause?: string, companion?: RunManifest | null): Array<{ folder: string; reason: string }> {
  const recorded: any[] = Array.isArray(metadata.LargeBackupOutcomes) ? metadata.LargeBackupOutcomes : []
  const other: any[] = Array.isArray(companion?.Outcomes) ? companion.Outcomes : []
  const folders = new Set<string>([...recorded, ...other].flatMap(entry => typeof entry?.Folder === "string" ? [entry.Folder] : []))
  for (const folder of Object.keys(companion?.LargeItems ?? {})) folders.add(folder)
  if (!folders.size && cause) folders.add("Large types")
  return [...folders].flatMap(folder => {
    const entries = [...recorded, ...other].filter(entry => entry?.Folder === folder && ["failed", "skipped"].includes(entry.Outcome))
    const reasons = entries.map(entry => entry.Reason || entry.Error || "This type was not read in full.")
    if (cause) reasons.unshift(cause)
    return reasons.length ? [{ folder, reason: [...new Set(reasons)].join(" ") }] : []
  })
}

/** A portable ordinary subset must not retain a link that can no longer be verified. */
export function ordinaryOnlyManifest(metadata: RunManifest, reason: string): RunManifest {
  const { CompanionBackup: _companion, LargeBackupOutcomes: _outcomes, ...ordinary } = metadata
  return { ...ordinary, Export: { kind: "ordinary-only", reason, omittedLargeTypes: largeRunProblems(metadata, reason) } }
}

export const REMNANT_RECOVERY_DAYS = 7

/** A tenant label alone is not an app ownership claim. Conflicting records stay for manual review. */
export function ownedRemnant(id: string, tenantId: string, claim: RunManifest | null | undefined, metadata?: RunManifest | null): boolean {
  if (!claim || claim.Source !== "TenuVault Desktop" || typeof claim.TenantId !== "string" || claim.TenantId.toLowerCase() !== tenantId.toLowerCase()
    || typeof claim.RunId !== "string" || !claim.RunId.trim() || (claim.BackupFolder !== undefined && claim.BackupFolder !== id)) return false
  if (isLargeBackup(id) && claim.LargeInventory?.version !== 1) return false
  return !metadata || (metadata.BackupFolder === id && metadata.RunId === claim.RunId && typeof metadata.TenantId === "string" && metadata.TenantId.toLowerCase() === tenantId.toLowerCase()
    && (claim.CompanionBackup === undefined || claim.CompanionBackup === metadata.CompanionBackup))
}
