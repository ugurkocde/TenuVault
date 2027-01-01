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
    largeFolders: [] as string[],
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
const originalDrifts = state.result.drifts
const originalBackups = state.backups.backups
let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  state.result.drifts = originalDrifts
  state.result.jobId = "job"
  state.result.largeFolders = []
  state.backups.backups = originalBackups
  state.tenant.credentials.tenantId = "11111111-1111-4111-8111-111111111111"
  state.tenant.resources.storageAccountName = "tvlocal-synthetic"
})

it("keeps comparison controls disabled until the last group panel finishes or unmounts", async () => {
  state.result.largeFolders = ["Groups", "Devices"]
  state.backups.backups = [state.result.comparison, state.result.baseline].map(ref => ({ ...ref, status: "Success", totalPolicies: 1 }))
  const pending: Array<(response: Response) => void> = []
  vi.stubGlobal("fetch", async (url: string) => url === "/api/restore-directory"
    ? new Promise<Response>(resolve => pending.push(resolve))
    : Response.json({ changes: ["a", "b"].map(id => ({ id, change: "removed" })), examined: 2, unchanged: 0, next: [2, 2] }))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  const render = () => act(async () => root!.render(createElement(MemoryRouter, null, createElement(DriftDetectionPage))))
  await render()
  const buttons = (label: string) => [...document.querySelectorAll("button")].filter(b => b.textContent?.trim() === label)
  await act(async () => buttons("Next page")[0]!.click())
  await act(async () => buttons("Review this group").forEach(b => b.click()))
  const previews = buttons("Preview directory changes")
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(b => b.textContent?.includes("Chosen compliance"))!.click())
  const controls = ["First page", "Next page", "Compare", "Revert", "Restore previous version as copy"].map(label => buttons(label)[0]!)
  controls.push(...document.querySelectorAll<HTMLButtonElement>('section button[aria-pressed]'))
  expect(controls).toHaveLength(7)
  expect(controls.every(b => !b.matches(":disabled"))).toBe(true)
  await act(async () => previews.forEach(b => b.click()))
  expect(pending).toHaveLength(2)
  expect.soft(buttons("Compare")[0]!.querySelector(".animate-spin")).toBeNull()
  expect.soft(buttons("Back up now")[0]!.disabled).toBe(false)
  for (const label of ["Baseline backup", "Comparison backup", "Swap baseline and comparison"]) {
    expect.soft(document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.disabled).toBe(false)
  }
  const review = { resource: { id: "a", name: "Team", type: "group" }, privilege: "member", scope: "tenant/group/a",
    approvals: ["directory-item"], notices: [], changes: [{ property: "present", before: false, after: true }] }
  await act(async () => pending.shift()!(Response.json({ runId: "a", rows: [{ key: "member", review }] })))
  expect(controls.every(b => b.matches(":disabled"))).toBe(true)
  await act(async () => document.querySelector<HTMLInputElement>('section input[type="checkbox"]')!.click())
  await act(async () => buttons("Execute approved changes or resume page")[0]!.click())
  await act(async () => pending.shift()!(Response.json({ runId: "b", rows: [] })))
  expect(buttons("Cancel directory restore")).toHaveLength(1)
  expect(controls.every(b => b.matches(":disabled"))).toBe(true)
  await act(async () => pending.shift()!(Response.json({ status: "complete" })))
  expect(controls.every(b => !b.matches(":disabled"))).toBe(true)
  await act(async () => previews[0]!.click())
  expect(buttons("Compare")[0]!.disabled).toBe(true)
  state.result.largeFolders = []
  await render()
  expect(buttons("Compare")[0]!.disabled).toBe(false)
})

