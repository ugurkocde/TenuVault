import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { FeatureTabProps } from "../../src/renderer/features/types"
import type { DocumentPreview, DocumentRule } from "../../src/shared/documentation"
import HubPage from "../../src/renderer/pages/HubPage"
import DocumentationTab, { CompareTab } from "../../src/renderer/features/documentation/DocumentationTab"
import ScheduleTab from "../../src/renderer/features/documentation/SchedulePanel"
import EvidenceTab from "../../src/renderer/features/documentation/EvidenceTab"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const selectedPlan = vi.hoisted(() => ({ value: "community" }))
const api = vi.hoisted(() => ({
  preview: vi.fn(), save: vi.fn(), evidence: vi.fn(), evidenceBatch: vi.fn(),
  cancel: vi.fn(async (_id: string) => {}), schedule: vi.fn(), configure: vi.fn(), retry: vi.fn(),
}))
vi.mock("@desktop/lib/bridge", () => ({ bridge: { documentation: api } }))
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
const rule: DocumentRule = { enabled: false, format: "pdf", cadence: "each", keep: 3 }
let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.clearAllMocks()
  selectedPlan.value = "community"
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

it("preselects an owned Community backup and requires confirmation for a partial Word file", async () => {
  await show("community")
  expect(select(0).value).toBe("current")
  expect(select(0).textContent).not.toMatch(/unowned|unfinished/)
  expect(host.querySelectorAll("select")).toHaveLength(2)
  expect(api.schedule).not.toHaveBeenCalled()
  await change(select(1), "docx")
  await click(button("Preview"))
  expect(host.textContent).toContain("Read denied")
  expect(button("Save DOCX").disabled).toBe(true)
  await click(box("I reviewed"))
  await click(button("Save DOCX"))
  expect(api.save).toHaveBeenCalledWith("one", "docx", true)
  expect(host.textContent).toContain("abc123")
  await show("pro", "evidence")
  expect(host.textContent).toBe("")
  expect(api.evidence).not.toHaveBeenCalled()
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

it("cancels the job on tenant switch and releases a late reply without reusing the linked source", async () => {
  let resolve!: (preview: DocumentPreview) => void
  api.preview.mockReturnValueOnce(new Promise<DocumentPreview>(done => { resolve = done }))
  await show("community")
  await click(button("Preview"))
  const job = api.preview.mock.calls[0]![1]
  expect(job).toMatch(/^[a-f0-9-]{36}$/)
  await show("community", "export", 1)
  expect(api.cancel).toHaveBeenCalledWith(job)
  await act(async () => resolve(result))
  expect(api.cancel).toHaveBeenCalledWith("one")
  expect(select(0).value).toBe("")
  expect(button("Preview").disabled).toBe(true)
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

it.each(["/portal/documentation/export", "/portal/reports/documentation"])("preserves Backup Details through %s and releases previews on navigation", async path => {
  await hub(path + "?tenant=alpha&backup=current")
  expect(host.querySelector("h1")?.textContent).toBe("Documentation")
  expect(select(0).value).toBe("current")
  const links = [...host.querySelectorAll<HTMLAnchorElement>("nav a")]
  expect(links.map(item => item.textContent)).toEqual(["Export", "ComparePro", "SchedulePro", "Period evidenceEnterprise"])
  expect(links[0]?.getAttribute("aria-current")).toBe("page")
  await click(button("Preview"))
  await click(links[1]!)
  expect(api.cancel).toHaveBeenCalledWith("one")
  expect(host.querySelector("select")).toBeNull()
  await click(links[2]!)
  expect(api.schedule).not.toHaveBeenCalled()
  await click(links[3]!)
  expect(api.evidence).not.toHaveBeenCalled()
  expect(host.querySelector('input[type="date"]')).toBeNull()
})

it("defaults to export for Pro and carries only the selected tenant's backup to comparison", async () => {
  selectedPlan.value = "pro"
  await hub("/portal/documentation")
  expect(host.querySelector('nav [aria-current="page"]')?.textContent).toBe("Export")
  await change(select(0), "current")
  const compare = host.querySelector<HTMLAnchorElement>('a[href*="/documentation/compare"]')!
  await click(compare)
  expect(select(0).value).toBe("current")
  expect(button("Preview").disabled).toBe(true)
  await change(select(1), "old")
  await click(button("Preview"))
  expect(api.preview).toHaveBeenLastCalledWith(expect.objectContaining({ backupId: "current", compareTo: "old" }), expect.any(String))
  await click(host.querySelector<HTMLAnchorElement>('a[href*="/documentation/schedule"]')!)
  expect(api.cancel).toHaveBeenCalledWith("one")
  expect(api.schedule).toHaveBeenCalledWith("alpha")
})

it("redirects the former Reports evidence URL to the Enterprise evidence tab", async () => {
  selectedPlan.value = "msp"
  await hub("/portal/reports/evidence")
  expect(host.querySelector("h1")?.textContent).toBe("Documentation")
  expect(host.querySelector('nav [aria-current="page"]')?.textContent).toBe("Period evidence")
  expect(host.querySelectorAll('input[type="date"]')).toHaveLength(2)
})

it("requires a fresh preview after the native save dialog is dismissed", async () => {
  api.preview.mockResolvedValueOnce({ ...result, warnings: [], partial: false, sections: [] })
  api.save.mockResolvedValueOnce({ saved: false })
  await show("community")
  await click(button("Preview"))
  await click(button("Save PDF"))
  expect(api.save).toHaveBeenCalledWith("one", "pdf", false)
  expect(button("Save PDF")).toBeUndefined()
  expect(host.textContent).toContain("Save cancelled")
  await click(button("Preview"))
  expect(api.preview).toHaveBeenCalledTimes(2)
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
