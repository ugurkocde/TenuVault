import { generateKeyPairSync, sign } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { planGuard } from "../src/main/api/plan-gates"
import { LicenseService } from "../src/main/license/service"
import { otherTenantOfLicense, type LicensePairView } from "../src/shared/other-tenant-restore"
import { OTHER_TENANT_RESTORE_NOTE, type Plan } from "../src/shared/plans"
import { memoryStore } from "./helpers"

const A = "11111111-1111-4111-8111-111111111111"
const B = "22222222-2222-4222-8222-222222222222"
const C = "33333333-3333-4333-8333-333333333333"

const pro = (tenantId: string, extra: Partial<LicensePairView> = {}): LicensePairView => ({ tenantId, entitled: true, plan: "pro", source: "key", licenseGroup: "group-1", ...extra })
const trial = (tenantId: string): LicensePairView => ({ tenantId, entitled: true, plan: "pro", source: "trial" })

describe("otherTenantOfLicense", () => {
  it("pairs two Pro tenants of one key, either way", () => {
    expect(otherTenantOfLicense([pro(A), pro(B)], A, B)).toBe(true)
    expect(otherTenantOfLicense([pro(A), pro(B)], B.toUpperCase(), A)).toBe(true)
  })

  it("pairs two tenants of one organization license, and a key tenant with an organization tenant of the same key", () => {
    expect(otherTenantOfLicense([pro(A, { source: "tenant" }), pro(B, { source: "tenant" })], A, B)).toBe(true)
    expect(otherTenantOfLicense([pro(A), pro(B, { source: "tenant" })], A, B)).toBe(true)
  })

  it("pairs two Pro trials on this computer", () => {
    expect(otherTenantOfLicense([trial(A), trial(B)], A, B)).toBe(true)
  })

  it("refuses another key, a Pro and a trial tenant, Community, MSP and missing license data", () => {
    expect(otherTenantOfLicense([pro(A), pro(B, { licenseGroup: "group-2" })], A, B)).toBe(false)
    expect(otherTenantOfLicense([pro(A), trial(B)], A, B)).toBe(false)
    expect(otherTenantOfLicense([trial(A), pro(B)], A, B)).toBe(false)
    expect(otherTenantOfLicense([pro(A), pro(B, { plan: "community", entitled: false, licenseGroup: undefined })], A, B)).toBe(false)
    expect(otherTenantOfLicense([pro(A, { plan: "msp" }), pro(B, { plan: "msp" })], A, B)).toBe(false)
    expect(otherTenantOfLicense([pro(A), pro(B, { entitled: false })], A, B)).toBe(false)
    expect(otherTenantOfLicense([pro(A, { licenseGroup: undefined }), pro(B, { licenseGroup: undefined })], A, B)).toBe(false)
    expect(otherTenantOfLicense([pro(A), pro(B, { source: null })], A, B)).toBe(false)
    expect(otherTenantOfLicense([pro(A)], A, B)).toBe(false)
    expect(otherTenantOfLicense([], A, B)).toBe(false)
    expect(otherTenantOfLicense([pro(A), pro(B)], A, A)).toBe(false)
  })
})

