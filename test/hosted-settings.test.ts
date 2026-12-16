import { generateKeyPairSync } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BackupScopes } from "../src/main/backup/scopes"
import { DOMAINS } from "../src/main/features/domains"
import { rulesOf } from "../src/main/features/notifications/service"
import { HostedSettingsClient } from "../src/main/hosted-settings/client"
import { HostedSettingsSync } from "../src/main/hosted-settings/service"
import { LicenseService } from "../src/main/license/service"
import { PdfBrandingStore, validateBranding } from "../src/main/pdf-branding"
import { Preferences } from "../src/main/preferences"
import { ModuleSettings } from "../src/main/services/settings"
import { SettingsTransfer } from "../src/main/settings-transfer/service"
import { TENUVAULT_CLIENT_ID } from "../src/shared/tenant-connection"
import type { HostedSettingsDocument } from "../src/shared/hosted-settings"
import type { AppearanceSetting } from "../src/shared/settings-transfer"
import { fakeDeps, seedRecords, TENANT_A, TENANT_B } from "./feature-helpers"
import { memoryStore } from "./helpers"

const BASE = "https://settings.example.test"
const DATE = "2026-12-01T10:00:00Z"
const PROOF = { installId: "install", os: "win32", appVersion: "1.0", publicClientProof: "proof", tenantIdHash: "hash" }
const rule = { title: "Backup alerts", enabled: true, eventTypes: ["backup.failed"], minSeverity: "warning", mode: "immediate", channels: [{ kind: "webhook", title: "Local destination" }] }
const shared = (days = 90): HostedSettingsDocument => ({
  app: { appearance: "dark", preferences: { retentionDays: days, keepRunningInTray: false, autoUpdate: false }, pdfBranding: { companyName: "Example branding" } },
  tenant: { services: { conditionalAccess: { enabled: true } }, backupScope: { excluded: ["DeviceConfigurations"] }, notifications: { rules: [rule] } },
})
const read = (settings: HostedSettingsDocument, revision = 2) => Response.json({ enabled: true, revision, updatedAt: DATE, settings })
const disabled = () => Response.json({ enabled: false, revision: 0, updatedAt: null, settings: null })
const written = (revision: number) => Response.json({ revision, updatedAt: DATE })

function profile(managed = false) {
  const store = memoryStore()
  const preferences = new Preferences(store)
  const modules = new ModuleSettings(store)
  const scopes = new BackupScopes(store)
  const branding = new PdfBrandingStore(store, () => { throw new Error("No image expected") })
  const notifications = fakeDeps({ plans: { [TENANT_A]: "pro", [TENANT_B]: "pro" } })
  const schedules = { list: vi.fn(() => []), set: vi.fn() }
  const transfer = new SettingsTransfer({
    store, preferences, modules, scopes, notifications, schedules,
    autoUpdateManaged: () => managed,
    branding: { get: () => branding.get(), set: (value) => branding.set(value), clear: () => branding.clear(), available: () => true, validate: validateBranding },
    plan: () => "pro", appVersion: "1.0",
  })
  let appearance: AppearanceSetting = "system"
  return {
    store, preferences, modules, scopes, schedules, branding, notifications, transfer,
    capture: (id: string) => transfer.exportHosted(id, appearance),
    apply: (id: string, input: HostedSettingsDocument) => {
      const applied = transfer.applyHosted(id, input, appearance)
      appearance = applied.result.appearance ?? appearance
      return applied
    },
  }
}

function signedInProfile(fetch: typeof globalThis.fetch, managed = false) {
  const local = profile(managed)
  const accounts = new Map<string, string>()
  const changed = vi.fn()
  const applied = vi.fn()
  const sync = new HostedSettingsSync({
    store: local.store,
    client: new HostedSettingsClient(BASE, fetch),
    account: (id) => accounts.get(id) ?? null,
    identity: async (id) => ({ ...PROOF, publicClientProof: accounts.get(id) ?? "" }),
    capture: local.capture, apply: local.apply, changed, applied,
  })
  return { ...local, sync, accounts, changed, applied }
}

afterEach(() => vi.useRealTimers())

