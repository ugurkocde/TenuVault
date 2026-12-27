import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"
import { HISTORY_FULL_MESSAGE } from "../../src/shared/frameworks/workspace-history"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const appInfo = vi.hoisted(() => vi.fn())
const confirmAnswer = vi.hoisted(() => ({ current: true }))
const confirmCalls = vi.hoisted(() => [] as { title: string; description: unknown; confirmLabel?: string }[])
const tenantId = "11111111-1111-1111-1111-111111111111"

vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: { app: { info: appInfo, openExternal: async () => undefined }, license: { open: async () => undefined } },
}))
vi.mock("../../src/renderer/components/RestoreAccess", () => ({
  useRestoreAccess: () => ({ issuesFor: () => [], checking: false }), RestoreAccess: () => null,
}))
vi.mock("../../src/renderer/lib/framework-jobs", () => ({ useFrameworkJobs: () => [] }))
vi.mock("../../src/portal/contexts/TenantContext", () => ({
  useSelectedTenant: () => ({ selectedTenant: { id: "local", name: "Synthetic tenant", credentials: { tenantId, appId: "22222222-2222-2222-2222-222222222222" } }, selectedTenantId: "local", setSelectedTenantId: () => undefined }),
  useTenants: () => [],
}))
vi.mock("../../src/renderer/lib/license", () => ({
  useTenantPlan: () => "pro",
  useLicense: () => ({ status: null, error: null, refresh: async () => undefined }),
  tenantLicense: () => undefined,
  tenantPlan: () => null,
}))
vi.mock("../../src/portal/components/ConfirmDialog", () => ({
  useConfirm: () => ({ confirm: async (options: { title: string; description: unknown; confirmLabel?: string }) => { confirmCalls.push(options); return confirmAnswer.current }, confirmDialog: null }),
}))

import FrameworksPage from "../../src/renderer/pages/FrameworksPage"

const policy = { name: "Synthetic policy", platforms: "windows10", technologies: "mdm", description: "Synthetic", provenance: { schemaVersion: 1, benchmark: "synthetic-os", version: "9.9.9", level: "Level 1", sourceFile: "synthetic.json" },
  settings: [{ settingInstance: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance", settingDefinitionId: "synthetic_setting", choiceSettingValue: { value: "synthetic_on", children: [] } } }] }
const reference = "synthetic-os 9.9.9 Level 1"

function workspace(frameworkId: string, count: number) {
  const history = Array.from({ length: count }, (_, index) => ({ policies: [policy], assessment: { runId: `run-${index}`, tenantId, frameworkId, reference, assessedAt: new Date(Date.UTC(2026, 0, count - index)).toISOString(), policyCount: 1, findings: [] } }))
  return { version: 1, tenantId, frameworkId, policies: [policy], reference, updatedAt: "2026-10-15T10:00:00Z", history, capacity: { count, limit: 50, full: count >= 50, reason: count >= 50 ? "count" : null } }
}

interface Calls { actions: Record<string, unknown>[] }
/** A local framework service: workspace actions answer from `state`, assessments use `assess`. */
function stubService(frameworkId: string, count: number, assess: (body: Record<string, unknown>) => { status: number; body: unknown } = () => ({ status: 500, body: { error: "unexpected" } })): Calls {
  let current = workspace(frameworkId, count)
  const calls: Calls = { actions: [] }
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path !== "/api/frameworks") return Response.json({ deployments: [] })
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    calls.actions.push(body)
    if (body.action === "cis-catalog") return Response.json({ benchmarks: [{ id: "synthetic-os", name: "Synthetic OS", version: "9.9.9", levels: [1, 2] }] })
    if (body.action === "workspace-prune-history") current = workspace(frameworkId, Number(body.keep))
    if (body.action === "workspace-open") return Response.json({ workspace: current, activeJob: null })
    if (String(body.action).startsWith("workspace-")) return Response.json(current)
    const result = assess(body)
    return Response.json(result.body, { status: result.status })
  }))
  return calls
}

const roots: Root[] = []
const containers: HTMLDivElement[] = []
function render(frameworkId: string, view = ""): HTMLDivElement {
  const container = document.createElement("div")
  document.body.appendChild(container)
  containers.push(container)
  act(() => {
    const root = createRoot(container)
    roots.push(root)
    root.render(createElement(MemoryRouter, { initialEntries: [`/portal/frameworks/${frameworkId}${view ? "?view=" + view : ""}`] }, createElement(Routes, null, createElement(Route, { path: "/portal/frameworks/:frameworkId?", element: createElement(FrameworksPage) }))))
  })
  return container
}
async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
const buttonNamed = (container: HTMLElement, name: string) => [...container.querySelectorAll("button")].find(item => item.textContent === name)
const historyAlert = (container: HTMLElement) => container.querySelector('[role="alert"][aria-label="Saved assessment history is full"]')

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  for (const container of containers.splice(0)) container.remove()
  confirmCalls.splice(0)
  confirmAnswer.current = true
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it("underlines the OpenIntuneBaseline link within catalog text without hover", async () => {
  const container = render("")
  await flush()
  expect(container.querySelector('p a[href="/portal/oib"]')?.classList.contains("underline")).toBe(true)
})

