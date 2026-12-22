import { completeHalf, matchingCompanions } from "./backup-companion"
import { isLargeBackup } from "./backup-storage"

export const RETENTION_TIER_LIMITS = {
  retentionMonths: 120,
  retentionYears: 50,
} as const

export type RetentionTierKey = keyof typeof RETENTION_TIER_LIMITS
export type RetentionTiers = Partial<Record<RetentionTierKey, number>>
export type RetentionPolicy = RetentionTiers & { tierDays?: number }
export type RetentionTier = "Monthly" | "Yearly" | "Monthly and yearly"

export function validRetentionTier(key: RetentionTierKey, value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= RETENTION_TIER_LIMITS[key]
}

export function savedRetentionPolicy({ retentionDays, retentionMonths, retentionYears }: RetentionTiers & { retentionDays: number }): RetentionPolicy {
  return { retentionMonths, retentionYears, tierDays: retentionDays || undefined }
}

export const retentionCutoff = (now: Date, days: number): number => now.getTime() - days * 24 * 60 * 60 * 1000

/** The time of a backup that can be a monthly or yearly copy. Item-only retries and older runbook folders never are. */
export function retentionBackupTime(folder: string): number | null {
  const match = /^backup-(?:large-)?(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(folder)
  if (!match) return null
  const [, year, month, day, hour, minute, second] = match
  const timestamp = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`
  const time = Date.parse(timestamp)
  return Number.isFinite(time) && new Date(time).toISOString() === timestamp ? time : null
}

export function completeForRetention(metadata: Record<string, unknown> | null): boolean {
  const status = String(metadata?.Status ?? "").toLowerCase()
  return metadata !== null && (status === "success" || status === "succeeded") && (metadata.Failures === undefined || metadata.Failures === 0)
}

/** "unknown" stands for a backup that could not be read. */
export type RetentionQuality = "full" | "partial" | "unknown"

export function retentionQuality(metadata: Record<string, unknown> | null | undefined): RetentionQuality | null {
  if (!metadata || !completeForRetention(metadata)) return null
  if (Object.values(metadata.LargeItems ?? {}).some((index) => index?.complete !== true)) return null
  const scope = metadata.Scope as { Excluded?: unknown } | undefined
  return metadata.Coverage === "Incomplete" || [metadata.MaskedSecretItems, metadata.AppOnlyExcludedTypes, metadata.SkippedTypes, scope?.Excluded]
    .some((items) => Array.isArray(items) && items.length > 0) ? "partial" : "full"
}

/** The quality of a whole run. A run whose large half is missing or incomplete is a partial copy. */
export function runRetentionQuality(id: string, metadata: Record<string, unknown> | null | undefined, companion?: Record<string, unknown> | null): RetentionQuality | null {
  const own = retentionQuality(metadata)
  if (!own || !metadata || (metadata.CompanionBackup === undefined && metadata.LargeBackupOutcomes === undefined)) return own
  return matchingCompanions(id, metadata, metadata.CompanionBackup, companion) && completeHalf(companion) && retentionQuality(companion) === "full" ? own : "partial"
}

export interface RetentionBackup {
  id: string
  time: number
  /** Null for a backup that cannot be a copy. */
  quality: RetentionQuality | null
}

export interface RetentionSelection {
  newest: string | undefined
  tiers: Map<string, RetentionTier>
  /** Backups of a month or year in which a backup could not be read, so its copy is not known yet. */
  held: Set<string>
  /** The copies that stand for a backup's month and year. It may only expire while they are intact. */
  copies: Map<string, Set<string>>
}

const monthOf = (time: number) => { const date = new Date(time); return date.getFullYear() * 12 + date.getMonth() }
const yearOf = (time: number) => new Date(time).getFullYear()

/** The months and years, in local time, that hold an expired backup. Only backups in them decide what can be deleted. */
export function backupsInExpiredPeriods<T extends { time: number }>(backups: readonly T[], now: Date, days: number, { retentionMonths, retentionYears }: RetentionPolicy): T[] {
  const expired = backups.filter((backup) => backup.time < retentionCutoff(now, days))
  const months = new Set(retentionMonths ? expired.map((backup) => monthOf(backup.time)) : [])
  const years = new Set(retentionYears ? expired.map((backup) => yearOf(backup.time)) : [])
  return backups.filter((backup) => months.has(monthOf(backup.time)) || years.has(yearOf(backup.time)))
}

/** Pick the newest full backup in each local period, or the newest partial backup as a fallback.
 * Only periods whose keeper is beyond the daily window use a tier slot. Runs that hold only large
 * types are picked on their own, because an ordinary backup does not replace them.
 */
export function selectRetentionTiers(backups: readonly RetentionBackup[], now: Date, days: number, policy: RetentionPolicy): RetentionSelection {
  const selection: RetentionSelection = { newest: undefined, tiers: new Map(), held: new Set(), copies: new Map() }
  const { retentionMonths = 0, retentionYears = 0, tierDays = days } = policy
  if (days <= 0 || (!retentionMonths && !retentionYears)) return selection

  const newestFirst = [...backups].sort((a, b) => b.time - a.time)
  const cutoff = retentionCutoff(now, days)
  const tierCutoff = retentionCutoff(now, Math.max(days, tierDays))

  function pick(sorted: RetentionBackup[], limit: number, tier: RetentionTier, periodOf: (time: number) => number): void {
    if (!limit) return
    const periods = new Map<number, RetentionBackup>()
    const unread = new Set<number>()
    for (const backup of sorted) {
      const period = periodOf(backup.time)
      if (backup.quality === "unknown") unread.add(period)
      if (!backup.quality || backup.quality === "unknown") continue
      const keeper = periods.get(period)
      if (!keeper || (keeper.quality === "partial" && backup.quality === "full")) periods.set(period, backup)
    }
    const aged = [...periods].filter(([, keeper]) => keeper.time < tierCutoff)
    const beyond = new Set(aged.slice(limit).map(([period]) => period))
    for (const [period, keeper] of periods) {
      // If the plan clamps the daily window, this also preserves the keepers waiting to age out of the saved
      // window. They can still enter the tiers later, and cannot displace the existing tier copies.
      if (keeper.time < cutoff && !beyond.has(period)) selection.tiers.set(keeper.id, selection.tiers.has(keeper.id) ? "Monthly and yearly" : tier)
    }
    // An unread backup may be its period's best copy, so nothing in a period the tier can still reach is given up.
    for (const period of unread) if (aged.filter(([newer]) => newer > period).length >= limit) unread.delete(period)
    for (const backup of sorted) {
      const period = periodOf(backup.time)
      if (unread.has(period)) selection.held.add(backup.id)
      const keeper = periods.get(period)
      if (!keeper || beyond.has(period) || keeper.id === backup.id) continue
      const copies = selection.copies.get(backup.id) ?? new Set()
      selection.copies.set(backup.id, copies.add(keeper.id))
    }
  }

  for (const large of [false, true]) {
    const sorted = newestFirst.filter((backup) => isLargeBackup(backup.id) === large)
    pick(sorted, retentionMonths, "Monthly", monthOf)
    pick(sorted, retentionYears, "Yearly", yearOf)
  }
  selection.newest = newestFirst[0]?.id
  return selection
}
