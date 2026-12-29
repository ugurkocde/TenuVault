import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { FeatureTabProps } from "../../src/renderer/features/types"
import type { DocumentationProgressEvent, DocumentPreview, DocumentRule, LivePreview, LiveProgress } from "../../src/shared/documentation"
import HubPage from "../../src/renderer/pages/HubPage"
import CompareTab from "../../src/renderer/features/documentation/CompareTab"
import DocumentationTab from "../../src/renderer/features/documentation/DocumentationTab"
import ScheduleTab from "../../src/renderer/features/documentation/SchedulePanel"
import EvidenceTab from "../../src/renderer/features/documentation/EvidenceTab"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const selectedPlan = vi.hoisted(() => ({ value: "community" }))
const api = vi.hoisted(() => ({
  onAccountsChanged: vi.fn((_listener: (tenantId?: string) => void) => () => {}),
  collect: vi.fn(), searchSettings: vi.fn(), exportLive: vi.fn(), savedFile: vi.fn(), onProgress: vi.fn((_listener: (event: DocumentationProgressEvent) => void) => () => {}),
  preview: vi.fn(), save: vi.fn(), evidence: vi.fn(), evidenceBatch: vi.fn(),
  cancel: vi.fn(async (_id: string) => {}), schedule: vi.fn(), configure: vi.fn(), retry: vi.fn(),
}))
vi.mock("@desktop/lib/bridge", () => ({ bridge: { windowChrome: { kind: "windows" }, documentation: api, auth: { onAccountsChanged: api.onAccountsChanged } } }))
const customers = vi.hoisted(() => ["alpha", "beta", "free"].map(id => ({
  id, name: id, credentials: { tenantId: id }, resources: { storageAccountName: "local" },
})))
vi.mock("~/contexts/TenantContext", () => ({
  useTenants: () => customers, useTenantsLoaded: () => true,
  useSelectedTenant: () => ({ selectedTenant: customers[0], setSelectedTenantId: vi.fn() }),
}))
vi.mock("@desktop/lib/license", async original => ({
  ...await original<typeof import("../../src/renderer/lib/license")>(),
  useTenantPlan: () => selectedPlan.value,
  useLicense: () => ({ status: { tenants: customers.map(({ id }) => ({
    tenantId: id, signedIn: true, entitled: true, plan: id === "free" ? "community" : "msp",
  })) } }),
}))
vi.mock("@desktop/lib/backup-list", () => ({
  useBackupList: () => ({ backups: ["current", "old", "unowned", "unfinished"].map(id => ({
    id, timestamp: id === "old" ? "2026-01-01T10:00:00Z" : "2026-02-01T10:00:00Z", owned: id !== "unowned", status: id === "unfinished" ? "running" : "Success",
  })) }),
}))

const result: DocumentPreview = {
  handle: "one", capturedAt: "2026-02-01", backupId: "current", partial: true, warnings: ["Incomplete inventory"],
  sections: [{ folder: "Groups", label: "Groups", count: 0, status: "partial", warnings: ["Read denied"] }],
}
const live: LivePreview = {
  handle: "live", collectedAt: "2026-03-01T10:00:00Z",
  sections: [
    { workload: "intune", label: "Settings Catalog", status: "complete", warnings: [], items: [
      { index: 0, name: "Windows Hello", settings: 6, assignments: 1, omitted: 3 },
      { index: 1, name: "Phone security", settings: 2, assignments: 2 },
    ] },
    { workload: "entra", label: "Conditional Access", status: "partial", selectedFieldsOnly: true, warnings: ["Read denied"], items: [
      { index: 2, name: "Require MFA", settings: 3, assignments: 4 },
    ] },
  ],
}
const rule: DocumentRule = { enabled: false, format: "pdf", cadence: "each", keep: 3 }
let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.clearAllMocks()
  selectedPlan.value = "community"
  api.collect.mockResolvedValue(live)
  api.searchSettings.mockResolvedValue([])
  api.exportLive.mockResolvedValue({ saved: true })
  api.savedFile.mockResolvedValue("ok")
  api.preview.mockResolvedValue(result)
  api.schedule.mockResolvedValue(rule)
  api.configure.mockImplementation(async (_tenant, next) => next)
  api.retry.mockResolvedValue({ ...rule, enabled: true })
  api.save.mockResolvedValue({ saved: true, digest: "abc123" })
  api.evidenceBatch.mockResolvedValue([result, { ...result, handle: "two" }])
  host = document.body.appendChild(document.createElement("div"))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  host.remove()
})
async function show(plan: FeatureTabProps["plan"], screen: "export" | "compare" | "schedule" | "evidence" = "export", customer = 0) {
  const Component = { export: DocumentationTab, compare: CompareTab, schedule: ScheduleTab, evidence: EvidenceTab }[screen]
  const tenant = customers[customer] as unknown as FeatureTabProps["tenant"]
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ["/?backup=current&sourceTenant=alpha"] },
    createElement(Component, { tenant, plan, allowed: screen === "evidence" ? plan === "msp" : !!plan, key: tenant.id }))))
}
const button = (text: string) => [...host.querySelectorAll("button")].find(item => item.textContent === text)!
const click = async (item: HTMLElement) => act(async () => item.click())
const change = async (item: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(item), "value")!.set!.call(item, value)
  item.dispatchEvent(new Event(item.tagName === "SELECT" ? "change" : "input", { bubbles: true }))
})
const select = (index: number) => host.querySelectorAll("select")[index]!
const box = (text: string) => [...host.querySelectorAll("label")].find(label => label.textContent?.includes(text))!.querySelector("input")!
const search = async (term: string) => {
  await change(host.querySelector('input[type="search"]')!, term)
  await act(async () => { await vi.advanceTimersByTimeAsync(150) })
}

