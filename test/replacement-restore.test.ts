import { describe, expect, it, vi } from "vitest"
import { planGuard } from "../src/main/api/plan-gates"
import { replacementAccess } from "../src/shared/replacement"
import type { TenantLicenseStatus } from "../src/shared/ipc"
import type { Plan } from "../src/shared/plans"

const A = "11111111-1111-4111-8111-111111111111"
const B = "22222222-2222-4222-8222-222222222222"
const C = "33333333-3333-4333-8333-333333333333"
const PAIR = { source: A, target: B, at: 1_793_000_000 }

type View = Pick<TenantLicenseStatus, "tenantId" | "entitled" | "plan" | "source" | "licenseGroup" | "replacement">
const pro = (tenantId: string, extra: Partial<View> = {}): View => ({ tenantId, entitled: true, plan: "pro", source: "key", licenseGroup: "g1", ...extra })

describe("replacementAccess", () => {
  it("asks for the pair when both Pro tenants of one key have none", () => {
    expect(replacementAccess([pro(A), pro(B)], A, B)).toEqual({ state: "required", canClaim: true })
  })

  it("allows exactly the recorded direction, read from either token", () => {
    expect(replacementAccess([pro(A, { replacement: PAIR }), pro(B, { replacement: PAIR })], A, B)).toEqual({ state: "allowed", replacement: PAIR })
    expect(replacementAccess([pro(A), pro(B, { replacement: PAIR })], A.toUpperCase(), B)).toMatchObject({ state: "allowed" })
    expect(replacementAccess([pro(A, { replacement: PAIR }), pro(B, { replacement: PAIR })], B, A)).toEqual({ state: "used", replacement: PAIR })
  })

  it("reports another recorded pair as used", () => {
    const other = { source: A, target: C, at: 1 }
    expect(replacementAccess([pro(A, { replacement: other }), pro(B, { replacement: other })], A, B)).toEqual({ state: "used", replacement: other })
  })

  it("lets only the key holder set the pair with an organization license", () => {
    expect(replacementAccess([pro(A, { source: "tenant" }), pro(B)], A, B)).toEqual({ state: "required", canClaim: false })
  })

  it("leaves MSP, Community, trials, other licenses and unlicensed tenants out", () => {
    expect(replacementAccess([pro(A, { plan: "msp" }), pro(B)], A, B).state).toBe("not-eligible")
    expect(replacementAccess([pro(A), pro(B, { plan: "community", entitled: false })], A, B).state).toBe("not-eligible")
    expect(replacementAccess([pro(A, { source: "trial" }), pro(B)], A, B).state).toBe("not-eligible")
    expect(replacementAccess([pro(A), pro(B, { licenseGroup: "g2" })], A, B).state).toBe("not-eligible")
    expect(replacementAccess([pro(A), pro(B, { licenseGroup: undefined })], A, B).state).toBe("not-eligible")
    expect(replacementAccess([pro(A), pro(B, { entitled: false })], A, B).state).toBe("not-eligible")
    expect(replacementAccess([pro(A)], A, B).state).toBe("not-eligible")
    expect(replacementAccess([pro(A), pro(B)], A, A).state).toBe("not-eligible")
  })
})