describe("CIS Benchmarks at the history cap", () => {
  it("shows the reason on home and disables every assessment entry point without blocking history", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const calls = stubService("cis-benchmarks", 50)
    const container = render("cis-benchmarks")
    await flush()
    const alert = historyAlert(container)!
    expect(alert.textContent).toContain("This workspace holds 50 saved assessments")
    for (const label of ["+ New assessment", "Load and assess"]) {
      const buttons = [...container.querySelectorAll("button")].filter(button => button.textContent?.trim() === label)
      expect(buttons.length).toBeGreaterThan(0)
      for (const button of buttons) {
        expect(button.disabled).toBe(true)
        expect(button.title).toContain("history is full")
        expect(button.getAttribute("aria-describedby")).toBe(alert.id)
        button.click()
      }
    }
    expect(calls.actions.some(body => body.action === "cis-fetch-pack")).toBe(false)
    await act(async () => { buttonNamed(container, "History")!.click() })
    await flush()
    expect(historyAlert(container)?.textContent).toContain("keeps the newest 10 and permanently deletes the other 40")
  })

  it.each(["count", "size", "small"])("keeps Fix available after a run fills the %s limit and retries verification after pruning", async limit => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const count = limit === "count" ? 50 : limit === "small" ? 9 : 20
    const findings = [{ key: "0:0", policyIndex: 0, settingIndex: 0, policyName: policy.name, settingId: "synthetic_setting",
      status: "Missing", recommended: policy.settings[0]!.settingInstance, observed: [] }]
    const assessment = { ...workspace("cis-benchmarks", 1).history[0]!.assessment, findings, runId: "fresh" }
    let current = workspace("cis-benchmarks", count - 1)
    let checked = false
    const actions: string[] = []
    vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
      const { action, keep } = JSON.parse(String(init.body))
      actions.push(action)
      if (action === "workspace-open") return Response.json({ workspace: current, activeJob: null })
      if (action === "assess-start") return Response.json({ jobId: "run" })
      if (action === "assess-status") {
        current = workspace("cis-benchmarks", count)
        current.capacity = { count, limit: 50, full: true, reason: limit === "small" ? "size" : limit }
        return Response.json({ phase: "done", jobId: "run", packPolicies: 1, findings, nextSince: 1, assessment })
      }
      if (action === "workspace-prune-history" && actions.filter(value => value === action).length === 1) return Response.json({ error: "Cleanup failed" }, { status: 400 })
      if (action === "workspace-prune-history") current = workspace("cis-benchmarks", keep)
      if (action.startsWith("workspace-")) return Response.json(current)
      if (action === "plan") return Response.json({ deployment: { id: "deployment" } })
      if (action === "preview") return Response.json({ changeSet: { operations: [], blockers: [], contentHash: "content", targetFingerprint: "target" } })
      if (action === "check-again") { checked = true; return Response.json({}) }
      if (action === "fix" || action === "get") return Response.json({ changeSet: { status: "applied", results: {}, cisCheck: checked
        ? { runId: "verified", state: "checked", findings: [{ key: "0:0", settingId: "synthetic_setting", status: "Present", scope: [] }] }
        : { runId: "verified", state: "unavailable", reason: "history", historyLimit: limit === "small" ? "size" : limit, historyUpdatedAt: current.updatedAt } } })
      return Response.json({ benchmarks: [], settings: {}, options: {} })
    })
    const container = render("cis-benchmarks", "results")
    await flush()
    const click = async (label: string) => {
      await act(async () => { buttonNamed(document.body, label)!.click() })
      await flush()
    }
    await click("Run again")
    expect(historyAlert(container)?.textContent).toContain(limit === "count" ? "50 saved assessments" : "32 MB")
    expect(buttonNamed(container, "Run again")!.disabled).toBe(true)
    await click("Fix")
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 260)) })
    await click("Back up and fix")
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toContain("The re-check could not be saved")
    expect(dialog.textContent).toContain(limit === "count" ? "history held 50" : "32 MB workspace limit")
    expect(historyAlert(dialog)).not.toBeNull()
    expect(actions).not.toContain("workspace-prune-history")
    if (limit === "small") {
      await act(async () => { buttonNamed(dialog, "Saved assessments")!.click() })
      await flush()
      expect(buttonNamed(container, "Delete")).toBeDefined()
      return
    }
    await click("Remove older assessments")
    expect(historyAlert(dialog)?.textContent).toContain("Cleanup failed")
    confirmCalls.splice(0)
    await click("Remove older assessments")
    expect(confirmCalls).toHaveLength(1)
    expect(historyAlert(dialog)).toBeNull()
    await click("Check again")
    expect(dialog.textContent).toContain("Matches recommended")
    expect(actions.filter(action => action === "fix")).toHaveLength(1)
    expect(actions.filter(action => action === "check-again")).toHaveLength(1)
  })

  it("shows the cap, disables Run again with that reason, and removes older assessments after confirmation", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const calls = stubService("cis-benchmarks", 50)
    const container = render("cis-benchmarks", "results")
    await flush()
    const alert = historyAlert(container)
    expect(alert?.textContent).toContain("This workspace holds 50 saved assessments, the most it can keep.")
    expect(alert?.textContent).toContain("keeps the newest 10 and permanently deletes the other 40")
    expect(alert?.textContent).toContain("Export saved assessments JSON")
    const start = buttonNamed(container, "Run again")!
    expect(buttonNamed(container, "New assessment")!.disabled).toBe(true)
    expect(buttonNamed(container, "New assessment")!.getAttribute("aria-describedby")).toBe(alert!.id)
    expect(start.disabled).toBe(true)
    expect(start.getAttribute("aria-describedby")).toBe(alert!.id)
    expect(start.title).toContain("history is full")

    await act(async () => { buttonNamed(alert as HTMLElement, "Remove older assessments")!.click() })
    await flush()
    expect(confirmCalls).toHaveLength(1)
    expect(confirmCalls[0]).toMatchObject({ title: "Remove older assessments?", confirmLabel: "Remove 40 assessments" })
    expect(confirmCalls[0]!.description).toContain("keeps the newest 10 saved assessments and removes 40 older assessments")
    expect(confirmCalls[0]!.description).toContain("cannot be restored")
    expect(confirmCalls[0]!.description).toContain("Export saved assessments first")
    expect(calls.actions.filter(body => body.action === "workspace-prune-history")).toEqual([{ action: "workspace-prune-history", tenantId, frameworkId: "cis-benchmarks", keep: 10 }])
    expect(historyAlert(container)).toBeNull()
    expect(buttonNamed(container, "New assessment")!.disabled).toBe(false)
    expect(buttonNamed(container, "Run again")!.disabled).toBe(false)
    expect(buttonNamed(container, "Run again")!.hasAttribute("aria-describedby")).toBe(false)
  })

  it("disables the one re-run button of the results view with the same reason", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const calls = stubService("cis-benchmarks", 50)
    const container = render("cis-benchmarks", "results")
    await flush()
    await act(async () => { buttonNamed(container, "History")!.click() })
    await flush()
    expect(historyAlert(container)?.textContent).toContain("Remove older assessments")
    // Open an older run from history.
    await act(async () => { [...container.querySelectorAll("button")].filter(item => item.textContent === "View read-only" && !item.disabled)[1]!.click() })
    await flush()
    const alert = historyAlert(container)
    expect(alert).not.toBeNull()
    const run = buttonNamed(container, "Run again")!
    expect(run.disabled).toBe(true)
    expect(run.getAttribute("aria-describedby")).toBe(alert!.id)
    expect(buttonNamed(container, "Run comparison again")).toBeUndefined()
    await act(async () => { run.click() })
    await flush()
    expect(calls.actions.some(body => body.action === "assess" || body.action === "assess-start")).toBe(false)
  })

  it("keeps every assessment when the confirmation is cancelled", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    confirmAnswer.current = false
    const calls = stubService("cis-benchmarks", 50)
    const container = render("cis-benchmarks", "results")
    await flush()
    await act(async () => { buttonNamed(historyAlert(container) as HTMLElement, "Remove older assessments")!.click() })
    await flush()
    expect(confirmCalls).toHaveLength(1)
    expect(calls.actions.some(body => body.action === "workspace-prune-history")).toBe(false)
    expect(historyAlert(container)).not.toBeNull()
    expect(buttonNamed(container, "Run again")!.disabled).toBe(true)
  })

  it("shows a save failure at the end of a run as the full-history alert with the remove action", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    const calls = stubService("cis-benchmarks", 49, body => body.action === "assess-start"
      ? { status: 200, body: { jobId: "job-1" } }
      : { status: 200, body: { jobId: "job-1", phase: "failed", status: "failed", state: "failed", tenantId, frameworkId: "cis-benchmarks", read: 1, total: 1, currentPolicy: "", comparedPolicies: 1, packPolicies: 1, currentPackPolicy: "", findings: [], nextSince: 0, error: HISTORY_FULL_MESSAGE, assessment: null } })
    const container = render("cis-benchmarks", "results")
    await flush()
    expect(historyAlert(container)).toBeNull()
    await act(async () => { buttonNamed(container, "Run again")!.click() })
    await flush()
    const alert = historyAlert(container)
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain("Remove older assessments")
    // The raw error is not repeated as a separate small line.
    expect([...container.querySelectorAll('p[role="alert"]')].some(item => item.textContent === HISTORY_FULL_MESSAGE)).toBe(false)
    expect(buttonNamed(container, "Run again")!.disabled).toBe(true)
    await act(async () => { buttonNamed(alert as HTMLElement, "Remove older assessments")!.click() })
    await flush()
    expect(confirmCalls[0]!.confirmLabel).toBe("Remove 39 assessments")
    expect(calls.actions.some(body => body.action === "workspace-prune-history" && body.keep === 10)).toBe(true)
    expect(historyAlert(container)).toBeNull()
    expect(buttonNamed(container, "New assessment")!.disabled).toBe(false)
    expect(buttonNamed(container, "Run again")!.disabled).toBe(false)
  })

  it("shows the same alert when the service refuses to start because the history is full", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: true })
    stubService("cis-benchmarks", 20, () => ({ status: 409, body: { error: HISTORY_FULL_MESSAGE } }))
    const container = render("cis-benchmarks", "results")
    await flush()
    await act(async () => { buttonNamed(container, "Run again")!.click() })
    await flush()
    expect(historyAlert(container)?.textContent).toContain("have reached the storage limit on this device")
    expect(buttonNamed(container, "Run again")!.disabled).toBe(true)
  })
})