it("lets Community document current configurations without consulting backups or paid services", async () => {
  await show("community")
  expect(host.textContent).not.toMatch(/backup|compare|evidence|schedule/i)
  expect(api.collect).not.toHaveBeenCalled()
  await click(box("Microsoft Entra ID"))
  await click(button("Load configurations"))
  expect(api.collect).toHaveBeenCalledWith("alpha", ["intune"], expect.any(String))
  expect(api.schedule).not.toHaveBeenCalled()
  expect(api.preview).not.toHaveBeenCalled()
  expect(host.textContent).toContain("Read denied")
  expect(host.textContent).toContain("Selected fields only")
  await click(button("Clear"))
  expect(button("Create PDF").disabled).toBe(true)
  vi.useFakeTimers()
  await search("hello")
  expect(host.textContent).toContain("Top-level properties omitted · 3")
  await click(button("Select only results"))
  await click(button("Create PDF"))
  expect(api.exportLive).toHaveBeenCalledWith("live", [0], "pdf", expect.any(String))
  expect(host.textContent).toContain("Document saved.")
  await show("pro", "evidence")
  expect(host.textContent).toBe("")
  expect(api.evidence).not.toHaveBeenCalled()
})

it("replaces hidden selections with all matching settings, including rows beyond Show more", async () => {
  vi.useFakeTimers()
  const items = Array.from({ length: 2624 }, (_, index) => ({ index, name: "Policy " + index, settings: 24, assignments: 2 }))
  const hits = items.filter(item => item.index % 2).map(item => item.index)
  api.collect.mockResolvedValueOnce({ ...live, sections: [{ ...live.sections[0]!, items }] })
  api.searchSettings.mockResolvedValueOnce(hits)
  await show("community")
  await click(button("Load configurations"))
  await search("archive scanning")
  expect(api.searchSettings).toHaveBeenCalledWith("live", "archive scanning")
  expect(host.textContent).toContain("1312 matches · 1312 selected")
  expect(host.textContent).toContain("1312 outside these results")
  expect(host.textContent).toContain("Matches a setting")
  expect(host.textContent).not.toContain("Policy 2623")
  await click(button("Select only results"))
  expect(host.textContent).not.toContain("outside these results")
  await click(button("Create PDF"))
  expect(api.exportLive).toHaveBeenCalledWith("live", hits, "pdf", expect.any(String))
  await search("Policy 2622")
  expect(button("Create PDF").disabled).toBe(true)
  await click(button("Add results to selection"))
  await click(button("Create Word document"))
  expect(api.exportLive).toHaveBeenLastCalledWith("live", [...hits, 2622], "docx", expect.any(String))
  await search("no results")
  expect(button("Create PDF").disabled).toBe(true)
  expect(button("Select only results").disabled).toBe(true)
  await click(host.querySelector('[aria-label="Clear search"]')!)
  expect(button("Create PDF").disabled).toBe(false)
  expect(host.textContent).toContain("1313 of 2624")
})

