import { generateKeyPairSync, sign } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ConnectionCapabilities } from "../src/main/auth/connection-capabilities"
import { accountStore } from "../src/main/auth/stores"
import { TenantConnections, TENANT_LIST_KEY, type StagedSignIn } from "../src/main/auth/tenant-connections"
import { scheduledCoverage } from "../src/main/backup/schedule-prepare"
import { BackupScheduler } from "../src/main/backup/scheduler"
import { organizationClientIds } from "../src/main/license/client-ids"
import { LicenseService } from "../src/main/license/service"
import { SecureStore } from "../src/main/storage/secure-store"
import { DELEGATED_CLIENT_SECRET, RESOURCE_SCOPES } from "../src/shared/constants"
import { TENUVAULT_APP_UNAVAILABLE, TENUVAULT_CLIENT_ID, type SignInMethod } from "../src/shared/tenant-connection"

// A tenant connected with 0.5.4: its profile names the own app registration, in the case 0.5.x wrote it.
const settings = JSON.parse(readFileSync(new URL("./fixtures/tenant-connections/0.5.4-nightly.json", import.meta.url), "utf8")) as Record<string, string>
const profile = JSON.parse(settings[TENANT_LIST_KEY]!)[0] as { name: string; createdAt: string; credentials: { tenantId: string; appId: string; clientSecret: string }; resources: Record<string, string> }
const TENANT = profile.credentials.tenantId
const OWN = profile.credentials.appId
const NEXT = "cccccccc-1111-1111-1111-111111111111"
const NOW = "2026-11-24T12:00:00.000Z"
const LATER = "2026-11-26T12:00:00.000Z"

// Everything a tenant has besides its sign-in. Opaque values: the switch must leave them as they are.
const PRESERVED = {
  "backup.keyring": "keyring-fixture",
  "backup.recovery-exported": "recovery-key-exported-fixture",
  "backup.schedules": JSON.stringify({ [TENANT]: { tenantId: TENANT, enabled: true, frequency: "daily", time: "02:00", since: NOW, attempts: 0, nextRunAt: null } }),
  "backup.recentRuns": "backup-history-fixture",
  "backup.localFolder": "storage-folder-fixture",
  [`backupReader.${TENANT}`]: "backup-reader-fixture",
  [`backup.retention.${TENANT}`]: "retention-progress-fixture",
  "license.state": "license-state-fixture",
  [`connectionHealth.${TENANT}`]: "connection-health-fixture",
}