describe("the hosted settings client", () => {
  it("only sends the allowed proof and installation fields with the action", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => disabled())
    const client = new HostedSettingsClient(BASE, fetch)
    const proof = { ...PROOF, tenantId: TENANT_A }
    const signal = new AbortController().signal
    expect(await client.request(proof, { action: "read" }, signal)).toEqual({ kind: "disabled", revision: 0 })
    expect(fetch.mock.calls[0]?.[0]).toBe(`${BASE}/api/desktop-settings`)
    const init = fetch.mock.calls[0]?.[1]
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { "Content-Type": "application/json" } })
    expect(JSON.parse(String(init?.body))).toEqual({ ...PROOF, action: "read" })
    const { publicClientProof: _removed, ...metadata } = PROOF
    await client.request({ ...metadata, idToken: "own proof" }, { action: "delete" }, signal)
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ ...metadata, idToken: "own proof", action: "delete" })
  })

  it("uses the licensing token provider, installation ID and tenant hash for both client types", async () => {
    const store = memoryStore()
    const { publicKey } = generateKeyPairSync("ed25519")
    const clientId = (id: string) => id === TENANT_A ? TENUVAULT_CLIENT_ID : TENANT_B
    const proof = (tid: string) => `header.${Buffer.from(JSON.stringify({ tid })).toString("base64url")}.signature`
    const idToken = vi.fn(async (id: string) => proof(id))
    const license = new LicenseService({
      store, persist: false, publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      apiBase: BASE, appVersion: "1.0", platform: "win32", clientId, idToken,
      fetch: async () => Response.json({ organizationLicenses: { tenantIdHashes: true } }),
    })
    expect(await license.hostedSettingsIdentity(TENANT_A, () => true)).toEqual({
      publicClientProof: proof(TENANT_A), tenantIdHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      installId: store.get("license.installId"), os: "win32", appVersion: "1.0",
    })
    expect(await license.hostedSettingsIdentity(TENANT_B, () => true)).toEqual({
      idToken: proof(TENANT_B), tenantIdHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      installId: store.get("license.installId"), os: "win32", appVersion: "1.0",
    })
    idToken.mockResolvedValueOnce(proof(TENANT_B))
    expect(await license.hostedSettingsIdentity(TENANT_A, () => true)).toBeNull()
  })

  it.each([[400, "invalid"], [401, "sign-in"], [413, "too-large"], [503, "unavailable"], [0, "offline"]])("classifies HTTP %s or offline", async (status, kind) => {
    const client = new HostedSettingsClient(BASE, async () => {
      if (!status) throw new TypeError("fetch failed")
      return Response.json({}, { status })
    })
    await expect(client.request(PROOF, { action: "read" }, new AbortController().signal)).rejects.toMatchObject({ kind })
  })
})