it("ignores stale search replies and blocks export until the active search succeeds", async () => {
  vi.useFakeTimers()
  await show("community")
  await click(button("Load configurations"))
  const first = pending<number[]>()
  api.searchSettings.mockReturnValueOnce(first.promise).mockResolvedValueOnce([1]).mockRejectedValueOnce(Error("private"))
  await search("stale")
  expect(button("Create PDF").disabled).toBe(true)
  expect(button("Select only results").disabled).toBe(true)
  await search("recent")
  await act(async () => first.resolve([2]))
  expect(host.textContent).toContain("1 match · 1 selected")
  expect(host.textContent).toContain("Phone security")
  expect(host.textContent).not.toContain("Require MFA")
  await click(button("Select only results"))
  await click(button("Create PDF"))
  expect(api.exportLive).toHaveBeenCalledWith("live", [1], "pdf", expect.any(String))
  await search("failed")
  expect(host.textContent).not.toContain("private")
  expect(host.querySelector('[role=alert]')?.textContent).toContain("Could not search settings")
  expect(button("Create PDF").disabled).toBe(true)
  api.collect.mockResolvedValueOnce({ ...live, handle: "refresh" })
  await click(button("Refresh configurations"))
  expect(host.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("")
  expect(button("Create PDF").disabled).toBe(false)
})

it("supports combined selection by product, section, and configuration, and clears results on a scope change", async () => {
  await show("pro")
  await click(button("Load configurations"))
  expect(api.collect).toHaveBeenCalledWith("alpha", ["intune", "entra"], expect.any(String))
  await click(host.querySelector('input[aria-label="Microsoft Entra ID"]')!)
  await click(host.querySelector('button[aria-expanded]')!)
  await click(box("Windows Hello"))
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Settings Catalog"]')!.indeterminate).toBe(true)
  await click(button("Create Word document"))
  expect(api.exportLive).toHaveBeenCalledWith("live", [1], "docx", expect.any(String))
  await click(button("Change scope"))
  expect(api.cancel).toHaveBeenCalledWith("live")
  expect(host.textContent).not.toContain("Windows Hello")
  expect(button("Create PDF")).toBeUndefined()
})

it("passes the baseline and selected folders and invalidates the preview after a scope change", async () => {
  await show("pro", "compare")
  expect(button("Preview").disabled).toBe(true)
  await change(select(1), "old")
  await click(button("Custom"))
  expect(button("Preview").disabled).toBe(true)
  await click(host.querySelector<HTMLInputElement>('input[type="checkbox"]')!)
  await click(button("Preview"))
  expect(api.preview).toHaveBeenCalledWith({ tenantId: "alpha", backupId: "current", compareTo: "old", folders: [expect.any(String)] }, expect.any(String))
  await click(button("All"))
  expect(api.cancel).toHaveBeenCalledWith("one")
  expect(button("Save PDF")).toBeUndefined()
})

it("cancels the job on tenant switch and drops a late response", async () => {
  let resolve!: (preview: LivePreview) => void
  api.collect.mockReturnValueOnce(new Promise<LivePreview>(done => { resolve = done }))
  await show("community")
  await click(button("Load configurations"))
  const job = api.collect.mock.calls[0]![2]
  expect(job).toMatch(/^[a-f0-9-]{36}$/)
  await show("community", "export", 1)
  expect(api.cancel).toHaveBeenCalledWith(job)
  await act(async () => resolve(live))
  expect(api.cancel).toHaveBeenCalledWith("live")
  expect(button("Create PDF")).toBeUndefined()
})

it("preserves a pending load and selection until the matching account changes", async () => {
  const tenantId = crypto.randomUUID()
  const tenant = { ...customers[0], credentials: { tenantId } } as unknown as FeatureTabProps["tenant"]
  let resolve!: (preview: LivePreview) => void
  api.collect.mockReturnValueOnce(new Promise<LivePreview>(done => { resolve = done }))
  await act(async () => root.render(createElement(DocumentationTab, { tenant, plan: "community", allowed: true })))
  await click(button("Load configurations"))
  const changed = api.onAccountsChanged.mock.lastCall![0]
  act(() => changed(crypto.randomUUID()))
  await act(async () => resolve(live))
  await click(host.querySelector('input[aria-label="Microsoft Entra ID"]')!)
  act(() => changed(crypto.randomUUID()))
  expect(api.cancel).not.toHaveBeenCalled()
  await click(button("Create PDF"))
  expect(api.exportLive).toHaveBeenCalledWith("live", [0, 1], "pdf", expect.any(String))
  act(() => changed(tenantId.toUpperCase()))
  expect(api.cancel).toHaveBeenCalledWith("live")
  expect(button("Create PDF")).toBeUndefined()
})

it.each([undefined, "invalid"])("purges displayed names on an unscoped account change %s", async changed => {
  await show("community")
  await click(button("Load configurations"))
  await click(host.querySelector('button[aria-expanded]')!)
  expect(host.textContent).toContain("Windows Hello")
  act(() => api.onAccountsChanged.mock.lastCall![0](changed))
  expect(api.cancel).toHaveBeenCalledWith("live")
  expect(host.textContent).not.toContain("Windows Hello")
  expect(button("Create PDF")).toBeUndefined()
})

it("shows incomplete discovery separately from the saved report and clears it after retry", async () => {
  const last = { at: "2026-02-01", outcome: "saved", message: "report.pdf" }
  const warning = "Some backup history could not be read. Check access and retention before retrying."
  api.schedule.mockResolvedValue({ ...rule, enabled: true, last, warnings: [warning] })
  api.retry.mockResolvedValue({ ...rule, enabled: true, last })
  await show("pro", "schedule")
  expect(host.textContent).toMatch(/saved · report.pdf/i)
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(warning)
  await click(button("Retry"))
  expect(host.textContent).not.toContain(warning)
  expect(host.textContent).toContain("report.pdf")
})

it("offers retry and disable when the saved schedule cannot be loaded", async () => {
  api.schedule.mockRejectedValue(new Error("Unreadable schedule"))
  await show("pro", "schedule")
  await click(button("Retry"))
  expect(api.schedule).toHaveBeenCalledTimes(2)
  await click(button("Disable schedule"))
  expect(api.configure).toHaveBeenCalledWith("alpha", { enabled: false, format: "pdf", keep: 12, cadence: "each" })
  expect(button("Set up scheduled reports")).toBeDefined()
  expect(button("Disable schedule")).toBeUndefined()
})

it("only configures scheduled output on opt-in with explicit retention and supports retry and disable", async () => {
  await show("pro", "schedule")
  await click(button("Set up scheduled reports"))
  expect(button("Choose folder and enable").disabled).toBe(true)
  expect(api.configure).not.toHaveBeenCalled()
  await change(box("Reports to keep"), "0")
  await click(button("Choose folder and enable"))
  expect(api.configure).toHaveBeenCalledWith("alpha", { ...rule, enabled: true, keep: 0 })
  await click(button("Retry"))
  expect(api.retry).toHaveBeenCalledWith("alpha")
  await click(button("Disable schedule"))
  expect(api.configure).toHaveBeenLastCalledWith("alpha", rule)
})

it("limits dates and customers, uses catalog IDs, and saves each ZIP only after individual review", async () => {
  await show("msp", "evidence")
  expect(host.textContent).not.toMatch(/CIS|free/)
  await change(box("Start date"), "2025-01-01")
  await change(box("End date"), "2026-01-02")
  expect(button("Preview").disabled).toBe(true)
  await change(box("End date"), "2025-01-01")
  await click(box("beta"))
  await click(button("Preview"))
  expect(api.evidenceBatch).toHaveBeenCalledWith(["alpha", "beta"].map(tenantId => ({
    tenantId, start: "2025-01-01", end: "2025-01-01", frameworks: ["iso-27001", "soc2"], includeActors: false,
  })), expect.any(String))
  await click(box("I reviewed the coverage and warnings for alpha"))
  await click(button("Save ZIP"))
  expect(api.save).toHaveBeenCalledWith("one", "zip", true)
  expect(button("Save ZIP").disabled).toBe(true)
  await act(async () => root.render(null))
  expect(api.cancel).toHaveBeenCalledWith("two")
  expect(api.cancel).not.toHaveBeenCalledWith("one")
})


async function hub(path: string) {
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [path] },
    createElement(Routes, {}, ...["documentation", "reports"].map(hubId => createElement(Route, {
      key: hubId, path: `/portal/${hubId}/:tabId?`, element: createElement(HubPage, { hubId }),
    }))))))
}

