import type { HostedSettingsApplied, HostedSettingsDocument, HostedSettingsState } from "../../shared/hosted-settings"
import { canonicalJson } from "../../shared/notifications/envelope"
import { isGuid } from "../../shared/security"
import type { TransferApplyResult } from "../../shared/settings-transfer"
import type { KeyValueStore } from "../storage/secure-store"
import { HostedSettingsError, invalidSettings, record, signInError, type HostedSettingsClient, type HostedSettingsIdentity, type HostedSettingsRequest } from "./client"

interface Deps {
  store: KeyValueStore
  client: Pick<HostedSettingsClient, "request">
  account: (tenantId: string) => string | null
  identity: (tenantId: string, current: () => boolean) => Promise<HostedSettingsIdentity | null>
  capture: (tenantId: string) => HostedSettingsDocument
  apply: (tenantId: string, settings: HostedSettingsDocument) => { result: TransferApplyResult; settings: HostedSettingsDocument }
  changed: (state: HostedSettingsState) => void
  applied: (event: HostedSettingsApplied) => void
  debounceMs?: number
}

type Operation = "sign-in" | "manual" | "enable" | "write" | "delete"

interface TenantSync {
  state: HostedSettingsState
  revision?: number
  local?: HostedSettingsDocument
  document?: HostedSettingsDocument
  pending: boolean
  retry?: Operation
  controller?: AbortController
  requestAccount?: string | null
  timer?: ReturnType<typeof setTimeout>
}

const modeKey = (tenantId: string) => `hostedSettings.mode.${tenantId}`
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
    if (entry.controller && entry.requestAccount !== this.deps.account(tenantId)) this.cancel(entry)
    return this.run(entry, "sign-in")
  }

  signedOut(tenantId: string): void {
    const entry = this.tenants.get(tenantId.toLowerCase())
    if (!entry) return
    this.cancel(entry)
    entry.pending = false
    entry.local = entry.document = undefined
    if (entry.state.enabled) this.fail(entry, signInError(), "sign-in")
  }

  setEnabled(tenantId: unknown, enabled: unknown): Promise<void> {
    const entry = this.tenant(tenantId)
    if (enabled === true) return entry.state.enabled ? Promise.resolve() : this.run(entry, "enable")
    if (enabled !== false) throw new Error("Choose whether to sync settings.")
    this.deps.store.set(modeKey(entry.state.tenantId), entry.state.sharing ? "paused" : "off")
    this.cancel(entry)
    entry.pending = false
    entry.local = entry.document = undefined
    this.change(entry, { enabled: false, phase: "idle", error: undefined })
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

  /** Called after settings stores commit. Compare only the hosted document, so other local changes are ignored. */
  localChanged(): void {
    for (const entry of this.tenants.values()) {
      if (!entry.state.enabled || !entry.local || !entry.document || !this.deps.account(entry.state.tenantId)) continue
      try {
        const captured = this.deps.capture(entry.state.tenantId)
        if (equal(entry.local, captured)) continue
        entry.document = withEdits(entry.document, entry.local, captured)
        entry.local = captured
        entry.pending = true
        if (!entry.controller) this.debounce(entry)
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
    const entry: TenantSync = { state: { tenantId, enabled: mode === "enabled", sharing: mode === "enabled" || mode === "paused", phase: "idle" }, pending: false }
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
    if (entry.controller || (operation === "write" && (!entry.pending || !entry.state.enabled))) return
    clearTimeout(entry.timer)
    entry.timer = undefined
    const controller = new AbortController()
    entry.controller = controller
    const account = this.deps.account(tenantId)
    entry.requestAccount = account
    const current = () => !controller.signal.aborted && this.deps.account(tenantId) === account
    const assertCurrent = () => { if (!account || !current()) throw signInError() }
    this.change(entry, { phase: "syncing", error: undefined })
    let succeeded = false
    try {
      assertCurrent()
      const identity = await this.deps.identity(tenantId, current)
      if (!identity) throw signInError()
      const send = async (request: HostedSettingsRequest) => {
        assertCurrent()
        const response = await this.deps.client.request(identity, request, controller.signal)
        assertCurrent()
        return response
      }
      const write = async (settings: HostedSettingsDocument, revision: number) => {
        const response = await send({ action: "write", expectedRevision: revision, settings })
        if (response.kind === "conflict") {
          this.adopt(entry, response.settings, response.revision, response.updatedAt, "conflict")
        } else if (response.kind === "written") {
          this.deps.store.set(modeKey(tenantId), "enabled")
          entry.revision = response.revision
          entry.pending = entry.document !== settings
          this.change(entry, { enabled: true, sharing: true, phase: "synced", updatedAt: response.updatedAt })
          this.localChanged()
        } else throw invalidSettings()
      }
      if (operation === "delete") {
        const response = await send({ action: "delete" })
        if (response.kind !== "disabled") throw invalidSettings()
        this.disabled(entry, response.revision)
      } else if (operation === "write" && entry.document && entry.revision !== undefined) {
        await write(entry.document, entry.revision)
      } else {
        const response = await send({ action: "read" })
        if (response.kind !== "read" && response.kind !== "disabled") throw invalidSettings()
        this.localChanged()
        if (operation === "enable") {
          entry.local = entry.document = this.deps.capture(tenantId)
          await write(entry.document, response.revision)
        } else if (response.kind === "disabled") {
          this.disabled(entry, response.revision)
        } else if (operation === "manual" && entry.pending && entry.revision === response.revision && entry.document) {
          await write(entry.document, response.revision)
        } else {
          const reason = entry.pending ? "conflict" : operation === "sign-in" ? "sign-in" : "manual"
          this.adopt(entry, response.settings, response.revision, response.updatedAt, reason)
        }
      }
      entry.retry = undefined
      succeeded = true
    } catch (error) {
      if (entry.controller === controller) {
        this.fail(entry, error instanceof HostedSettingsError ? error :
          new HostedSettingsError("local", "TenuVault could not apply the shared settings on this computer."), operation)
      }
    } finally {
      if (entry.controller === controller) {
        entry.controller = undefined
        if (succeeded && entry.pending) this.debounce(entry)
      }
    }
  }

  private disabled(entry: TenantSync, revision: number): void {
    const key = modeKey(entry.state.tenantId)
    if (this.deps.store.get(key) === "paused") this.deps.store.set(key, "off")
    else this.deps.store.delete(key)
    entry.revision = revision
    entry.pending = false
    entry.local = entry.document = undefined
    this.change(entry, { enabled: false, sharing: false, phase: "idle", updatedAt: undefined })
  }

  private adopt(entry: TenantSync, incoming: HostedSettingsDocument, revision: number, updatedAt: string, reason: HostedSettingsApplied["reason"]): void {
    const tenantId = entry.state.tenantId
    this.localChanged()
    const { result, settings } = this.deps.apply(tenantId, incoming)
    // An app-wide change from a pull must never schedule a push to any tenant.
    for (const other of this.tenants.values()) {
      if (other.local) other.local = this.deps.capture(other.state.tenantId)
    }
    this.deps.store.set(modeKey(tenantId), "enabled")
    entry.local = this.deps.capture(tenantId)
    entry.document = settings
    entry.revision = revision
    entry.pending = false
    this.change(entry, { enabled: true, sharing: true, phase: "synced", updatedAt })
    if (result.items.length || reason === "conflict") this.deps.applied({ tenantId, result, reason })
  }
}