const staged = (clientId: string): StagedSignIn => ({
  account: { tenantId: TENANT, clientId, username: "admin@contoso.example", homeAccountId: "home" },
  accessToken: "token",
  cacheWrites: () => ({ [`msal.${clientId}`]: "staged-cache" }),
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

let dir: string | undefined
afterEach(() => {
  vi.useRealTimers()
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

function legacyTenant(options: { available?: boolean; state?: Record<string, string> } = {}) {
  dir = mkdtempSync(join(tmpdir(), "tv-legacy-switch-"))
  const cipher = { encrypt: (text: string) => Buffer.from(Buffer.from(text).map(byte => byte ^ 0xff)), decrypt: (value: Buffer) => value.map(byte => byte ^ 0xff).toString() }
  const file = join(dir, "app-state.bin")
  const tokenFile = join(dir, "token-cache.bin")
  const store = new SecureStore(file, cipher)
  const legacyCache = new SecureStore(tokenFile, cipher)
  store.setMany({ ...settings, ...(options.state ?? PRESERVED) })
  // The 0.5.x sign-in: its account and its token cache.
  accountStore(store).set(staged(OWN).account)
  legacyCache.set(`msal.${OWN}`, "0.5.x token cache")
  const signIn = vi.fn(async (_tenant: string, clientId: string) => staged(clientId))
  const available = vi.fn(async (_method: SignInMethod) => options.available ?? true)
  const beforeSwitch = vi.fn((_tenant: string, _clientId: string): void => undefined)
  const host = {
    store, legacyCache, signIn: { ownApp: signIn, tenuvaultApp: signIn }, coverage: () => [], now: () => new Date(LATER),
    beforeSwitch: (tenant: string, clientId: string) => beforeSwitch(tenant, clientId), available,
  }
  const upgrade = new TenantConnections({ ...host, now: () => new Date(NOW) })
  upgrade.migrate()
  const connections = new TenantConnections(host)
  const entries = (from: SecureStore = store) => Object.fromEntries(from.keys().map(key => [key, from.get(key)]))
  const reopen = () => new SecureStore(file, cipher)
  const reopenLegacy = () => new SecureStore(tokenFile, cipher)
  const accountsOf = (from: SecureStore, of: TenantConnections) => accountStore(from, undefined, tenant => of.get(tenant)?.method === "tenuvaultApp")
  const restart = () => {
    const reopened = reopen()
    const restarted = new TenantConnections({ ...host, store: reopened, legacyCache: reopenLegacy() })
    restarted.migrate()
    return { store: reopened, connections: restarted, accounts: accountsOf(reopened, restarted) }
  }
  return { store, legacyCache, signIn, available, beforeSwitch, connections, entries, reopen, reopenLegacy, restart, accounts: () => accountsOf(store, connections) }
}

describe("switching a tenant connected before 0.6", () => {
  it("adopts the tenant on its own registration and keeps every other state", async () => {
    const f = legacyTenant()
    expect(f.connections.get(TENANT)).toMatchObject({ origin: "legacy", method: "ownApp", clientId: OWN })
    const before = f.entries()
    const legacyBefore = f.entries(f.legacyCache)
    const signIn = deferred<StagedSignIn>()
    f.signIn.mockImplementationOnce(() => signIn.promise)

    const switching = f.connections.switch(TENANT, { method: "tenuvaultApp" })
    await vi.waitFor(() => expect(f.signIn).toHaveBeenCalledWith(TENANT, TENUVAULT_CLIENT_ID))
    expect(f.connections.get(TENANT)).toMatchObject({
      version: 1, origin: "wizard", method: "ownApp", clientId: OWN, ownClientId: OWN,
      createdAt: profile.createdAt, updatedAt: LATER, profileCreatedAt: profile.createdAt,
    })
    // Adoption writes the connection record and nothing else.
    const adopted = f.entries()
    expect(Object.keys(adopted).filter(key => adopted[key] !== before[key])).toEqual([`auth.connection.${TENANT}`])
    expect(f.entries(f.legacyCache)).toEqual(legacyBefore)

    signIn.resolve(staged(TENUVAULT_CLIENT_ID))
    await expect(switching).resolves.toMatchObject({ connection: { origin: "wizard", method: "tenuvaultApp", clientId: TENUVAULT_CLIENT_ID, ownClientId: OWN } })
    const switched = f.entries()
    for (const key of [...Object.keys(PRESERVED), "services.modules", "renderer.tenuvault_selected_tenant"]) expect(switched[key]).toBe(before[key])
    const saved = JSON.parse(switched[TENANT_LIST_KEY]!)[0]
    expect(saved).toEqual({ ...profile, credentials: { ...profile.credentials, clientSecret: saved.credentials.clientSecret } })
    expect(f.entries(f.legacyCache)).toEqual(legacyBefore)
  })

  it("switches to the TenuVault app and back to an own registration", async () => {
    const f = legacyTenant()
    await f.connections.switch(TENANT, { method: "tenuvaultApp" })
    expect(f.accounts().get(TENANT)?.clientId).toBe(TENUVAULT_CLIENT_ID)
    expect(JSON.parse(f.connections.activeProfiles()!)[0].credentials.appId).toBe(TENUVAULT_CLIENT_ID)
    expect(f.beforeSwitch).toHaveBeenCalledWith(TENANT, OWN)

    await expect(f.connections.switch(TENANT, { method: "ownApp", clientId: OWN })).resolves.toMatchObject({
      connection: { origin: "wizard", method: "ownApp", clientId: OWN.toLowerCase(), ownClientId: OWN.toLowerCase() },
    })
    expect(f.accounts().get(TENANT)?.clientId).toBe(OWN.toLowerCase())
    expect(JSON.parse(f.connections.activeProfiles()!)[0].credentials.appId).toBe(OWN.toLowerCase())
    const restarted = f.restart()
    expect(restarted.accounts.get(TENANT)?.clientId).toBe(OWN.toLowerCase())

    await expect(restarted.connections.switch(TENANT, { method: "ownApp", clientId: NEXT })).resolves.toMatchObject({ connection: { method: "ownApp", clientId: NEXT } })
  })

  it("changes a legacy tenant's own registration in place", async () => {
    const f = legacyTenant()
    await expect(f.connections.switch(TENANT, { method: "ownApp", clientId: OWN.toLowerCase() })).rejects.toThrow("Choose a different")
    expect(f.connections.get(TENANT)?.origin).toBe("legacy")
    await expect(f.connections.switch(TENANT, { method: "ownApp", clientId: NEXT })).resolves.toMatchObject({ connection: { origin: "wizard", clientId: NEXT, ownClientId: NEXT } })
    expect(JSON.parse(f.reopen().get(TENANT_LIST_KEY)!)[0].credentials.appId).toBe(NEXT)
  })

  it("leaves a working own registration connection after a crash between adoption and switch", async () => {
    const f = legacyTenant()
    const profiles = f.store.get(TENANT_LIST_KEY)
    f.signIn.mockImplementationOnce(() => new Promise<StagedSignIn>(() => undefined))
    void f.connections.switch(TENANT, { method: "tenuvaultApp" })
    await vi.waitFor(() => expect(f.signIn).toHaveBeenCalled())

    const restarted = f.restart()
    const record = restarted.connections.get(TENANT)
    expect(record).toMatchObject({ origin: "wizard", method: "ownApp", clientId: OWN, ownClientId: OWN })
    expect(restarted.connections.needsSignInMethod(TENANT)).toBe(false)
    expect(restarted.accounts.get(TENANT)?.clientId).toBe(OWN)
    // The profile is kept; only the placeholder secret is written the way 0.5.x itself writes it.
    const placeholder = Buffer.from(DELEGATED_CLIENT_SECRET).toString("base64")
    const original = JSON.parse(profiles!)
    original[0].credentials.clientSecret = placeholder
    expect(JSON.parse(restarted.store.get(TENANT_LIST_KEY)!)).toEqual(original)
    expect(JSON.parse(restarted.connections.activeProfiles()!)[0].credentials.appId).toBe(OWN)
    expect(f.reopenLegacy().get(`msal.${OWN}`)).toBe("0.5.x token cache")
    expect(() => new ConnectionCapabilities(tenant => restarted.connections.get(tenant)).requireConnection(TENANT, OWN, RESOURCE_SCOPES.graph)).not.toThrow()
    const settled = f.entries(restarted.store)
    restarted.connections.migrate()
    expect(f.entries(restarted.store)).toEqual(settled)

    // The next switch continues from the adopted record.
    await expect(restarted.connections.switch(TENANT, { method: "tenuvaultApp" })).resolves.toMatchObject({ connection: { method: "tenuvaultApp", createdAt: record!.createdAt, ownClientId: OWN } })
  })

  it("keeps the tenant as it is while the TenuVault app kill switch is off", async () => {
    const f = legacyTenant({ available: false })
    const before = f.entries()
    await expect(f.connections.switch(TENANT, { method: "tenuvaultApp" })).rejects.toThrow(TENUVAULT_APP_UNAVAILABLE)
    expect(f.available).toHaveBeenCalledWith("tenuvaultApp")
    expect(f.signIn).not.toHaveBeenCalled()
    expect(f.entries()).toEqual(before)
    expect(f.connections.get(TENANT)?.origin).toBe("legacy")
  })

  it("keeps the own registration in the fields 0.5.x reads after switching to the TenuVault app", async () => {
    const f = legacyTenant()
    await f.connections.switch(TENANT, { method: "tenuvaultApp" })
    const disk = () => JSON.parse(f.reopen().get(TENANT_LIST_KEY)!)[0]
    expect(disk().credentials).toMatchObject({ tenantId: TENANT, appId: OWN })
    expect(disk()).toMatchObject({ name: profile.name, createdAt: profile.createdAt, resources: profile.resources })
    f.connections.saveProfiles(f.connections.activeProfiles())
    expect(disk().credentials.appId).toBe(OWN)

    // 0.5.x signs in again with that registration; back on 0.6 the TenuVault app needs a fresh sign-in.
    const downgraded = f.reopen()
    accountStore(downgraded).set(staged(OWN).account)
    f.reopenLegacy().set(`msal.${OWN}`, "0.5.x signed in again")
    const upgraded = f.restart()
    expect(upgraded.connections.get(TENANT)).toMatchObject({ origin: "wizard", method: "tenuvaultApp", ownClientId: OWN })
    expect(upgraded.accounts.get(TENANT)).toBeNull()
    expect(JSON.parse(upgraded.store.get(TENANT_LIST_KEY)!)[0].credentials.appId).toBe(OWN)
  })

  it("keeps an organization license shared through the own registration", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const install = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    const tokenFor = () => {
      const iat = Math.floor(Date.now() / 1000)
      const body = Buffer.from(JSON.stringify({ v: 1, sub: "sub", act: "act-org", plan: "pro", tenantId: TENANT.toLowerCase(), installId: install, tenants: 1, status: "granted", iat, exp: iat + 14 * 86400 })).toString("base64url")
      return `${body}.${sign(null, Buffer.from(body), privateKey).toString("base64url")}`
    }
    // 0.5.x changed the registration after the upgrade: the profile names it, the legacy record does not.
    const f = legacyTenant({ state: { "license.installId": install } })
    const current = "dddddddd-1111-1111-1111-111111111111"
    const profiles = JSON.parse(f.store.get(TENANT_LIST_KEY)!)
    profiles[0].credentials.appId = current
    f.store.set(TENANT_LIST_KEY, JSON.stringify(profiles))
    accountStore(f.store).set(staged(current).account)
    expect(f.connections.get(TENANT)?.clientId).toBe(OWN)

    const calls: Array<{ action: string; body: Record<string, unknown> }> = []
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const call = { action: String(url).split("/").pop() ?? "", body: init?.body === undefined ? {} : JSON.parse(init.body as string) }
      calls.push(call)
      if (call.action === "health") return Response.json({ organizationLicenses: { clientIdSets: true }, connectMethods: { tenuvaultApp: true } })
      return Response.json({ token: tokenFor(), activationId: "act-org", plan: "pro", source: "tenant" })
    }) as unknown as typeof globalThis.fetch
    const license = new LicenseService({
      store: f.store, persist: true, publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(), apiBase: "http://127.0.0.1:9",
      appVersion: "0.0.0-test", platform: "darwin", fetch,
      idToken: async tenant => f.accounts().get(tenant)?.clientId ?? null,
      clientId: tenant => f.accounts().get(tenant)?.clientId ?? null,
      ownClientId: tenant => f.connections.get(tenant)?.ownClientId ?? null,
    })
    await expect(license.requireEntitlement(TENANT.toLowerCase())).resolves.toBe("pro")
    f.beforeSwitch.mockImplementation((tenant, clientId) => license.rememberOrganizationClient(tenant, clientId))

    await f.connections.switch(TENANT, { method: "tenuvaultApp" })
    expect(f.beforeSwitch).toHaveBeenCalledWith(TENANT, current)
    expect(JSON.parse(f.store.get("license.state")!).activations[TENANT.toLowerCase()]).toMatchObject({ activationId: "act-org", source: "tenant", organizationClientId: current })
    expect(organizationClientIds(f.connections.get(TENANT)?.ownClientId)).toEqual([current, TENUVAULT_CLIENT_ID])

    await license.refreshAll()
    expect(calls.at(-1)).toMatchObject({ action: "tenant", body: { action: "refresh", activationId: "act-org", publicClientProof: TENUVAULT_CLIENT_ID } })
    // The license service accepts the TenuVault app for the registration the license was shared with.
    expect(license.status([TENANT.toLowerCase()]).tenants[0]).toMatchObject({ entitled: true, source: "tenant", plan: "pro" })
    expect(license.status([TENANT.toLowerCase()]).tenants[0]?.organizationRenewalPending).toBeFalsy()
  })

  it("keeps the backup schedule running across the switch", async () => {
    const f = legacyTenant({ state: {} })
    let now = new Date(2026, 10, 24, 12, 0)
    const runs: Array<{ tenantId: string; clientId: string }> = []
    const coverageLicense = { plan: () => "pro" as const, coverageEndedAt: () => undefined, communityPendingTenants: () => [] }
    const scheduler = new BackupScheduler(f.store, async tenantId => {
      const active = JSON.parse(f.connections.activeProfiles()!).find((entry: typeof profile) => entry.credentials.tenantId === tenantId)
      runs.push({ tenantId, clientId: active.credentials.appId })
      return { status: "Completed" as const, message: "" }
    }, undefined, () => now, tenantId => scheduledCoverage(coverageLicense, tenantId, { storageAccountName: profile.resources.storageAccountName! }, f.connections.needsSignInMethod(tenantId)))
    const before = scheduler.set({ tenantId: TENANT, enabled: true, frequency: "daily", time: "02:00" })
    expect(before.nextRunAt).not.toBeNull()

    await f.connections.switch(TENANT, { method: "tenuvaultApp" })
    const after = scheduler.list().find(schedule => schedule.tenantId === TENANT.toLowerCase())
    expect(after).toMatchObject({ enabled: true, frequency: "daily", time: "02:00", nextRunAt: before.nextRunAt })
    expect(after?.pausedReason).toBeUndefined()

    now = new Date(2026, 10, 25, 3, 0)
    await scheduler.tick()
    expect(runs).toEqual([{ tenantId: TENANT.toLowerCase(), clientId: TENUVAULT_CLIENT_ID }])
    expect(scheduler.list()[0]).toMatchObject({ lastStatus: "Completed" })
  })
})