describe("hosted sync", () => {
  it("discovers and applies shared settings once after sign-in to a fresh OS profile", async () => {
    const settings = shared()
    Object.assign(settings.app.preferences!, { startAtLogin: true, nightlyUpdates: true, closedAppBackups: false })
    Object.assign(settings.tenant, {
      tenantId: TENANT_B,
      connection: { clientId: TENANT_B, clientSecret: "private" },
      schedule: { frequency: "daily", enabled: true },
      cloudBackup: { automationAccount: "private" },
      notifications: { channels: [{ url: "https://secret.example.test" }], rules: [{ ...rule, token: "secret", channels: [{ ...rule.channels[0], url: "https://secret.example.test", password: "secret" }] }] },
    })
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => read(settings))
    const local = signedInProfile(fetch, true)
    expect(local.store.values.size).toBe(0)
    expect(local.notifications.store.values.size).toBe(0)
    local.accounts.set(TENANT_A, "a-proof")
    await local.sync.signedIn(TENANT_A)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: true, sharing: true, phase: "synced", updatedAt: DATE })
    expect(local.preferences.get()).toMatchObject({ retentionDays: 90, keepRunningInTray: false, autoUpdate: true, startAtLogin: false, nightlyUpdates: false, closedAppBackups: true })
    expect(local.modules.selection(TENANT_A).services).toContain("conditionalAccess")
    expect(local.modules.selection(TENANT_B).services).not.toContain("conditionalAccess")
    expect(local.scopes.get(TENANT_A).scope.excluded).toEqual(["DeviceConfigurations"])
    expect(local.capture(TENANT_A).app.appearance).toBe("dark")
    expect(local.branding.get()).toEqual({ companyName: "Example branding" })
    expect(local.schedules.set).not.toHaveBeenCalled()
    expect(local.store.get("renderer.tenuvault_tenants")).toBeNull()
    expect(local.store.get(`renderer.tenuvault_cloud_backup_${TENANT_A}`)).toBeNull()
    expect(rulesOf(local.notifications, TENANT_A)[0]).toMatchObject({ title: rule.title, enabled: false, channelIds: [] })
    expect(JSON.stringify(rulesOf(local.notifications, TENANT_A))).not.toMatch(/secret|password|token|url/)
    expect(local.applied).toHaveBeenCalledWith(expect.objectContaining({ reason: "sign-in", tenantId: TENANT_A }))
  })

  it("publishes only allowed settings and matches references without sending notification destinations", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => disabled()).mockImplementationOnce(async () => written(1))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "a-proof")
    local.preferences.set({ startAtLogin: true, nightlyUpdates: true, closedAppBackups: false, retentionDays: 60 })
    const [channel] = seedRecords(local.notifications, DOMAINS.notificationChannels, TENANT_A, [{
      kind: "webhook", title: "Local destination", url: "https://secret.example.test", password: "private", token: "private", apiKey: "private",
    }])
    seedRecords(local.notifications, DOMAINS.notificationRules, TENANT_A, [{
      ...rule, channelIds: [channel!.id], url: "https://secret.example.test", token: "private",
    }])
    local.store.set("renderer.tenuvault_tenants", JSON.stringify([{ name: "Example", credentials: { tenantId: TENANT_A, appId: TENANT_B, clientSecret: "private" }, resources: { storageAccountName: "private" } }]))
    local.store.set(`renderer.tenuvault_cloud_backup_${TENANT_A}`, JSON.stringify({ automationAccount: "private" }))
    await local.sync.setEnabled(TENANT_A, true)
    const payload = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))
    expect(payload).toMatchObject({ action: "write", expectedRevision: 0, publicClientProof: "a-proof", settings: {
      app: { preferences: { retentionDays: 60 } }, tenant: { notifications: { rules: [{ channels: rule.channels }] } },
    } })
    expect(JSON.stringify(payload)).not.toMatch(/tenantId"|private|secret|startAtLogin|nightlyUpdates|closedAppBackups|connection|schedule|cloudBackup|clientId/)
    expect(local.schedules.list).not.toHaveBeenCalled()
  })

  it("applies the 409 winner, replaces stale alert rules and sends no second write", async () => {
    vi.useFakeTimers()
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(shared()))
      .mockImplementationOnce(async () => Response.json({ error: "revision_conflict", revision: 3, updatedAt: DATE, settings: { ...shared(120), tenant: { notifications: { rules: [] } } } }, { status: 409 }))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "a-proof")
    await local.sync.signedIn(TENANT_A)
    local.preferences.set({ retentionDays: 100 })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(1999)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({ action: "write", expectedRevision: 2 })
    expect(local.preferences.get().retentionDays).toBe(120)
    expect(rulesOf(local.notifications, TENANT_A)).toEqual([])
    expect(local.applied).toHaveBeenLastCalledWith(expect.objectContaining({ reason: "conflict" }))
  })

  it("keeps local edits and the last good revision during a failed push and retries it", async () => {
    vi.useFakeTimers()
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(shared(), 8))
      .mockImplementationOnce(async () => Response.json({}, { status: 503 }))
      .mockImplementationOnce(async () => written(9))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "a-proof")
    await local.sync.signedIn(TENANT_A)
    local.preferences.set({ retentionDays: 75 })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(2000)
    expect(local.preferences.get().retentionDays).toBe(75)
    expect(local.sync.state(TENANT_A)).toMatchObject({ phase: "error", updatedAt: DATE, error: { kind: "unavailable" } })
    await local.sync.retry(TENANT_A)
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toMatchObject({ action: "write", expectedRevision: 8, settings: { app: { preferences: { retentionDays: 75 } } } })
  })

  it("keeps explicit profile opt-out separate from deleting the shared document", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(shared()))
      .mockImplementationOnce(async () => Response.json({ enabled: false }))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "a-proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.setEnabled(TENANT_A, false)
    await local.sync.signedIn(TENANT_A)
    await local.sync.sync(TENANT_A)
    expect(local.preferences.get().retentionDays).toBe(90)
    expect(fetch).toHaveBeenCalledTimes(1)
    await local.sync.stopSharing(TENANT_A)
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({ action: "delete", publicClientProof: "a-proof" })
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: false, sharing: false, phase: "idle" })
  })

  it("keeps tenant documents separate when another tenant's app preferences are pulled", async () => {
    vi.useFakeTimers()
    const a = shared(70)
    const b = shared(110)
    b.tenant = { services: { entra: { enabled: true } } }
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(a, 2))
      .mockImplementationOnce(async () => read(b, 5))
      .mockImplementationOnce(async () => written(6))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "a-proof")
    local.accounts.set(TENANT_B, "b-proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.signedIn(TENANT_B)
    local.modules.set(TENANT_B, "conditionalAccess", true)
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetch).toHaveBeenCalledTimes(3)
    const payload = JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))
    expect(payload).toMatchObject({ publicClientProof: "b-proof", expectedRevision: 5, settings: { app: { preferences: { retentionDays: 110 } },
      tenant: { services: { conditionalAccess: { enabled: true } } } } })
    expect(payload.settings.tenant.backupScope).toBeUndefined()
    expect(payload.settings.tenant.notifications).toBeUndefined()
  })
})
