import { backupsInExpiredPeriods, retentionBackupTime, runRetentionQuality, retentionQuality, selectRetentionTiers, type RetentionBackup, type RetentionPolicy } from "../../shared/backup-retention"
import { resolveBackupOwnership, type OwnershipFile } from "../../shared/backup-ownership"
import { isLargeBackup } from "../../shared/backup-storage"
import { isBackupName, isFailedItemBackup } from "../../shared/intune/backup-names"
import { retentionIdentity } from "./retention-progress"

/** The monthly and yearly copies of one retention run. Folders are named without a trailing slash. */
export interface TierCopies {
  /** Runs kept as a monthly or yearly copy. */
  count: number
  /** Backups that could not be read. Their month and year keep everything until they can. */
  unread: number
  /** Folders whose deletion already removed files. */
  started: ReadonlySet<string>
  /** Whether the selection keeps the folder: a copy, or one it could not judge. */
  selected(folder: string): boolean
  /** Whether the folder has to stay. True as well for one the selection did not see as it is now. */
  keeps(folder: string, manifest: Record<string, unknown> | null): boolean
  /** Whether a manifest is still the one the selection was made with. */
  unchanged(folder: string, manifest: Record<string, unknown> | null): boolean
  /** Whether the backup still belongs to whom the selection took it to belong to. A lost marker can leave it without a tenant. */
  sameOwner(folder: string, owner: Entry["owner"]): boolean
  /** The folders that stand for this backup's month and year, which must be intact before it may expire. */
  copiesFor(folder: string): string[]
  /** The newer copies that leave no room for this backup's month or year. They must be intact as well. */
  displacing(folder: string): string[]
}

export interface TierSource {
  policy: RetentionPolicy
  days: number
  now: number
  tenant: string
  /** The backup folders of both containers, without the current run and without those dated in the future. */
  folders: string[]
  /** Folders dated in the future and those of older runbooks. They are never copies, but may belong to another tenant. */
  undated: string[]
  /** The manifests the current run just committed. */
  written: Map<string, Record<string, unknown>>
  /** Folders whose deletion already removed files. They cannot be a copy. */
  started: ReadonlySet<string>
  /** Folders of a planned deletion whose files could not be listed. */
  uncertain: ReadonlySet<string>
  read(folder: string, file: string): Promise<OwnershipFile>
  each<T>(entries: T[], task: (entry: T) => Promise<void>): Promise<void>
}

/** All a selection needs of a manifest. The item lists of a long history do not fit in memory together. */
const FIELDS = ["BackupFolder", "CompanionBackup", "LargeBackupOutcomes", "RunId", "TenantId", "Status", "Failures", "Coverage", "MaskedSecretItems", "AppOnlyExcludedTypes", "SkippedTypes", "Scope", "RetryOf", "LargeItems", "Export"]
type Manifest = Record<string, unknown>
const summary = (manifest: Manifest): Manifest => Object.fromEntries(FIELDS.filter(field => manifest[field] !== undefined).map(field => [field, manifest[field]]))

interface Entry { owner: "this" | "other" | "untagged" | "unread"; manifest: Manifest | null; identity: string }

/**
 * Picks the copies among all backups of the tenant, not only the ones this run reviews: a copy could
 * otherwise be deleted before a better one is seen. The ordinary half of a mixed run decides for both.
 */
