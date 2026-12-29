import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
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
  backups: { backups: [{ id: "backup-older", timestamp: "2026-10-15T10:00:00.000Z", status: "Success", totalPolicies: 1 }], loading: false, error: "" },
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
      reviewAssignments: i === 1,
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

it.each(["replace", "wrong ID", "missing hash", "stale", "copy via menu", "copy via radio"])("reviews one policy with assignments from its category baseline (%s)", async scenario => {
  const path = "backup-older/CompliancePolicies/item.json"
  const copy = scenario.startsWith("copy")
  const source = { path, sourceId: "CompliancePolicies-0", sourceHash: "a".repeat(64) }
  const requests: any[] = []
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    if (body.approvalAction === "detect") return Response.json({ enabled: false })
    if (body.approvalAction === "list") return Response.json({ records: [] })
    requests.push({ api: String(input), ...body })
    if (String(input) === "/api/restore-preview") return Response.json({
      items: [{ path, folder: "CompliancePolicies", name: "Chosen compliance", live: body.live ? "missing" : undefined,
        driftReview: { ...source, ...(body.live && scenario !== "missing hash" ? { liveHash: null } : {}) }, snapshot: {
        id: scenario === "wrong ID" ? "another" : "CompliancePolicies-0", assignments: [{ target: { groupId: "group" } }],
      } }],
    })
    if (scenario === "stale") return Response.json({ code: "DRIFT_REVIEW_CHANGED" }, { status: 409 })
    return Response.json({ success: true, details: { restoredCount: 1, results: [{ path, success: true, action: "created" }] } })
  })
  const container = document.body.appendChild(document.createElement("div"))
  await act(async () => {
    root = createRoot(container)
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, createElement(DriftDetectionPage))))
  })
  const click = async (label: string) => act(async () => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!.click())
  const row = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(b => b.textContent?.includes("Chosen compliance"))!
  await act(async () => row.click())
  await click("Review restore with assignments")
  expect(requests).toEqual([expect.objectContaining({ api: "/api/restore-preview", paths: [path], backupId: "backup-older", driftReview: true })])
  const dialog = document.querySelector('[role="dialog"]')!
  if (scenario === "wrong ID") {
    expect(dialog.textContent).toContain("The saved policy could not be verified")
    return
  }
  if (scenario === "copy via menu") {
    const select = dialog.querySelector<HTMLSelectElement>("select")!
    await act(async () => { select.value = "copy"; select.dispatchEvent(new Event("change", { bubbles: true })) })
  }
  await click("Next")
  if (scenario === "copy via radio") await act(async () => dialog.querySelector<HTMLInputElement>('input[name="restore-mode"]')!.click())
  const toggle = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  expect(toggle.checked).toBe(!copy)
  if (copy) await act(async () => toggle.click())
  await click("Review")
  expect(requests[1]).toMatchObject({ api: "/api/restore-preview", paths: [path], assignments: true, live: !copy, driftReview: true })
  if (scenario === "missing hash") {
    expect(dialog.textContent).toContain("The saved policy could not be verified")
    expect(requests).toHaveLength(2)
    return
  }
  if (copy) expect(dialog.textContent).toContain("copies in Synthetic tenant will use the reviewed assignments")
  const action = [...dialog.querySelectorAll("button")].find(b => b.textContent?.trim() === "Restore 1 item")!
  expect(action.disabled).toBe(true)
  await act(async () => dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  await act(async () => action.click())
  expect(requests).toHaveLength(3)
  expect(requests[2]).toMatchObject({ api: "/api/restore-backup", mode: copy ? "copy" : "replace", assignments: true, restoreType: "selective",
    driftReview: copy ? source : { ...source, liveHash: null }, selectedPolicies: [copy ? { path } : { path, reviewedTarget: null }] })
  if (copy) expect(requests[2].confirmAssignedCopy).toBe(true)
  if (scenario === "stale") {
    expect(dialog.textContent).toContain("No changes were made. Review the restore again.")
    expect(dialog.textContent).not.toContain("outcome is unknown")
  }
})

it.each(["distinct", "duplicate", "changed scan", "changed tenant", "changed storage"])("binds confirmation to the selected drift and context (%s)", async (scenario) => {
  state.result.drifts[1]!.id = scenario === "distinct" ? "drift-2" : "drift-1"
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
