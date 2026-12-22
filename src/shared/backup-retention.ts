import { completeHalf, matchingCompanions } from "./backup-companion"
import { isLargeBackup } from "./backup-storage"

export const RETENTION_TIER_LIMITS = {
  retentionMonths: 120,
  retentionYears: 50,
} as const

export type RetentionTierKey = keyof typeof RETENTION_TIER_LIMITS
export type RetentionTiers = Partial<Record<RetentionTierKey, number>>
/** tierDays is the saved daily window, which a plan can shorten; 0 is Forever. Without it, the window in effect counts. */
export type RetentionPolicy = RetentionTiers & { tierDays?: number }
export type RetentionTier = "Monthly" | "Yearly" | "Monthly and yearly"

export function validRetentionTier(key: RetentionTierKey, value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= RETENTION_TIER_LIMITS[key]
}

export function savedRetentionPolicy({ retentionDays, retentionMonths, retentionYears }: RetentionTiers & { retentionDays: number }): RetentionPolicy {
  return { retentionMonths, retentionYears, tierDays: retentionDays }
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

/** A backup dated in the future is never a copy. An hour is allowed for clocks that differ, unless the date was already found to be wrong. */
export const datedInFuture = (time: number, now: number, untrusted: boolean): boolean => time > (untrusted ? now : now + 60 * 60 * 1000)

export function completeForRetention(metadata: Record<string, unknown> | null): boolean {
  const status = String(metadata?.Status ?? "").toLowerCase()
  return metadata !== null && (status === "success" || status === "succeeded") && (metadata.Failures === undefined || metadata.Failures === 0)
}

/**
 * What a backup is worth as a copy: "full" covers everything, "partial" is whole but leaves something out,
 * "half" lost the large part of its run, and "unknown" could not be read.
 */
export type RetentionQuality = "full" | "partial" | "half" | "unknown"
const RANK = { full: 3, partial: 2, half: 1 }

export function retentionQuality(metadata: Record<string, unknown> | null | undefined): RetentionQuality | null {
  if (!metadata || !completeForRetention(metadata)) return null
  if (Object.values(metadata.LargeItems ?? {}).some((index) => index?.complete !== true)) return null
  // An export without the large data of its run says so instead of naming the large half.
  if ((metadata.Export as { kind?: unknown } | undefined)?.kind === "ordinary-only") return "half"
  const scope = metadata.Scope as { Excluded?: unknown } | undefined
  return metadata.Coverage === "Incomplete" || [metadata.MaskedSecretItems, metadata.AppOnlyExcludedTypes, metadata.SkippedTypes, scope?.Excluded]
    .some((items) => Array.isArray(items) && items.length > 0) ? "partial" : "full"
}

/** The quality of a whole run. Without its large half, a run only stands in while no whole backup exists. */
export function runRetentionQuality(id: string, metadata: Record<string, unknown> | null | undefined, companion?: Record<string, unknown> | null): RetentionQuality | null {
  const own = retentionQuality(metadata)
  if (!own || !metadata || (metadata.CompanionBackup === undefined && metadata.LargeBackupOutcomes === undefined)) return own
  const other = matchingCompanions(id, metadata, metadata.CompanionBackup, companion) ? retentionQuality(companion) : null
  if (!other || !companion) return "half"
  return completeHalf(companion) && other === "full" ? own : "partial"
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
  /** The newer copies that use up the number to keep, for a backup of an older month or year. The same rule applies. */
  displacedBy: Map<string, Set<string>>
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

const note = (map: Map<string, Set<string>>, id: string, copies: Iterable<string>) => {
  const known = map.get(id) ?? new Set()
  for (const copy of copies) if (copy !== id) known.add(copy)
  if (known.size) map.set(id, known)
}

/** Pick the newest full backup in each local period, or the newest partial backup as a fallback.
 * Only past periods whose keeper is beyond the daily window use a tier slot. Runs that hold only large
 * types are picked on their own, because an ordinary backup does not replace them.
 */
export function selectRetentionTiers(backups: readonly RetentionBackup[], now: Date, days: number, policy: RetentionPolicy): RetentionSelection {
  const selection: RetentionSelection = { newest: undefined, tiers: new Map(), held: new Set(), copies: new Map(), displacedBy: new Map() }
  const { retentionMonths = 0, retentionYears = 0, tierDays = days } = policy
  if (days <= 0 || (!retentionMonths && !retentionYears)) return selection

  const newestFirst = [...backups].sort((a, b) => b.time - a.time)
  const cutoff = retentionCutoff(now, days)
  // Under Forever no copy is ever old enough to use up a place, so nothing pushes out an older one.
  const tierCutoff = tierDays === 0 ? -Infinity : retentionCutoff(now, Math.max(days, tierDays))

  function pick(sorted: RetentionBackup[], limit: number, tier: RetentionTier, periodOf: (time: number) => number): void {
    if (!limit) return
    const periods = new Map<number, RetentionBackup>()
    const unread = new Set<number>()
    for (const backup of sorted) {
      const period = periodOf(backup.time)
      if (backup.quality === "unknown") unread.add(period)
      if (!backup.quality || backup.quality === "unknown") continue
      const keeper = periods.get(period)
      if (!keeper || RANK[backup.quality] > RANK[keeper.quality as keyof typeof RANK]) periods.set(period, backup)
    }
    // Only a whole copy of a past month or year uses up a place. A stand-in for a backup that could not be read, a
    // run without its large half and the current period stay in addition: they must not push out an older copy.
    const current = periodOf(now.getTime())
    const aged = [...periods].filter(([period, keeper]) => keeper.time < tierCutoff && keeper.quality !== "half" && period !== current && !unread.has(period))
    const beyond = new Set(aged.slice(limit).map(([period]) => period))
    const used = aged.slice(0, limit).map(([, keeper]) => keeper.id)
    for (const [period, keeper] of periods) {
      // If the plan clamps the daily window, this also preserves the keepers waiting to age out of the saved
      // window. They can still enter the tiers later, and cannot displace the existing tier copies.
      if (keeper.time < cutoff && !beyond.has(period) && !unread.has(period)) selection.tiers.set(keeper.id, selection.tiers.has(keeper.id) ? "Monthly and yearly" : tier)
    }
    for (const backup of sorted) {
      const period = periodOf(backup.time)
      // An unread backup may be its period's best copy, so nothing in that period is given up.
      if (unread.has(period)) selection.held.add(backup.id)
      const keeper = periods.get(period)
      if (beyond.has(period)) note(selection.displacedBy, backup.id, used)
      else if (keeper) note(selection.copies, backup.id, [keeper.id])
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