it.each(["replace", "wrong ID", "missing hash", "stale", "stale reload failure", "copy via menu", "copy via radio", "approval", "unrelated approval", "failed", "unchanged"])("reviews one policy with assignments from its category baseline (%s)", async scenario => {
  const path = "backup-older/CompliancePolicies/item.json"
  const copy = scenario.startsWith("copy")
  const approval = scenario.endsWith("approval")
  const stale = scenario.startsWith("stale")
  const source = { path, sourceId: "CompliancePolicies-0", sourceHash: "a".repeat(64) }
  const requests: any[] = []
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    if (body.approvalAction === "detect") return Response.json({ enabled: false })
    if (body.approvalAction === "list") return Response.json({ records: approval ? [{ id: "request", label: "Policy", status: "approved", operation: "update", stepNumber: 1, totalSteps: 1, canComplete: true }] : [] })
    if (body.approvalAction === "complete") return Response.json({ outcome: { path: scenario === "approval" ? path : "another.json", success: true, action: "updated" } })
    requests.push({ api: String(input), ...body })
    if (scenario === "stale reload failure" && requests.length === 4) return Response.json({ error: "Preview unavailable" }, { status: 500 })
    if (String(input) === "/api/restore-preview") return Response.json({
      items: [{ path, folder: "CompliancePolicies", name: "Chosen compliance", live: body.live ? "missing" : undefined,
        driftReview: { ...source, ...(body.live && scenario !== "missing hash" ? { liveHash: null } : {}) }, snapshot: {
        id: scenario === "wrong ID" ? "another" : "CompliancePolicies-0", assignments: [{ target: { groupId: "group" } }],
      } }],
    })
    if (stale && requests.length === 3) return Response.json({ code: "DRIFT_REVIEW_CHANGED" }, { status: 409 })
    if (approval || scenario === "failed") return Response.json({ details: { results: [{ path, success: false, approval }] } })
    if (scenario === "unchanged") return Response.json({ details: { results: [{ path, success: true, action: "unchanged" }] } })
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
  expect(requests).toHaveLength(stale ? 4 : 3)
  expect(requests[2]).toMatchObject({ api: "/api/restore-backup", mode: copy ? "copy" : "replace", assignments: true, restoreType: "selective",
    driftReview: copy ? source : { ...source, liveHash: null }, selectedPolicies: [copy ? { path } : { path, reviewedTarget: null }] })
  if (copy) expect(requests[2].confirmAssignedCopy).toBe(true)
  const badge = "Policy Restored Successfully!"
  if (approval) {
    expect(row.textContent).not.toContain(badge)
    await click("Waiting for approval")
    await click("Complete")
  }
  if (stale) {
    expect(row.textContent).not.toContain(badge)
    expect(requests[3]).toEqual(requests[1])
    if (scenario === "stale reload failure") {
      expect(dialog.textContent).toContain("Preview unavailable")
      expect(dialog.textContent).not.toContain("No changes were made.")
      return
    }
    expect(dialog.textContent).toContain("No changes were made. Review the restore again.")
    expect(dialog.textContent).not.toContain("outcome is unknown")
    const confirm = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(confirm.checked).toBe(false)
    await act(async () => confirm.click())
    await click("Restore 1 item")
    expect(requests[4]?.api).toBe("/api/restore-backup")
  }
  expect(row.textContent?.includes(badge)).toBe(!["unrelated approval", "failed", "unchanged"].includes(scenario))
  expect([...container.querySelectorAll("button")].find(b => b.textContent?.includes("Unrelated configuration"))!.textContent).not.toContain(badge)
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

it.each(["intune", "entra"])("uses the backup path for %s-only restore actions and confirmations", async workload => {
  vi.stubGlobal("navigator", { platform: "Win32" })
  vi.stubGlobal("tenuvault", { backups: {
    effectiveAccess: async () => ({ governed: true, available: true, rights: { restore: [workload] } }),
    onAccessChanged: () => () => {},
  } })
  const drift = { ...originalDrifts[0]!, fromBackup: "backup-2026-10-16-100000", type: "Device Configuration" }
  state.result.drifts = [
    drift,
    { ...drift, id: "access", configName: "Access policy", changeType: "deleted", type: "Conditional Access policies", backupFile: "ConditionalAccessPolicies/item.json" },
    { ...drift, id: "invalid", configName: "Invalid path", backupFile: "DeviceConfigurations/extra/item.json" },
  ]
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(createElement(MemoryRouter, null, createElement(DriftDetectionPage))))
  const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!
  for (const item of state.result.drifts) {
    const row = [...document.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(b => b.textContent?.includes(item.configName))!
    await act(async () => row.click())
    const deleted = item.changeType === "deleted"
    const allowed = item.configName !== "Invalid path" && workload === (deleted ? "entra" : "intune")
    const action = deleted ? "Recreate" : "Revert"
    for (const [label, confirm] of [[action, action + " policy"], [deleted ? "Restore as copy" : "Restore previous version as copy", "Create copy"]] as const) {
      expect(button(label).disabled).toBe(!allowed)
      if (!allowed) continue
      await act(async () => button(label).click())
      expect(button(confirm).disabled).toBe(false)
      await act(async () => button("Cancel").click())
    }
  }
})
