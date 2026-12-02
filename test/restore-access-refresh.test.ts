import { expect, it, vi } from "vitest"
import { ConnectionCapabilities, restorePackForPath } from "../src/main/auth/connection-capabilities"
import { buildPackReviewPlan, createRestoreAccessRefresh, createRestorePackVerification, type SilentPackProof } from "../src/main/auth/restore-access-refresh"
import { connectionChoice } from "../src/main/auth/connection-coverage"
import { TenantConnections } from "../src/main/auth/tenant-connections"
import { ModuleSettings } from "../src/main/services/settings"
import { executionMetadata } from "../src/main/api/execution-metadata"
import { INTUNE_TYPES, restoreCapability } from "../src/shared/intune/registry"
import { moduleForFolder, PACK_REQUIRED } from "../src/shared/services/modules"
import { isPackWriteScope, resourcePackScopes, servicePack, tenantPermissionPacks } from "../src/shared/services/permission-packs"
import { TENUVAULT_CLIENT_ID, type TenantConnection } from "../src/shared/tenant-connection"

const SOURCE = "00000000-0000-4000-8000-000000000001"
const TARGET = "00000000-0000-4000-8000-000000000002"
const pack = servicePack("intune", "restore")
const backup = servicePack("intune", "backup")
const record = (): TenantConnection => ({
  version: 1, method: "tenuvaultApp", origin: "wizard", clientId: TENUVAULT_CLIENT_ID,
  createdAt: "", updatedAt: "", graphScopes: backup.scopes,
})

function verificationFixture() {
  const key = `auth.connection.${TARGET}`
  const values = new Map([[key, JSON.stringify(record())]])
  const store = {
    get: (name: string) => values.get(name) ?? null,
    set: (name: string, value: string) => { values.set(name, value) },
    delete: (name: string) => { values.delete(name) },
    setMany: vi.fn((entries: Record<string, string>) => {
      for (const [name, value] of Object.entries(entries)) values.set(name, value)
    }),
  }
  const connections = new TenantConnections({ store, signIn: {}, coverage: () => [] })
  const moduleSettings = new ModuleSettings(store)
  let account = { tenantId: TARGET, clientId: TENUVAULT_CLIENT_ID, homeAccountId: "selected" }
  const proof: SilentPackProof = { ...account, scopes: new Set(pack.scopes) }
  const silentPackCheck = vi.fn(async (_account: typeof account, _pack: typeof pack) => proof)
  let now = 0
  const verification = createRestorePackVerification({
    connections, moduleSettings, accounts: { get: () => account },
    checkLicense: async () => true, licenseEnabled: () => true, silentPackCheck,
  }, () => now)
  return {
    verification, proof, silentPackCheck, store, connections, moduleSettings,
    advance: (ms: number) => { now += ms },
    switchAccount: () => { account = { ...account, homeAccountId: "other" } },
    changeRecord: () => store.set(key, JSON.stringify({ ...record(), updatedAt: "changed" })),
  }
}

it("lists enabled service restore packs separately from backup sign-in packs and requires all scopes for Allowed", () => {
  const { moduleSettings, verification } = verificationFixture()
  moduleSettings.setChoice(TARGET, { intune: { access: "backup" }, conditionalAccess: { access: "backup" } })
  const packs = tenantPermissionPacks(connectionChoice(moduleSettings.get(TARGET)), { azure: true, audit: true })
  const conditionalAccess = servicePack("conditionalAccess", "restore")
  const graphScopes = [...pack.scopes, ...conditionalAccess.scopes.filter(isPackWriteScope)]
  const plan = buildPackReviewPlan(packs, { ...record(), graphScopes }, id => verification.packForService(TARGET, id))

  expect(plan.restore).toEqual([
    { service: "intune", label: "Intune", pack, granted: true },
    { service: "conditionalAccess", label: "Entra Conditional Access", pack: conditionalAccess, granted: false },
  ])
  expect(plan.packs).toBe(packs)
  expect(resourcePackScopes(plan.packs, "graph").filter(isPackWriteScope)).toEqual([])
  expect(packs.map(item => item.id)).toEqual(["basics", "intune-backup", "conditionalAccess-backup", "management", "storage", "audit"])
})

it("omits a restore pack with read scopes only and hides the rows for own-app connections", () => {
  const packs = [backup]
  const readOnly = { ...backup, id: "intune-restore" }
  const packForService = vi.fn(() => readOnly)
  expect(buildPackReviewPlan(packs, record(), packForService)).toEqual({ packs, restore: [] })
  packForService.mockClear()
  expect(buildPackReviewPlan(packs, { ...record(), method: "ownApp" }, packForService)).toEqual({ packs })
  expect(packForService).not.toHaveBeenCalled()
})

it.each([
  ["wrong tenant", { tenantId: SOURCE }],
  ["wrong app", { clientId: SOURCE }],
  ["wrong account", { homeAccountId: "other" }],
  ["missing write scope", { scopes: new Set(pack.scopes.filter(scope => scope !== pack.scopes.find(isPackWriteScope))) }],
] as const)("persists nothing with a silent proof for %s", async (_case, override) => {
  const f = verificationFixture()
  f.silentPackCheck.mockResolvedValueOnce({ ...f.proof, ...override })
  await expect(f.verification.verify(TARGET, pack)).resolves.toBe(false)
  expect(f.store.setMany).not.toHaveBeenCalled()
  expect(f.verification.recentlyVerified(TARGET)).toBe(false)
})

