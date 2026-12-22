import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { connectionChoice, connectionCoverage } from "../src/main/auth/connection-coverage"
import { accountStore } from "../src/main/auth/stores"
import { TenantConnections, TENANT_LIST_KEY, type StagedSignIn } from "../src/main/auth/tenant-connections"
import { ModuleSettings } from "../src/main/services/settings"
import { SecureStore } from "../src/main/storage/secure-store"
import { evaluateHealth } from "../src/shared/connection-health/evaluate"
import { graphPermissions, type PermissionChoice } from "../src/shared/services/manifest"
import { DEFAULT_ONBOARDING_CHOICE } from "../src/shared/services/onboarding"
import { resourcePackScopes, tenantPermissionPacks } from "../src/shared/services/permission-packs"
import { ownAppSwitchMessage, TENUVAULT_CLIENT_ID, type SignInMethod } from "../src/shared/tenant-connection"

// A tenant connected with 0.5.4: its profile names the own app registration, and no access level is stored.
const fixture = JSON.parse(readFileSync(new URL("./fixtures/tenant-connections/0.5.4-nightly.json", import.meta.url), "utf8")) as Record<string, string>
const profile = JSON.parse(fixture[TENANT_LIST_KEY]!)[0] as { credentials: { tenantId: string; appId: string } }
const TENANT = profile.credentials.tenantId
const OWN = profile.credentials.appId.toLowerCase()
const NEXT = "cccccccc-1111-1111-1111-111111111111"
const NOW = "2026-11-29T12:00:00.000Z"

// The tenant's services as 0.5.4 left them (Intune, and Conditional Access for this tenant), at each access level.
const services = (access: "backup" | "restore"): PermissionChoice => ({ intune: { access }, conditionalAccess: { access: "backup" } })
// A backup-only own registration, like the reviewed read registrations of session 3f.
const READ_ONLY = [...graphPermissions(services("backup"), "delegated")]
// A registration made by the 0.5.4 setup script, which grants Intune write access.
const READ_WRITE = [...graphPermissions(services("restore"), "delegated")]
const INTUNE_WRITE = READ_WRITE.filter(scope => scope.startsWith("DeviceManagement") && scope.includes("ReadWrite"))

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

/** The switch as the main process wires it, with the real coverage checks and the packs the TenuVault app asks for. */
function tenant(options: { own: readonly string[]; tenuvault?: (requested: string[]) => string[]; modules?: string } = { own: READ_ONLY }) {
  dir = mkdtempSync(join(tmpdir(), "tv-legacy-level-"))
  const cipher = { encrypt: (text: string) => Buffer.from(Buffer.from(text).map(byte => byte ^ 0xff)), decrypt: (value: Buffer) => value.map(byte => byte ^ 0xff).toString() }
  const store = new SecureStore(join(dir, "app-state.bin"), cipher)
  store.setMany({ ...fixture, ...(options.modules ? { "services.modules": options.modules } : {}) })
  accountStore(store).set({ tenantId: TENANT, clientId: OWN, username: "admin@contoso.example", homeAccountId: "home" })
  const modules = new ModuleSettings(store)
  const packs = () => tenantPermissionPacks(connectionChoice(modules.get(TENANT)), { azure: false, audit: false })
  const own = new Map<string, readonly string[]>([[OWN, options.own]])
  const requested: string[][] = []
  const staged = (clientId: string, granted: readonly string[], graphScopes?: string[]): StagedSignIn => ({
    account: { tenantId: TENANT, clientId, username: "admin@contoso.example", homeAccountId: "home" },
    accessToken: "opaque-token", grantedScopes: granted, ...(graphScopes ? { graphScopes } : {}),
  })
  const signIn = {
    tenuvaultApp: vi.fn(async (_tenant: string, clientId: string) => {
      const scopes = resourcePackScopes(packs(), "graph")
      requested.push(scopes)
      return staged(clientId, options.tenuvault?.(scopes) ?? scopes, scopes)
    }),
    ownApp: vi.fn(async (_tenant: string, clientId: string) => staged(clientId, own.get(clientId) ?? READ_ONLY)),
  }
  const coverage = (backupOnly: boolean) => (tenantId: string, method: SignInMethod, token: string, graphScopes?: string[], granted?: readonly string[]) =>
    connectionCoverage(modules.get(tenantId), method, token, graphScopes, granted, backupOnly)
  new TenantConnections({ store, signIn: {}, coverage: () => [], now: () => new Date(NOW) }).migrate()
  const connections = new TenantConnections({
    store, signIn, coverage: coverage(false), backupCoverage: coverage(true), now: () => new Date(NOW), available: async () => true,
  })
  return { store, modules, connections, signIn, requested, own, packs }
}

const writes = (scopes: readonly string[]) => scopes.filter(scope => scope.includes("ReadWrite"))

