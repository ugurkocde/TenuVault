import { normalizeSchedule } from "../../shared/schedule-slots"
import { OTHER_SCHEDULE_OWNER, UNCONFIRMED_SCHEDULE_OWNER, HOSTED_PREFERENCES, scheduleOwnerHelp, SHARED_ACCESS_PAUSE, type HostedSettingsApplied, type HostedSettingsDocument, type HostedSettingsState } from "../../shared/hosted-settings"
import { canonicalJson } from "../../shared/notifications/envelope"
import { isGuid } from "../../shared/security"
import { shorterRetention, type TransferApplyResult } from "../../shared/settings-transfer"
import type { KeyValueStore } from "../storage/secure-store"
import { HostedSettingsError, invalidSettings, record, scheduleOwner, signInError, type HostedSettingsClient, type HostedSettingsIdentity, type HostedSettingsRequest } from "./client"

interface Deps {
  store: KeyValueStore & { keys(): string[] }
  client: Pick<HostedSettingsClient, "request">
  account: (tenantId: string) => string | null
  identity: (tenantId: string, current: () => boolean) => Promise<HostedSettingsIdentity | null>
  clearSkipped: (tenantId: string) => void
  setRetention: (days: number) => void
  capture: (tenantId: string) => HostedSettingsDocument
  ruleIds?: (tenantId: string) => string[]
  linkedCloud?: (tenantId: string) => boolean
  prepare: (tenantId: string, settings: HostedSettingsDocument, installId: string, claim?: boolean, alternate?: boolean, takeover?: boolean) => Promise<(() => {
    result: TransferApplyResult
    settings: HostedSettingsDocument
    deferredTakeover?: string
    needsAccess?: HostedSettingsState["needsAccess"]
  }) & { settings: HostedSettingsDocument }>
  changed: (state: HostedSettingsState) => void
  applied: (event: HostedSettingsApplied) => void
  debounceMs?: number
}

type Operation = "sign-in" | "manual" | "enable" | "write" | "delete" | "claim" | "owner"

interface TenantSync {
  state: HostedSettingsState
  revision?: number
  local?: HostedSettingsDocument
  ruleIds?: string[]
  base?: HostedSettingsDocument
  document?: HostedSettingsDocument
  inFlight?: { expectedRevision: number; outgoing: HostedSettingsDocument; pending: HostedSettingsDocument; conflicts: string[] }
  conflicts?: string[]
  pending: boolean
  needsApply?: boolean
  deferredTakeover?: string
  adminDenied?: boolean
  retry?: Operation
  controller?: AbortController
  queued?: { operation: Operation; done: () => void }
  timer?: ReturnType<typeof setTimeout>
}

const snapshotKey = (tenantId: string) => `hostedSettings.snapshot.${tenantId}`
const keptRetentionKey = (tenantId: string) => `hostedSettings.keptRetention.${tenantId}`
const retention = (document?: HostedSettingsDocument) => record(document?.app.preferences)?.retentionDays
/** The app settings that are shared: how long backups are kept. */
const sharedPreferences = (document: HostedSettingsDocument) => {
  const preferences = record(document.app.preferences) ?? {}
  return Object.fromEntries(HOSTED_PREFERENCES.filter(key => preferences[key] !== undefined).map(key => [key, preferences[key]]))
}
/** Older versions leave the monthly and yearly numbers out when they save. The last known ones stay; an explicit 0 counts. */
function keepRetentionTiers(settings: HostedSettingsDocument, known?: HostedSettingsDocument): HostedSettingsDocument {
  const last = known?.app.preferences as Record<string, unknown> | undefined, preferences = settings.app.preferences as Record<string, unknown> | undefined
  const missing = last && preferences ? (["retentionMonths", "retentionYears"] as const).filter(key => preferences[key] === undefined && last[key] !== undefined) : []
  return missing.length ? { ...settings, app: { ...settings.app, preferences: { ...preferences, ...Object.fromEntries(missing.map(key => [key, last![key]])) } } } : settings
}
function retentionOnly(document: HostedSettingsDocument): HostedSettingsDocument {
  const preferences = sharedPreferences(document)
  return { app: Object.keys(preferences).length ? { preferences } : {}, tenant: document.tenant }
}
const modeKey = (tenantId: string) => `hostedSettings.mode.${tenantId}`
const ownershipKey = (tenantId: string) => `hostedSettings.ownership.${tenantId}`
const otherScheduleKey = (tenantId: string) => `hostedSettings.otherScheduleOwnerSince.${tenantId}`
const accessKey = (tenantId: string) => `hostedSettings.access.${tenantId}`
const validatedStorageKey = (tenantId: string) => `hostedSettings.validatedStorage.${tenantId}`
const alternateKey = (tenantId: string) => `hostedSettings.alternate.${tenantId}`
const equal = (before: unknown, after: unknown) => canonicalJson(before) === canonicalJson(after)

const sameSchedule = (a: HostedSettingsDocument["tenant"], b: HostedSettingsDocument["tenant"]) =>
  equal(a.schedule, b.schedule) && equal(a.scheduleOwner, b.scheduleOwner)

// A missing destination can leave a local rule disabled with only a subset of its channels.
// Record IDs stay in the local snapshot so a rename can be distinguished from a new rule.
type RuleIds = { before: string[]; after: string[] }

