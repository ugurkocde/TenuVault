import { SHARED_ACCESS_PAUSE, type HostedSettingsApplied, type HostedSettingsDocument, type HostedSettingsState } from "../../shared/hosted-settings"
import { canonicalJson } from "../../shared/notifications/envelope"
import { isGuid } from "../../shared/security"
import { shorterRetention, type TransferApplyResult } from "../../shared/settings-transfer"
import type { KeyValueStore } from "../storage/secure-store"
import { HostedSettingsError, invalidSettings, record, scheduleOwner, signInError, type HostedSettingsClient, type HostedSettingsIdentity, type HostedSettingsRequest } from "./client"

interface Deps {
  store: KeyValueStore
  client: Pick<HostedSettingsClient, "request">
  account: (tenantId: string) => string | null
  identity: (tenantId: string, current: () => boolean) => Promise<HostedSettingsIdentity | null>
  setRetention: (days: number) => void
  capture: (tenantId: string) => HostedSettingsDocument
  linkedCloud?: (tenantId: string) => boolean
  prepare: (tenantId: string, settings: HostedSettingsDocument, installId: string, claim?: boolean, alternate?: boolean) => Promise<() => {
    result: TransferApplyResult
    settings: HostedSettingsDocument
    needsAccess?: HostedSettingsState["needsAccess"]
  }>
  changed: (state: HostedSettingsState) => void
  applied: (event: HostedSettingsApplied) => void
  debounceMs?: number
}

type Operation = "sign-in" | "manual" | "enable" | "write" | "delete" | "claim"

interface TenantSync {
  state: HostedSettingsState
  revision?: number
  local?: HostedSettingsDocument
  document?: HostedSettingsDocument
  pending: boolean
  adminDenied?: boolean
  retry?: Operation
  controller?: AbortController
  queued?: { operation: Operation; done: () => void }
  timer?: ReturnType<typeof setTimeout>
}

const keptRetentionKey = (tenantId: string) => `hostedSettings.keptRetention.${tenantId}`
const retention = (document?: HostedSettingsDocument) => record(document?.app.preferences)?.retentionDays
const modeKey = (tenantId: string) => `hostedSettings.mode.${tenantId}`
const otherScheduleKey = (tenantId: string) => `hostedSettings.otherScheduleOwnerSince.${tenantId}`
const accessKey = (tenantId: string) => `hostedSettings.access.${tenantId}`
const alternateKey = (tenantId: string) => `hostedSettings.alternate.${tenantId}`
const equal = (before: unknown, after: unknown) => canonicalJson(before) === canonicalJson(after)