describe("planGuard for a Pro replacement tenant copy", () => {
  const request = (body: Record<string, unknown>) => new Request("http://tenuvault.internal/api/restore-backup", { method: "POST", body: JSON.stringify({ tenantId: A, restoreType: "selective", selectedPolicies: [{}, {}], targetTenants: [{ tenantId: B, appId: B }], ...body }) })
  const plans = (plan: Plan) => async () => plan
  const views = (replacement?: typeof PAIR) => [pro(A, { replacement }), pro(B, { replacement })]
  const guard = (plan: Plan, tenants: View[]) => planGuard(plans(plan), (source, target) => replacementAccess(tenants, source, target))

  it("lets Pro copy into its recorded replacement tenant", async () => {
    expect(await guard("pro", views(PAIR))(request({}))).toBeNull()
    expect(await guard("pro", views(PAIR))(request({ mode: "copy", assignments: false }))).toBeNull()
  })

  it("asks to set the pair before the first copy", async () => {
    const response = await guard("pro", views())(request({}))
    expect(response?.status).toBe(402)
    expect(await response?.json()).toMatchObject({ upgrade: "replacementRestore", replacementClaim: "required", canClaim: true })
  })

  it("refuses another pair and the reversed direction with the recorded one", async () => {
    const other = { source: A, target: C, at: 1 }
    const used = await guard("pro", views(other))(request({}))
    expect(used?.status).toBe(402)
    expect(await used?.json()).toMatchObject({ replacementClaim: "used", replacement: other })
    const reversed = await guard("pro", views(PAIR))(request({ tenantId: B, targetTenants: [{ tenantId: A, appId: A }] }))
    expect(await reversed?.json()).toMatchObject({ replacementClaim: "used" })
  })

  it("keeps two targets, replace in place, assignments and bulk runs an MSP action", async () => {
    const tenants = [...views(PAIR), pro(C, { replacement: PAIR })]
    for (const body of [
      { targetTenants: [{ tenantId: B, appId: B }, { tenantId: C, appId: C }] },
      { mode: "replace" },
      { assignments: true },
      { bulk: true },
    ]) {
      const response = await guard("pro", tenants)(request(body))
      expect(response?.status).toBe(402)
      expect(await response?.json()).toMatchObject({ upgrade: "bulkActions" })
    }
  })

  it("keeps the other plan checks: Community gets no replacement copy", async () => {
    const response = await guard("community", views(PAIR))(request({}))
    expect(response?.status).toBe(402)
    const single = await planGuard(plans("community"), (s, t) => replacementAccess(views(PAIR), s, t))(request({ selectedPolicies: [{}] }))
    expect(single?.status).toBe(402)
  })

  it("leaves MSP copies as they are", async () => {
    const msp = [pro(A, { plan: "msp" }), pro(B, { plan: "msp" }), pro(C, { plan: "msp" })]
    expect(await guard("msp", msp)(request({ targetTenants: [{ tenantId: B, appId: B }, { tenantId: C, appId: C }] }))).toBeNull()
    expect(await guard("msp", msp)(request({}))).toBeNull()
  })

  it("needs MSP without a replacement hook, as before", async () => {
    expect((await planGuard(plans("pro"))(request({})))?.status).toBe(402)
  })
})

describe("replacement pair freshness", () => {
  it("prefers the most recently recorded pair when the two tokens differ", () => {
    const older = { source: A, target: B, at: 100 }
    const newer = { source: A, target: C, at: 200 }
    expect(replacementAccess([pro(A, { replacement: older }), pro(B, { replacement: newer })], A, B)).toEqual({ state: "used", replacement: newer })
    expect(replacementAccess([pro(A, { replacement: older }), pro(C, { replacement: newer })], A, C)).toEqual({ state: "allowed", replacement: newer })
  })

  it("resolves both plans before reading the pair, so an expired token is refreshed first", async () => {
    let fresh = false
    const planOf = vi.fn(async () => { fresh = true; return "pro" as Plan })
    const guard = planGuard(planOf, (source, target) => replacementAccess(fresh ? [pro(A, { replacement: PAIR }), pro(B, { replacement: PAIR })] : [], source, target))
    const response = await guard(new Request("http://tenuvault.internal/api/restore-backup", { method: "POST", body: JSON.stringify({ tenantId: A, restoreType: "selective", selectedPolicies: [{}], targetTenants: [{ tenantId: B, appId: B }] }) }))
    expect(response).toBeNull()
    expect(planOf).toHaveBeenCalledWith(A)
    expect(planOf).toHaveBeenCalledWith(B)
  })
})
