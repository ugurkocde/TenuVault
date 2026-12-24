import { vi } from "vitest"
import { TenantConnections } from "../src/main/auth/tenant-connections"
import { BackupScheduler } from "../src/main/backup/scheduler"
import { BackupScopes } from "../src/main/backup/scopes"
import { rulesOf } from "../src/main/features/notifications/service"
import { HostedSettingsClient, invalidSettings } from "../src/main/hosted-settings/client"
import { HostedSettingsSync } from "../src/main/hosted-settings/service"
import { PdfBrandingStore, validateBranding } from "../src/main/pdf-branding"
import { Preferences } from "../src/main/preferences"
import { ModuleSettings } from "../src/main/services/settings"
import { InvalidHostedDocument, SettingsTransfer } from "../src/main/settings-transfer/service"
import type { HostedSettingsDocument, SharedAccessCheck } from "../src/shared/hosted-settings"
import type { AppearanceSetting } from "../src/shared/settings-transfer"
import { fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"
import { memoryStore } from "./helpers"

export const BASE = "https://settings.example.test"
export const DATE = "2026-12-01T10:00:00Z"
export const INSTALL = "00000000-1111-4222-8333-000000000001"
export const OTHER_INSTALL = "00000000-1111-4222-8333-000000000002"
export const PROOF = { installId: INSTALL, os: "win32", appVersion: "1.0", publicClientProof: "proof", tenantIdHash: "hash" }
export const rule = { title: "Backup alerts", enabled: true, eventTypes: ["backup.failed"], minSeverity: "warning", mode: "immediate", channels: [{ kind: "webhook", title: "Local destination" }] }
export const shared = (days = 90): HostedSettingsDocument => ({
  app: { appearance: "dark", preferences: { retentionDays: days, keepRunningInTray: false, autoUpdate: false }, pdfBranding: { companyName: "Example branding" } },
  tenant: { services: { conditionalAccess: { enabled: true } }, backupScope: { excluded: ["DeviceConfigurations"] }, notifications: { rules: [rule] } },
})
export const read = (settings: HostedSettingsDocument, revision = 2) => Response.json({ enabled: true, revision, updatedAt: DATE, settings })
export const disabled = () => Response.json({ enabled: false, revision: 0, updatedAt: null, settings: null })
export const written = (revision: number) => Response.json({ revision, updatedAt: DATE })
export const conflict = (settings: HostedSettingsDocument | null, revision: number) => Response.json({
  error: "revision_conflict", revision, updatedAt: settings ? DATE : null, settings,
}, { status: 409 })
export const schedule = { enabled: true, frequency: "weekly" as const, time: "03:00", weekday: 1, timeZone: "UTC" }
export const owned = (installId = OTHER_INSTALL) => ({
  ...shared(), tenant: { ...shared().tenant, schedule, scheduleOwner: { installId, since: DATE } },
})

export function profile(managed = false) {
  const store = memoryStore()
  const preferences = new Preferences(store)
  const modules = new ModuleSettings(store)
  const scopes = new BackupScopes(store)
  const branding = new PdfBrandingStore(store, () => { throw new Error("No image expected") })
  const notifications = fakeDeps({ plans: { [TENANT_A]: "pro", [TENANT_B]: "pro" } })
  let now = new Date("2026-12-07T01:00:00Z")
  const run = vi.fn(async () => ({ status: "Completed" as const, message: "" }))
  const skipped = vi.fn()
  let mayRun = async (_tenant: string, _blocked: (reason: string) => void) => true
  const scheduler = new BackupScheduler(store, run, undefined, () => now, undefined, undefined, undefined, undefined, undefined, (tenant, blocked) => mayRun(tenant, blocked), skipped)
  const schedules = { list: () => scheduler.stored(), set: vi.fn((input: Parameters<typeof scheduler.set>[0], _hosted: boolean, takeover?: Parameters<typeof scheduler.set>[1]) => scheduler.set(input, takeover)),
    pause: (input: Parameters<typeof scheduler.set>[0]) => { scheduler.set(input) }, remove: (id: string) => scheduler.remove(id) }
  const connections = new TenantConnections({ store, signIn: {}, coverage: () => [] })
  const access = {
    storage: vi.fn(async (): Promise<SharedAccessCheck | void> => {}),
    runbook: vi.fn(async () => {}),
    saveProfiles: (raw: string) => connections.saveProfiles(raw),
  }
  const plan = vi.fn((): "pro" | "community" => "pro")
  const transfer = new SettingsTransfer({
    store, preferences, modules, scopes, notifications, schedules, hostedAccess: access, activeProfiles: () => connections.activeProfiles(),
    autoUpdateManaged: () => managed,
    branding: { get: () => branding.get(), set: (value) => branding.set(value), clear: () => branding.clear(), available: () => true, validate: validateBranding, prepare: (value) => branding.prepare(value), savePrepared: (value) => branding.savePrepared(value) },
    plan, appVersion: "1.0",
  })
  let appearance: AppearanceSetting = "system"
  return {
    plan, store, preferences, modules, scopes, schedules, branding, notifications, transfer, access, scheduler, run, skipped,
    gate: (check: typeof mayRun) => { mayRun = check },
    advance: (at = "2026-12-07T04:00:00Z") => { now = new Date(at) },
    capture: (id: string) => transfer.exportHosted(id),
    prepare: async (id: string, input: HostedSettingsDocument, installId: string, claim?: boolean, alternate?: boolean, takeover?: boolean) => {
      try {
        const apply = await transfer.prepareHosted(id, input, appearance, installId, claim, alternate, takeover)
        return Object.assign(() => {
          const applied = apply()
          appearance = applied.result.appearance ?? appearance
          return applied
        }, { settings: apply.settings })
      } catch (error) {
        if (error instanceof InvalidHostedDocument) throw invalidSettings()
        throw error
      }
    },
  }
}

export function signedInProfile(fetch: typeof globalThis.fetch, managed = false, installId = INSTALL) {
  const local = profile(managed)
  const accounts = new Map<string, string>()
  const changed = vi.fn()
  const applied = vi.fn()
  const sync = new HostedSettingsSync({
    store: local.store,
    clearSkipped: tenant => local.scheduler.clearSkipped(tenant),
    setRetention: (retentionDays) => local.preferences.set({ retentionDays }),
    client: new HostedSettingsClient(BASE, fetch),
    account: (id) => accounts.get(id) ?? null,
    identity: async (id) => ({ ...PROOF, installId, publicClientProof: accounts.get(id) ?? "" }),
    ruleIds: tenant => rulesOf(local.notifications, tenant).map(rule => rule.id),
    capture: local.capture, prepare: local.prepare, linkedCloud: (tenant) => local.transfer.linkedCloud(tenant), changed, applied,
  })
  local.gate((tenant, blocked) => sync.canRunSchedule(tenant, blocked))
  return { ...local, sync, accounts, changed, applied }
}

export function coldStart(local: ReturnType<typeof signedInProfile>, fetch: typeof globalThis.fetch) {
  // A new process: the same persisted store, a fresh sync object, and no renderer "ready" event or sign-in.
  const cold = new HostedSettingsSync({
    store: local.store,
    clearSkipped: tenant => local.scheduler.clearSkipped(tenant),
    setRetention: (retentionDays) => local.preferences.set({ retentionDays }),
    client: new HostedSettingsClient(BASE, fetch),
    account: (id) => local.accounts.get(id) ?? null,
    identity: async (id) => ({ ...PROOF, publicClientProof: local.accounts.get(id) ?? "" }),
    ruleIds: tenant => rulesOf(local.notifications, tenant).map(rule => rule.id),
    capture: local.capture, prepare: local.prepare, linkedCloud: (tenant) => local.transfer.linkedCloud(tenant), changed: vi.fn(), applied: local.applied,
  })
  local.gate((tenant, blocked) => cold.canRunSchedule(tenant, blocked))
  return cold
}

// The server applies compare-and-set writes and can lose the response after commit.
export function settingsServer(initial: HostedSettingsDocument | null, upload: (commit: () => number) => Promise<void>) {
  let revision = initial ? 2 : 0
  let document = initial
  let staleRead = false
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") {
      if (staleRead && initial) {
        staleRead = false
        return read(initial, 2)
      }
      return document ? read(document, revision) : disabled()
    }
    if (revision !== req.expectedRevision) return conflict(document, revision)
    await upload(() => {
      document = req.settings
      return ++revision
    })
    return written(revision)
  }
  return {
    fetch, current: () => document,
    delayCommitUntilWrite: () => { staleRead = true },
    replace: (doc: HostedSettingsDocument) => { revision++; document = doc },
  }
}

export function serverFixture(initial: HostedSettingsDocument, lost = false, holdAt = 4) {
  let release!: () => void
  let notify!: () => void
  const started = new Promise<void>(r => { notify = r })
  const held = new Promise<void>(r => { release = r })
  const server = settingsServer(initial, async commit => {
    if (commit() === holdAt) {
      notify()
      await held
      if (lost) throw new DOMException("Timed out", "TimeoutError")
    }
  })
  const p = signedInProfile(server.fetch)
  p.accounts.set(TENANT_A, "a")
  return { ...server, p, started, release, current: () => server.current()! }
}