describe("Policy-pack frameworks at the history cap", () => {
  it("disables Run comparison and offers the same remove action", async () => {
    appInfo.mockResolvedValue({ internalCisBenchmarks: false })
    const calls = stubService("custom", 50)
    const container = render("custom")
    await flush()
    const alert = historyAlert(container)
    expect(alert?.textContent).toContain("This workspace holds 50 saved assessments")
    expect(alert?.textContent).toContain("Export saved assessments")
    expect(buttonNamed(container, "Run comparison")!.disabled).toBe(true)
    await act(async () => { buttonNamed(alert as HTMLElement, "Remove older assessments")!.click() })
    await flush()
    expect(calls.actions.some(body => body.action === "workspace-prune-history" && body.frameworkId === "custom" && body.keep === 10)).toBe(true)
    expect(historyAlert(container)).toBeNull()
    expect(buttonNamed(container, "Run comparison")!.disabled).toBe(false)
  })
})

it.each(["", "history", "saved"])("surfaces open errors in view %s", async view => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "Storage offline" }, { status: 400 }))
  const container = render("cis-benchmarks", view)
  await flush()
  expect(container.textContent).toContain("Storage offline")
})

it("names an affected check before deleting its source and reports deletion errors", async () => {
  const saved = { ...workspace("cis-benchmarks", 1), waitingChecks: [{ runId: "run-0", id: "check", title: "Synthetic change" }] }
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    const { action } = JSON.parse(String(init.body))
    if (action === "workspace-open") return Response.json({ workspace: saved, activeJob: null })
    if (action === "workspace-delete-assessment") return Response.json({ error: "Deletion failed" }, { status: 400 })
    return Response.json({ benchmarks: [], deployments: [] })
  })
  const container = render("cis-benchmarks", "saved")
  await flush()
  await act(async () => { buttonNamed(container, "Delete")!.click() })
  await flush()
  expect(confirmCalls[0]?.description).toContain("Synthetic change")
  expect(container.textContent).toContain("Deletion failed")
})

it("reloads after a stale delete and names waiting checks on whole workspace deletion", async () => {
  const saved = workspace("cis-benchmarks", 1)
  const checks = [{ runId: "run-0", id: "pending", title: "Pending change" }]
  const calls: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    calls.push(body)
    if (body.action === "workspace-open") return Response.json({ workspace: saved, activeJob: null })
    if (body.action === "workspace-delete-assessment") return Response.json({ error: "Reload checks" }, { status: 409 })
    if (body.action === "workspace-load") return Response.json({ ...saved, waitingChecks: checks })
    if (body.action === "workspace-delete") return Response.json(workspace("cis-benchmarks", 0))
    return Response.json({ benchmarks: [], deployments: [] })
  })
  const container = render("cis-benchmarks", "saved")
  await flush()
  await act(async () => buttonNamed(container, "Delete")!.click())
  await flush()
  expect(calls.at(-1)?.action).toBe("workspace-load")
  expect(container.textContent).toContain("Reload checks")
  await act(async () => buttonNamed(container, "Delete workspace")!.click())
  await flush()
  expect(confirmCalls.at(-1)?.description).toContain("Pending change")
  expect(calls.find(body => body.action === "workspace-delete")?.checkIds).toEqual(["pending"])
})