it.each(["/portal/documentation", "/portal/documentation/export", "/portal/reports/documentation"])("opens only the live picker from %s", async path => {
  await hub(path + "?tenant=alpha&backup=current")
  expect(host.querySelector("h1")?.textContent).toBe("Documentation")
  expect(host.querySelector("select")).toBeNull()
  expect(host.querySelector("nav")).toBeNull()
  expect(host.textContent).not.toMatch(/backup|evidence|schedule|compare/i)
  expect(button("Load configurations")).toBeDefined()
})

it("moves comparison and scheduling into Reports and releases the previous preview", async () => {
  selectedPlan.value = "pro"
  await hub("/portal/documentation/compare?tenant=alpha&backup=current")
  expect(host.querySelector("h1")?.textContent).toBe("Reports")
  expect(host.querySelector('nav [aria-current="page"]')?.textContent).toBe("Compare")
  expect(select(0).value).toBe("current")
  expect(select(0).textContent).not.toMatch(/unowned|unfinished/)
  expect(button("Preview").disabled).toBe(true)
  await change(select(1), "old")
  await click(button("Preview"))
  expect(api.preview).toHaveBeenLastCalledWith(expect.objectContaining({ backupId: "current", compareTo: "old" }), expect.any(String))
  await click(host.querySelector<HTMLAnchorElement>('a[href*="/reports/schedule"]')!)
  expect(api.cancel).toHaveBeenCalledWith("one")
  expect(api.schedule).toHaveBeenCalledWith("alpha")
})

