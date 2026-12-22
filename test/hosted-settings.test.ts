import { generateKeyPairSync } from "node:crypto"
import { readFileSync } from "node:fs"
import { transformSync } from "esbuild"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "../src/main/api/next-server-shim"
import { backupRoutes } from "../src/main/api/desktop-routes"
import { verifyStorageAccess, type BackupEngine } from "../src/main/backup/engine"
import { TenantConnections } from "../src/main/auth/tenant-connections"
import { BackupScheduler } from "../src/main/backup/scheduler"
import { cloudTenantKey } from "../src/shared/cloud-backup"
import { BackupScopes } from "../src/main/backup/scopes"
import { DOMAINS } from "../src/main/features/domains"
import { rulesOf } from "../src/main/features/notifications/service"
import { HostedSettingsClient, HostedSettingsError, invalidSettings } from "../src/main/hosted-settings/client"
import { HostedSettingsSync } from "../src/main/hosted-settings/service"
import { LicenseService } from "../src/main/license/service"
import { PdfBrandingStore, validateBranding } from "../src/main/pdf-branding"
import { Preferences } from "../src/main/preferences"
import { ModuleSettings } from "../src/main/services/settings"
import { InvalidHostedDocument, SettingsTransfer } from "../src/main/settings-transfer/service"
import { TENUVAULT_CLIENT_ID } from "../src/shared/tenant-connection"
import { needsSharedAccess } from "../src/shared/hosted-settings"
import type { HostedSettingsDocument, SharedAccessCheck } from "../src/shared/hosted-settings"
import { CommunityLimitError } from "../src/shared/plan-errors"
import { PlanRequired } from "../src/shared/plans"
import { isGuid } from "../src/shared/security"
import type { AppearanceSetting } from "../src/shared/settings-transfer"
import { fakeDeps, seedRecords, TENANT_A, TENANT_B } from "./feature-helpers"
import { memoryStore } from "./helpers"

const BASE = "https://settings.example.test"
const DATE = "2026-12-01T10:00:00Z"
const INSTALL = "00000000-1111-4222-8333-000000000001"
const OTHER_INSTALL = "00000000-1111-4222-8333-000000000002"
const PROOF = { installId: INSTALL, os: "win32", appVersion: "1.0", publicClientProof: "proof", tenantIdHash: "hash" }
const rule = { title: "Backup alerts", enabled: true, eventTypes: ["backup.failed"], minSeverity: "warning", mode: "immediate", channels: [{ kind: "webhook", title: "Local destination" }] }
const shared = (days = 90): HostedSettingsDocument => ({
  app: { appearance: "dark", preferences: { retentionDays: days, keepRunningInTray: false, autoUpdate: false }, pdfBranding: { companyName: "Example branding" } },
  tenant: { services: { conditionalAccess: { enabled: true } }, backupScope: { excluded: ["DeviceConfigurations"] }, notifications: { rules: [rule] } },
})
const read = (settings: HostedSettingsDocument, revision = 2) => Response.json({ enabled: true, revision, updatedAt: DATE, settings })
const disabled = () => Response.json({ enabled: false, revision: 0, updatedAt: null, settings: null })
const adminRequired = () => Response.json({ error: "admin_required" }, { status: 403 })
const written = (revision: number) => Response.json({ revision, updatedAt: DATE })
const conflict = (settings: HostedSettingsDocument | null, revision: number) => Response.json({
  error: "revision_conflict", revision, updatedAt: settings ? DATE : null, settings,
}, { status: 409 })
const schedule = { enabled: true, frequency: "weekly" as const, time: "03:00", weekday: 1, timeZone: "UTC" }
const owned = (installId = OTHER_INSTALL) => ({
  ...shared(), tenant: { ...shared().tenant, schedule, scheduleOwner: { installId, since: DATE } },
})
const storage = { kind: "azure" as const, storageAccountName: "backupstorage01", subscriptionId: TENANT_B, resourceGroupName: "backup-rg", location: "westeurope" }
const runbook = { tenantId: TENANT_A, subscriptionId: TENANT_B, resourceGroup: "backup-rg", automationAccount: "backup-automation", storageAccount: storage.storageAccountName, linked: true, profile: "endpoint" }

function profile(managed = false) {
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

function signedInProfile(fetch: typeof globalThis.fetch, managed = false, installId = INSTALL) {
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

afterEach(() => vi.useRealTimers())

it("recognizes waiting onboarding tenants regardless of GUID case and guards non-string tenant IDs", async () => {
  const main = readFileSync(new URL("../src/main/index.ts", import.meta.url), "utf8")
  const source = main.slice(main.indexOf("  const onboardingWaiting ="), main.indexOf('  handleTrusted("hostedSettings:claimSchedule"'))
  const tenant = "abcd1234-1111-4222-8333-00000000abcd"
  const needsAccess = { storage: { ...storage, missing: ["Reader"] } }
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const useDifferentSetup = vi.fn()
  const staged = { account: { homeAccountId: "staged" } }
  const plan = vi.fn((): string | null => "pro")
  const pendingAzurePlan = vi.fn(async () => plan())
  const hostedResources = vi.fn(async (_tenant, _settings, _wizard, skip) => skip ? { storage } : { storage, needsAccess })
  const dependencies = {
    handleTrusted: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
    hostedSettings: { state: () => ({}), useDifferentSetup },
    isGuid,
    accounts: new Map([[tenant, { homeAccountId: "account" }]]),
    license: { hostedSettingsIdentity: async () => PROOF, plan },
    wizard: { azureStorageSignIn: () => staged },
    pendingAzurePlan, CommunityLimitError, PlanRequired,
    hostedClientApi: { request: async () => ({ kind: "read", settings: { tenant: { storage } } }) },
    settingsTransfer: { hostedResources },
    needsSharedAccess,
    HostedSettingsError,
  }
  new Function(...Object.keys(dependencies), transformSync(source, { loader: "ts" }).code)(...Object.values(dependencies))
  const onboarding = handlers.get("hostedSettings:onboarding")!
  const differentSetup = handlers.get("hostedSettings:useDifferentSetup")!
  const confirm = true
  await expect(onboarding({}, tenant.toUpperCase())).resolves.toEqual({ storage, needsAccess })
  expect(hostedResources).toHaveBeenLastCalledWith(tenant, { storage }, undefined, false)
  plan.mockReturnValue("community")
  for (const wizardId of ["staged", undefined]) {
    await expect(onboarding({}, tenant, wizardId)).resolves.toEqual({ storage, community: true })
    expect(hostedResources).toHaveBeenLastCalledWith(tenant, { storage }, wizardId, true)
  }
  differentSetup({}, tenant.toUpperCase(), confirm, true)
  differentSetup({}, 123, confirm, true)
  expect(useDifferentSetup.mock.calls).toEqual([
    [tenant.toUpperCase(), confirm, true],
    [123, confirm, false],
  ])
  plan.mockReturnValue(null)
  hostedResources.mockClear()
  const limit = new CommunityLimitError(TENANT_B, "Community already covers another tenant.")
  pendingAzurePlan.mockRejectedValueOnce(limit)
  await expect(onboarding({}, tenant, "staged")).resolves.toEqual({ notice: limit.message })
  await expect(onboarding({}, tenant, "staged")).resolves.toEqual({ notice: new PlanRequired("azureStorage").message })
  expect(hostedResources).not.toHaveBeenCalled()
})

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

  it.each([[400, "invalid"], [401, "sign-in"], [403, "not-licensed"], [413, "too-large"], [503, "unavailable"], [0, "offline"]])("classifies HTTP %s or offline", async (status, kind) => {
    const client = new HostedSettingsClient(BASE, async () => {
      if (!status) throw new TypeError("fetch failed")
      return Response.json({}, { status })
    })
    await expect(client.request(PROOF, { action: "read" }, new AbortController().signal)).rejects.toMatchObject({ kind })
  })

  it.each(["read", "write", "delete"] as const)("classifies a role denial on %s without returning response settings", async (action) => {
    const client = new HostedSettingsClient(BASE, async () => Response.json({
      error: "admin_required", enabled: true, settings: shared(), revision: 1, updatedAt: DATE,
    }, { status: 403 }))
    const request = action === "write" ? { action, expectedRevision: 1, settings: shared() } : { action }
    await expect(client.request(PROOF, request, new AbortController().signal)).rejects.toMatchObject({
      kind: "admin-required", message: expect.stringContaining("Global Administrator or Intune Administrator"),
    })
  })
})

