const BACKUP_PREFIXES = ["intune-backups/", "intune-backups-large/"]
const ARCHIVE_TARGETS = ["baseBlob", "version", "snapshot"]

export const BACKUP_ARCHIVE_WARNING = "Archived backups cannot be read until rehydrated, which can take hours. Restore, drift and change reports that need those backups will fail. Use Hot, Cool or Cold and keep backup blobs out of Archive."

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Checks the ARM lifecycle policy. Prefixes include the container name and are case-sensitive. */
export function backupArchiveRisk(defaultTier: unknown, managementPolicy: unknown): boolean {
  if (typeof defaultTier === "string" && defaultTier.toLowerCase() === "archive") return true
  const rules = record(managementPolicy).rules
  if (!Array.isArray(rules)) return false
  return rules.some(value => {
    const rule = record(value)
    if (rule.enabled === false) return false
    const definition = record(rule.definition)
    const actions = record(definition.actions)
    if (!ARCHIVE_TARGETS.some(target => record(actions[target]).tierToArchive != null)) return false
    const filters = record(definition.filters)
    if (Array.isArray(filters.blobTypes) && filters.blobTypes.length && !filters.blobTypes.includes("blockBlob")) return false
    const prefixes = filters.prefixMatch
    return !Array.isArray(prefixes) || !prefixes.length || prefixes.some(prefix =>
      typeof prefix === "string" && BACKUP_PREFIXES.some(backup => backup.startsWith(prefix) || prefix.startsWith(backup)))
  })
}