function sharedRules(shared: unknown, before: unknown, after: unknown[], ids?: RuleIds) {
  if (!Array.isArray(shared) || !Array.isArray(before)) return after
  const remaining = [...shared]
  const local = [...before]
  return after.map((rule, position) => {
    // Older snapshots have no IDs. Match unchanged records first, then unique titles.
    let index = ids ? ids.before.indexOf(ids.after[position]!) : local.findIndex(previous => equal(previous, rule))
    if (!ids && index < 0) {
      const title = record(rule)?.title
      const sameTitle = (value: unknown) => record(value)?.title === title
      if (local.filter(sameTitle).length === 1 && after.filter(sameTitle).length === 1) index = local.findIndex(sameTitle)
    }
    if (index < 0) return rule
    const projected = record(local[index])
    if (!ids) local.splice(index, 1)
    const edited = record(rule)
    if (!projected || !edited || !Array.isArray(projected.channels)) return rule
    const channels = projected.channels
    let match = remaining.findIndex(candidate => equal(candidate, projected))
    if (match < 0) match = remaining.findIndex(candidate => {
      const original = record(candidate)
      const destinations = original?.channels
      return original && Array.isArray(destinations) &&
        channels.every(channel => destinations.some(destination => equal(destination, channel))) &&
        equal({ ...original, channels, enabled: channels.length > 0 && original.enabled }, projected)
    })
    if (match < 0) return rule
    const original = remaining.splice(match, 1)[0]
    return {
      ...edited,
      channels: equal(edited.channels, channels) ? original.channels : edited.channels,
      enabled: edited.enabled === projected.enabled ? original.enabled : edited.enabled,
    }
  })
}

/** Copy local edits onto the tenant's document, keeping app settings previously pulled from another tenant out of it. */
function withEdits(document: HostedSettingsDocument, before: HostedSettingsDocument, after: HostedSettingsDocument, conflicts?: Set<string>, ids?: RuleIds): HostedSettingsDocument {
  const update = (base: Record<string, unknown>, previous: Record<string, unknown>, next: Record<string, unknown>, merge: readonly string[] = []) => {
    const updated = { ...base }
    for (const [field, value] of Object.entries(next)) {
      if (equal(previous[field], value)) continue
      const nextPart = record(value)
      if (!conflicts && field === "rules" && Array.isArray(value)) {
        updated[field] = sharedRules(base[field], previous[field], value, ids)
      } else if (merge.includes(field) && nextPart) {
        const part = update(record(base[field]) ?? {}, record(previous[field]) ?? {}, nextPart)
        if (Object.keys(part).length) updated[field] = part
      } else if (conflicts && !equal(base[field], value) && (!equal(base[field], previous[field]) ||
        (field === "schedule" && !equal(base.scheduleOwner, previous.scheduleOwner)))) {
        const labels: Record<string, string> = { rules: "alert rules", watch: "change watching", retentionDays: "backup retention", retentionMonths: "backup retention", retentionYears: "backup retention", schedule: "the backup schedule" }
        conflicts.add(labels[field] ?? field.replace(/[A-Z]/g, letter => " " + letter.toLowerCase()))
      } else updated[field] = value
    }
    return updated
  }
  return {
    app: update(document.app, before.app, after.app, ["preferences"]),
    tenant: update(document.tenant, before.tenant, after.tenant, ["services", "notifications"]),
  }
}

export class HostedSettingsSync {
  private readonly tenants = new Map<string, TenantSync>()

  constructor(private readonly deps: Deps) {}

  state(tenantId: unknown): HostedSettingsState {
    const entry = this.tenant(tenantId)
    const { state } = entry
    const account = state.needsAccess?.storage?.storageAccountName
    if (account && state.enabled && state.sharing && !state.alternate) {
      try {
        if (!this.deps.linkedCloud?.(state.tenantId) && this.canUseValidatedStorage(entry, account)) {
          return { ...state, scheduleUsesValidatedStorage: true }
        }
      } catch { /* Leave the schedule blocked when local settings cannot be read. */ }
    }
    return { ...state }
  }

  signedIn(tenantId: string): Promise<void> {
    const entry = this.tenant(tenantId)
    return this.run(entry, "sign-in")
  }

  signedOut(tenantId: string): void {
    const entry = this.tenants.get(tenantId.toLowerCase())
    if (!entry) return
    this.cancel(entry)
    entry.pending = false
    entry.needsApply = undefined
    entry.deferredTakeover = undefined
    entry.inFlight = entry.conflicts = undefined
    entry.base = entry.local = entry.document = undefined
    entry.state.retentionReview = undefined
    if (entry.state.enabled) this.fail(entry, signInError(), "sign-in")
  }

  setEnabled(tenantId: unknown, enabled: unknown): Promise<void> {
    const entry = this.tenant(tenantId)
    if (enabled === true) return entry.state.enabled ? Promise.resolve() : this.run(entry, "enable")
    if (enabled !== false) throw new Error("Choose whether to sync settings.")
    this.deps.store.set(modeKey(entry.state.tenantId), entry.state.sharing ? "paused" : "off")
    this.deps.store.delete(accessKey(entry.state.tenantId))
    this.deps.store.delete(snapshotKey(entry.state.tenantId))
    this.cancel(entry)
    entry.pending = false
    entry.needsApply = undefined
    entry.deferredTakeover = undefined
    entry.inFlight = entry.conflicts = undefined
    entry.base = entry.local = entry.document = undefined
    this.change(entry, { enabled: false, phase: "idle", retentionReview: undefined, error: undefined, notice: undefined, needsAccess: undefined })
    return Promise.resolve()
  }

  sync(tenantId: unknown): Promise<void> {
    return this.run(this.tenant(tenantId), "manual")
  }

  retry(tenantId: unknown): Promise<void> {
    const entry = this.tenant(tenantId)
    return this.run(entry, entry.retry ?? "manual")
  }

  stopSharing(tenantId: unknown): Promise<void> {
    return this.run(this.tenant(tenantId), "delete")
  }