it("opens period evidence in Reports from the previous Enterprise URL", async () => {
  selectedPlan.value = "msp"
  await hub("/portal/documentation/evidence")
  expect(host.querySelector("h1")?.textContent).toBe("Reports")
  expect(host.querySelector('nav [aria-current="page"]')?.textContent).toBe("Period evidence")
  expect(host.querySelectorAll('input[type="date"]')).toHaveLength(2)
})

it("keeps the existing selection on a cancelled save or failed refresh", async () => {
  api.exportLive.mockResolvedValueOnce({ saved: false })
  await show("community")
  await click(button("Load configurations"))
  await click(button("Create PDF"))
  expect(host.textContent).not.toContain("Document saved.")
  api.collect.mockRejectedValueOnce(Error("Read denied"))
  await click(button("Refresh configurations"))
  expect(host.querySelector('[role=alert]')?.textContent).toBe("Read denied")
  await click(button("Create PDF"))
  expect(api.exportLive).toHaveBeenLastCalledWith("live", [0, 1, 2], "pdf", expect.any(String))
})

it("sends a single evidence request with names only after opt-in", async () => {
  api.evidence.mockResolvedValueOnce(result)
  await show("msp", "evidence")
  await change(box("Start date"), "2024-01-01")
  await change(box("End date"), "2024-12-31")
  await click(box("Include names"))
  await click(button("Preview"))
  expect(api.evidence).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "alpha", includeActors: true }), expect.any(String))
  expect(api.evidenceBatch).not.toHaveBeenCalled()
})

function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

it("uses the run overlay for both products and ignores stale progress after cancellation", async () => {
  const load = pending<LivePreview>()
  api.collect.mockReturnValueOnce(load.promise)
  await show("community")
  await click(button("Load configurations"))
  const job = api.collect.mock.lastCall![2]
  const update = api.onProgress.mock.lastCall![0]
  const bar = host.querySelector(".run-overlay [role=progressbar]")!
  expect(bar.hasAttribute("aria-valuenow")).toBe(false)
  expect(button("Load configurations").closest("[inert]")).toBeTruthy()
  const event: LiveProgress = { job, workload: "intune", label: "Settings Catalog", completed: 1, total: 10, processed: 15, itemsTotal: 30 }
  act(() => update({ ...event, job: "other" }))
  expect(bar.hasAttribute("aria-valuenow")).toBe(false)
  act(() => update(event))
  expect(bar.getAttribute("aria-valuenow")).toBe("8")
  expect(bar.getAttribute("aria-valuetext")).toContain("1 of 10 sections · 15 of 30 configurations")
  act(() => update({ job, workload: "entra", label: "Named locations", completed: 1, total: 2 }))
  expect(bar.getAttribute("aria-valuenow")).toBe("75")
  expect(host.querySelector('[aria-current="step"]')?.textContent).toContain("Entra")
  await click(button("Cancel"))
  expect(api.cancel).toHaveBeenCalledWith(job)
  expect(host.querySelector(".run-overlay")).toBeNull()
  await click(button("Load configurations"))
  act(() => update(event))
  await act(async () => load.resolve({ ...live, handle: "late" }))
  expect(api.cancel).toHaveBeenCalledWith("late")
  expect(host.querySelector(".run-overlay")).toBeNull()
  expect(button("Create PDF").disabled).toBe(false)
})