export async function selectTierCopies(source: TierSource): Promise<TierCopies> {
  const { policy, days, tenant, written, started, uncertain } = source
  const now = new Date(source.now)
  const entries = new Map<string, Entry>([...written].map(([folder, manifest]) => [folder, { owner: "this", manifest: summary(manifest), identity: retentionIdentity(manifest) }]))
  const load = async (folder: string) => {
    if (entries.has(folder)) return
    const { manifest, owner } = await resolveBackupOwnership(file => source.read(folder, file), tenant)
    const unread = manifest.kind === "unreadable" || owner.kind === "unreadable"
    entries.set(folder, {
      owner: owner.kind === "other" ? "other" : unread ? "unread" : owner.kind === "owned" ? "this" : "untagged",
      manifest: manifest.kind === "found" ? summary(manifest.metadata) : null,
      identity: retentionIdentity(manifest.kind === "found" ? manifest.metadata : null),
    })
  }
  const linked = (folder: string): string | undefined => {
    const link = entries.get(folder)?.manifest?.CompanionBackup
    return isBackupName(link) && isLargeBackup(link) !== isLargeBackup(folder) ? link : undefined
  }

  const all = [...new Set([...written.keys(), ...source.folders])].flatMap(id => {
    const time = retentionBackupTime(id)
    return time === null ? [] : [{ id, time }]
  })
  const relevant = backupsInExpiredPeriods(all, now, days, policy)
  await source.each(relevant.map(backup => backup.id), load)
  // The halves of a run can fall on both sides of a month's end.
  await source.each([...new Set(relevant.flatMap(({ id }) => linked(id) ?? []))], load)
  // Backups of earlier versions name no tenant. They count as this tenant's only if nothing says that others use the storage too.
  const sharedStorage = () => [...entries.values()].some(entry => entry.owner === "other" || entry.owner === "unread")
  const otherTenant = () => [...entries.values()].some(entry => entry.owner === "other")
  if (!otherTenant() && [...entries.values()].some(entry => entry.owner === "untagged")) {
    await source.each([...source.folders, ...source.undated], load)
  }
  const shared = sharedStorage()
  // A backup that cannot be read may be another tenant's or not. Until that is known, those that name no tenant hold
  // their month and year: counting them, or leaving them out, could each push out the copy of an older month.
  const unsure = shared && !otherTenant()
  const undecided = new Set<string>()

  const readQuality = (folder: string, { owner, manifest }: Entry): RetentionBackup["quality"] => {
    if (started.has(folder)) return null
    if (owner === "unread" || (owner === "this" && uncertain.has(folder))) return "unknown"
    if (isFailedItemBackup(folder, manifest)) return null
    const link = linked(folder)
    if (!link) return runRetentionQuality(folder, manifest)
    if (started.has(link)) return null
    const companion = entries.get(link)
    if (companion?.owner === "unread" && retentionQuality(manifest)) return "unknown"
    return runRetentionQuality(folder, manifest, companion?.manifest)
  }
  const qualityOf = (folder: string, entry: Entry): RetentionBackup["quality"] => {
    const quality = readQuality(folder, entry)
    if (!quality || !shared || entry.owner !== "untagged") return quality
    if (!unsure) return null
    if (quality !== "unknown") undecided.add(folder)
    return "unknown"
  }
  const backups = relevant.flatMap(({ id, time }) => {
    const entry = entries.get(id)!
    // The large half of a mixed run follows its ordinary half.
    if (entry.owner === "other" || (isLargeBackup(id) && entry.manifest?.CompanionBackup !== undefined)) return []
    return [{ id, time, quality: qualityOf(id, entry) }]
  })
  const selection = selectRetentionTiers(backups, now, days, policy)

  const kept = new Set([...selection.tiers.keys(), ...selection.held])
  // This looks at both containers, a cleanup pass only at its own. One that sees no sign of other tenants would
  // take a backup that names none for this tenant's and delete it, although it was not considered as a copy here.
  if (shared) for (const [folder, { owner }] of entries) if (owner === "untagged") kept.add(folder)
  for (const folder of entries.keys()) {
    const link = linked(folder)
    if (link && kept.has(folder) && !isLargeBackup(folder)) kept.add(link)
    if (link && kept.has(link) && isLargeBackup(folder)) kept.add(folder)
  }
  const unchanged = (folder: string, manifest: Manifest | null) => entries.get(folder)?.identity === retentionIdentity(manifest)
  // Item-only retries are never copies and expire by their age alone.
  const eligible = (folder: string) => retentionBackupTime(folder) !== null
  const foldersOf = (copies: Map<string, Set<string>>, folder: string) => {
    const run = isLargeBackup(folder) ? linked(folder) ?? folder : folder
    return [...copies.get(run) ?? []].flatMap(copy => {
      const link = linked(copy)
      // A run that lost its large half has nothing there to check.
      return link && retentionQuality(entries.get(link)?.manifest) ? [copy, link] : [copy]
    })
  }
  return {
    count: selection.tiers.size,
    unread: backups.filter(backup => backup.quality === "unknown" && !undecided.has(backup.id)).length,
    started,
    selected: folder => kept.has(folder),
    // A backup imported or changed since would otherwise be judged by a selection that did not know it.
    keeps: (folder, manifest) => kept.has(folder) || (eligible(folder) && !unchanged(folder, manifest)),
    unchanged,
    sameOwner: (folder, owner) => written.has(folder) || entries.get(folder)?.owner === owner,
    copiesFor: folder => foldersOf(selection.copies, folder),
    displacing: folder => foldersOf(selection.displacedBy, folder),
  }
}