  resolveRetention(tenant: unknown, review: unknown, decision: unknown): void {
    const entry = this.tenant(tenant)
    const { tenantId, retentionReview } = entry.state
    if (!retentionReview || !equal(review, retentionReview) || entry.controller ||
      retention(this.deps.capture(tenantId)) !== retentionReview.localDays ||
      retention(entry.document) !== retentionReview.sharedDays || (decision !== "keep" && decision !== "apply")) {
      throw new Error("The retention settings changed. Sync again to review the current periods.")
    }
    if (decision === "keep") {
      this.deps.store.set(keptRetentionKey(tenantId), JSON.stringify(retentionReview))
      this.change(entry, { retentionReview: undefined })
      return
    }
    this.localChanged()
    this.deps.setRetention(retentionReview.sharedDays)
    this.refreshLocalCopies(undefined, { retentionDays: retentionReview.sharedDays })
    this.deps.applied({ tenantId, reason: "manual", result: {
      items: [{ id: "app:retentionDays", group: "app", label: "Keep backups for", outcome: "applied" }], servicesEnabled: {},
    } })
  }

  private reviewRetention(entry: TenantSync): void {
    const localDays = retention(entry.local)
    const sharedDays = retention(entry.document)
    const review = typeof localDays === "number" && typeof sharedDays === "number" && shorterRetention(localDays, sharedDays)
      ? { localDays, sharedDays } : undefined
    const key = keptRetentionKey(entry.state.tenantId)
    const kept = this.deps.store.get(key)
    if (kept && kept !== JSON.stringify(review)) this.deps.store.delete(key)
    const retentionReview = kept === JSON.stringify(review) ? undefined : review
    if (!equal(entry.state.retentionReview, retentionReview)) this.change(entry, { retentionReview })
  }

  // Pulls and approvals change the profile baseline without publishing it as an edit to any tenant.
  private refreshLocalCopies(adopted: TenantSync | undefined, adoptedPreferences: Record<string, unknown>): void {
    for (const other of this.tenants.values()) {
      if (other !== adopted && !other.local) continue
      other.local = this.deps.capture(other.state.tenantId)
      other.ruleIds = this.deps.ruleIds?.(other.state.tenantId)
      if (other.document) {
        this.reviewRetention(other)
        if (other !== adopted) this.saveSnapshot(other)
      }
    }
    if (!Object.keys(adoptedPreferences).length) return
    // Signed-out tenants may not have been loaded since startup. Advance only
    // retention in their saved baseline so offline edits still compare correctly.
    const prefix = snapshotKey("")
    for (const key of this.deps.store.keys()) {
      if (!key.startsWith(prefix)) continue
      const tenantId = key.slice(prefix.length)
      if (this.tenants.get(tenantId)?.document) continue
      const saved = this.snapshot(tenantId)
      if (!saved?.local) continue
      const preferences = { ...record(saved.local.app.preferences), ...adoptedPreferences }
      if (equal(record(saved.local.app.preferences), preferences)) continue
      saved.local.app.preferences = preferences
      this.deps.store.set(key, JSON.stringify(saved))
    }
  }

  refreshOwner(tenantId: unknown): Promise<void> {
    return this.run(this.tenant(tenantId), "owner")
  }

  claimSchedule(tenantId: unknown): Promise<void> {
    return this.run(this.tenant(tenantId), "claim")
  }

  useDifferentSetup(tenantId: unknown, confirm: unknown, onboardingWaiting = false): void {
    const entry = this.tenant(tenantId)
    if (confirm !== true) throw new Error("Confirm that backups can be split across two places.")
    if (!entry.state.needsAccess && !onboardingWaiting) throw new Error("There is no shared setup waiting for access.")
    this.deps.store.set(alternateKey(entry.state.tenantId), "yes")
    this.change(entry, { alternate: true })
  }

  useSharedSetup(tenantId: unknown): Promise<void> {
    const entry = this.tenant(tenantId)
    this.deps.store.delete(alternateKey(entry.state.tenantId))
    this.change(entry, { alternate: false })
    return this.run(entry, "manual")
  }

  // Only a scheduled run can fall back to a previously checked destination.
  private canUseValidatedStorage(entry: TenantSync, account: string): boolean {
    const { tenantId, needsAccess } = entry.state
    const storage = needsAccess?.storage
    if (!storage?.unconfirmed?.length || storage.missing.length || needsAccess?.runbook?.missing.length ||
      needsAccess?.runbook?.unconfirmed?.length || this.offlineBlocker(entry)) return false
    const local = this.deps.capture(tenantId).tenant
    const { missing: _missing, unconfirmed: _unconfirmed, ...destination } = storage
    return account === destination.storageAccountName && equal(local.storage, destination) &&
      this.deps.store.get(validatedStorageKey(tenantId)) === canonicalJson(destination) &&
      (!entry.document || equal(local.schedule, entry.document.tenant.schedule))
  }

  azureBackupBlocker(tenantId: string, scheduledAccount?: string): string | undefined {
    const entry = this.tenant(tenantId)
    if (!entry.state.alternate && entry.state.needsAccess) {
      if (scheduledAccount && this.canUseValidatedStorage(entry, scheduledAccount)) return
      return SHARED_ACCESS_PAUSE
    }
    if (!entry.state.alternate && entry.state.enabled && entry.controller && !entry.document) return "Checking access to the shared backup setup. Try again when the check finishes."
  }

  private confirmOwner(entry: TenantSync, tenant: HostedSettingsDocument["tenant"], installId: string, revision: number): void {
    const { tenantId } = entry.state
    const owner = scheduleOwner(tenant.scheduleOwner)
    if (tenant.schedule != null) {
      if (!owner) throw invalidSettings()
      normalizeSchedule({ ...record(tenant.schedule), tenantId })
    } else if (tenant.scheduleOwner != null) throw invalidSettings()
    const previous = this.confirmedOwnership(tenantId)
    this.deps.store.set(ownershipKey(tenantId), JSON.stringify({
      ownerInstallId: owner?.installId ?? null, revision, checkedAt: new Date().toISOString(),
      enabled: record(tenant.schedule)?.enabled === true, linked: record(tenant.cloudBackup)?.linked === true,
    }))
    const otherScheduleOwnerSince = owner && owner.installId !== installId.toLowerCase() ? owner.since : undefined
    if (previous?.ownerInstallId !== (owner?.installId ?? null) || otherScheduleOwnerSince !== entry.state.otherScheduleOwnerSince) {
      this.deps.clearSkipped(tenantId)
    }
    if (otherScheduleOwnerSince !== entry.state.otherScheduleOwnerSince) {
      if (otherScheduleOwnerSince) this.deps.store.set(otherScheduleKey(tenantId), otherScheduleOwnerSince)
      else this.deps.store.delete(otherScheduleKey(tenantId))
      this.change(entry, { otherScheduleOwnerSince })
    }
  }