it("keeps a cancelled refresh usable and shows preparation counts and actual export phases", async () => {
  await show("pro")
  await click(box("Microsoft Entra ID"))
  await click(button("Load configurations"))
  const load = pending<LivePreview>()
  api.collect.mockReturnValueOnce(load.promise)
  await click(button("Refresh configurations"))
  const job = api.collect.mock.lastCall![2]
  act(() => api.onProgress.mock.lastCall![0]({ job, workload: "intune", label: "Settings Catalog", completed: 1, total: 2 }))
  expect(host.querySelector('[role=progressbar]')?.getAttribute("aria-valuenow")).toBe("50")
  await click(button("Cancel"))
  await act(async () => load.reject(Error("cancelled")))
  const save = pending<{ saved: boolean }>()
  api.exportLive.mockReturnValueOnce(save.promise)
  await click(button("Create PDF"))
  expect(host.querySelector(".run-overlay [role=progressbar]")?.hasAttribute("aria-valuenow")).toBe(false)
  const notify = api.onProgress.mock.lastCall![0]
  const exportJob = api.exportLive.mock.lastCall![3]
  act(() => notify({ job: exportJob, phase: "preparing", completed: 128, total: 256 }))
  expect(host.querySelector('[role=progressbar]')?.getAttribute("aria-valuenow")).toBe("50")
  expect(host.textContent).toContain("128 of 256 configurations")
  act(() => notify({ job: exportJob, phase: "rendering", completed: 256, total: 256 }))
  expect(host.textContent).toContain("Creating PDF pages")
  expect(host.querySelector('[role=progressbar]')?.hasAttribute("aria-valuenow")).toBe(false)
  await click(button("Cancel"))
  expect(button("Cancelling…").disabled).toBe(true)
  await act(async () => save.reject(Error("cancelled")))
  expect(host.querySelector('[role=alert]')).toBeNull()
  expect(button("Open document")).toBeUndefined()
  expect(button("Send document")).toBeUndefined()
  expect(button("Create PDF").disabled).toBe(false)
})

it.each(["Create PDF", "Create Word document"])("allows a separate open or share after %s and clears actions on selection changes", async label => {
  await show("community")
  await click(button("Load configurations"))
  expect(button("Open document")).toBeUndefined()
  await click(button(label))
  const job = api.exportLive.mock.lastCall![3]
  expect(api.savedFile).not.toHaveBeenCalled()
  expect(host.textContent).toContain("default mailbox")
  await click(button("Open document"))
  expect(api.savedFile).toHaveBeenCalledWith("live", job, "open")
  expect(host.textContent).toContain("Sent to your default app")
  api.savedFile.mockResolvedValueOnce("revealed")
  await click(button("Send document"))
  expect(api.savedFile).toHaveBeenCalledWith("live", job, "send")
  expect(host.textContent).toContain("Attach the selected file")
  await click(button("Clear"))
  expect(button("Open document")).toBeUndefined()
  expect(button("Send document")).toBeUndefined()
})

it("allows cancellation only during verification, then offers the folder after an unconfirmed viewer launch", async () => {
  await show("community")
  await click(button("Load configurations"))
  await click(button("Create PDF"))
  const job = api.exportLive.mock.lastCall![3]
  const cancelled = pending<string>()
  const launched = pending<string>()
  api.savedFile.mockReturnValueOnce(cancelled.promise).mockReturnValueOnce(launched.promise)
  await click(button("Open document"))
  expect(host.textContent).toContain("Checking the saved file")
  await click(button("Cancel"))
  expect(api.cancel).toHaveBeenCalledWith(job)
  await act(async () => cancelled.resolve("cancelled"))
  await click(button("Open document"))
  act(() => api.onProgress.mock.lastCall![0]({ phase: "handoff", job }))
  expect(host.textContent).toContain("Opening in your default app")
  expect(button("Cancel")).toBeUndefined()
  await act(async () => launched.resolve("openUnconfirmed"))
  expect(host.textContent).toContain("The app may still open")
  await click(button("Show in folder"))
  expect(api.savedFile).toHaveBeenLastCalledWith("live", job, "reveal")
})