describe("hosted sync", () => {
  it.each([null, undefined, { companyName: "Shared" }])("keeps local profile choices with shared branding %j", async pdfBranding => {
    const settings = shared(365)
    settings.app.pdfBranding = pdfBranding
    const local = signedInProfile(async () => read(settings))
    local.accounts.set(TENANT_A, "proof")
    local.branding.set({ companyName: "Local" })
    await local.sync.signedIn(TENANT_A)
    expect(local.branding.get()).toEqual({ companyName: "Local" })
    expect(local.capture(TENANT_A).app).toEqual({ preferences: { retentionDays: local.preferences.get().retentionDays } })
    expect(local.preferences.get()).toMatchObject({ retentionDays: 365, keepRunningInTray: true, autoUpdate: true })
  })

  it("discovers and applies shared settings once after sign-in to a fresh OS profile", async () => {
    const settings = shared()
    Object.assign(settings.app.preferences!, { startAtLogin: true, nightlyUpdates: true, closedAppBackups: false })
    Object.assign(settings.tenant, {
      tenantId: TENANT_B,
      connection: { clientId: TENANT_B, clientSecret: "private" },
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
    expect(local.preferences.get()).toMatchObject({ retentionDays: 90, keepRunningInTray: true, autoUpdate: true, startAtLogin: false, nightlyUpdates: false, closedAppBackups: true })
    expect(local.modules.selection(TENANT_A).services).toContain("conditionalAccess")
    expect(local.modules.selection(TENANT_B).services).not.toContain("conditionalAccess")
    expect(local.scopes.get(TENANT_A).scope.excluded).toEqual(["DeviceConfigurations"])
    expect(local.capture(TENANT_A).app).toEqual({ preferences: { retentionDays: local.preferences.get().retentionDays } })
    expect(local.branding.get()).toBeNull()
    expect(local.schedules.set).not.toHaveBeenCalled()
    expect(local.store.get("renderer.tenuvault_tenants")).toBeNull()
    expect(local.store.get(`renderer.tenuvault_cloud_backup_${TENANT_A}`)).toBeNull()
    expect(rulesOf(local.notifications, TENANT_A)[0]).toMatchObject({ title: rule.title, enabled: false, channelIds: [] })
    expect(JSON.stringify(rulesOf(local.notifications, TENANT_A))).not.toMatch(/secret|password|token|url/)
    expect(local.applied).toHaveBeenCalledWith(expect.objectContaining({ reason: "sign-in", tenantId: TENANT_A }))
  })

  it("shares monthly and yearly copies once they are set, and only adopts higher numbers", async () => {
    vi.useFakeTimers()
    const settings = shared(90)
    Object.assign(settings.app.preferences!, { retentionMonths: 12, retentionYears: 2 })
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => read(settings)).mockImplementation(async () => written(3))
    const local = signedInProfile(fetch)
    local.preferences.set({ retentionYears: 7 })
    local.accounts.set(TENANT_A, "a-proof")
    await local.sync.signedIn(TENANT_A)
    expect(local.preferences.get()).toMatchObject({ retentionDays: 90, retentionMonths: 12, retentionYears: 7 })
    // Adopting is not an edit, so nothing goes back.
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetch).toHaveBeenCalledTimes(1)
    local.preferences.set({ retentionMonths: 0 })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(5000)
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body)).settings.app).toEqual({ preferences: { retentionDays: 90, retentionMonths: 0, retentionYears: 2 } })
  })

  it("keeps the copies of this profile when the shared settings come from an older version, and refuses invalid numbers", async () => {
    const local = profile()
    local.preferences.set({ retentionMonths: 6 })
    ;(await local.prepare(TENANT_A, shared(90), OTHER_INSTALL))()
    expect(local.preferences.get().retentionMonths).toBe(6)
    const invalid = shared(90)
    Object.assign(invalid.app.preferences!, { retentionMonths: 500 })
    await expect(local.prepare(TENANT_A, invalid, OTHER_INSTALL)).rejects.toMatchObject({ kind: "invalid" })
  })

  it("keeps the previous shared tiers when rebasing an unrelated edit on an old client write", async () => {
    vi.useFakeTimers()
    const base = owned(INSTALL)
    Object.assign(base.app.preferences!, { retentionMonths: 12, retentionYears: 2 })
    const legacy = { ...base, app: shared(120).app }
    const fetch = vi.fn<typeof globalThis.fetch>()
        .mockImplementationOnce(async () => read(base, 2))
        .mockImplementationOnce(async () => conflict(legacy, 3))
        .mockImplementation(async () => written(4))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    local.scheduler.set({ tenantId: TENANT_A, ...schedule, time: "17:33" })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(8000)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(local.preferences.get()).toMatchObject({ retentionMonths: 12, retentionYears: 2, retentionDays: 120 })
    const sent = JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))
    expect(sent.settings.app.preferences).toEqual({ retentionDays: 120, retentionMonths: 12, retentionYears: 2 })
  })

  it("shares the copies again after an older version saved the settings without them", async () => {
    vi.useFakeTimers()
    const settings = shared(90)
    Object.assign(settings.app.preferences!, { retentionMonths: 12, retentionYears: 2 })
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => read(settings, 2)).mockImplementationOnce(async () => read(shared(120), 3)).mockImplementation(async () => written(4))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "a-proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.sync(TENANT_A)
    expect(local.preferences.get()).toMatchObject({ retentionDays: 120, retentionMonths: 12, retentionYears: 2 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetch).toHaveBeenCalledTimes(2)
    local.preferences.set({ retentionDays: 180 })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(5000)
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body)).settings.app).toEqual({ preferences: { retentionDays: 180, retentionMonths: 12, retentionYears: 2 } })
  })

  it("republishes remembered tiers with the next change after restart and an older client write", async () => {
    vi.useFakeTimers()
    const settings = shared(90)
    Object.assign(settings.app.preferences!, { retentionMonths: 12, retentionYears: 2 })
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(settings, 2))
      .mockImplementationOnce(async () => read(shared(120), 3))
      .mockImplementation(async () => written(4))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "a-proof")
    await local.sync.signedIn(TENANT_A)
    const cold = coldStart(local, fetch)
    await cold.signedIn(TENANT_A)
    expect(local.preferences.get()).toMatchObject({ retentionDays: 120, retentionMonths: 12, retentionYears: 2 })
    expect(fetch).toHaveBeenCalledTimes(2)
    local.preferences.set({ retentionDays: 180 })
    cold.localChanged()
    await vi.advanceTimersByTimeAsync(5000)
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body)).settings.app.preferences)
      .toEqual({ retentionDays: 180, retentionMonths: 12, retentionYears: 2 })
  })

  it("does not add monthly or yearly copies on Community", async () => {
    const local = profile()
    local.plan.mockReturnValue("community")
    const settings = shared(30)
    Object.assign(settings.app.preferences!, { retentionMonths: 12 })
    ;(await local.prepare(TENANT_A, settings, OTHER_INSTALL))()
    expect(local.preferences.get().retentionMonths).toBe(0)
  })

  it("shares and adopts Azure storage with the active TenuVault app registration", async () => {
    const source = profile()
    const target = profile()
    for (const local of [source, target]) {
      local.store.set(`auth.connection.${TENANT_A}`, JSON.stringify({
        version: 1, method: "tenuvaultApp", origin: "wizard", clientId: TENUVAULT_CLIENT_ID, createdAt: DATE, updatedAt: DATE,
      }))
      local.store.set("renderer.tenuvault_tenants", JSON.stringify([{
        name: "Example", credentials: { tenantId: TENANT_A, appId: "" },
        resources: local === source ? { ...storage, resourceGroupLocation: storage.location } : {},
      }]))
    }
    const document = source.capture(TENANT_A)
    expect(document.tenant.storage).toEqual(storage)
    expect(JSON.parse(source.transfer.exportFile({ app: false, tenantIds: [TENANT_A], connection: true, appearance: "system" })).tenants[0].connection)
      .toEqual({ clientId: TENUVAULT_CLIENT_ID, storage })
    const apply = await target.prepare(TENANT_A, document, OTHER_INSTALL)
    apply()
    expect(target.capture(TENANT_A).tenant.storage).toEqual(storage)
    expect(JSON.parse(target.store.get("renderer.tenuvault_tenants")!)[0].credentials.appId).toBe("")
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
    expect(JSON.stringify(payload)).not.toMatch(/tenantId"|private|secret|startAtLogin|nightlyUpdates|closedAppBackups|connection|clientId/)
    expect(payload.settings.tenant).toMatchObject({ storage: null, cloudBackup: null, schedule: null })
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
    expect(local.sync.state(TENANT_A).notice).toContain("backup retention")
    expect(rulesOf(local.notifications, TENANT_A)).toEqual([])
    expect(local.applied).toHaveBeenLastCalledWith(expect.objectContaining({ reason: "conflict" }))
  })

  it.each(["alerts", "schedule", "mixed", "second conflict"])("rebases %s on a newer retention revision only once", async scenario => {
    vi.useFakeTimers()
    const base: HostedSettingsDocument = owned(INSTALL)
    base.tenant.notifications = { rules: [] }
    const latest = { ...base, app: shared(180).app }
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(base))
      .mockImplementationOnce(async () => conflict(latest, 3))
      .mockImplementationOnce(async () => scenario === "second conflict" ? conflict(latest, 4) : written(4))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    if (scenario === "mixed") local.preferences.set({ retentionDays: 150 })
    if (scenario === "alerts") {
      const [channel] = seedRecords(local.notifications, DOMAINS.notificationChannels, TENANT_A, rule.channels)
      seedRecords(local.notifications, DOMAINS.notificationRules, TENANT_A, [{ ...rule, channelIds: [channel!.id] }])
    } else local.scheduler.set({ tenantId: TENANT_A, ...schedule, time: "17:33" })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(8000)
    expect(fetch).toHaveBeenCalledTimes(3)
    const tenant = scenario === "alerts" ? { notifications: { rules: [{ title: rule.title }] } } : { schedule: { time: "17:33" } }
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toMatchObject({
      expectedRevision: 3, settings: { app: { preferences: { retentionDays: 180 } }, tenant },
    })
    expect(local.capture(TENANT_A).tenant).toMatchObject(tenant)
    expect(local.sync.state(TENANT_A).phase).toBe(scenario === "second conflict" ? "error" : "synced")
    if (scenario === "mixed") expect(local.sync.state(TENANT_A).notice).toContain("backup retention")
    if (scenario !== "second conflict") expect(local.preferences.get().retentionDays).toBe(180)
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

  it("reports a role denial during discovery without applying anything or preventing profile opt-out", async () => {
    const fetch = vi.fn(async () => adminRequired())
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    local.preferences.set({ retentionDays: 70 })
    await local.sync.signedIn(TENANT_A)
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: false, sharing: false, phase: "error", error: { kind: "admin-required" } })
    expect(local.applied).not.toHaveBeenCalled()
    expect(local.preferences.get().retentionDays).toBe(70)
    await local.sync.setEnabled(TENANT_A, false)
    await local.sync.signedIn(TENANT_A)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each(["retry", "signedIn"] as const)("keeps a denied push local until %s can read the same revision", async (resume) => {
    vi.useFakeTimers()
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(shared(), 8))
      .mockImplementationOnce(async () => adminRequired())
      .mockImplementationOnce(async () => read(shared(), 8))
      .mockImplementationOnce(async () => written(9))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    local.preferences.set({ retentionDays: 75 })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(2000)
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: true, sharing: true, phase: "error", error: { kind: "admin-required" } })
    local.preferences.set({ retentionDays: 76 })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(2000)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(local.preferences.get().retentionDays).toBe(76)
    await local.sync[resume](TENANT_A)
    const actions = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    expect(actions.map(({ action }) => action)).toEqual(["read", "write", "read", "write"])
    expect(actions[3]).toMatchObject({ expectedRevision: 8, settings: { app: { preferences: { retentionDays: 76 } } } })
    expect(local.preferences.get().retentionDays).toBe(76)
    expect(local.sync.state(TENANT_A)).toMatchObject({ phase: "synced", error: undefined })
  })

  it("preserves profile opt-out and local settings after a denied delete", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => read(shared())).mockImplementationOnce(async () => adminRequired())
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.setEnabled(TENANT_A, false)
    await local.sync.stopSharing(TENANT_A)
    await local.sync.signedIn(TENANT_A)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: false, sharing: true, phase: "error", error: { kind: "admin-required" } })
    expect(local.preferences.get().retentionDays).toBe(90)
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

  it("enables by adopting an existing shared document without publishing local settings", async () => {
    const fetch = vi.fn(async () => read(shared(105)))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    local.preferences.set({ retentionDays: 70 })
    await local.sync.setEnabled(TENANT_A, true)
    expect(local.preferences.get().retentionDays).toBe(105)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: true, phase: "synced" })
  })

  it("turns sync off without retrying when a pending write conflicts with a deleted row", async () => {
    vi.useFakeTimers()
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(shared()))
      .mockImplementationOnce(async () => conflict(null, 0))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    local.preferences.set({ retentionDays: 80 })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(8000)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(local.preferences.get().retentionDays).toBe(80)
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: false, sharing: false, phase: "idle", notice: "Sharing was stopped for this tenant" })
  })

  it.each([[403, "not-available"], [401, "idle"], [503, "idle"]])("discovers HTTP %s quietly in a fresh profile", async (status, phase) => {
    const local = signedInProfile(async () => Response.json({}, { status }))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: false, sharing: false, phase, error: undefined })
    expect(local.changed.mock.calls.map(([state]) => state.phase)).not.toContain("error")
  })

  it.each(["delete", "read"])("queues %s while a write is in flight", async (action) => {
    let finishWrite!: (response: Response) => void
    const write = new Promise<Response>((resolve) => { finishWrite = resolve })
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(shared()))
      .mockImplementationOnce(async () => write)
      .mockImplementationOnce(async () => action === "delete" ? disabled() : read(shared(120), 4))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    local.preferences.set({ retentionDays: 80 })
    local.sync.localChanged()
    // Start the pending write through a manual sync at the known revision.
    fetch.mockReset()
    fetch.mockImplementationOnce(async () => read(shared()))
      .mockImplementationOnce(async () => write)
      .mockImplementationOnce(async () => action === "delete" ? disabled() : read(shared(120), 4))
    const running = local.sync.sync(TENANT_A)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    if (action === "read") local.accounts.set(TENANT_A, "next-proof")
    const queued = action === "delete" ? local.sync.stopSharing(TENANT_A) : local.sync.signedIn(TENANT_A)
    finishWrite(written(3))
    await Promise.all([running, queued])
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toMatchObject({
      action, publicClientProof: action === "read" ? "next-proof" : "proof",
    })
    expect(local.preferences.get().retentionDays).toBe(action === "read" ? 120 : 80)
  })

  it.each(["delete", "read"])("cancels the debounce when %s supersedes a pending edit", async (action) => {
    vi.useFakeTimers()
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(shared()))
      .mockImplementationOnce(async () => action === "delete" ? disabled() : read(shared(120), 4))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    local.preferences.set({ retentionDays: 80 })
    local.sync.localChanged()
    await (action === "delete" ? local.sync.stopSharing(TENANT_A) : local.sync.signedIn(TENANT_A))
    await vi.advanceTimersByTimeAsync(8000)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({ action })
  })

  it("ignores a legacy undecodable logo and applies retention", async () => {
    // Structurally valid JPEG with a frame header. The injected logo decoder rejects its bytes.
    const jpeg = Buffer.from("ffd8ffc0000b080001000101011100", "hex")
    const settings = shared()
    settings.app.pdfBranding = { companyName: "Example branding", logo: { dataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}` } }
    const local = profile()
    const apply = await local.prepare(TENANT_A, settings, INSTALL)
    expect(apply().settings.app).toEqual({ preferences: { retentionDays: 90 } })
    expect(local.preferences.get().retentionDays).toBe(90)
    expect(local.branding.get()).toBeNull()
  })

  it("publishes an owned schedule and strips the runbook tenant key and storage credentials", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => disabled()).mockImplementationOnce(async () => written(1))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    local.scheduler.set({ tenantId: TENANT_A, ...schedule })
    local.store.set("renderer.tenuvault_tenants", JSON.stringify([{ credentials: { tenantId: TENANT_A, appId: TENANT_B }, resources: { ...storage, resourceGroupLocation: storage.location, sas: "private", connectionString: "private" } }]))
    local.store.set(`renderer.tenuvault_cloud_backup_${TENANT_A}`, JSON.stringify({ ...runbook, tenantKey: "private" }))
    await local.sync.setEnabled(TENANT_A, true)
    const { settings } = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))
    expect(settings.tenant).toMatchObject({ storage, cloudBackup: runbook, schedule, scheduleOwner: { installId: INSTALL } })
    expect(JSON.stringify(settings)).not.toMatch(/tenantKey|private|connectionString|sas/)
  })

  it("keeps inaccessible storage and runbook unchanged, then applies them after a successful check", async () => {
    const settings = { ...owned(INSTALL), tenant: { ...owned(INSTALL).tenant, storage, cloudBackup: runbook } }
    const local = signedInProfile(async () => read(settings))
    local.accounts.set(TENANT_A, "proof")
    const profiles = JSON.stringify([{ credentials: { tenantId: TENANT_A, appId: TENANT_B }, resources: { storageAccountName: "local-old" } }])
    const cloudKey = `renderer.tenuvault_cloud_backup_${TENANT_A}`
    local.store.set("renderer.tenuvault_tenants", profiles)
    local.access.storage.mockRejectedValue(new Error("No access"))
    local.access.runbook.mockRejectedValue(new Error("No access"))
    await local.sync.signedIn(TENANT_A)
    expect(local.sync.state(TENANT_A).needsAccess).toMatchObject({
      storage: { storageAccountName: storage.storageAccountName, unconfirmed: ["Storage Blob Data Contributor", "Reader"] },
      runbook: { automationAccount: runbook.automationAccount, unconfirmed: ["Reader"] },
    })
    expect(await local.sync.canRunSchedule(TENANT_A)).toBe(false)
    expect(local.schedules.set).not.toHaveBeenCalled()
    const engine = { start: vi.fn() } as unknown as BackupEngine
    const routes = backupRoutes(engine, undefined, (tenant) => local.sync.azureBackupBlocker(tenant))
    const start = routes["/api/backup/start"]!.POST!
    const request = new NextRequest("https://example.test/api/backup/start", {
      method: "POST", body: JSON.stringify({ tenantId: TENANT_A, appId: TENANT_B, storageAccountName: storage.storageAccountName }),
    })
    expect(await start(request)).toMatchObject({ status: 409 })
    expect(engine.start).not.toHaveBeenCalled()
    expect(local.store.get("renderer.tenuvault_tenants")).toBe(profiles)
    expect(local.store.get(cloudKey)).toBeNull()
    local.access.storage.mockReset()
    local.access.runbook.mockReset()
    await local.sync.sync(TENANT_A)
    expect(local.sync.state(TENANT_A).needsAccess).toBeUndefined()
    expect(JSON.parse(local.store.get(cloudKey)!)).toMatchObject({ ...runbook, tenantKey: cloudTenantKey(TENANT_A) })
    expect(local.capture(TENANT_A).tenant.storage).toEqual(storage)
  })

  it("checks blob write access with a precondition that prevents creating a blob", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      new Response(null, { status: 412, headers: { "x-ms-error-code": "ConditionNotMet" } }))
    await verifyStorageAccess(fetch, storage.storageAccountName, async () => "fake-token", "check")
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]!
    expect(String(url)).toMatch(/intune-backups\/\.tenuvault-write-test-/)
    expect(init?.method).toBe("PUT")
    expect(new Headers(init?.headers).get("If-Match")).toBe("*")
  })

  it("keeps Community backups local through restart and waits for a deliberate switch after activation", async () => {
    const fetch = async () => read({ ...shared(), tenant: { storage, cloudBackup: runbook } })
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    local.plan.mockReturnValue("community")
    local.store.set("renderer.tenuvault_tenants", JSON.stringify([{ credentials: { tenantId: TENANT_A, appId: TENANT_B }, resources: { storageAccountName: "tvlocal-" + TENANT_A } }]))
    await local.sync.signedIn(TENANT_A)
    expect(local.capture(TENANT_A).tenant.storage).toBeNull()
    expect(local.transfer.linkedCloud(TENANT_A)).toBe(false)
    local.sync.useDifferentSetup(TENANT_A, true, true)
    const cold = coldStart(local, fetch)
    await cold.signedIn(TENANT_A)
    expect(cold.state(TENANT_A).alternate).toBe(true)
    local.plan.mockReturnValue("pro")
    await cold.sync(TENANT_A)
    expect(local.capture(TENANT_A).tenant.storage).toBeNull()
    await cold.useSharedSetup(TENANT_A)
    expect(local.capture(TENANT_A).tenant.storage).toEqual(storage)
    expect(local.transfer.linkedCloud(TENANT_A)).toBe(true)
  })

  it("keeps the alternate setup local after confirmation while other changes sync", async () => {
    const settings = { ...shared(), tenant: { ...shared().tenant, storage, cloudBackup: runbook } }
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => read(settings))
      .mockImplementationOnce(async () => written(3)).mockImplementationOnce(async () => read(settings, 3))
    vi.useFakeTimers()
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    const connection = { credentials: { tenantId: TENANT_A, appId: TENANT_B }, resources: { ...storage, storageAccountName: "oldbackupstorage" } }
    local.store.set("renderer.tenuvault_tenants", JSON.stringify([connection]))
    local.access.storage.mockRejectedValueOnce(new Error("No access"))
    await local.sync.signedIn(TENANT_A)
    expect(() => local.sync.useDifferentSetup(TENANT_A, false)).toThrow("Confirm")
    expect(local.sync.azureBackupBlocker(TENANT_A)).toBeTruthy()
    local.sync.useDifferentSetup(TENANT_A, true)
    expect(local.sync.azureBackupBlocker(TENANT_A)).toBeUndefined()
    local.store.set("renderer.tenuvault_tenants", JSON.stringify([{ ...connection, resources: { ...storage, storageAccountName: "differentstorage" } }]))
    local.preferences.set({ retentionDays: 180 })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(2_000)
    const outgoing = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))
    expect(outgoing).toMatchObject({ action: "write", settings: { app: { preferences: { retentionDays: 180 } }, tenant: { storage, cloudBackup: runbook } } })
    await local.sync.useSharedSetup(TENANT_A)
    expect(local.sync.state(TENANT_A)).toMatchObject({ alternate: false, phase: "synced" })
    expect(local.capture(TENANT_A).tenant.storage).toEqual(storage)
  })

  it("saves the other admin’s schedule disabled and takes ownership only after compare-and-set succeeds", async () => {
    let finishClaim!: (response: Response) => void
    const claimResponse = new Promise<Response>((resolve) => { finishClaim = resolve })
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => read(owned())).mockImplementationOnce(async () => claimResponse)
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    expect(local.scheduler.stored()[0]).toMatchObject({ ...schedule, enabled: false })
    expect(local.sync.state(TENANT_A).otherScheduleOwnerSince).toBe(DATE)
    const claim = local.sync.claimSchedule(TENANT_A)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(local.scheduler.stored()[0]?.enabled).toBe(false)
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({
      action: "write", expectedRevision: 2, settings: { tenant: { scheduleOwner: { installId: INSTALL } } },
    })
    finishClaim(written(3))
    await claim
    expect(local.scheduler.stored()[0]?.enabled).toBe(true)
    expect(local.sync.state(TENANT_A).otherScheduleOwnerSince).toBeUndefined()
  })

  it.each([false, true])("starts at the next future slot after takeover (conflict: %s)", async retry => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => read(owned()))
    if (retry) fetch.mockImplementationOnce(async () => conflict({ ...owned(), app: shared(120).app }, 3))
    fetch.mockImplementationOnce(async () => written(4)).mockImplementation(async () => read(owned(INSTALL), 4))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    local.advance()
    await local.sync.claimSchedule(TENANT_A)
    await local.scheduler.tick()
    expect(local.run).not.toHaveBeenCalled()
    expect(local.scheduler.list()[0]?.nextRunAt).toBe("2026-12-14T03:00:00.000Z")
    local.advance("2026-12-14T03:01:00Z")
    await local.scheduler.tick()
    expect(local.run).toHaveBeenCalledTimes(1)
  })

  it("retries a takeover once against the latest settings without overwriting other edits", async () => {
    const latest = { ...owned(), app: shared(180).app }
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(owned()))
      .mockImplementationOnce(async () => conflict(latest, 3))
      .mockImplementationOnce(async () => written(4))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.claimSchedule(TENANT_A)
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toMatchObject({
      expectedRevision: 3, settings: { app: { preferences: { retentionDays: 180 } }, tenant: { scheduleOwner: { installId: INSTALL } } },
    })
    expect(local.scheduler.stored()[0]?.enabled).toBe(true)
  })

  it("does not claim a different schedule without confirmation", async () => {
    const latest = owned()
    latest.tenant.schedule = { ...schedule, time: "07:00" }
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(owned()))
      .mockImplementationOnce(async () => conflict(latest, 3))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.claimSchedule(TENANT_A)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(local.scheduler.stored()[0]).toMatchObject({ enabled: false, time: "07:00" })
    expect(local.sync.state(TENANT_A).phase).toBe("error")
  })

  it("reports a second takeover conflict and keeps the winning schedule", async () => {
    const local = signedInProfile(vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => read(owned()))
      .mockImplementationOnce(async () => conflict(owned(), 3))
      .mockImplementationOnce(async () => conflict(owned(), 4)))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.claimSchedule(TENANT_A)
    expect(local.scheduler.stored()[0]?.enabled).toBe(false)
    expect(local.applied).toHaveBeenLastCalledWith(expect.objectContaining({ reason: "conflict" }))
    expect(local.sync.state(TENANT_A)).toMatchObject({ phase: "error", error: { message: expect.stringContaining("did not move") } })
  })

  it.each(["moved", "linked", "owned"])("checks authority at runtime for a %s schedule", async (state) => {
    let document = owned(INSTALL)
    const local = signedInProfile(async () => read(document))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    if (state === "moved") document = owned()
    if (state === "linked") Object.assign(document.tenant, { cloudBackup: runbook })
    local.advance()
    const checked = local.scheduler.tick()
    await checked
    expect(local.run).toHaveBeenCalledTimes(state === "owned" ? 1 : 0)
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
    expect(payload.settings.app).toEqual({ preferences: { retentionDays: 110 } })
    expect(payload.settings.tenant.backupScope).toBeUndefined()
    expect(payload.settings.tenant.notifications).toBeUndefined()
  })
})

describe("shared retention", () => {
  it.each(["loaded", "signed out", "restart"])("reviews retention adopted from another tenant when the first is %s", async scenario => {
    vi.useFakeTimers()
    let days = 90
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
      const request = JSON.parse(String(init?.body))
      if (request.action !== "read") return written(4)
      return request.publicClientProof === "proofB" ? read(shared(days), days === 90 ? 2 : 3) : read(shared(90))
    })
    const local = signedInProfile(fetch)
    local.preferences.set({ retentionDays: 90 })
    local.accounts.set(TENANT_A, "proofA")
    local.accounts.set(TENANT_B, "proofB")
    await local.sync.signedIn(TENANT_A)
    await local.sync.signedIn(TENANT_B)
    if (scenario !== "loaded") {
      local.accounts.delete(TENANT_A)
      local.sync.signedOut(TENANT_A)
    }
    const sync = scenario === "restart" ? coldStart(local, fetch) : local.sync
    days = 180
    await sync.sync(TENANT_B)
    expect(local.preferences.get().retentionDays).toBe(180)
    local.accounts.set(TENANT_A, "proofA")
    await sync.signedIn(TENANT_A)
    await vi.advanceTimersByTimeAsync(2500)
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(["read", "read", "read", "read"])
    expect(sync.state(TENANT_A).retentionReview).toEqual({ localDays: 180, sharedDays: 90 })
  })

  it.each([365, 0])("holds a shorter period when the local period is %i", async (localDays) => {
    const local = signedInProfile(vi.fn<typeof globalThis.fetch>(async () => read(shared(30))))
    local.preferences.set({ retentionDays: localDays })
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: true, phase: "synced", retentionReview: { localDays, sharedDays: 30 } })
    expect(local.preferences.get().retentionDays).toBe(localDays)
    expect(local.applied.mock.calls[0]?.[0].result.items).not.toContainEqual(expect.objectContaining({ id: "app:retentionDays" }))
  })

  it.each([30, 365, 0])("accepts equal or longer retention of %i days", async (days) => {
    const local = signedInProfile(async () => read(shared(days)))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    expect(local.preferences.saved().retentionDays).toBe(days)
    expect(local.sync.state(TENANT_A).retentionReview).toBeUndefined()
  })

  it.each(["apply", "keep"])("%s affects only this profile and never echoes a pull", async (decision) => {
    vi.useFakeTimers()
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      return body.action === "write" ? written(3) : read(shared(body.publicClientProof === "a" ? 30 : 365))
    })
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "a")
    local.accounts.set(TENANT_B, "b")
    local.preferences.set({ keepRunningInTray: false })
    await local.sync.signedIn(TENANT_B)
    await local.sync.signedIn(TENANT_A)
    local.sync.resolveRetention(TENANT_A, { localDays: 365, sharedDays: 30 }, decision)
    local.sync.localChanged()
    await local.sync.sync(TENANT_A)
    expect(local.sync.state(TENANT_A).retentionReview).toBeUndefined()
    expect(local.preferences.get().retentionDays).toBe(decision === "apply" ? 30 : 365)
    local.preferences.set({ keepRunningInTray: true })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(3000)
    const writes = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body))).filter(({ action }) => action === "write")
    expect(writes).toEqual([])
  })

  it("remembers Keep my period across two tenants and restarts until either period changes", async () => {
    const days = { a: 30, b: 365 }
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const { publicClientProof } = JSON.parse(String(init?.body))
      return read(shared(publicClientProof === "a" ? days.a : days.b))
    })
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "a")
    local.accounts.set(TENANT_B, "b")
    await local.sync.signedIn(TENANT_A)
    await local.sync.signedIn(TENANT_B)
    local.sync.resolveRetention(TENANT_A, { localDays: 365, sharedDays: 30 }, "keep")
    await local.sync.sync(TENANT_B)
    await local.sync.sync(TENANT_A)
    expect(local.sync.state(TENANT_A).retentionReview).toBeUndefined()
    const cold = coldStart(local, fetch)
    await cold.signedIn(TENANT_B)
    await cold.signedIn(TENANT_A)
    expect(cold.state(TENANT_A).retentionReview).toBeUndefined()
    days.b = 30
    await cold.sync(TENANT_B)
    expect(cold.state(TENANT_B).retentionReview).toEqual({ localDays: 365, sharedDays: 30 })
    expect(cold.state(TENANT_A).retentionReview).toBeUndefined()
    days.a = 60
    await cold.sync(TENANT_A)
    expect(cold.state(TENANT_A).retentionReview).toEqual({ localDays: 365, sharedDays: 60 })
    cold.resolveRetention(TENANT_A, { localDays: 365, sharedDays: 60 }, "keep")
    days.b = 730
    await cold.sync(TENANT_B)
    expect(cold.state(TENANT_A).retentionReview).toEqual({ localDays: 730, sharedDays: 60 })
    expect(fetch.mock.calls.every(([, init]) => JSON.parse(String(init?.body)).action === "read")).toBe(true)
  })

  it("checks retention at apply time and refuses an outdated approval", async () => {
    const local = signedInProfile(async () => read(shared(60)))
    const apply = await local.prepare(TENANT_A, shared(60), INSTALL)
    local.preferences.set({ retentionDays: 365 })
    apply()
    expect(local.preferences.get().retentionDays).toBe(365)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    local.preferences.set({ retentionDays: 0 })
    expect(() => local.sync.resolveRetention(TENANT_A, { localDays: 365, sharedDays: 60 }, "apply")).toThrow("changed")
    expect(local.preferences.get().retentionDays).toBe(0)
  })
})

function coldStart(local: ReturnType<typeof signedInProfile>, fetch: typeof globalThis.fetch) {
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

it.each(["quit", "offline", "offline start", "before startup", "signed out", "conflict"])("preserves a pending pause across restart after %s", async scenario => {
  vi.useFakeTimers()
  let revision = 7
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    if (request.action === "read") return read({ ...owned(INSTALL), app: shared(revision === 7 ? 90 : 180).app }, revision)
    if (offline) throw new Error("Offline")
    return written(++revision)
  })
  let offline = scenario === "offline"
  const local = signedInProfile(fetch)
  local.accounts.set(TENANT_A, "proof")
  await local.sync.signedIn(TENANT_A)
  const editor = scenario === "before startup" ? coldStart(local, fetch) : scenario === "offline start" ? coldStart(local, async () => { throw new Error("Offline") }) : local.sync
  if (scenario === "offline start") await editor.signedIn(TENANT_A)
  if (scenario === "signed out") {
    local.accounts.delete(TENANT_A)
    editor.signedOut(TENANT_A)
  }
  local.scheduler.set({ tenantId: TENANT_A, ...schedule, enabled: false })
  editor.localChanged()
  if (offline) await vi.advanceTimersByTimeAsync(2000)
  vi.clearAllTimers()
  offline = false
  fetch.mockClear()
  if (scenario === "conflict" || scenario === "signed out") revision++
  const expectedRevision = revision
  local.accounts.set(TENANT_A, "proof")
  await coldStart(local, fetch).signedIn(TENANT_A)
  expect(local.scheduler.stored()[0]?.enabled).toBe(false)
  if (expectedRevision === 8) expect(local.preferences.get().retentionDays).toBe(180)
  expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({
    action: "write", expectedRevision, settings: { tenant: { schedule: { enabled: false } } },
  })
  expect(JSON.parse(local.store.get(`hostedSettings.snapshot.${TENANT_A}`)!)).toMatchObject({ pending: false, revision })
})

describe("closed-app tick after a cold start", () => {
  it.each([
    ["same process, shared Azure storage", false, true],
    ["cold start, no shared storage", true, false],
    ["cold start, shared Azure storage", true, true],
  ])("%s: the owner's due slot runs once", async (_name, cold, withStorage) => {
    const settings = withStorage ? { ...owned(INSTALL), tenant: { ...owned(INSTALL).tenant, storage } } : owned(INSTALL)
    const fetch = vi.fn<typeof globalThis.fetch>(async () => read(settings))
    const local = signedInProfile(fetch)
    local.store.set("renderer.tenuvault_tenants", JSON.stringify([{ credentials: { tenantId: TENANT_A, appId: TENANT_B }, resources: { ...storage, resourceGroupLocation: storage.location } }]))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: true, phase: "synced" })
    expect(local.sync.state(TENANT_A).needsAccess).toBeUndefined()
    expect(local.scheduler.stored()[0]?.enabled).toBe(true)
    if (cold) coldStart(local, fetch)
    local.advance()
    await local.scheduler.tick()
    expect(local.run).toHaveBeenCalledTimes(1)
  })
})

it("does not run a shared Azure schedule transferred before a cold start", async () => {
  const withStorage = (id: string) => ({ ...owned(id), tenant: { ...owned(id).tenant, storage } })
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => read(withStorage(INSTALL)))
    .mockImplementation(async () => read(withStorage(OTHER_INSTALL), 3))
  const local = signedInProfile(fetch)
  local.store.set("renderer.tenuvault_tenants", JSON.stringify([{ credentials: { tenantId: TENANT_A, appId: TENANT_B }, resources: { ...storage, resourceGroupLocation: storage.location } }]))
  local.accounts.set(TENANT_A, "proof")
  await local.sync.signedIn(TENANT_A)
  const cold = coldStart(local, fetch)
  local.advance()
  await local.scheduler.tick()
  expect(local.run).not.toHaveBeenCalled()
  expect(cold.state(TENANT_A).otherScheduleOwnerSince).toBe(DATE)
  expect(local.scheduler.stored()[0]?.enabled).toBe(false)
})

describe("shared schedule checks", () => {
  const otherOwner = "Paused: another computer runs this tenant's schedule"
  const slot = "2026-12-07T03:00:00.000Z"

  it("backs off repeated access checks without spending backup attempts", async () => {
    const local = signedInProfile(async () => read(owned(INSTALL)))
    const check = vi.fn(async (_id: string, blocked: (message: string) => void) => {
      blocked("Waiting for storage access")
      return false
    })
    local.gate(check)
    local.scheduler.set({ tenantId: TENANT_A, ...schedule })
    for (const [time, calls] of [["04:00", 1], ["04:01", 1], ["04:15", 2], ["04:44", 2], ["04:45", 3], ["05:44", 3], ["05:45", 4], ["06:45", 5]] as const) {
      local.advance(`2026-12-07T${time}:00Z`)
      await local.scheduler.tick()
      expect(check).toHaveBeenCalledTimes(calls)
    }
    expect(local.scheduler.stored()[0]?.attempts).toBe(0)
    expect(local.skipped).toHaveBeenCalledOnce()
  })

  it.each(["transfer", "off", "removed", "cloud"])("adopts a %s change once while the app stays open", async change => {
    const next: HostedSettingsDocument = change === "transfer" ? owned() : owned(INSTALL)
    if (change === "off") next.tenant.schedule = { ...schedule, enabled: false }
    if (change === "removed") next.tenant = { schedule: null }
    if (change === "cloud") next.tenant.cloudBackup = runbook
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => read(owned(INSTALL)))
      .mockImplementation(async () => read(next, 3))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    local.advance()
    await local.scheduler.tick()
    const reads = fetch.mock.calls.length
    if (change === "removed") expect(local.scheduler.stored()).toHaveLength(0)
    else expect(local.scheduler.stored()[0]?.enabled).toBe(false)
    if (change === "cloud") expect(local.transfer.linkedCloud(TENANT_A)).toBe(true)
    expect(local.scheduler.stored()[0]?.lastSkipped).toBeUndefined()
    local.advance("2026-12-07T04:01:00Z")
    await local.scheduler.tick()
    local.advance("2026-12-14T04:00:00Z")
    await local.scheduler.tick()
    expect(fetch).toHaveBeenCalledTimes(reads)
    expect(local.run).not.toHaveBeenCalled()
    expect(local.skipped).toHaveBeenCalledExactlyOnceWith(TENANT_A, slot, change === "transfer" ? otherOwner :
      expect.stringContaining(change === "cloud" ? "cloud backups" : "schedule is off"))
  })

  it("pauses a local schedule enabled while the same shared cloud setup is still linked", async () => {
    const document = { ...owned(INSTALL), tenant: { ...owned(INSTALL).tenant, cloudBackup: runbook } }
    const local = signedInProfile(async () => read(document))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    Object.assign(document.tenant, { cloudBackup: local.capture(TENANT_A).tenant.cloudBackup })
    local.scheduler.set({ tenantId: TENANT_A, ...schedule })
    local.sync.localChanged()
    local.advance()
    await local.scheduler.tick()
    expect(local.scheduler.stored()[0]?.enabled).toBe(false)
    expect(local.skipped).toHaveBeenCalledExactlyOnceWith(TENANT_A, slot, expect.stringContaining("cloud backups"))
  })

  it("does not report a replacement schedule that still owes the same slot", async () => {
    const local = profile()
    local.scheduler.set({ tenantId: TENANT_A, ...schedule })
    local.gate(async () => {
      const current = local.scheduler.stored()[0]!
      local.store.set("backup.schedules", JSON.stringify({ [TENANT_A]: { ...current, since: "2026-12-07T02:00:00Z" } }))
      return true
    })
    local.advance()
    await local.scheduler.tick()
    expect(local.run).not.toHaveBeenCalled()
    await local.scheduler.tick()
    expect(local.run).toHaveBeenCalledOnce()
    expect(local.skipped).not.toHaveBeenCalled()
  })

  it.each(["warm", "cold", "recovered", "denied", "changed", "unvalidated", "local edit"])("rechecks shared storage for a %s owner slot", async state => {
    const document = { ...owned(INSTALL), tenant: { ...owned(INSTALL).tenant, storage } }
    const fetch = async () => read(document)
    const local = signedInProfile(fetch)
    local.store.set("license.installId", INSTALL)
    const setStorage = (resourceGroupName: string) => local.store.set("renderer.tenuvault_tenants",
      JSON.stringify([{ credentials: { tenantId: TENANT_A, appId: TENANT_B }, resources: { ...storage, resourceGroupName, resourceGroupLocation: storage.location } }]))
    setStorage(storage.resourceGroupName)
    local.accounts.set(TENANT_A, "proof")
    if (state === "unvalidated") local.scheduler.set({ tenantId: TENANT_A, ...schedule })
    else await local.sync.signedIn(TENANT_A)
    if (state === "changed") document.tenant.storage = { ...storage, resourceGroupName: "another-group" }
    if (state === "local edit") setStorage("another-group")
    if (state === "denied") local.access.storage.mockResolvedValue({ missing: ["Reader"] })
    else local.access.storage.mockRejectedValue(new Error("Timed out"))
    const sync = state === "cold" ? coldStart(local, fetch) : local.sync
    if (state !== "cold") await sync.signedIn(TENANT_A)
    if (state === "recovered") local.access.storage.mockReset()
    local.access.storage.mockClear()
    local.advance()
    await local.scheduler.tick()
    const allowed = ["warm", "cold", "recovered"].includes(state)
    expect(local.access.storage).toHaveBeenCalledTimes(state === "denied" ? 0 : 1)
    expect(local.run).toHaveBeenCalledTimes(allowed ? 1 : 0)
    expect(sync.azureBackupBlocker(TENANT_A, storage.storageAccountName) === undefined).toBe(allowed)
    expect(!!sync.state(TENANT_A).scheduleUsesValidatedStorage).toBe(state === "warm" || state === "cold")
    if (state === "recovered") expect(sync.state(TENANT_A).needsAccess).toBeUndefined()
    else {
      expect(sync.azureBackupBlocker(TENANT_A)).toBeTruthy()
      expect(sync.azureBackupBlocker(TENANT_A, "anotheraccount")).toBeTruthy()
    }
    if (state === "denied") {
      local.access.storage.mockRejectedValue(new Error("Timed out"))
      await sync.sync(TENANT_A)
      expect(await sync.canRunSchedule(TENANT_A)).toBe(false)
    }
  })

  it("retries the access check after an earlier settings upload failed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    let document: HostedSettingsDocument = { ...owned(INSTALL), tenant: { ...owned(INSTALL).tenant, storage } }
    let revision = 2, offline = false
    const writes: HostedSettingsDocument[] = []
    const local = signedInProfile(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.action !== "write") return read(document, revision)
      if (offline) throw new TypeError("offline")
      writes.push(document = body.settings)
      return written(++revision)
    })
    local.store.set("license.installId", INSTALL)
    local.store.set("renderer.tenuvault_tenants", JSON.stringify([{ credentials: { tenantId: TENANT_A, appId: TENANT_B },
      resources: { ...storage, resourceGroupLocation: storage.location } }]))
    local.accounts.set(TENANT_A, "proof")
    local.preferences.set({ keepRunningInTray: false })
    await local.sync.signedIn(TENANT_A)
    expect(local.scheduler.stored()[0]?.enabled).toBe(true)
    // The shared storage changes, and the access check for the new destination times out.
    document = { ...document, tenant: { ...document.tenant, storage: { ...storage, resourceGroupName: "another-group" } } }
    revision++
    local.access.storage.mockRejectedValue(new Error("Timed out"))
    await local.sync.signedIn(TENANT_A)
    expect(local.sync.state(TENANT_A).needsAccess?.storage?.unconfirmed?.length).toBeTruthy()
    // An unrelated edit cannot be uploaded during a short outage.
    offline = true
    local.preferences.set({ retentionDays: 180 })
    local.sync.localChanged()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(local.sync.state(TENANT_A).phase).toBe("error")
    // Service and storage are reachable again when the next slot is due.
    offline = false
    local.access.storage.mockReset()
    local.advance()
    await local.scheduler.tick()
    expect(writes.at(-1)?.app).toEqual({ preferences: { retentionDays: 180 } })
    expect(local.access.storage).toHaveBeenCalled()
    expect(local.sync.state(TENANT_A).needsAccess).toBeUndefined()
  })

  it("reports a schedule kept by another computer once, not for every later slot", async () => {
    let document: HostedSettingsDocument = owned(INSTALL)
    const local = signedInProfile(async () => read(document))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.setEnabled(TENANT_A, false)
    document = owned()
    local.advance()
    await local.scheduler.tick()
    expect(local.skipped).toHaveBeenCalledExactlyOnceWith(TENANT_A, slot, otherOwner)
    local.advance("2026-12-14T04:00:00Z")
    await local.scheduler.tick()
    expect(local.scheduler.list()[0]?.lastSkipped).toMatchObject({ slot: "2026-12-14T03:00:00.000Z", reason: otherOwner })
    expect(local.skipped).toHaveBeenCalledOnce()
    expect(local.run).not.toHaveBeenCalled()
  })

  it("runs a confirmed alternate schedule locally even with shared access pending", async () => {
    const local = signedInProfile(async () => read({ ...owned(), tenant: { ...owned().tenant, storage } }))
    local.accounts.set(TENANT_A, "proof")
    local.access.storage.mockRejectedValueOnce(new Error("No access"))
    await local.sync.signedIn(TENANT_A)
    await expect(local.sync.assertScheduleSave(TENANT_A)).rejects.toThrow()
    local.sync.useDifferentSetup(TENANT_A, true)
    await local.sync.assertScheduleSave(TENANT_A)
    local.scheduler.set({ tenantId: TENANT_A, ...schedule })
    local.advance()
    await local.scheduler.tick()
    expect(local.run).toHaveBeenCalledOnce()
  })

  it.each(["local", "none", "other"])("checks the %s owner without adopting settings while sync is paused", async owner => {
    let document: HostedSettingsDocument = owned(INSTALL)
    const local = signedInProfile(async () => read(document))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.setEnabled(TENANT_A, false)
    document = owner === "other" ? owned() : owner === "none" ? shared(120) : owned(INSTALL)
    local.advance()
    if (owner === "other") await expect(local.sync.assertScheduleSave(TENANT_A)).rejects.toThrow(otherOwner)
    else await local.sync.assertScheduleSave(TENANT_A)
    await local.scheduler.tick()
    await local.scheduler.tick()
    expect(local.preferences.get().retentionDays).toBe(90)
    expect(local.sync.state(TENANT_A).enabled).toBe(false)
    expect(local.run).toHaveBeenCalledTimes(owner === "other" ? 0 : 1)
    if (owner !== "other") return
    expect(local.skipped).toHaveBeenCalledExactlyOnceWith(TENANT_A, slot, otherOwner)
    expect(local.scheduler.list()[0]).toMatchObject({ attempts: 0, lastSkipped: { slot, reason: otherOwner }, nextRunAt: null })
    expect(local.scheduler.stored()[0]?.lastAttemptAt).toBeUndefined()
    document = shared()
    local.advance("2026-12-07T04:01:00Z")
    await local.scheduler.tick()
    expect(local.run).not.toHaveBeenCalled()
    local.advance("2026-12-07T04:15:00Z")
    await local.scheduler.tick()
    expect(local.run).toHaveBeenCalledOnce()
    expect(local.scheduler.list()[0]?.lastSkipped).toBeUndefined()
    expect(local.sync.state(TENANT_A).otherScheduleOwnerSince).toBeUndefined()
  })

  it.each(["expired", "offline", "invalid"])("keeps a confirmed owner's Backup Reader slot after restart when the check is %s", async state => {
    const local = signedInProfile(async () => read(owned(INSTALL), 7))
    local.store.set("license.installId", INSTALL)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    expect(JSON.parse(local.store.get(`hostedSettings.ownership.${TENANT_A}`)!)).toMatchObject({
      ownerInstallId: INSTALL, revision: 7, checkedAt: expect.any(String),
    })
    if (state === "expired") local.accounts.clear()
    coldStart(local, async () => {
      if (state === "invalid") return Response.json({})
      throw new Error("Offline")
    })
    local.advance()
    await local.scheduler.tick()
    expect(local.run).toHaveBeenCalledOnce()
    expect(local.skipped).not.toHaveBeenCalled()
  })

  it("does not reuse ownership from a different installation", async () => {
    const local = signedInProfile(async () => read(owned(INSTALL)))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    local.store.set("license.installId", OTHER_INSTALL)
    local.accounts.clear()
    local.advance()
    await local.scheduler.tick()
    expect(local.run).not.toHaveBeenCalled()
    expect(local.skipped).toHaveBeenCalledExactlyOnceWith(TENANT_A, slot, expect.stringContaining("could not confirm"))
  })

  it("keeps the save guard after a failed owner refresh and clears the pause on retry", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => read(owned(INSTALL)))
      .mockImplementationOnce(async () => read(owned(), 3))
      .mockRejectedValueOnce(new Error("Offline"))
      .mockImplementation(async () => read(shared(365), 4))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.setEnabled(TENANT_A, false)
    local.advance()
    await local.scheduler.tick()
    await local.sync.refreshOwner(TENANT_A)
    expect(local.sync.state(TENANT_A).phase).toBe("error")
    expect(() => local.sync.assertLocalSchedule(TENANT_A)).toThrow(otherOwner)
    expect(local.scheduler.stored()[0]?.lastSkipped?.reason).toBe(otherOwner)
    await local.sync.retry(TENANT_A)
    expect(local.sync.state(TENANT_A)).toMatchObject({ enabled: false, sharing: true, phase: "idle" })
    expect(local.preferences.get().retentionDays).toBe(90)
    expect(local.scheduler.stored()[0]?.lastSkipped).toBeUndefined()
    await local.scheduler.tick()
    expect(local.run).toHaveBeenCalledOnce()
  })

  it("cleans up a skip left on a disabled schedule by an older version", () => {
    const local = profile()
    local.store.set("backup.schedules", JSON.stringify({ [TENANT_A]: { tenantId: TENANT_A, ...schedule, enabled: false,
      since: DATE, attempts: 0, lastSkipped: { slot, reason: otherOwner } } }))
    expect(local.scheduler.list()[0]?.lastSkipped).toBeUndefined()
    expect(JSON.parse(local.store.get("backup.schedules")!)[TENANT_A].lastSkipped).toBeUndefined()
  })

  it("remembers a transfer confirmed at a due slot when sign-in then expires", async () => {
    let document = owned(INSTALL)
    const local = signedInProfile(async () => read(document, document.tenant.scheduleOwner.installId === INSTALL ? 1 : 2))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    await local.sync.setEnabled(TENANT_A, false)
    document = owned()
    local.advance()
    await local.scheduler.tick()
    expect(JSON.parse(local.store.get(`hostedSettings.ownership.${TENANT_A}`)!)).toMatchObject({ ownerInstallId: OTHER_INSTALL, revision: 2 })
    local.accounts.clear()
    coldStart(local, async () => { throw new Error("Offline") })
    await local.scheduler.tick()
    expect(local.run).not.toHaveBeenCalled()
    expect(local.skipped).toHaveBeenCalledExactlyOnceWith(TENANT_A, slot, otherOwner)
  })

  it("records an unconfirmed slot once and catches it up after ownership is known", async () => {
    const local = signedInProfile(async () => read(owned(INSTALL)))
    local.store.set(`hostedSettings.mode.${TENANT_A}`, "enabled")
    local.scheduler.set({ tenantId: TENANT_A, ...schedule })
    local.advance()
    await local.scheduler.tick()
    await local.scheduler.tick()
    expect(local.skipped).toHaveBeenCalledExactlyOnceWith(TENANT_A, slot, expect.stringContaining("could not confirm"))
    expect(local.run).not.toHaveBeenCalled()
    expect(local.scheduler.stored()[0]?.attempts).toBe(0)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    await local.scheduler.tick()
    expect(local.run).toHaveBeenCalledOnce()
    expect(local.scheduler.stored()[0]?.lastSkipped).toBeUndefined()
  })

  it("preserves an unsent local schedule change during the check", async () => {
    vi.useFakeTimers()
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => JSON.parse(String(init?.body)).action === "write" ? written(3) : read(owned(INSTALL)))
    const local = signedInProfile(fetch)
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    local.scheduler.set({ tenantId: TENANT_A, ...schedule, time: "03:30" })
    local.sync.localChanged()
    local.advance()
    await local.scheduler.tick()
    expect(local.run).not.toHaveBeenCalled()
    expect(local.scheduler.stored()[0]).toMatchObject({ time: "03:30", attempts: 0 })
    await vi.advanceTimersByTimeAsync(2000)
    expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ action: "write", settings: { tenant: { schedule: { time: "03:30" } } } })
  })

  it("does not reserve a slot from an old recurrence after adoption", async () => {
    const local = signedInProfile(async () => read(owned(INSTALL)))
    local.accounts.set(TENANT_A, "proof")
    await local.sync.signedIn(TENANT_A)
    coldStart(local, async () => read({ ...owned(INSTALL), tenant: { ...owned(INSTALL).tenant, schedule: { ...schedule, time: "16:00" } } }, 4))
    local.advance()
    await local.scheduler.tick()
    expect(local.run).not.toHaveBeenCalled()
    expect(local.skipped).toHaveBeenCalledExactlyOnceWith(TENANT_A, slot, expect.stringContaining("changed"))
    expect(local.scheduler.stored()[0]).toMatchObject({ time: "16:00", attempts: 0 })
  })
})

it.each([false, true])("retains the pause through restart, save during storage check=%s", async during => {
  vi.useFakeTimers()
  let server: HostedSettingsDocument = { ...owned(INSTALL), tenant: { ...owned(INSTALL).tenant, storage } }
  let revision = 2
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return read(server, revision)
    server = req.settings
    return written(++revision)
  }
  const local = signedInProfile(fetch)
  local.accounts.set(TENANT_A, "proof")
  local.store.set("renderer.tenuvault_tenants", JSON.stringify([{ credentials: { tenantId: TENANT_A, appId: TENANT_B }, resources: { storageAccountName: "local-old" } }]))
  await local.sync.signedIn(TENANT_A)
  expect(local.scheduler.stored()[0]?.enabled).toBe(true)
  let signal!: () => void
  let release!: () => void
  const started = new Promise<void>(r => { signal = r })
  const held = new Promise<void>(r => { release = r })
  local.access.storage.mockImplementationOnce(async () => { signal(); await held; return { missing: [] } })
  const pull = during ? local.sync.sync(TENANT_A) : undefined
  if (during) await started
  local.scheduler.set({ tenantId: TENANT_A, ...schedule, enabled: false })
  local.sync.localChanged()
  const snapshot = () => JSON.parse(local.store.get(`hostedSettings.snapshot.${TENANT_A}`)!)
  expect(snapshot()).toMatchObject({ pending: true, document: { tenant: { schedule: { enabled: false } } } })
  release()
  await (pull ?? local.sync.sync(TENANT_A))
  await vi.advanceTimersByTimeAsync(2500)
  await coldStart(local, fetch).signedIn(TENANT_A)
  expect(local.scheduler.stored()[0]?.enabled).toBe(false)
  expect(server.tenant.schedule).toMatchObject({ enabled: false })
})

it.each([false, true])("skips the slot before the claim, response lost=%s", async lost => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-07T01:00:00Z"))
  let server: HostedSettingsDocument = owned()
  let revision = 2
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return read(server, revision)
    server = req.settings
    revision++
    if (lost) throw new Error("Committed, response lost")
    return written(revision)
  }
  const local = signedInProfile(fetch)
  local.accounts.set(TENANT_A, "proof")
  await local.sync.signedIn(TENANT_A)
  expect(local.scheduler.stored()[0]?.enabled).toBe(false)
  local.advance()
  vi.setSystemTime(new Date("2026-12-07T04:00:00Z"))
  await local.sync.claimSchedule(TENANT_A)
  expect(server.tenant.scheduleOwner).toMatchObject({ installId: INSTALL, since: "2026-12-07T04:00:00.000Z" })
  await coldStart(local, fetch).signedIn(TENANT_A)
  expect(local.scheduler.stored()[0]?.enabled).toBe(true)
  await local.scheduler.tick()
  expect(local.run).not.toHaveBeenCalled()
})

it.each([false, true])("preserves the first alert when adding another from a second profile, conflict=%s", async retry => {
  vi.useFakeTimers()
  let server = shared()
  let revision = 2
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return read(server, revision)
    if (req.expectedRevision !== revision) return conflict(server, revision)
    server = req.settings
    return written(++revision)
  }
  const a = signedInProfile(fetch)
  const b = signedInProfile(fetch)
  seedRecords(a.notifications, DOMAINS.notificationChannels, TENANT_A, rule.channels)
  for (const p of [a, b]) {
    p.accounts.set(TENANT_A, "proof")
    await p.sync.signedIn(TENANT_A)
  }
  const first = (p: typeof a) => rulesOf(p.notifications, TENANT_A).find(r => r.title === rule.title)
  expect(first(a)?.enabled).toBe(true)
  expect(first(b)?.enabled).toBe(false)
  if (retry) { server = shared(180); revision++ }
  const [ch] = seedRecords(b.notifications, DOMAINS.notificationChannels, TENANT_A, [{ kind: "webhook", title: "Other channel", url: "https://private.example.test" }])
  b.notifications.records.create(DOMAINS.notificationRules, TENANT_A, { ...rule, title: "Other rule", channelIds: [ch!.id] }, { actor: null, reason: "Add another rule" })
  b.sync.localChanged()
  await vi.advanceTimersByTimeAsync(2500)
  expect(revision).toBe(retry ? 4 : 3)
  expect(JSON.stringify(server)).not.toContain("private.example.test")
  expect(server.tenant.notifications).toMatchObject({ rules: expect.arrayContaining([expect.objectContaining({ title: rule.title, enabled: true, channels: rule.channels }), expect.objectContaining({ title: "Other rule" })]) })
  await a.sync.sync(TENANT_A)
  expect(first(a)?.enabled).toBe(true)
})

it.each(["severity", "rename", "destinations", "severity after upgrade"])("preserves unedited shared alert fields when changing %s without the original destination", async edit => {
  vi.useFakeTimers()
  let server = shared()
  let revision = 2
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return read(server, revision)
    server = req.settings
    return written(++revision)
  }
  const local = signedInProfile(fetch)
  local.accounts.set(TENANT_A, "proof")
  await local.sync.signedIn(TENANT_A)
  const [first] = rulesOf(local.notifications, TENANT_A)
  expect(first).toMatchObject({ enabled: false, channelIds: [] })
  const replacement = { kind: "webhook", title: "Replacement" }
  const [channel] = seedRecords(local.notifications, DOMAINS.notificationChannels, TENANT_A, [replacement])
  const restart = edit === "rename" || edit === "severity after upgrade"
  if (restart) local.sync.signedOut(TENANT_A)
  if (edit === "severity after upgrade") {
    const key = `hostedSettings.snapshot.${TENANT_A}`
    const snapshot = JSON.parse(local.store.get(key)!)
    delete snapshot.ruleIds
    local.store.set(key, JSON.stringify(snapshot))
  }
  const changes = edit.startsWith("severity") ? { minSeverity: "critical" as const }
    : edit === "rename" ? { title: "Renamed" } : { channelIds: [channel!.id], enabled: true }
  local.notifications.records.update<NonNullable<typeof first>>(DOMAINS.notificationRules, TENANT_A, first!.id,
    value => ({ ...value, ...changes }), { actor: null, reason: "Edit alert" })
  if (restart) await coldStart(local, fetch).signedIn(TENANT_A)
  else local.sync.localChanged()
  await vi.advanceTimersByTimeAsync(2500)
  expect(revision).toBe(3)
  const expected = { ...rule, ...(edit === "destinations" ? { channels: [replacement] } : changes) }
  expect(server.tenant.notifications).toMatchObject({ rules: [expected] })
  expect(JSON.stringify(server)).not.toContain(first!.id)
  const recipient = signedInProfile(fetch)
  seedRecords(recipient.notifications, DOMAINS.notificationChannels, TENANT_A, expected.channels)
  recipient.accounts.set(TENANT_A, "proof")
  await recipient.sync.signedIn(TENANT_A)
  expect(rulesOf(recipient.notifications, TENANT_A)[0]).toMatchObject({ enabled: true, minSeverity: expected.minSeverity, title: expected.title })
})

it.each([false, true])("retention approval for A never publishes to B, B signed out=%s", async (out) => {
  vi.useFakeTimers()
  const writes: unknown[] = []
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body))
    if (body.action === "read") return read(shared(body.publicClientProof === "a" ? 30 : 365))
    writes.push([body.publicClientProof, body.settings.app.preferences.retentionDays])
    return written(3)
  }
  const p = signedInProfile(fetch)
  p.accounts.set(TENANT_A, "a")
  p.accounts.set(TENANT_B, "b")
  await p.sync.signedIn(TENANT_B)
  await p.sync.signedIn(TENANT_A)
  if (out) {
    p.accounts.delete(TENANT_B)
    p.sync.signedOut(TENANT_B)
  }
  p.sync.resolveRetention(TENANT_A, { localDays: 365, sharedDays: 30 }, "apply")
  p.sync.localChanged()
  expect(p.preferences.get().retentionDays).toBe(30)
  p.accounts.set(TENANT_B, "b")
  const cold = coldStart(p, fetch)
  await cold.signedIn(TENANT_B)
  await vi.advanceTimersByTimeAsync(3000)
  expect(writes).toEqual([])
})

it.each([false, true])("preserve pause during save of new time, unrelated conflict=%s", async (concurrent) => {
  vi.useFakeTimers()
  let server: HostedSettingsDocument = owned(INSTALL)
  let revision = 2
  let release!: () => void
  let signal!: () => void
  const held = new Promise<void>((r) => {
    release = r
  })
  const started = new Promise<void>((r) => {
    signal = r
  })
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return read(server, revision)
    if (req.expectedRevision !== revision) return conflict(server, revision)
    server = req.settings
    ++revision
    signal()
    await held
    return written(revision)
  }
  const p = signedInProfile(fetch)
  p.accounts.set(TENANT_A, "a")
  await p.sync.signedIn(TENANT_A)
  if (concurrent) {
    server = { ...server, app: shared(180).app }
    revision++
  }
  p.scheduler.set({ tenantId: TENANT_A, ...schedule, time: "05:00" })
  p.sync.localChanged()
  const upload = p.sync.sync(TENANT_A)
  await started
  expect(server.tenant.schedule).toMatchObject({ enabled: true, time: "05:00" })
  p.scheduler.set({ tenantId: TENANT_A, ...schedule, time: "05:00", enabled: false })
  p.sync.localChanged()
  expect(p.scheduler.stored()[0]?.enabled).toBe(false)
  release()
  await upload
  expect(p.scheduler.stored()[0]?.enabled).toBe(false)
  const cold = coldStart(p, fetch)
  await cold.signedIn(TENANT_A)
  await vi.advanceTimersByTimeAsync(3000)
  expect(p.scheduler.stored()[0]?.enabled).toBe(false)
  if (concurrent) {
    expect(server.app.preferences).toMatchObject({ retentionDays: 180 })
    expect(p.preferences.get().retentionDays).toBe(180)
  }
  expect(server.tenant.schedule).toMatchObject({ enabled: false, time: "05:00" })
})

it("pause during a merge caused by an edit in an Azure check, no competing admin", async () => {
  vi.useFakeTimers()
  let server: HostedSettingsDocument = { ...owned(INSTALL), tenant: { ...owned(INSTALL).tenant, storage } }
  let revision = 2
  let release!: () => void
  let signal!: () => void
  const held = new Promise<void>((r) => {
    release = r
  })
  const started = new Promise<void>((r) => {
    signal = r
  })
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return read(server, revision)
    if (req.expectedRevision !== revision) return conflict(server, revision)
    server = req.settings
    ++revision
    signal()
    await held
    return written(revision)
  }
  const p = signedInProfile(fetch)
  p.accounts.set(TENANT_A, "a")
  p.store.set(
    "renderer.tenuvault_tenants",
    JSON.stringify([{ credentials: { tenantId: TENANT_A, appId: TENANT_B }, resources: { storageAccountName: "local-old" } }]),
  )
  await p.sync.signedIn(TENANT_A)
  p.access.storage.mockImplementationOnce(async () => {
    p.scheduler.set({ tenantId: TENANT_A, ...schedule, time: "05:00" })
    p.sync.localChanged()
    return { missing: [] }
  })
  const pull = p.sync.sync(TENANT_A)
  await started
  expect(server.tenant.schedule).toMatchObject({ enabled: true, time: "05:00" })
  p.scheduler.set({ tenantId: TENANT_A, ...schedule, time: "05:00", enabled: false })
  p.sync.localChanged()
  expect(p.scheduler.stored()[0]?.enabled).toBe(false)
  release()
  await pull
  const snap = JSON.parse(p.store.get("hostedSettings.snapshot." + TENANT_A)!)
  expect(snap).toMatchObject({
    revision: 3,
    pending: true,
    base: { tenant: { schedule: { enabled: true, time: "05:00" } } },
    document: { tenant: { schedule: { enabled: false, time: "05:00" } } },
  })
  await p.sync.retry(TENANT_A)
  expect(p.scheduler.stored()[0]?.enabled).toBe(false)
  expect(server.tenant.schedule).toMatchObject({ enabled: false, time: "05:00" })
})

it("a closed-app tick pulling A must not publish the longer period to B", async () => {
  vi.useFakeTimers()
  let a = 90
  const writes: unknown[] = []
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body))
    if (body.action === "read")
      return body.publicClientProof === "a" ? read({ ...owned(INSTALL), app: shared(a).app }, a === 90 ? 2 : 3) : read(shared(90))
    writes.push([body.publicClientProof, body.settings.app.preferences.retentionDays])
    return written(3)
  }
  const p = signedInProfile(fetch)
  p.accounts.set(TENANT_A, "a")
  p.accounts.set(TENANT_B, "b")
  await p.sync.signedIn(TENANT_A)
  await p.sync.signedIn(TENANT_B)
  a = 365
  p.advance()
  coldStart(p, fetch)
  await p.scheduler.tick()
  expect(p.run).toHaveBeenCalledTimes(1)
  expect(p.preferences.get().retentionDays).toBe(365)
  const cold = coldStart(p, fetch)
  await Promise.all([cold.signedIn(TENANT_A), cold.signedIn(TENANT_B)])
  await vi.advanceTimersByTimeAsync(3000)
  expect(writes).toEqual([])
})

it.each([false, true])("strip profile data from legacy snapshots, newer revision=%s", async (conflictSeen) => {
  vi.useFakeTimers()
  let server = owned(INSTALL)
  let revision = 2
  const uploads: unknown[] = []
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return read(server, revision)
    uploads.push(req.settings.app)
    server = req.settings
    return written(++revision)
  }
  const p = signedInProfile(fetch)
  p.accounts.set(TENANT_A, "a")
  await p.sync.signedIn(TENANT_A)
  p.scheduler.set({ tenantId: TENANT_A, ...schedule, enabled: false })
  p.sync.localChanged()
  vi.clearAllTimers()
  const key = "hostedSettings.snapshot." + TENANT_A
  const saved = JSON.parse(p.store.get(key)!)
  delete saved.local
  saved.document.app = { ...shared().app, appearance: "light" }
  saved.base.app = shared().app
  p.store.set(key, JSON.stringify(saved))
  if (conflictSeen) {
    server = { ...server, app: shared(180).app }
    revision++
  }
  const cold = coldStart(p, fetch)
  await cold.signedIn(TENANT_A)
  expect(cold.state(TENANT_A).notice).toBeUndefined()
  expect(uploads).toEqual([{ preferences: { retentionDays: conflictSeen ? 180 : 90 } }])
  expect(server.tenant.schedule).toMatchObject({ enabled: false })
  expect(p.preferences.get()).toMatchObject({ keepRunningInTray: true, autoUpdate: true })
})

it("preserve all destinations of a partially matched rule on a separate edit", async () => {
  vi.useFakeTimers()
  let server = shared()
  const channels = [...rule.channels, { kind: "webhook", title: "Additional channel" }]
  server.tenant.notifications = { rules: [{ ...rule, channels }] }
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return read(server, 2)
    server = req.settings
    return written(3)
  }
  const p = signedInProfile(fetch)
  p.accounts.set(TENANT_A, "a")
  const [ch] = seedRecords(p.notifications, DOMAINS.notificationChannels, TENANT_A, rule.channels)
  await p.sync.signedIn(TENANT_A)
  expect(rulesOf(p.notifications, TENANT_A)[0]?.channelIds).toHaveLength(1)
  p.notifications.records.create(
    DOMAINS.notificationRules,
    TENANT_A,
    { ...rule, title: "Other rule", channelIds: [ch!.id] },
    { actor: null, reason: "Add another rule" },
  )
  p.sync.localChanged()
  await vi.advanceTimersByTimeAsync(2500)
  expect(server.tenant.notifications).toMatchObject({
    rules: expect.arrayContaining([
      expect.objectContaining({ title: rule.title, enabled: true, channels }),
      expect.objectContaining({ title: "Other rule" }),
    ]),
  })
})

it.each(["unloaded", "reading", "signed out"])("keeps the second tenant at 365 days while it is %s", async scenario => {
  vi.useFakeTimers()
  let days = scenario === "signed out" ? 30 : 365
  let hold = false
  let release!: () => void
  let started!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const reading = new Promise<void>(resolve => { started = resolve })
  const writes: unknown[] = []
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action !== "read") {
      writes.push(req.settings)
      return written(4)
    }
    if (req.publicClientProof === "a") return read(shared(days), days === 730 ? 3 : 2)
    if (hold) { started(); await held }
    return read(shared(365))
  }
  const local = signedInProfile(fetch)
  local.preferences.set({ retentionDays: 365 })
  local.accounts.set(TENANT_A, "a")
  local.accounts.set(TENANT_B, "b")
  await local.sync.signedIn(TENANT_B)
  await local.sync.signedIn(TENANT_A)
  if (scenario === "signed out") {
    local.accounts.delete(TENANT_B)
    local.sync.signedOut(TENANT_B)
    local.sync.resolveRetention(TENANT_A, { localDays: 365, sharedDays: 30 }, "apply")
    expect(local.preferences.get().retentionDays).toBe(30)
    local.accounts.set(TENANT_B, "b")
    await local.sync.signedIn(TENANT_B)
  } else {
    days = 730
    const cold = coldStart(local, fetch)
    hold = scenario === "reading"
    const pending = hold ? cold.signedIn(TENANT_B) : undefined
    if (pending) await reading
    await cold.signedIn(TENANT_A)
    expect(local.preferences.get().retentionDays).toBe(730)
    const saved = JSON.parse(local.store.get(`hostedSettings.snapshot.${TENANT_B}`)!)
    expect(saved.local.app.preferences.retentionDays).toBe(730)
    expect(saved.document.app.preferences.retentionDays).toBe(365)
    release()
    await (pending ?? cold.signedIn(TENANT_B))
    expect(cold.state(TENANT_B).retentionReview).toEqual({ localDays: 730, sharedDays: 365 })
  }
  await vi.advanceTimersByTimeAsync(3000)
  expect(writes).toEqual([])
})

it.each([false, true])("a slot after takeover is still owed at recovery, response lost=%s", async (lost) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-07T01:00:00Z"))
  let server: HostedSettingsDocument = owned()
  let revision = 2
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return read(server, revision)
    server = req.settings
    revision++
    if (lost) throw new Error("Committed, response lost")
    return written(revision)
  }
  const p = signedInProfile(fetch)
  p.accounts.set(TENANT_A, "a")
  await p.sync.signedIn(TENANT_A)
  p.advance("2026-12-07T02:00:00Z")
  vi.setSystemTime(new Date("2026-12-07T02:00:00Z"))
  await p.sync.claimSchedule(TENANT_A)
  expect(server.tenant.scheduleOwner).toMatchObject({ installId: INSTALL, since: "2026-12-07T02:00:00.000Z" })
  p.advance()
  vi.setSystemTime(new Date("2026-12-07T04:00:00Z"))
  const cold = coldStart(p, fetch)
  await cold.signedIn(TENANT_A)
  expect(p.scheduler.stored()[0]?.enabled).toBe(true)
  await p.scheduler.tick()
  expect(p.run).toHaveBeenCalledTimes(1)
})

it.each(["immediate", "timeout", "restart"])("recovers the ownership cutoff after an access check (%s)", async scenario => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-07T01:00:00Z"))
  let server: HostedSettingsDocument = { ...owned(), tenant: { ...owned().tenant, storage } }
  let revision = 2
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return read(server, revision)
    server = req.settings
    ++revision
    throw new Error("Committed, response lost")
  }
  const p = signedInProfile(fetch)
  p.accounts.set(TENANT_A, "a")
  p.store.set(
    "renderer.tenuvault_tenants",
    JSON.stringify([{ credentials: { tenantId: TENANT_A, appId: TENANT_B }, resources: { storageAccountName: "local-old" } }]),
  )
  await p.sync.signedIn(TENANT_A)
  expect(p.scheduler.stored()[0]?.enabled).toBe(false)
  p.advance()
  vi.setSystemTime(new Date("2026-12-07T04:00:00Z"))
  await p.sync.claimSchedule(TENANT_A)
  expect(server.tenant.scheduleOwner).toMatchObject({ installId: INSTALL, since: "2026-12-07T04:00:00.000Z" })
  let cold = coldStart(p, fetch)
  if (scenario !== "immediate") {
    p.access.storage.mockRejectedValueOnce(new Error("Timed out"))
    await cold.signedIn(TENANT_A)
    expect(cold.state(TENANT_A).needsAccess?.storage?.unconfirmed?.length).toBeTruthy()
    expect(p.scheduler.stored()[0]?.enabled).toBe(false)
  }
  if (scenario === "restart") cold = coldStart(p, fetch)
  await cold.sync(TENANT_A)
  expect(cold.state(TENANT_A).needsAccess).toBeUndefined()
  expect(p.scheduler.stored()[0]?.enabled).toBe(true)
  await p.scheduler.tick()
  expect(p.run).not.toHaveBeenCalled()
})

// The server applies compare-and-set writes and can lose the response after commit.
function serverFixture(initial: HostedSettingsDocument, lost = false, holdAt = 4) {
  let revision = 2
  let document = initial
  let staleRead = false
  let release!: () => void
  let notify!: () => void
  const started = new Promise<void>(r => { notify = r })
  const held = new Promise<void>(r => { release = r })
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") {
      if (staleRead) {
        staleRead = false
        return read(initial, 2)
      }
      return read(document, revision)
    }
    if (revision !== req.expectedRevision) return conflict(document, revision)
    document = req.settings
    revision++
    if (revision === holdAt) {
      notify()
      await held
      if (lost) throw new DOMException("Timed out", "TimeoutError")
    }
    return written(revision)
  }
  const p = signedInProfile(fetch)
  p.accounts.set(TENANT_A, "a")
  return {
    p, fetch, started, release, current: () => document,
    delayCommitUntilWrite: () => { staleRead = true },
    replace: (doc: HostedSettingsDocument) => { revision++; document = doc },
  }
}

it.each(["before", "during", "restart", "during lost", "restart lost"])("a previous owner cannot re-enable another owner's paused schedule, edit %s", async timing => {
  vi.useFakeTimers()
  const f = serverFixture(owned(INSTALL), timing.includes("lost"), 5)
  const { p } = f
  await p.sync.signedIn(TENANT_A)
  const moved = owned(OTHER_INSTALL)
  moved.tenant.scheduleOwner.since = "2026-12-06T10:00:00Z"
  f.replace(moved) // B claims the schedule at revision 3 and then pauses it at revision 4.
  f.replace({ ...moved, tenant: { ...moved.tenant, schedule: { ...schedule, enabled: false } } })
  const newOwner = signedInProfile(f.fetch, false, OTHER_INSTALL)
  newOwner.accounts.set(TENANT_A, "b")
  await newOwner.sync.signedIn(TENANT_A)
  expect(newOwner.scheduler.stored()[0]).toMatchObject({ enabled: false, time: "03:00" })
  p.modules.set(TENANT_A, "conditionalAccess", false)
  p.sync.localChanged()
  const changeTime = async () => {
    await p.sync.assertScheduleSave(TENANT_A)
    p.scheduler.set({ tenantId: TENANT_A, ...schedule, time: "05:00" })
    p.sync.localChanged()
  }
  if (timing === "before") await changeTime()
  const saving = p.sync.sync(TENANT_A)
  await f.started
  expect(f.current().tenant.schedule).toMatchObject({ enabled: false, time: "03:00" })
  if (timing !== "before") await changeTime()
  f.release()
  await saving
  if (!timing.includes("lost")) await expect(p.sync.assertScheduleSave(TENANT_A)).rejects.toThrow()
  const sync = timing.startsWith("restart") ? coldStart(p, f.fetch) : p.sync
  if (timing.startsWith("restart")) await sync.signedIn(TENANT_A)
  else if (timing.startsWith("during")) await sync.retry(TENANT_A)
  await newOwner.sync.sync(TENANT_A)
  expect(sync.state(TENANT_A).notice).toContain("Another admin changed the backup schedule")
  await expect(sync.assertScheduleSave(TENANT_A)).rejects.toThrow()
  expect(newOwner.scheduler.stored()[0]).toMatchObject({ enabled: false, time: "03:00" })
  expect(f.current().tenant.scheduleOwner).toMatchObject({ installId: OTHER_INSTALL })
  expect(f.current().tenant.schedule).toMatchObject({ enabled: false, time: "03:00" })
})

async function changeRetentionFromOtherProfile(fetch: typeof globalThis.fetch) {
  const other = signedInProfile(fetch, false, OTHER_INSTALL)
  other.accounts.set(TENANT_A, "b")
  await other.sync.signedIn(TENANT_A)
  expect(other.sync.state(TENANT_A).otherScheduleOwnerSince).toBeTruthy()
  other.preferences.set({ retentionDays: 180 })
  other.sync.localChanged()
  await other.sync.sync(TENANT_A)
}

it.each([
  "retention lost", "retention restart lost", "retention delivered", "services lost", "services restart lost",
  "ordinary", "merged", "lost", "merged lost", "restart lost", "merged restart lost",
  "debounce lost", "merged debounce lost", "other admin lost", "new schedule lost", "later revision lost", "delayed commit lost",
])("same owner pauses after the server saves a new time (%s)", async mode => {
  const lost = mode.includes("lost")
  const merged = mode.includes("merged")
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-07T01:00:00Z"))
  const f = serverFixture(mode.includes("new schedule") ? shared() : owned(INSTALL), lost, merged ? 4 : 3)
  const { p } = f
  await p.sync.signedIn(TENANT_A)
  p.scheduler.set({ tenantId: TENANT_A, ...schedule, time: "05:00" })
  p.sync.localChanged()
  if (merged) f.replace({ ...owned(INSTALL), app: shared(180).app })
  const saving = mode.includes("debounce") ? vi.advanceTimersByTimeAsync(2000) : p.sync.sync(TENANT_A)
  await f.started
  expect(f.current().tenant.schedule).toMatchObject({ enabled: true, time: "05:00" })
  p.scheduler.set({ tenantId: TENANT_A, ...schedule, time: "05:00", enabled: false })
  p.sync.localChanged()
  f.release()
  await saving
  expect(p.scheduler.stored()[0]?.enabled).toBe(false)
  if (lost) expect(p.sync.state(TENANT_A).error?.kind).toBe("offline")
  if (mode.includes("delayed commit")) f.delayCommitUntilWrite()
  if (mode.includes("later revision")) f.replace(f.current())
  if (mode.includes("other admin")) {
    f.replace({ ...f.current(), tenant: { ...f.current().tenant, schedule: { ...schedule, time: "07:00" } } })
  }
  if (mode.includes("retention")) {
    const committed = f.current()
    await changeRetentionFromOtherProfile(f.fetch)
    expect(f.current()).toEqual({ ...committed, app: { preferences: { retentionDays: 180 } } })
  }
  if (mode.includes("services")) {
    const committed = f.current()
    f.replace({ ...committed, tenant: { ...committed.tenant, services: { conditionalAccess: { enabled: false } } } })
  }
  const restart = mode.includes("restart")
  const sync = restart ? coldStart(p, f.fetch) : p.sync
  if (restart) await sync.signedIn(TENANT_A)
  else await sync.retry(TENANT_A)
  expect(sync.state(TENANT_A).phase).toBe("synced")
  expect(JSON.parse(p.store.get(`hostedSettings.snapshot.${TENANT_A}`)!).inFlight).toBeUndefined()
  if (mode.includes("other admin")) {
    expect(sync.state(TENANT_A).notice).toContain("Another admin changed the backup schedule")
    expect(p.scheduler.stored()[0]).toMatchObject({ enabled: true, time: "07:00" })
    return
  }
  expect(sync.state(TENANT_A).notice).toBeUndefined()
  if (mode.includes("services")) expect(f.current().tenant.services).toMatchObject({ conditionalAccess: { enabled: false } })
  if (merged || mode.includes("retention")) {
    expect(f.current().app.preferences).toMatchObject({ retentionDays: 180 })
    expect(p.preferences.get().retentionDays).toBe(180)
  }
  expect(f.current().tenant.schedule).toMatchObject({ enabled: false, time: "05:00" })
  expect(p.scheduler.stored()[0]?.enabled).toBe(false)
  p.advance("2026-12-07T05:30:00Z")
  vi.setSystemTime(new Date("2026-12-07T05:30:00Z"))
  await p.scheduler.tick()
  expect(p.run).not.toHaveBeenCalled()
})

describe.each(["manual", "automatic"])("%s schedule upload with a lost reply", path => {
  it.each(["normal", "offline", "offline restart", "conflict", "conflict restart"])("keeps the pause through recovery (%s)", async mode => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-07T01:00:00Z"))
    const f = serverFixture(owned(INSTALL), true, 3)
    let interrupted = false
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const req = JSON.parse(String(init?.body))
      if (mode !== "normal" && !interrupted && req.action === "write" && !req.settings.tenant.schedule.enabled) {
        interrupted = true
        if (mode.startsWith("offline")) throw new Error("Offline before uploading the pause")
        f.replace({ ...f.current(), app: { preferences: { retentionDays: 365 } } })
      }
      return f.fetch(url, init)
    }
    const p = signedInProfile(fetch)
    p.accounts.set(TENANT_A, "a")
    await p.sync.signedIn(TENANT_A)
    await p.sync.assertScheduleSave(TENANT_A)
    const changed = { tenantId: TENANT_A, ...schedule, time: "05:00" }
    p.scheduler.set(changed)
    p.sync.localChanged()
    const saving = path === "manual" ? p.sync.sync(TENANT_A) : vi.advanceTimersByTimeAsync(2500)
    await f.started
    const committed = f.current()
    expect(committed.tenant.schedule).toMatchObject({ enabled: true, time: "05:00" })
    await p.sync.assertScheduleSave(TENANT_A)
    p.scheduler.set({ ...changed, enabled: false })
    p.sync.localChanged()
    f.release()
    await saving
    expect(p.sync.state(TENANT_A).error?.kind).toBe("offline")
    await changeRetentionFromOtherProfile(f.fetch)
    expect(f.current()).toEqual({ ...committed, app: { preferences: { retentionDays: 180 } } })

    await p.sync.retry(TENANT_A)
    let sync = p.sync
    if (mode !== "normal") {
      expect(interrupted).toBe(true)
      expect(p.scheduler.stored()[0]?.enabled).toBe(false)
      expect(sync.state(TENANT_A).phase).toBe("error")
      if (mode.endsWith("restart")) {
        sync = coldStart(p, fetch)
        await sync.signedIn(TENANT_A)
      } else await sync.retry(TENANT_A)
    }
    expect(sync.state(TENANT_A).phase).toBe("synced")
    p.advance("2026-12-07T05:30:00Z")
    vi.setSystemTime(new Date("2026-12-07T05:30:00Z"))
    await p.scheduler.tick()
    expect(p.run).not.toHaveBeenCalled()
    expect(f.current().tenant.schedule).toMatchObject({ enabled: false, time: "05:00" })
    expect(p.scheduler.stored()[0]?.enabled).toBe(false)
    expect(p.preferences.get().retentionDays).toBe(mode.startsWith("conflict") ? 365 : 180)
  })
})

it.each([
  "retry", "restart", "delivered", "opt out",
  "retry retention", "restart retention", "retry retention offline", "restart retention offline",
])("pause during first upload on enable, %s", async (mode) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-07T01:00:00Z"))
  let doc: HostedSettingsDocument | undefined
  let revision = 0
  let interrupted = false
  let release!: () => void
  let notify!: () => void
  const started = new Promise<void>((r) => {
    notify = r
  })
  const held = new Promise<void>((r) => {
    release = r
  })
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const req = JSON.parse(String(init?.body))
    if (req.action === "read") return doc ? read(doc, revision) : disabled()
    if (req.expectedRevision !== revision) return conflict(doc ?? null, revision)
    if (revision === 2 && mode.includes("offline") && !interrupted) {
      interrupted = true
      throw new Error("Offline during recovery")
    }
    doc = req.settings
    ++revision
    if (revision === 1) {
      notify()
      await held
      if (mode !== "delivered") throw new Error("Committed but no reply")
    }
    return written(revision)
  }
  const p = signedInProfile(fetch)
  p.accounts.set(TENANT_A, "a")
  await p.sync.signedIn(TENANT_A)
  p.scheduler.set({ tenantId: TENANT_A, ...schedule })
  p.sync.localChanged()
  const enabling = p.sync.setEnabled(TENANT_A, true)
  await started
  expect(doc?.tenant.schedule).toMatchObject({ enabled: true })
  p.scheduler.set({ tenantId: TENANT_A, ...schedule, enabled: false })
  p.sync.localChanged()
  release()
  await enabling
  expect(p.scheduler.stored()[0]?.enabled).toBe(false)
  if (mode === "opt out") {
    await p.sync.setEnabled(TENANT_A, false)
    const cold = coldStart(p, fetch)
    await cold.signedIn(TENANT_A)
    expect(cold.state(TENANT_A).enabled).toBe(false)
    expect(revision).toBe(1)
    expect(p.scheduler.stored()[0]?.enabled).toBe(false)
    return
  }
  if (mode.includes("retention")) {
    const committed = doc!
    await changeRetentionFromOtherProfile(fetch)
    expect(doc).toEqual({ ...committed, app: { preferences: { retentionDays: 180 } } })
  }
  if (mode.includes("offline")) {
    await p.sync.retry(TENANT_A)
    expect(interrupted).toBe(true)
    expect(p.scheduler.stored()[0]?.enabled).toBe(false)
    expect(p.sync.state(TENANT_A).error?.kind).toBe("offline")
  }
  const restart = mode.startsWith("restart")
  const sync = restart ? coldStart(p, fetch) : p.sync
  if (restart) await sync.signedIn(TENANT_A)
  else if (mode.startsWith("retry")) await sync.retry(TENANT_A)
  else await vi.advanceTimersByTimeAsync(2500)
  expect(sync.state(TENANT_A).phase).toBe("synced")
  p.advance()
  vi.setSystemTime(new Date("2026-12-07T04:00:00Z"))
  await p.scheduler.tick()
  expect.soft(p.run).not.toHaveBeenCalled()
  expect.soft(doc?.tenant.schedule).toMatchObject({ enabled: false })
  expect(p.scheduler.stored()[0]?.enabled).toBe(false)
})

it.each(["before commit", "after commit", "changed schedule", "changed owner", "pending retention", "committed retention"])(
  "reconciles an outstanding request before taking over a schedule (%s)", async mode => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-07T01:00:00Z"))
    let doc: HostedSettingsDocument = owned()
    let revision = 2
    let writes = 0
    const fetch: typeof globalThis.fetch = async (_, init) => {
      const req = JSON.parse(String(init?.body))
      if (req.action === "read") return read(doc, revision)
      if (req.expectedRevision !== revision) return conflict(doc, revision)
      writes++
      if (writes === 1 && mode !== "after commit" && mode !== "committed retention") throw new Error("Offline")
      doc = req.settings
      revision++
      if (writes === 1) throw new Error("Reply lost")
      return written(revision)
    }
    const p = signedInProfile(fetch)
    p.accounts.set(TENANT_A, "a")
    await p.sync.signedIn(TENANT_A)
    expect(p.sync.state(TENANT_A).otherScheduleOwnerSince).toBe(DATE)
    const retention = mode.includes("retention")
    if (retention) {
      p.preferences.set({ retentionDays: 180 })
      p.sync.localChanged()
      await p.sync.sync(TENANT_A)
    } else await p.sync.claimSchedule(TENANT_A)
    expect(p.sync.state(TENANT_A).error?.kind).toBe("offline")
    if (mode === "changed schedule") doc.tenant.schedule = { ...schedule, time: "08:00" }
    if (mode === "changed owner") doc.tenant.scheduleOwner = { installId: TENANT_B, since: DATE }
    if (mode.startsWith("changed")) revision++
    if (retention) await p.sync.claimSchedule(TENANT_A)
    else await p.sync.retry(TENANT_A)
    if (mode.startsWith("changed")) {
      expect(p.sync.state(TENANT_A).error?.message).toContain("Review the latest schedule")
      await p.sync.retry(TENANT_A)
      expect(writes).toBe(1)
      expect(p.scheduler.stored()[0]?.enabled).toBe(false)
      return
    }
    if (retention) expect(doc.app.preferences).toMatchObject({ retentionDays: 180 })
    if (mode === "after commit") expect(writes).toBe(1)
    expect(p.sync.state(TENANT_A).otherScheduleOwnerSince).toBeUndefined()
    expect(p.sync.state(TENANT_A).phase).toBe("synced")
    expect(doc.tenant.scheduleOwner).toMatchObject({ installId: INSTALL })
    expect(p.scheduler.stored()[0]?.enabled).toBe(true)
  },
)