  private confirmedOwnership(tenantId: string) {
    try {
      return record(JSON.parse(this.deps.store.get(ownershipKey(tenantId)) ?? "null"))
    } catch { return null }
  }

  private offlineBlocker(entry: TenantSync): string | undefined {
    const { tenantId, otherScheduleOwnerSince, enabled } = entry.state
    if (otherScheduleOwnerSince) return OTHER_SCHEDULE_OWNER
    try {
      const confirmed = this.confirmedOwnership(tenantId)
      const installId = this.deps.store.get("license.installId")
      if (confirmed && isGuid(installId) && confirmed.ownerInstallId === installId.toLowerCase() &&
        (!enabled || (confirmed.enabled === true && confirmed.linked === false))) return
    } catch { /* An unreadable record cannot establish ownership. */ }
    return UNCONFIRMED_SCHEDULE_OWNER
  }

  /** Pausing sync keeps the ownership check, but leaves the local schedule and storage alone. */
  private async checkOwner(entry: TenantSync): Promise<string | undefined> {
    const { tenantId } = entry.state
    try {
      const account = this.deps.account(tenantId)
      const current = () => this.deps.account(tenantId) === account
      if (!account) throw signInError()
      const identity = await this.deps.identity(tenantId, current)
      if (!identity || !current()) throw signInError()
      const response = await this.deps.client.request(identity, { action: "read" }, AbortSignal.timeout(15_000))
      if (!current() || entry.controller) throw signInError()
      if (entry.state.alternate || !entry.state.sharing) return
      if (response.kind === "disabled") {
        this.disabled(entry, response.revision, true)
        return
      }
      if (response.kind !== "read") throw invalidSettings()
      const { tenant } = response.settings
      this.confirmOwner(entry, tenant, identity.installId, response.revision)
      if (!entry.state.enabled) return entry.state.otherScheduleOwnerSince ? OTHER_SCHEDULE_OWNER : undefined
      const previous = entry.document?.tenant
      // A local edit can re-enable a runner even when the shared revision has not changed.
      const blocked = entry.state.otherScheduleOwnerSince || record(tenant.cloudBackup)?.linked === true || record(tenant.schedule)?.enabled !== true
      if ((blocked && record(entry.local?.tenant.schedule)?.enabled === true) ||
        !equal(tenant.storage, previous?.storage) || !equal(tenant.cloudBackup, previous?.cloudBackup) ||
        !equal(tenant.schedule, previous?.schedule) || !equal(tenant.scheduleOwner, previous?.scheduleOwner)) {
        if (entry.pending && response.revision === entry.revision) return "Paused: waiting to sync changes to this schedule or its storage."
        await this.signedIn(tenantId)
        if (!entry.state.sharing || entry.state.alternate) return
        if (entry.state.phase !== "synced") return this.offlineBlocker(entry)
      }
      if (entry.state.otherScheduleOwnerSince) return OTHER_SCHEDULE_OWNER
      if (record(entry.document?.tenant.cloudBackup)?.linked === true) return "Paused: this tenant uses cloud backups."
      if (record(entry.document?.tenant.schedule)?.enabled !== true) return "Paused: the shared schedule is off."
    } catch {
      return this.offlineBlocker(entry)
    }
  }

  async assertScheduleSave(tenantId: string): Promise<void> {
    const entry = this.tenant(tenantId)
    if (entry.state.alternate) return
    if (entry.state.sharing && !entry.state.enabled) await this.checkOwner(entry)
    this.assertLocalSchedule(tenantId)
  }

  /** Also guard file imports, which apply synchronously after review. */
  assertLocalSchedule(tenantId: string): void {
    const entry = this.tenant(tenantId)
    if (entry.state.alternate) return
    if (entry.state.otherScheduleOwnerSince) {
      throw new Error(`${OTHER_SCHEDULE_OWNER}. ${scheduleOwnerHelp(entry.state.enabled)}`)
    }
    if (entry.state.needsAccess) throw new Error("Check access to the shared setup before enabling the schedule in this profile.")
  }

  /** Recheck a due slot against the server so a previous owner cannot run from a stale revision. */
  async canRunSchedule(tenantId: string, onBlocked?: (reason: string) => void): Promise<boolean> {
    const entry = this.tenant(tenantId)
    tenantId = entry.state.tenantId
    if (!entry.state.sharing || entry.state.alternate) return true
    // A closed-app tick has no renderer startup to validate and adopt the shared document.
    const retryAccess = () => {
      const waiting = entry.state.needsAccess
      return !!(waiting?.storage?.unconfirmed?.length || waiting?.runbook?.unconfirmed?.length)
    }
    // An upload that failed earlier keeps its edits pending with nothing left to send them. Send them
    // first, or the access check below would never run again.
    if (entry.state.enabled && retryAccess() && entry.pending && !entry.controller && !entry.timer) await this.run(entry, "write")
    if (entry.state.enabled && (!entry.document || (retryAccess() && !entry.pending))) await this.signedIn(tenantId)
    if (!entry.state.sharing || entry.state.alternate) return true
    let reason = entry.state.enabled && !entry.document ? this.offlineBlocker(entry) : await this.checkOwner(entry)
    if (!reason && entry.state.enabled && this.deps.linkedCloud?.(tenantId)) reason = "Paused: this tenant uses cloud backups."
    if (!reason) reason = this.azureBackupBlocker(tenantId, entry.state.needsAccess?.storage?.storageAccountName)
    if (reason) onBlocked?.(reason)
    return !reason
  }