describe("planGuard for a restore into another tenant", () => {
  const request = (body: Record<string, unknown>) => new Request("http://tenuvault.internal/api/restore-backup", {
    method: "POST",
    body: JSON.stringify({ tenantId: A, backupId: "backup-1", restoreType: "selective", selectedPolicies: [{ path: "a" }, { path: "b" }], mode: "copy", assignments: false, targetTenants: [{ tenantId: B, appId: B }], ...body }),
  })
  const plans = (byTenant: Record<string, Plan | null>) => async (tenantId: string) => byTenant[tenantId.toLowerCase()] ?? null
  const guard = (byTenant: Record<string, Plan | null>, tenants: LicensePairView[]) =>
    planGuard(plans(byTenant), (source, target) => otherTenantOfLicense(tenants, source, target))
  const proPlans = { [A]: "pro", [B]: "pro", [C]: "pro" } as Record<string, Plan>
  const refused = async (response: Response | null, upgrade = "bulkActions") => {
    expect(response?.status).toBe(402)
    const body = await response?.json() as { upgrade: string; error: string }
    expect(body.upgrade).toBe(upgrade)
    return body
  }

  it("lets Pro restore copies into the other tenant of the same key", async () => {
    expect(await guard(proPlans, [pro(A), pro(B)])(request({}))).toBeNull()
    expect(await guard(proPlans, [pro(A), pro(B)])(request({ mode: undefined, assignments: undefined }))).toBeNull()
    expect(await guard(proPlans, [trial(A), trial(B)])(request({}))).toBeNull()
  })

  it("refuses a third tenant, with the Pro rule in the message", async () => {
    const tenants = [pro(A), pro(B), pro(C, { plan: "community", entitled: false, licenseGroup: undefined })]
    const body = await refused(await guard({ ...proPlans, [C]: "community" }, tenants)(request({ targetTenants: [{ tenantId: C, appId: C }] })))
    expect(body.error).toBe(OTHER_TENANT_RESTORE_NOTE)
  })

  it("refuses a Pro tenant of another key", async () => {
    await refused(await guard(proPlans, [pro(A), pro(B), pro(C, { licenseGroup: "group-2" })])(request({ targetTenants: [{ tenantId: C, appId: C }] })))
  })

  it("refuses a Pro tenant paired with a trial tenant", async () => {
    await refused(await guard(proPlans, [pro(A), trial(B)])(request({})))
    await refused(await guard(proPlans, [trial(A), pro(B)])(request({})))
  })

  it("refuses Community, even when the license data claims a pair", async () => {
    const community = { [A]: "community", [B]: "community" } as Record<string, Plan>
    const response = await planGuard(plans(community), () => true)(request({ selectedPolicies: [{ path: "a" }] }))
    expect((await refused(response, "otherTenantRestore")).error).toBe(OTHER_TENANT_RESTORE_NOTE)
  })

  it("refuses bulk runs, replace in place and restoring assignments on Pro", async () => {
    const tenants = [pro(A), pro(B), pro(C)]
    for (const body of [
      { targetTenants: [{ tenantId: B, appId: B }, { tenantId: C, appId: C }] },
      { bulk: true },
      { mode: "replace" },
      { assignments: true },
    ]) await refused(await guard(proPlans, tenants)(request(body)))
  })

  it("fails closed when the license data is missing or cannot be read", async () => {
    await refused(await guard(proPlans, [])(request({})))
    await refused(await planGuard(plans(proPlans), () => { throw new Error("license status unavailable") })(request({})))
    await refused(await planGuard(plans(proPlans))(request({})))
  })

  it("still checks every other feature on both tenants", async () => {
    // A Pro rule match never lifts the plan check of the target tenant itself.
    expect((await guard({ [A]: "pro", [B]: null }, [pro(A), pro(B)])(request({})))?.status).toBe(402)
  })

  it("leaves MSP copies as they are", async () => {
    const msp = { [A]: "msp", [B]: "msp", [C]: "msp" } as Record<string, Plan>
    const tenants = [pro(A, { plan: "msp" }), pro(B, { plan: "msp" }), pro(C, { plan: "msp" })]
    expect(await guard(msp, tenants)(request({ targetTenants: [{ tenantId: B, appId: B }, { tenantId: C, appId: C }] }))).toBeNull()
    expect(await guard(msp, tenants)(request({}))).toBeNull()
    expect(await guard(msp, tenants)(request({ targetTenants: [{ tenantId: C, appId: C }] }))).toBeNull()
  })

  it("resolves both plans before reading the license, so an expired token is refreshed first", async () => {
    let fresh = false
    const planOf = vi.fn(async () => { fresh = true; return "pro" as Plan })
    const response = await planGuard(planOf, (source, target) => otherTenantOfLicense(fresh ? [pro(A), pro(B)] : [], source, target))(request({}))
    expect(response).toBeNull()
    expect(planOf).toHaveBeenCalledTimes(2)
  })
})

describe("license status for the other tenant rule", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString()
  const INSTALL = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
  const token = (tenantId: string, act: string, sub: string) => {
    const iat = Math.floor(Date.now() / 1000)
    const body = Buffer.from(JSON.stringify({ v: 2, sub, act, plan: "pro", tenantId, installId: INSTALL, tenants: 2, status: "granted", iat, exp: iat + 14 * 86400 })).toString("base64url")
    return `${body}.${sign(null, Buffer.from(body), privateKey).toString("base64url")}`
  }
  let store: ReturnType<typeof memoryStore>
  beforeEach(() => {
    store = memoryStore()
    store.set("license.installId", INSTALL)
  })
  const service = () => new LicenseService({
    store, persist: true, publicKey: publicPem, apiBase: "http://127.0.0.1:9", appVersion: "0.6.0", platform: "win32",
    fetch: vi.fn(async () => Response.json({}, { status: 500 })) as unknown as typeof fetch, idToken: async () => null, clientId: () => null,
  })

  it("gives tenants of one key the same opaque license group, never the key id", () => {
    store.set("license.state", JSON.stringify({ key: "TEST-KEY", activations: {
      [A]: { activationId: "act-a", token: token(A, "act-a", "key-id-1") },
      [B]: { activationId: "act-b", token: token(B, "act-b", "key-id-1") },
      [C]: { activationId: "act-c", token: token(C, "act-c", "key-id-2") },
    } }))
    const tenants = service().status([]).tenants
    const group = (id: string) => tenants.find((tenant) => tenant.tenantId === id)?.licenseGroup
    expect(group(A)).toMatch(/^[0-9a-f]{16}$/)
    expect(group(A)).toBe(group(B))
    expect(group(C)).not.toBe(group(A))
    expect(JSON.stringify(tenants)).not.toContain("key-id-1")
    expect(otherTenantOfLicense(tenants, A, B)).toBe(true)
    expect(otherTenantOfLicense(tenants, A, C)).toBe(false)
  })
})
