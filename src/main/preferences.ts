import { RETENTION_TIER_LIMITS, validRetentionTier } from "../shared/backup-retention"
import type { AppPreferences } from "../shared/ipc"
import { isLanguagePreference } from "../shared/localize"
import type { KeyValueStore } from "./storage/secure-store"

const KEY = "app.preferences"

type StoredPreferences = Omit<AppPreferences, "autoUpdateManaged" | "systemLanguage">

const DEFAULTS: StoredPreferences = {
  closedAppBackups: true,
  startAtLogin: false,
  keepRunningInTray: true,
  retentionDays: 30,
  retentionMonths: 0,
  retentionYears: 0,
  firstBackupNoteSeen: false,
  autoUpdate: true,
  nightlyUpdates: false,
}

function validDismissalTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

// Tenant IDs are lowercase GUIDs. The list only grows by one tenant per dismissal, so a cap
// far above any real tenant count keeps a malformed write from growing the store.
const MAX_HIDDEN_TENANTS = 1000
function validTenantIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_HIDDEN_TENANTS &&
    value.every(id => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
}

// Changes come from the renderer: accept known preferences and validate the optional values.
function checkChanges(changes: unknown): asserts changes is Partial<StoredPreferences> {
  if (typeof changes !== "object" || changes === null || Array.isArray(changes)) throw new Error("Invalid preferences.")
  for (const [key, value] of Object.entries(changes)) {
    if (key === "communityBannerDismissedAt" || key === "trialReminderDismissedAt") {
      if (!validDismissalTimestamp(value)) throw new Error(`Invalid value for ${key}.`)
      continue
    }
    if (key === "language") {
      if (!isLanguagePreference(value)) throw new Error(`Invalid value for ${key}.`)
      continue
    }
    if (key === "trialOfferHiddenTenantIds") {
      if (!validTenantIdList(value)) throw new Error(`Invalid value for ${key}.`)
      continue
    }
    if (!Object.hasOwn(DEFAULTS, key)) throw new Error(`Unknown preference: ${key}.`)
    if (typeof value !== typeof DEFAULTS[key as keyof StoredPreferences]) throw new Error(`Invalid value for ${key}.`)
  }
}

export class Preferences {
  private readonly defaults: StoredPreferences

  /** `defaults` overrides the built-in defaults for preferences the admin never set. */
  constructor(private readonly store: KeyValueStore, defaults: Partial<StoredPreferences> = {}) {
    this.defaults = { ...DEFAULTS, ...defaults }
  }

  get(): StoredPreferences {
    return { ...this.defaults, ...this.stored() }
  }

  /** Only the preferences the admin set, without the defaults of this build. */
  saved(): Partial<StoredPreferences> {
    return this.stored()
  }

  set(changes: Partial<StoredPreferences>): StoredPreferences {
    checkChanges(changes)
    // Only the admin's own choices are stored, so a default can still follow the installed build.
    const stored = { ...this.stored(), ...changes }
    const next = { ...this.defaults, ...stored }
    if (!Number.isInteger(next.retentionDays) || next.retentionDays < 0 || next.retentionDays > 3650) {
      throw new Error("Keep backups for 0 (forever) to 3650 days.")
    }
    for (const key of ["retentionMonths", "retentionYears"] as const) {
      if (!validRetentionTier(key, next[key])) throw new Error(`Enter a whole number from 0 to ${RETENTION_TIER_LIMITS[key]} for monthly and yearly copies.`)
    }
    if (typeof next.nightlyUpdates !== "boolean") throw new Error("Nightly updates must be on or off.")
    this.store.set(KEY, JSON.stringify(stored))
    return next
  }

  private stored(): Partial<StoredPreferences> {
    try {
      const stored: Partial<StoredPreferences> = JSON.parse(this.store.get(KEY) ?? "{}")
      if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {}
      if (!validDismissalTimestamp(stored.communityBannerDismissedAt)) delete stored.communityBannerDismissedAt
      if (!validDismissalTimestamp(stored.trialReminderDismissedAt)) delete stored.trialReminderDismissedAt
      if (!isLanguagePreference(stored.language)) delete stored.language
      if (!validTenantIdList(stored.trialOfferHiddenTenantIds)) delete stored.trialOfferHiddenTenantIds
      if (!validRetentionTier("retentionMonths", stored.retentionMonths)) delete stored.retentionMonths
      if (!validRetentionTier("retentionYears", stored.retentionYears)) delete stored.retentionYears
      return stored
    } catch {
      return {}
    }
  }
}