  /** Called after settings stores commit. Compare only the hosted document, so other local changes are ignored. */
  localChanged(): void {
    for (const entry of this.tenants.values()) {
      if (!entry.local || !this.deps.account(entry.state.tenantId)) continue
      if (!entry.state.enabled && this.deps.store.get(modeKey(entry.state.tenantId)) !== "enabling") continue
      try {
        const captured = this.deps.capture(entry.state.tenantId)
        if (equal(entry.local, captured)) continue
        // An offline start can still collect edits against the last synced revision. Do
        // not treat that cached document as a fresh schedule or access check.
        const previous = entry.document ?? this.snapshot(entry.state.tenantId)?.document
        if (!previous) continue
        const ruleIds = this.deps.ruleIds?.(entry.state.tenantId)
        const ids = entry.ruleIds && ruleIds ? { before: entry.ruleIds, after: ruleIds } : undefined
        const updated = withEdits(previous, entry.local, captured, undefined, ids)
        if (entry.state.otherScheduleOwnerSince) updated.tenant.schedule = previous.tenant.schedule
        if (entry.state.needsAccess || entry.state.alternate) {
          for (const field of ["storage", "cloudBackup", "schedule"]) {
            if (field in previous.tenant) updated.tenant[field] = previous.tenant[field]
            else delete updated.tenant[field]
          }
        }
        const destinationChanged = !equal(entry.local.tenant.storage, captured.tenant.storage) ||
          !equal(entry.local.tenant.schedule, captured.tenant.schedule) || !equal(entry.local.tenant.cloudBackup, captured.tenant.cloudBackup)
        entry.local = captured
        entry.ruleIds = ruleIds
        if (entry.state.needsAccess && destinationChanged) this.deps.changed(this.state(entry.state.tenantId))
        const unchanged = equal(previous, updated)
        if (!unchanged) {
          if (!entry.pending) entry.base = previous
          entry.document = updated
        }
        this.reviewRetention(entry)
        if (unchanged) continue
        entry.pending = true
        this.saveSnapshot(entry)
        if (!entry.controller && !entry.adminDenied) this.debounce(entry)
      } catch {
        this.fail(entry, new HostedSettingsError("local", "TenuVault could not read the local settings."), "write")
      }
    }
  }

  // Keep the filtered outgoing document, including the remote owner's schedule and any
  // settings that this profile cannot apply. A fresh export would lose those distinctions.
  private saveSnapshot(entry: TenantSync): void {
    const key = snapshotKey(entry.state.tenantId)
    const { revision, document, local, ruleIds, conflicts, inFlight, pending, needsApply, deferredTakeover } = entry
    const value = JSON.stringify({ revision, document, local, ruleIds, conflicts, inFlight, base: pending ? entry.base : undefined, pending, needsApply, deferredTakeover })
    if (this.deps.store.get(key) !== value) this.deps.store.set(key, value)
  }

  private snapshot(tenantId: string): (Pick<TenantSync, "local" | "ruleIds" | "base" | "inFlight" | "conflicts" | "pending" | "needsApply" | "deferredTakeover"> & {
    revision: number
    document: HostedSettingsDocument
  }) | undefined {
    const saved = this.deps.store.get(snapshotKey(tenantId))
    return saved ? JSON.parse(saved) : undefined
  }

  private tenant(value: unknown): TenantSync {
    if (!isGuid(value)) throw new Error("Choose a tenant.")
    const tenantId = value.toLowerCase()
    const previous = this.tenants.get(tenantId)
    if (previous) return previous
    const mode = this.deps.store.get(modeKey(tenantId))
    const entry: TenantSync = { state: {
      tenantId, enabled: mode === "enabled", sharing: mode === "enabled" || mode === "paused", phase: "idle",
      otherScheduleOwnerSince: this.deps.store.get(otherScheduleKey(tenantId)) ?? undefined,
      needsAccess: JSON.parse(this.deps.store.get(accessKey(tenantId)) ?? "null") ?? undefined,
      alternate: this.deps.store.get(alternateKey(tenantId)) === "yes",
    }, pending: false }
    this.tenants.set(tenantId, entry)
    return entry
  }

  private change(entry: TenantSync, patch: Partial<HostedSettingsState>): void {
    Object.assign(entry.state, patch)
    this.deps.changed(this.state(entry.state.tenantId))
  }

  private fail(entry: TenantSync, error: HostedSettingsError, operation: Operation): void {
    entry.retry = operation === "claim" && !entry.state.otherScheduleOwnerSince ? "manual" : operation
    this.change(entry, { phase: "error", error: { kind: error.kind, message: error.message } })
  }

  private cancel(entry: TenantSync): void {
    entry.controller?.abort()
    entry.controller = undefined
    entry.queued?.done()
    entry.queued = undefined
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.retry = undefined
  }