describe("the access level of a tenant connected before 0.6", () => {
  it("L2: a backup-only registration switches to the TenuVault app and back", async () => {
    const f = tenant({ own: READ_ONLY })
    const storedBefore = f.store.get("services.modules")
    expect(f.connections.get(TENANT)).toMatchObject({ origin: "legacy", method: "ownApp", clientId: profile.credentials.appId })
    expect(f.modules.get(TENANT).intune.access).toBe("backup")

    await expect(f.connections.switch(TENANT, { method: "tenuvaultApp" })).resolves.toMatchObject({
      connection: { origin: "wizard", method: "tenuvaultApp", clientId: TENUVAULT_CLIENT_ID, ownClientId: profile.credentials.appId }, missing: [],
    })
    const back = await f.connections.switch(TENANT, { method: "ownApp", clientId: OWN })
    expect(back).toMatchObject({ connection: { origin: "wizard", method: "ownApp", clientId: OWN }, missing: [] })
    expect(ownAppSwitchMessage(back)).toBe("App registration updated.")
    // Again, and to another backup-only registration.
    await f.connections.switch(TENANT, { method: "tenuvaultApp" })
    await expect(f.connections.switch(TENANT, { method: "ownApp", clientId: NEXT })).resolves.toMatchObject({ connection: { method: "ownApp", clientId: NEXT }, missing: [] })
    // Nothing escalates the level on the way: the stored settings are as 0.5.4 wrote them.
    expect(f.store.get("services.modules")).toBe(storedBefore)
  })

  it("L5: switching to the TenuVault app asks for backup scopes only", async () => {
    const f = tenant({ own: READ_ONLY })
    await f.connections.switch(TENANT, { method: "tenuvaultApp" })
    expect(f.requested).toHaveLength(1)
    expect(writes(f.requested[0]!)).toEqual([])
    expect(f.packs().map(pack => pack.id)).toEqual(["basics", "intune-backup", "conditionalAccess-backup"])
    // Changing the own registration in place names nothing missing either.
    const g = tenant({ own: READ_ONLY })
    const changed = await g.connections.switch(TENANT, { method: "ownApp", clientId: NEXT })
    expect(changed.missing).toEqual([])
    expect(ownAppSwitchMessage(changed)).toBe("App registration updated.")
  })

  it("a read-write registration from the 0.5.4 setup script keeps restore without a new prompt", async () => {
    const f = tenant({ own: READ_WRITE })
    expect(f.modules.get(TENANT).intune.access).toBe("backup")
    const settings = f.modules.get(TENANT)
    // The Check step: backups and restores are ready, and nothing is named to add.
    const health = evaluateHealth({
      tenantId: TENANT, clientId: OWN, reader: null, storage: "local", settings,
      connections: [{ clientId: OWN, mode: "delegated", account: "home", graph: { at: NOW, permissions: READ_WRITE }, runs: [], verified: {}, refused: {}, updatedAt: NOW }],
    }, new Date(NOW)).report
    const intune = health.services.find(service => service.id === "intune")!
    expect(intune).toMatchObject({ access: "backup", permissions: "present", missing: [] })
    expect(intune.areas.filter(area => !area.optIn && area.id !== "devices").every(area => area.restore === "present")).toBe(true)
    // Its sign-in and a switch back to it ask for and require nothing more.
    expect(connectionCoverage(settings, "ownApp", "opaque-token", undefined, READ_WRITE)).toEqual([])
    await f.connections.switch(TENANT, { method: "tenuvaultApp" })
    expect(writes(f.requested[0]!)).toEqual([])
    await expect(f.connections.switch(TENANT, { method: "ownApp", clientId: OWN })).resolves.toMatchObject({ missing: [] })
  })

  it("leaves a wizard tenant with an explicit restore level as it is, and switches it back when only restore permissions are missing", async () => {
    const restore = JSON.stringify({ [TENANT]: { intune: { enabled: true, connection: "default", access: "restore", areas: {} } } })
    const f = tenant({ own: READ_ONLY, modules: restore })
    expect(f.modules.get(TENANT).intune.access).toBe("restore")
    await f.connections.switch(TENANT, { method: "tenuvaultApp" })
    // The TenuVault app still asks for the Intune write scopes that level names.
    expect(writes(f.requested[0]!).sort()).toEqual([...INTUNE_WRITE].sort())
    // Back to a registration with the backup permissions: the switch goes ahead, and restore permissions come at the first restore.
    const back = await f.connections.switch(TENANT, { method: "ownApp", clientId: OWN })
    expect(back).toMatchObject({ connection: { method: "ownApp", clientId: OWN }, restoreLater: true })
    expect(back.missing).toEqual(expect.arrayContaining(INTUNE_WRITE))
    expect(ownAppSwitchMessage(back)).toBe("App registration updated. Restore permissions are requested at the first restore.")
    expect(f.store.get("services.modules")).toBe(restore)
    expect(f.modules.get(TENANT).intune.access).toBe("restore")
  })

  it("still refuses a switch to a registration that cannot back up", async () => {
    const f = tenant({ own: READ_ONLY })
    await f.connections.switch(TENANT, { method: "tenuvaultApp" })
    f.own.set(OWN, READ_ONLY.filter(scope => scope !== "DeviceManagementConfiguration.Read.All"))
    await expect(f.connections.switch(TENANT, { method: "ownApp", clientId: OWN })).rejects.toThrow(/missing required permissions \(DeviceManagementConfiguration\.Read\.All\)/)
    expect(f.connections.get(TENANT)).toMatchObject({ method: "tenuvaultApp" })
  })

  it("keeps fresh onboarding as it is: setup stores backup access, and the TenuVault app asks for backup scopes", () => {
    const f = tenant({ own: READ_ONLY, modules: "{}" })
    f.modules.setChoice(TENANT, DEFAULT_ONBOARDING_CHOICE)
    const stored = JSON.parse(f.store.get("services.modules")!)[TENANT]
    expect(stored.intune).toMatchObject({ enabled: true, access: "backup" })
    expect(f.modules.get(TENANT).intune.access).toBe("backup")
    expect(writes(resourcePackScopes(f.packs(), "graph"))).toEqual([])
    expect(f.packs().map(pack => pack.id)).toEqual(["basics", "intune-backup"])
  })
})