it("allows retry after a failed handoff and removes actions for a changed file", async () => {
  await show("msp")
  await click(button("Load configurations"))
  await click(button("Create PDF"))
  api.savedFile.mockResolvedValueOnce("failed").mockResolvedValueOnce("failed").mockResolvedValueOnce("unavailable")
  await click(button("Open document"))
  expect(host.querySelector('[role=alert]')?.textContent).toContain("Use Show in folder")
  await click(button("Send document"))
  expect(host.querySelector('[role=alert]')?.textContent).toContain("Try again or attach the saved file")
  await click(button("Send document"))
  expect(host.querySelector('[role=alert]')?.textContent).toContain("saved file has changed")
  expect(button("Send document")).toBeUndefined()
})

it("keeps the previous file available after a cancelled save or refresh until a new list loads", async () => {
  await show("community")
  await click(button("Load configurations"))
  await click(button("Create PDF"))
  const job = api.exportLive.mock.lastCall![3]
  api.exportLive.mockResolvedValueOnce({ saved: false })
  await click(button("Create Word document"))
  await click(button("Open document"))
  expect(api.savedFile).toHaveBeenLastCalledWith("live", job, "open")
  const refresh = pending<LivePreview>()
  api.collect.mockReturnValueOnce(refresh.promise)
  await click(button("Refresh configurations"))
  await click(button("Cancel"))
  await act(async () => refresh.reject(Error("cancelled")))
  await click(button("Send document"))
  expect(api.savedFile).toHaveBeenLastCalledWith("live", job, "send")
  await click(button("Refresh configurations"))
  expect(button("Open document")).toBeUndefined()
  expect(button("Send document")).toBeUndefined()
})

it("asks users to check Outlook for a draft before retrying a timed-out handoff", async () => {
  await show("community")
  await click(button("Load configurations"))
  await click(button("Create PDF"))
  api.savedFile.mockResolvedValueOnce("draftUnconfirmed")
  await click(button("Send document"))
  expect(host.textContent).toContain("Check for it before trying again")
  expect(host.textContent).toContain("attach the saved file manually")
  expect(host.textContent).not.toContain("Attach the selected file")
  expect(api.savedFile).toHaveBeenCalledOnce()
  expect(button("Send document").disabled).toBe(false)
})

it("clears the expiry alert when a pending refresh loads a new list", async ({ onTestFinished }) => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  await show("community")
  await click(button("Load configurations"))
  const refresh = pending<LivePreview>()
  api.collect.mockReturnValueOnce(refresh.promise)
  await click(button("Refresh configurations"))
  act(() => { vi.advanceTimersByTime(30 * 60_000) })
  expect(host.querySelector('[role=alert]')).toBeTruthy()
  await act(async () => refresh.resolve({ ...live, handle: "new", sections: [{ ...live.sections[0]!, label: "New policies" }] }))
  expect(host.textContent).toContain("New policies")
  expect(host.querySelector('[role=alert]')).toBeNull()
})

it("uses the refreshed list if main finished replacing the old one before Cancel", async () => {
  await show("community")
  await click(button("Load configurations"))
  await click(button("Create PDF"))
  const refresh = pending<LivePreview>()
  api.collect.mockReturnValueOnce(refresh.promise)
  await click(button("Refresh configurations"))
  await click(button("Cancel"))
  expect(button("Cancelling…").disabled).toBe(true)
  await act(async () => refresh.resolve({ ...live, handle: "replaced" }))
  expect(api.cancel).not.toHaveBeenCalledWith("replaced")
  expect(button("Open document")).toBeUndefined()
  await click(button("Create PDF"))
  expect(api.exportLive).toHaveBeenLastCalledWith("replaced", [0, 1, 2], "pdf", expect.any(String))
})

it("targets the new file if main published it before Cancel", async () => {
  await show("pro")
  await click(button("Load configurations"))
  await click(button("Create PDF"))
  const save = pending<{ saved: boolean }>()
  api.exportLive.mockReturnValueOnce(save.promise)
  await click(button("Create Word document"))
  const job = api.exportLive.mock.lastCall![3]
  await click(button("Cancel"))
  expect(api.cancel).toHaveBeenCalledWith(job)
  await act(async () => save.resolve({ saved: true }))
  expect(host.textContent).toContain("DOCX")
  await click(button("Send document"))
  expect(api.savedFile).toHaveBeenCalledWith("live", job, "send")
})