  private debounce(entry: TenantSync): void {
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void this.run(entry, "write")
    }, this.deps.debounceMs ?? 2_000)
    entry.timer.unref?.()
  }

  private async run(entry: TenantSync, operation: Operation): Promise<void> {
    const tenantId = entry.state.tenantId
    const mode = this.deps.store.get(modeKey(tenantId))
    const paused = mode === "paused" || mode === "off"
    if (operation === "owner" && mode !== "paused") return
    if (paused && operation !== "enable" && operation !== "delete" && operation !== "owner") return
    if (entry.controller) {
      if (operation !== "sign-in" && operation !== "delete" && operation !== "manual") return
      if (operation === "sign-in" && entry.queued?.operation === "delete") return
      if (operation === "manual" && entry.queued) return
      return new Promise<void>((done) => {
        entry.queued?.done()
        entry.queued = { operation, done }
      })
    }
    if (operation === "write" && (!entry.pending || !entry.state.enabled)) return
    if (operation === "claim" && (!entry.state.enabled || !entry.state.otherScheduleOwnerSince || !entry.document?.tenant.schedule || entry.revision === undefined)) return
    clearTimeout(entry.timer)
    entry.timer = undefined
    const controller = new AbortController()
    entry.controller = controller
    const account = this.deps.account(tenantId)
    const current = () => !controller.signal.aborted && this.deps.account(tenantId) === account
    const assertCurrent = () => { if (!account || !current()) throw signInError() }
    this.change(entry, { phase: "syncing", error: undefined, notice: undefined })
    let succeeded = false
    try {
      assertCurrent()
      if ((entry.state.enabled || mode === "enabling") && !entry.document && !entry.local) {
        const saved = this.snapshot(tenantId)
        if (saved) {
          entry.conflicts = saved.conflicts
          entry.inFlight = saved.inFlight
          entry.deferredTakeover = saved.deferredTakeover
          entry.needsApply = saved.needsApply
          entry.ruleIds = saved.ruleIds
          entry.local = saved.local ?? this.deps.capture(tenantId)
          entry.revision = saved.revision
          if (saved.pending || mode === "enabling") {
            entry.base = saved.base && retentionOnly(saved.base)
            entry.document = retentionOnly(saved.document)
            entry.pending = saved.pending
            this.reviewRetention(entry)
          }
          this.localChanged()
        }
      }
      const identity = await this.deps.identity(tenantId, current)
      if (!identity) throw signInError()
      const send = async (request: HostedSettingsRequest) => {
        assertCurrent()
        const response = await this.deps.client.request(identity, request, controller.signal)
        assertCurrent()
        entry.adminDenied = false
        return response
      }
      const recoveredSince = (settings: HostedSettingsDocument) => {
        // Use the last adopted copy. An ownership check can already have seen the new owner.
        const previous = scheduleOwner((entry.document ?? this.snapshot(tenantId)?.document)?.tenant.scheduleOwner)
        const owner = scheduleOwner(settings.tenant.scheduleOwner)
        if (owner?.installId !== identity.installId) return
        if (entry.deferredTakeover === owner.since || (previous && previous.installId !== identity.installId)) return owner.since
      }
      const prepareRead = (settings: HostedSettingsDocument) =>
        this.deps.prepare(tenantId, keepRetentionTiers(settings, entry.base ?? entry.document ?? this.snapshot(tenantId)?.document), identity.installId, false, entry.state.alternate, !!recoveredSince(settings))
      const adopt = async (settings: HostedSettingsDocument, revision: number, updatedAt: string, reason: HostedSettingsApplied["reason"]) => {
        const alternate = entry.state.alternate
        let apply = await prepareRead(settings)
        assertCurrent()
        if (alternate !== entry.state.alternate) apply = await prepareRead(settings)
        assertCurrent()
        // An edit can arrive while Azure access is being checked.
        this.localChanged()
        if (entry.pending) return mergePending(settings, revision, updatedAt)
        this.adopt(entry, apply, identity.installId, revision, updatedAt, reason)
      }
      const ownership = (document: HostedSettingsDocument, claim: boolean): HostedSettingsDocument => {
        const tenant = { ...document.tenant }
        if (!tenant.schedule) delete tenant.scheduleOwner
        else if (claim || !scheduleOwner(tenant.scheduleOwner)) {
          tenant.scheduleOwner = { installId: identity.installId, since: new Date().toISOString() }
        }
        // Old snapshots and raw claim retries can still carry profile-wide settings.
        return retentionOnly({ ...document, tenant })
      }
      const mergePending = async (server: HostedSettingsDocument, revision: number, updatedAt: string, claim = false) => {
        if (!entry.base) throw new HostedSettingsError("local", "Shared settings changed. Save a copy of your edits, then turn sync off and on to review the shared settings.")
        // Compare the same filtered representation on both sides, including alert defaults.
        const prepared = await prepareRead(server)
        assertCurrent()
        this.localChanged()
        const conflicts = new Set(entry.needsApply ? entry.conflicts : undefined)
        // A later revision may retain our committed schedule but change unrelated fields.
        // Keep the verified schedule in the snapshot when the next write replaces inFlight.
        const sent = entry.inFlight
        if (sent && revision > sent.expectedRevision && equal(sent.pending.tenant.schedule, sent.outgoing.tenant.schedule) &&
          sameSchedule(sent.outgoing.tenant, server.tenant) &&
          scheduleOwner(server.tenant.scheduleOwner)?.installId === identity.installId) {
          const { schedule, scheduleOwner: owner } = sent.outgoing.tenant
          entry.base = { ...entry.base, tenant: { ...entry.base.tenant, schedule, scheduleOwner: owner } }
        }
        const merged = withEdits(prepared.settings, entry.base, entry.document!, conflicts)
        if (!claim && equal(merged, prepared.settings)) {
          this.adopt(entry, prepared, identity.installId, revision, updatedAt, "conflict", [...conflicts])
          return
        }
        await write(merged, revision, claim, false, [...conflicts])
      }
      const acknowledge = (sent: NonNullable<TenantSync["inFlight"]>, revision: number) => {
        const { outgoing, pending } = sent
        const conflicts = new Set(sent.conflicts)
        // Persist the new base before another access check can yield. A merged upload
        // can contain server changes that were never in the local pending document.
        this.localChanged()
        entry.deferredTakeover = recoveredSince(outgoing)
        const latest = entry.document
        // Creating a schedule assigns this installation as owner in the request itself.
        const before = !pending.tenant.scheduleOwner && scheduleOwner(outgoing.tenant.scheduleOwner)?.installId === identity.installId
          ? { ...pending, tenant: { ...pending.tenant, scheduleOwner: outgoing.tenant.scheduleOwner } } : pending
        entry.document = latest && !equal(pending, latest) ? withEdits(outgoing, before, latest, conflicts) : outgoing
        entry.pending = !equal(outgoing, entry.document)
        entry.base = entry.pending ? outgoing : undefined
        entry.revision = revision
        entry.needsApply = true
        entry.conflicts = [...conflicts]
        entry.inFlight = undefined
        this.saveSnapshot(entry)
        this.confirmOwner(entry, outgoing.tenant, identity.installId, revision)
      }
      const recover = (server: HostedSettingsDocument, revision: number, sent = entry.inFlight) => {
        if (!sent || revision <= sent.expectedRevision || !equal(server, sent.outgoing)) return false
        acknowledge(sent, revision)
        return true
      }
      const reviewSchedule = () => {
        // Try again may refresh the document, but only a new confirmation can move it.
        operation = "manual"
        throw new HostedSettingsError("local", "Shared settings changed. The schedule did not move to this computer. Review the latest schedule before trying again.")
      }
      const write = async (settings: HostedSettingsDocument, revision: number, claim = false, retry = true, conflicts: string[] = entry.needsApply ? entry.conflicts ?? [] : []): Promise<void> => {
        const pending = entry.document ?? settings
        const outgoing = ownership(settings, claim)
        // Validate that the claimed schedule is usable here before taking it from its owner.
        const applyClaim = claim ? await this.deps.prepare(tenantId, outgoing, identity.installId, true) : undefined

        assertCurrent()
        const previous = entry.inFlight
        const sent = { expectedRevision: revision, outgoing, pending, conflicts }
        entry.inFlight = sent
        this.saveSnapshot(entry)
        const response = await send({ action: "write", expectedRevision: revision, settings: outgoing })
        if (response.kind === "conflict") {
          // A delayed commit can land between the retry's read and its write.
          if (recover(response.settings, response.revision) || (previous && recover(response.settings, response.revision, previous))) {
            return adopt(response.settings, response.revision, response.updatedAt, "manual")
          }
          entry.inFlight = undefined
          this.saveSnapshot(entry)
          const latest = response.settings.tenant
          const retryClaim = claim && retry && sameSchedule(settings.tenant, latest)
          if (entry.pending) {
            if (claim && !retryClaim) throw new HostedSettingsError("local", "The schedule did not move. Sync pending changes before trying again.")
            if (!retry) throw new HostedSettingsError("local", "Shared settings changed again. Try syncing your pending changes again.")
            return mergePending(response.settings, response.revision, response.updatedAt, claim)
          }
          await adopt(response.settings, response.revision, response.updatedAt, "conflict")
          if (claim && scheduleOwner(latest.scheduleOwner)?.installId !== identity.installId) {
            if (retryClaim) return write(response.settings, response.revision, true, false)
            reviewSchedule()
          }
        } else if (response.kind === "disabled") {
          this.disabled(entry, response.revision, true)
        } else if (response.kind === "written") {
          entry.inFlight = undefined
          if (applyClaim || !retry || entry.needsApply) {
            acknowledge(sent, response.revision)
            const apply = applyClaim ?? await prepareRead(outgoing)
            assertCurrent()
            this.localChanged()
            if (entry.pending) throw new HostedSettingsError("local", "Local settings changed during sync. Sync again to include the latest edits.")
            this.adopt(entry, apply, identity.installId, response.revision, response.updatedAt, "manual")
            return
          }
          entry.conflicts = undefined
          this.confirmOwner(entry, outgoing.tenant, identity.installId, response.revision)
          if (operation === "enable") {
            this.deps.store.delete(otherScheduleKey(tenantId))
            this.change(entry, { otherScheduleOwnerSince: undefined, needsAccess: undefined })
          }
          this.deps.store.set(modeKey(tenantId), "enabled")
          entry.revision = response.revision
          entry.pending = entry.document !== settings
          entry.base = entry.pending ? outgoing : undefined
          if (!entry.pending && operation === "manual" && entry.state.needsAccess && !entry.state.alternate) {
            await adopt(outgoing, response.revision, response.updatedAt, "manual")
            return
          }
          if (!entry.pending) entry.document = outgoing
          else if (entry.document?.tenant.schedule && outgoing.tenant.scheduleOwner) {
            entry.document.tenant.scheduleOwner = outgoing.tenant.scheduleOwner
          }
          this.saveSnapshot(entry)
          this.change(entry, { enabled: true, sharing: true, phase: "synced", updatedAt: response.updatedAt })
          this.localChanged()
        } else throw invalidSettings()
      }
      if (operation === "owner") {
        const response = await send({ action: "read" })
        if (response.kind === "disabled") this.disabled(entry, response.revision, true)
        else if (response.kind === "read") {
          this.confirmOwner(entry, response.settings.tenant, identity.installId, response.revision)
          this.change(entry, { phase: "idle", notice: entry.state.otherScheduleOwnerSince
            ? "Another computer still owns the schedule." : "You can schedule backups on this computer." })
        } else throw invalidSettings()
      } else if (operation === "delete") {
        const response = await send({ action: "delete" })
        if (response.kind !== "disabled") throw invalidSettings()
        this.disabled(entry, response.revision)
      } else if ((operation === "write" || operation === "claim") && entry.document && entry.revision !== undefined &&
        (!entry.inFlight || (operation === "write" && entry.inFlight.expectedRevision === entry.revision &&
          equal(entry.inFlight.outgoing, entry.document)))) {
        await write(entry.document, entry.revision, operation === "claim")
      } else {
        const reviewed = operation === "claim" ? entry.document?.tenant : undefined
        const response = await send({ action: "read" })
        if (response.kind !== "read" && response.kind !== "disabled") throw invalidSettings()
        this.localChanged()
        if (operation === "enable" && response.kind === "disabled" && response.revision === 0) {
          // Track edits during the first upload, even across a lost reply and restart.
          this.deps.store.set(modeKey(tenantId), "enabling")
          entry.revision = response.revision
          entry.local = entry.document = this.deps.capture(tenantId)
          entry.ruleIds = this.deps.ruleIds?.(tenantId)
          await write(entry.document, response.revision)
        } else if (response.kind === "disabled") {
          this.disabled(entry, response.revision, entry.state.sharing)
        } else if (recover(response.settings, response.revision)) {
          await adopt(response.settings, response.revision, response.updatedAt, "manual")
        } else if (entry.pending && entry.document) {
          if (entry.revision === response.revision) await write(entry.document, response.revision)
          else await mergePending(response.settings, response.revision, response.updatedAt)
        } else {
          await adopt(response.settings, response.revision, response.updatedAt, operation === "sign-in" ? "sign-in" : "manual")
        }
        if (reviewed && entry.document && entry.revision !== undefined &&
          scheduleOwner(entry.document.tenant.scheduleOwner)?.installId !== identity.installId) {
          if (!sameSchedule(reviewed, entry.document.tenant)) reviewSchedule()
          await write(entry.document, entry.revision, true)
        }
      }
      entry.retry = undefined
      succeeded = true
    } catch (error) {
      if (entry.controller === controller) {
        if (error instanceof HostedSettingsError && error.kind === "not-licensed") {
          this.change(entry, { phase: "not-available", notice: error.message })
        } else if (error instanceof HostedSettingsError && error.kind === "admin-required") {
          entry.adminDenied = true
          this.fail(entry, error, operation === "write" ? "manual" : operation)
        } else if (operation === "sign-in" && !entry.state.enabled) {
          this.change(entry, { phase: "idle" })
        } else {
          this.fail(entry, error instanceof HostedSettingsError ? error :
            new HostedSettingsError("local", "TenuVault could not apply the shared settings on this computer."), operation)
        }
      }
    } finally {
      if (entry.controller === controller) {
        entry.controller = undefined
        const queued = entry.queued
        entry.queued = undefined
        if (queued) await this.run(entry, queued.operation).finally(queued.done)
        else if (succeeded && entry.pending) this.debounce(entry)
      }
    }
  }

  private disabled(entry: TenantSync, revision: number, stopped = false): void {
    const key = modeKey(entry.state.tenantId)
    if (this.deps.store.get(key) === "paused") this.deps.store.set(key, "off")
    else this.deps.store.delete(key)
    this.deps.clearSkipped(entry.state.tenantId)
    this.deps.store.delete(ownershipKey(entry.state.tenantId))
    this.deps.store.delete(validatedStorageKey(entry.state.tenantId))
    this.deps.store.delete(otherScheduleKey(entry.state.tenantId))
    this.deps.store.delete(accessKey(entry.state.tenantId))
    this.deps.store.delete(snapshotKey(entry.state.tenantId))
    this.deps.store.delete(alternateKey(entry.state.tenantId))
    this.deps.store.delete(keptRetentionKey(entry.state.tenantId))
    entry.revision = revision
    entry.pending = false
    entry.needsApply = undefined
    entry.deferredTakeover = undefined
    entry.inFlight = entry.conflicts = undefined
    entry.base = entry.local = entry.document = undefined
    this.change(entry, { enabled: false, sharing: false, phase: "idle", retentionReview: undefined, updatedAt: undefined, otherScheduleOwnerSince: undefined, needsAccess: undefined, alternate: false, notice: stopped ? "Sharing was stopped for this tenant" : undefined })
  }

  private adopt(entry: TenantSync, apply: Awaited<ReturnType<Deps["prepare"]>>, installId: string, revision: number, updatedAt: string, reason: HostedSettingsApplied["reason"], conflicts?: string[]): void {
    // A retry or restart can apply an already acknowledged revision again.
    entry.conflicts = conflicts ?? (entry.revision === revision ? entry.conflicts : undefined)
    const notice = entry.conflicts?.length ? `Another admin changed ${entry.conflicts.join(", ")} at the same time. Your change was not shared.` : undefined
    const tenantId = entry.state.tenantId
    const { result, settings, needsAccess, deferredTakeover } = apply()
    entry.deferredTakeover = deferredTakeover
    const waiting = entry.state.alternate ? entry.state.needsAccess : needsAccess
    const key = validatedStorageKey(tenantId)
    const storage = settings.tenant.storage
    if (!entry.state.alternate && storage && !waiting) this.deps.store.set(key, canonicalJson(storage))
    else if (waiting?.storage?.missing.length || waiting?.runbook?.missing.length || this.deps.store.get(key) !== canonicalJson(storage)) {
      this.deps.store.delete(key)
    }
    if (waiting) this.deps.store.set(accessKey(tenantId), JSON.stringify(waiting))
    else this.deps.store.delete(accessKey(tenantId))
    this.deps.store.set(modeKey(tenantId), "enabled")
    // An older version does not know monthly and yearly copies and leaves them out when it saves. Its edit did not
    // turn them off, so the next change from here shares them again.
    const last = entry.document ?? this.snapshot(tenantId)?.document
    const { retentionDays: _days, ...copies } = last ? sharedPreferences(last) : {}
    if (Object.keys(copies).length) settings.app.preferences = { ...copies, ...record(settings.app.preferences) }
    entry.base = undefined
    entry.document = settings
    entry.inFlight = undefined
    const adopted = Object.entries(sharedPreferences(settings)).filter(([key]) => result.items.some(item => item.id === `app:${key}` && item.outcome === "applied"))
    this.refreshLocalCopies(entry, Object.fromEntries(adopted))
    entry.revision = revision
    entry.pending = false
    entry.needsApply = undefined
    this.saveSnapshot(entry)
    this.confirmOwner(entry, settings.tenant, installId, revision)
    this.change(entry, {
      enabled: true, sharing: true, phase: "synced", notice, updatedAt, needsAccess: waiting,
    })
    if (result.items.length || reason === "conflict") this.deps.applied({ tenantId, result, reason })
  }
}
