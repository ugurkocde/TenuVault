import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import OverviewPage from "../src/renderer/pages/OverviewPage"
import type { BackupSchedule, LicenseStatus } from "../src/shared/ipc"

const state = vi.hoisted(() => ({
  tenants: [
    { id: 1, name: "Contoso", domain: "contoso.onmicrosoft.com", lastBackup: "", credentials: { tenantId: "11111111-1111-1111-1111-111111111111", appId: "app" }, resources: { storageAccountName: "tvlocal-a" } },
    { id: 2, name: "Fabrikam", domain: "fabrikam.onmicrosoft.com", lastBackup: "", credentials: { tenantId: "22222222-2222-2222-2222-222222222222", appId: "app" }, resources: { storageAccountName: "tvlocal-b" } },
  ],
  schedules: [] as BackupSchedule[],
  status: null as LicenseStatus | null,
}))

const licenseStatus = (overrides: Partial<LicenseStatus>): LicenseStatus => ({
  hasKey: false, keyState: "none", keyMessage: null, keyHint: null, persisted: true,
  offline: false, message: null, plan: null, tenantLimit: null, validUntil: null,
  communityTenantId: null, tenants: [], ...overrides,
})

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: () => undefined,
  useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, vi.fn()],
}))
vi.mock("react-router-dom", async (original) => ({ ...await original<typeof import("react-router-dom")>(), useNavigate: () => vi.fn(), Link: "a" }))
vi.mock("~/contexts/TenantContext", () => ({
  useTenants: () => state.tenants,
  useSelectedTenant: () => ({ setSelectedTenantId: vi.fn() }),
}))
vi.mock("~/contexts/BackupProgressContext", () => ({ useBackupProgress: () => ({ addJob: vi.fn() }) }))
vi.mock("@desktop/lib/bridge", () => ({ bridge: { auth: { accounts: async () => [] } } }))
vi.mock("@desktop/lib/schedules", async (original) => ({ ...await original<typeof import("../src/renderer/lib/schedules")>(), useSchedules: () => ({ schedules: state.schedules, error: null, loading: false, reload: () => undefined }) }))
vi.mock("@desktop/lib/license", () => ({
  useLicense: () => ({ status: state.status }),
  tenantLicense: () => null,
  tenantPlan: () => null,
  planName: (plan: string | null) => (plan === "msp" ? "Enterprise" : plan === "pro" ? "Pro" : "Community"),
  formatDate: () => "",
}))
vi.mock("@desktop/components/RunBackupDialog", () => ({ RunBackupDialog: () => null }))
vi.mock("@desktop/components/RecoveryKeyNotice", () => ({ RecoveryKeyNotice: () => null }))
vi.mock("@desktop/components/UnreadableBackupsNotice", () => ({ UnreadableBackupsNotice: () => null }))
vi.mock("@desktop/lib/local-inventory", () => ({ useBackupSettings: () => [null, vi.fn()], useLocalInventoryProblems: () => ({ affected: [], checking: false }), localTenantIds: () => [] }))

describe("Overview tenant counts", () => {
  it("counts a schedule paused during upgrade and shows how to resume it", () => {
    state.schedules = [{ tenantId: state.tenants[0]!.credentials.tenantId, enabled: false, pausedAfterSyncRemoval: true,
      frequency: "daily", time: "02:00", since: "2026-10-01T00:00:00Z", attempts: 0, nextRunAt: null }]
    const markup = renderToStaticMarkup(createElement(OverviewPage))
    state.schedules = []
    expect(markup).toContain("1 paused · Contoso")
    expect(markup).toContain("Paused after settings sync was removed. Turn it on under Schedule")
  })

  it("counts tiles against connected tenants and shows the license allowance separately", () => {
    state.status = licenseStatus({ hasKey: true, keyState: "active", plan: "msp", tenantLimit: 5 })
    const markup = renderToStaticMarkup(createElement(OverviewPage))
    expect(markup).toContain("of 2 connected")
    expect(markup).toContain("Enterprise covers 5 tenants")
  })

  it.each([
    ["no status yet", null],
    ["key saved but no valid token", licenseStatus({ hasKey: true, keyState: "pending" })],
    ["plan known without an allowance", licenseStatus({ hasKey: true, keyState: "active", plan: "msp" })],
    ["allowance known without a plan", licenseStatus({ tenantLimit: 5 })],
    ["organization license only", licenseStatus({
      tenants: [{
        tenantId: "11111111-1111-1111-1111-111111111111", signedIn: true, activated: true, entitled: true,
        source: "tenant", plan: "msp", tenants: 5, expiresAt: null, validUntil: null, shared: null,
        shareNeedsSignIn: false, displayKey: "****ABCD", message: null,
      }],
    })],
  ] satisfies Array<[string, LicenseStatus | null]>)("shows no allowance with %s", (_label, status) => {
    state.status = status
    const markup = renderToStaticMarkup(createElement(OverviewPage))
    expect(markup).toContain("of 2 connected")
    expect(markup).not.toContain("covers")
    expect(markup).not.toContain("null")
  })
})
