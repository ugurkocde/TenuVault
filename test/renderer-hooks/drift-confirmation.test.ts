import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, expect, it, vi } from "vitest"
import DriftDetectionPage from "../../src/portal/app/portal/drift/page"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// Saved results from an older app version can still contain overlapping IDs.
const state = vi.hoisted(() => ({
  tenant: {
    id: "local",
    name: "Synthetic tenant",
    credentials: {
      tenantId: "11111111-1111-4111-8111-111111111111",
      appId: "22222222-2222-4222-8222-222222222222",
    },
    resources: { storageAccountName: "tvlocal-synthetic" },
  },
  backups: { backups: [], loading: false, error: "" },
  result: {
    jobId: "job",
    lastScan: "2026-10-17T10:05:00.000Z",
    backupsAnalyzed: 3,
    baseline: { id: "backup-old", timestamp: "2026-10-16T10:00:00.000Z" },
    comparison: { id: "backup-new", timestamp: "2026-10-17T10:00:00.000Z" },
    baselineByFolder: { DeviceConfigurations: "backup-old", CompliancePolicies: "backup-older" },
    stats: { compared: 2, unchanged: 0 },
    warnings: [],
    summary: { total: 2, modified: 2, added: 0, deleted: 0 },
    drifts: ["DeviceConfigurations", "CompliancePolicies"].map((folder, i) => ({
      id: "drift-1",
      configId: folder + "-0",
      configName: i ? "Chosen compliance" : "Unrelated configuration",
      type: i ? "Compliance policy" : "Device configuration",
      changeType: "modified",
      severity: "warning",
      fromBackup: i ? "backup-older" : "backup-old",
      toBackup: "backup-new",
      backupFile: folder + "/item.json",
      changes: [{ field: "passwordMinimumLength", oldValue: 8, newValue: 12 }],
    })),
  },
}))
vi.mock("../../src/renderer/lib/drift-jobs", () => ({
  useDriftJob: () => undefined,
  useDriftResult: () => ({ result: state.result, loaded: true }),
  useDriftResultFailure: () => undefined,
  startDriftScan: async () => undefined,
  loadDriftResult: async () => "loaded",
  onDriftScanFinished: () => () => undefined,
}))
vi.mock("../../src/renderer/lib/drift-attribution", () => ({ useDriftAttribution: () => ({}) }))
vi.mock("../../src/portal/contexts/TenantContext", () => ({
  useTenants: () => [],
  useSelectedTenant: () => ({ selectedTenant: state.tenant, setSelectedTenantId: () => undefined }),
}))
vi.mock("../../src/renderer/lib/license", () => ({ useTenantPlan: () => "pro" }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {} }))
vi.mock("../../src/renderer/lib/backup-list", () => ({
  useBackupList: () => state.backups,
  refreshBackupList: async () => undefined,
}))
vi.mock("../../src/renderer/components/RunBackupDialog", () => ({ RunBackupDialog: () => null }))
vi.mock("../../src/portal/contexts/BackupProgressContext", () => ({ useBackupProgress: () => ({}) }))
vi.mock("../../src/portal/components/drift/revert-progress-modal", () => ({
  RevertProgressModal: () => null,
}))
vi.mock("../../src/portal/components/drift/backup-pair-picker", () => ({ BackupPairPicker: () => null }))
let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  state.result.jobId = "job"
  state.tenant.credentials.tenantId = "11111111-1111-4111-8111-111111111111"
  state.tenant.resources.storageAccountName = "tvlocal-synthetic"
})

it.each(["distinct", "duplicate", "Conditional Access", "changed scan", "changed tenant", "changed storage"])("binds confirmation to the selected drift and context (%s)", async (scenario) => {
  state.result.drifts[1]!.id = scenario === "distinct" ? "drift-2" : "drift-1"
  state.result.drifts[1]!.backupFile = scenario === "Conditional Access"
    ? "ConditionalAccessPolicies/ca001.json"
    : "CompliancePolicies/item.json"
  const requests: unknown[] = []
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/revert-policy") requests.push(JSON.parse(String(init?.body)))
    return Response.json({ success: true })
  })
  const container = document.createElement("div")
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(createElement(MemoryRouter, null, createElement(DriftDetectionPage)))
  })
  const row = [...container.querySelectorAll("button[aria-expanded]")].find((b) =>
    b.textContent?.includes("Chosen compliance"),
  ) as HTMLButtonElement
  expect(row).toBeTruthy()
  await act(async () => row.click())
  const revert = [...row.parentElement!.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Revert",
  )
  expect(revert).toBeTruthy()
  await act(async () => revert!.click())
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('Put "Chosen compliance"')
  expect.soft(dialog.textContent).not.toContain("Unrelated configuration")
  if (scenario === "Conditional Access") {
    expect(dialog.textContent).toContain("including any users, groups and apps they apply to")
    expect(dialog.textContent).toContain("The change affects sign-ins")
    expect(dialog.textContent).not.toContain("Assignments stay as they are")
    return
  }
  expect(dialog.textContent).toContain("reach devices at their next check-in")
  const confirm = [...dialog.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Revert policy",
  )
  expect(confirm).toBeTruthy()
  if (scenario.startsWith("changed")) {
    if (scenario === "changed scan") state.result.jobId = "other"
    if (scenario === "changed tenant") state.tenant.credentials.tenantId = "33333333-3333-4333-8333-333333333333"
    if (scenario === "changed storage") state.tenant.resources.storageAccountName = "another-store"
    await act(async () => root!.render(createElement(MemoryRouter, null, createElement(DriftDetectionPage))))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(requests).toEqual([])
    return
  }
  vi.useFakeTimers()
  await act(async () => {
    confirm!.click()
    await vi.advanceTimersByTimeAsync(1600)
  })
  expect(requests).toMatchObject([
    { policyId: "CompliancePolicies-0", backupPath: "backup-older/CompliancePolicies/item.json" },
  ])
})