it.each(["switchAccount", "changeRecord"] as const)("persists nothing when %s occurs during the silent check", async change => {
  const f = verificationFixture()
  f.silentPackCheck.mockImplementationOnce(async () => {
    await Promise.resolve()
    f[change]()
    return f.proof
  })
  await expect(f.verification.verify(TARGET, pack)).resolves.toBe(false)
  expect(f.silentPackCheck).toHaveBeenCalledOnce()
  expect(f.store.setMany).not.toHaveBeenCalled()
  expect(f.verification.recentlyVerified(TARGET)).toBe(false)
})

it("saves the full pack and restore settings and renews the recent verification window for already persisted scopes", async () => {
  const f = verificationFixture()
  const entries = f.moduleSettings.restoreAccessEntries(TARGET, "intune")
  await expect(f.verification.verify(TARGET, pack)).resolves.toBe(true)
  expect(f.store.setMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(entries))
  expect(f.connections.get(TARGET)?.graphScopes).toEqual(expect.arrayContaining(pack.scopes))
  expect(f.moduleSettings.get(TARGET).intune.access).toBe("restore")
  expect(f.verification.recentlyVerified(TARGET)).toBe(true)
  f.advance(10 * 60_000)
  expect(f.verification.recentlyVerified(TARGET)).toBe(false)
  await expect(f.verification.verify(TARGET, pack)).resolves.toBe(true)
  expect(f.verification.recentlyVerified(TARGET)).toBe(true)
  f.advance(10 * 60_000 - 1)
  expect(f.verification.recentlyVerified(TARGET)).toBe(true)
  f.advance(1)
  expect(f.verification.recentlyVerified(TARGET)).toBe(false)
})

it.each(["restore", "promotion", "copy"])("discovers out-of-band consent before %s and admits the destination token", async mode => {
  const connections = new Map([[SOURCE, record()], [TARGET, record()]])
  let consented = false
  const verify = vi.fn(async (tenant: string) => {
    if (!consented) throw new Error("Permission approval required")
    connections.get(tenant)!.graphScopes = pack.scopes
  })
  const caps = new ConnectionCapabilities(tenant => connections.get(tenant) ?? null, () => [pack], async () => true, () => true, verify)
  const copy = mode === "copy"
  const path = mode === "promotion" ? "promotion" : "restore-backup"
  const request = () => new Request(`http://test/api/${path}`, {
    method: "POST",
    body: JSON.stringify(copy ? { tenantId: SOURCE, targetTenants: [{ tenantId: TARGET }] } : { tenantId: TARGET, action: "apply" }),
  })
  const refused = await caps.guard(request())
  expect(refused?.status).toBe(403)
  expect(await refused?.json()).toMatchObject({ error: PACK_REQUIRED })
  consented = true
  expect(await caps.guard(request())).toBeNull()
  expect(verify.mock.calls).toEqual([[TARGET], [TARGET]])
  expect(connections.get(SOURCE)?.graphScopes).toEqual(backup.scopes)

  const dispatch = async (tenant: string) => {
    const claims = { tid: tenant, azp: TENUVAULT_CLIENT_ID, scp: connections.get(tenant)!.graphScopes!.join(" ") }
    const token = `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`
    const url = new URL("https://graph.microsoft.com/beta/deviceManagement/configurationPolicies")
    const authorization = await caps.authorizeRequest(url, url, { method: "POST", headers: { Authorization: `Bearer ${token}` } }, copy ? SOURCE : TARGET)
    authorization?.beforeDispatch?.()
  }
  await executionMetadata.run(copy ? {
    copyTenants: { source: SOURCE, destinations: [TARGET] }, connections: caps.bindConnections([SOURCE, TARGET]),
  } : {}, async () => {
    await expect(dispatch(TARGET)).resolves.toBeUndefined()
    if (copy) await expect(dispatch(SOURCE)).rejects.toThrow("sign-in method changed")
  })
})

it("throttles failed checks per tenant and pack and shares simultaneous attempts", async () => {
  let now = 0
  const conditional = servicePack("conditionalAccess", "restore")
  const verify = vi.fn(async (_tenant: string, _pack: typeof pack): Promise<boolean> => { throw new Error("Permission approval required") })
  const refresh = createRestoreAccessRefresh(() => [pack, conditional], verify, () => now)
  await Promise.all([refresh(TARGET), refresh(TARGET)])
  expect(verify.mock.calls).toEqual([[TARGET, pack], [TARGET, conditional]])
  now += 59_999
  await refresh(TARGET)
  await refresh(SOURCE)
  expect(verify.mock.calls.slice(2)).toEqual([[SOURCE, pack], [SOURCE, conditional]])
  now++
  await refresh(TARGET)
  expect(verify.mock.calls.slice(4)).toEqual([[TARGET, pack], [TARGET, conditional]])
})

const restorable = INTUNE_TYPES.filter(type => {
  const entry = moduleForFolder(type.folder)
  return entry && ["intune", "conditionalAccess"].includes(entry.module.id) &&
    !["none", "metadata"].includes(restoreCapability(type)) &&
    !entry.part.restoreNotRequested && entry.part.restore.delegated !== "unsupported"
})
it.each(restorable)("admits the delegated restore requirements for $folder", type => {
  const { module, part, area } = moduleForFolder(type.folder)!
  const restore = servicePack(module.id, "restore", area.optIn ? [area.id] : [])
  expect(restorePackForPath(`/beta/${type.path}`)).toBe(restore.id)
  if (part.restore.delegated === "unsupported") throw new Error("Expected delegated restore requirements")
  for (const alternatives of part.restore.delegated) {
    expect(alternatives.some(scope => restore.scopes.includes(scope)), alternatives.join(" or ")).toBe(true)
  }
})