/** Copy local edits onto the tenant's document, keeping app settings previously pulled from another tenant out of it. */
function withEdits(document: HostedSettingsDocument, before: HostedSettingsDocument, after: HostedSettingsDocument): HostedSettingsDocument {
  const update = (base: Record<string, unknown>, previous: Record<string, unknown>, next: Record<string, unknown>, merge: readonly string[] = []) => {
    const updated = { ...base }
    for (const [field, value] of Object.entries(next)) {
      if (equal(previous[field], value)) continue
      const nextPart = record(value)
      updated[field] = merge.includes(field) && nextPart
        ? update(record(base[field]) ?? {}, record(previous[field]) ?? {}, nextPart)
        : value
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
    return { ...this.tenant(tenantId).state }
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
    entry.local = entry.document = undefined
    entry.state.retentionReview = undefined
    if (entry.state.enabled) this.fail(entry, signInError(), "sign-in")
  }

  setEnabled(tenantId: unknown, enabled: unknown): Promise<void> {
    const entry = this.tenant(tenantId)
    if (enabled === true) return entry.state.enabled ? Promise.resolve() : this.run(entry, "enable")
    if (enabled !== false) throw new Error("Choose whether to sync settings.")
    this.deps.store.set(modeKey(entry.state.tenantId), entry.state.sharing ? "paused" : "off")
    this.deps.store.delete(accessKey(entry.state.tenantId))
    this.cancel(entry)
    entry.pending = false
    entry.local = entry.document = undefined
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
    this.refreshLocalCopies()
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
  private refreshLocalCopies(adopted?: TenantSync): void {
    for (const other of this.tenants.values()) {
      if (other !== adopted && !other.local) continue
      other.local = this.deps.capture(other.state.tenantId)
      this.reviewRetention(other)
    }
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

  azureBackupBlocker(tenantId: string): string | undefined {
    const entry = this.tenant(tenantId)
    if (!entry.state.alternate && entry.state.needsAccess) return SHARED_ACCESS_PAUSE
    if (!entry.state.alternate && entry.state.enabled && entry.controller && !entry.document) return "Checking access to the shared backup setup. Try again when the check finishes."
  }

  /** Recheck a due slot against the server so a previous owner cannot run from a stale revision. */
  async canRunSchedule(tenantId: string): Promise<boolean> {
    const entry = this.tenant(tenantId)
    tenantId = entry.state.tenantId
    // A closed-app tick has no renderer startup to validate and adopt the shared document.
    if (entry.state.enabled && !entry.state.alternate && !entry.document) {
      await this.signedIn(tenantId)
      if (entry.state.enabled && !entry.document) return false
    }
    const mode = this.deps.store.get(modeKey(tenantId))
    if (mode !== "enabled" && mode !== "paused") return true
    if (entry.state.alternate || this.azureBackupBlocker(tenantId)) return false
    if (this.deps.linkedCloud?.(tenantId)) return false
    const account = this.deps.account(tenantId)
    if (!account) return false
    const current = () => this.deps.account(tenantId) === account
    try {
      const identity = await this.deps.identity(tenantId, current)
      if (!identity || !current()) return false
      const response = await this.deps.client.request(identity, { action: "read" }, AbortSignal.timeout(15_000))
      if (!current()) return false
      if (response.kind === "disabled") return true
      if (response.kind !== "read") return false
      const { tenant } = response.settings
      if (mode === "enabled" && (tenant.storage || tenant.cloudBackup) &&
        (!equal(tenant.storage, entry.document?.tenant.storage) || !equal(tenant.cloudBackup, entry.document?.tenant.cloudBackup))) {
        void this.signedIn(tenantId)
        return false
      }
      if (entry.state.alternate || this.azureBackupBlocker(tenantId)) return false
      const allowed = scheduleOwner(tenant.scheduleOwner)?.installId === identity.installId &&
        record(tenant.schedule)?.enabled === true && record(tenant.cloudBackup)?.linked !== true
      if (!allowed && mode === "enabled") void this.signedIn(tenantId)
      return allowed
    } catch {
      return false
    }
  }

  /** Called after settings stores commit. Compare only the hosted document, so other local changes are ignored. */
  localChanged(): void {
    for (const entry of this.tenants.values()) {
      if (!entry.state.enabled || !entry.local || !entry.document || !this.deps.account(entry.state.tenantId)) continue
      try {
        const captured = this.deps.capture(entry.state.tenantId)
        if (equal(entry.local, captured)) continue
        const previous = entry.document
        const updated = withEdits(previous, entry.local, captured)
        if (entry.state.otherScheduleOwnerSince) updated.tenant.schedule = previous.tenant.schedule
        if (entry.state.needsAccess || entry.state.alternate) {
          for (const field of ["storage", "cloudBackup", "schedule"]) {
            if (field in previous.tenant) updated.tenant[field] = previous.tenant[field]
            else delete updated.tenant[field]
          }
        }
        entry.local = captured
        const unchanged = equal(previous, updated)
        if (!unchanged) entry.document = updated
        this.reviewRetention(entry)
        if (unchanged) continue
        entry.pending = true
        if (!entry.controller && !entry.adminDenied) this.debounce(entry)
      } catch {
        this.fail(entry, new HostedSettingsError("local", "TenuVault could not read the local settings."), "write")
      }
    }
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
    this.deps.changed({ ...entry.state })
  }

  private fail(entry: TenantSync, error: HostedSettingsError, operation: Operation): void {
    entry.retry = operation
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
    if (paused && operation !== "enable" && operation !== "delete") return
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
    const recoveringAdmin = entry.adminDenied
    this.change(entry, { phase: "syncing", error: undefined, notice: undefined })
    let succeeded = false
    try {
      assertCurrent()
      const identity = await this.deps.identity(tenantId, current)
      if (!identity) throw signInError()
      const send = async (request: HostedSettingsRequest) => {
        assertCurrent()
        const response = await this.deps.client.request(identity, request, controller.signal)
        assertCurrent()
        entry.adminDenied = false
        return response
      }
      const adopt = async (settings: HostedSettingsDocument, revision: number, updatedAt: string, reason: HostedSettingsApplied["reason"]) => {
        const alternate = entry.state.alternate
        let apply = await this.deps.prepare(tenantId, settings, identity.installId, false, alternate)
        assertCurrent()
        if (alternate !== entry.state.alternate) apply = await this.deps.prepare(tenantId, settings, identity.installId, false, entry.state.alternate)
        assertCurrent()
        this.adopt(entry, apply, identity.installId, revision, updatedAt, reason)
      }
      const ownership = (document: HostedSettingsDocument, claim: boolean): HostedSettingsDocument => {
        const tenant = { ...document.tenant }
        if (!tenant.schedule) delete tenant.scheduleOwner
        else if (claim || !scheduleOwner(tenant.scheduleOwner)) {
          tenant.scheduleOwner = { installId: identity.installId, since: new Date().toISOString() }
        }
        return { ...document, tenant }
      }
      const write = async (settings: HostedSettingsDocument, revision: number, claim = false) => {
        const outgoing = ownership(settings, claim)
        // Validate that the claimed schedule is usable here before taking it from its owner.
        const applyClaim = claim ? await this.deps.prepare(tenantId, outgoing, identity.installId, true) : undefined

        const response = await send({ action: "write", expectedRevision: revision, settings: outgoing })
        if (response.kind === "conflict") {
          await adopt(response.settings, response.revision, response.updatedAt, "conflict")
        } else if (response.kind === "disabled") {
          this.disabled(entry, response.revision, true)
        } else if (response.kind === "written") {
          if (applyClaim) {
            this.adopt(entry, applyClaim, identity.installId, response.revision, response.updatedAt, "manual")
            return
          }
          if (operation === "enable") {
            this.deps.store.delete(otherScheduleKey(tenantId))
            this.change(entry, { otherScheduleOwnerSince: undefined, needsAccess: undefined })
          }
          this.deps.store.set(modeKey(tenantId), "enabled")
          entry.revision = response.revision
          entry.pending = entry.document !== settings
          if (!entry.pending && operation === "manual" && entry.state.needsAccess && !entry.state.alternate) {
            await adopt(outgoing, response.revision, response.updatedAt, "manual")
            return
          }
          if (!entry.pending) entry.document = outgoing
          else if (entry.document?.tenant.schedule && outgoing.tenant.scheduleOwner) {
            entry.document.tenant.scheduleOwner = outgoing.tenant.scheduleOwner
          }
          this.change(entry, { enabled: true, sharing: true, phase: "synced", updatedAt: response.updatedAt })
          this.localChanged()
        } else throw invalidSettings()
      }
      if (operation === "delete") {
        const response = await send({ action: "delete" })
        if (response.kind !== "disabled") throw invalidSettings()
        this.disabled(entry, response.revision)
      } else if ((operation === "write" || operation === "claim") && entry.document && entry.revision !== undefined) {
        await write(entry.document, entry.revision, operation === "claim")
      } else {
        const response = await send({ action: "read" })
        if (response.kind !== "read" && response.kind !== "disabled") throw invalidSettings()
        this.localChanged()
        if (operation === "enable" && response.kind === "disabled" && response.revision === 0) {
          entry.local = entry.document = this.deps.capture(tenantId)
          await write(entry.document, response.revision)
        } else if (response.kind === "disabled") {
          this.disabled(entry, response.revision, entry.state.sharing)
        } else if ((operation === "manual" || (operation === "sign-in" && recoveringAdmin)) && entry.pending && entry.revision === response.revision && entry.document) {
          await write(entry.document, response.revision)
        } else {
          const reason = entry.pending ? "conflict" : operation === "sign-in" ? "sign-in" : "manual"
          await adopt(response.settings, response.revision, response.updatedAt, reason)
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
    this.deps.store.delete(otherScheduleKey(entry.state.tenantId))
    this.deps.store.delete(accessKey(entry.state.tenantId))
    this.deps.store.delete(alternateKey(entry.state.tenantId))
    this.deps.store.delete(keptRetentionKey(entry.state.tenantId))
    entry.revision = revision
    entry.pending = false
    entry.local = entry.document = undefined
    this.change(entry, { enabled: false, sharing: false, phase: "idle", retentionReview: undefined, updatedAt: undefined, otherScheduleOwnerSince: undefined, needsAccess: undefined, alternate: false, notice: stopped ? "Sharing was stopped for this tenant" : undefined })
  }

  private adopt(entry: TenantSync, apply: Awaited<ReturnType<Deps["prepare"]>>, installId: string, revision: number, updatedAt: string, reason: HostedSettingsApplied["reason"]): void {
    const tenantId = entry.state.tenantId
    this.localChanged()
    const { result, settings, needsAccess } = apply()
    const waiting = entry.state.alternate ? entry.state.needsAccess : needsAccess
    if (waiting) this.deps.store.set(accessKey(tenantId), JSON.stringify(waiting))
    else this.deps.store.delete(accessKey(tenantId))
    this.deps.store.set(modeKey(tenantId), "enabled")
    entry.document = settings
    this.refreshLocalCopies(entry)
    entry.revision = revision
    entry.pending = false
    const owner = scheduleOwner(settings.tenant.scheduleOwner)
    const otherScheduleOwnerSince = owner?.installId !== installId ? owner?.since : undefined
    if (otherScheduleOwnerSince) this.deps.store.set(otherScheduleKey(tenantId), otherScheduleOwnerSince)
    else this.deps.store.delete(otherScheduleKey(tenantId))
    this.change(entry, {
      enabled: true, sharing: true, phase: "synced", updatedAt, needsAccess: waiting,
      otherScheduleOwnerSince,
    })
    if (result.items.length || reason === "conflict") this.deps.applied({ tenantId, result, reason })
  }
}
