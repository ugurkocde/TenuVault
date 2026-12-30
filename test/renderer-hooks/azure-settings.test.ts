import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { AzureSettingsSync } from "../../src/renderer/components/AzureSettingsSync"
import type { AzureSettingsAction } from "../../src/shared/azure-settings"

const { azure, azureStatus } = vi.hoisted(() => ({ azure: vi.fn(), azureStatus: vi.fn() }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { settingsTransfer: { azure, azureStatus } } }))
vi.mock("~/contexts/TenantContext", () => ({ useTenants: () => [
  { id: 1, name: "Local", credentials: { tenantId: "local" }, resources: { storageAccountName: "tvlocal-local" } },
  { id: 2, name: "First", credentials: { tenantId: "primary" }, resources: { storageAccountName: "firststore" } },
  { id: 3, name: "Second", credentials: { tenantId: "secondary" }, resources: { storageAccountName: "secondstore" } },
] }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  azure.mockReset()
  azureStatus.mockReset()
})

const policy = { schedule: { frequency: "daily", enabled: true, time: "09:30", timeZone: "Europe/Berlin" },
  retentionDays: 90, retentionMonths: 0, retentionYears: 0 }
const local = { scope: { excluded: ["Apps"] }, selection: { services: ["intune"] } }
const remote = { scope: { excluded: [] }, selection: { services: ["conditionalAccess"] } }
const button = (text: string) => [...document.querySelectorAll("button")].find(element => element.textContent === text)

it("only checks local status until an Azure profile is chosen and joins the reviewed revision without replacing it", async () => {
  const status = { account: "secondstore", enabled: false, owner: false }
  azureStatus.mockResolvedValue(status)
  azure.mockImplementation(async (_tenant: string, request: AzureSettingsAction) => {
    if (request.action === "review") return { ...status, preview: { id: "review", local, remote, policy } }
    if (request.action === "accept") return { ...status, enabled: true, revision: 3, updated: "2026-12-01T10:00:00Z", policy }
    return status
  })
  root = createRoot(document.body.appendChild(document.createElement("main")))
  await act(async () => root.render(createElement(AzureSettingsSync, { active: false, initialTenant: "secondary" })))
  expect(azure).not.toHaveBeenCalled()
  await act(async () => root.render(createElement(AzureSettingsSync, { active: true, initialTenant: "secondary" })))
  expect(azureStatus).toHaveBeenCalledExactlyOnceWith("secondary")
  expect(azure).not.toHaveBeenCalled()
  expect(document.querySelector("select")!.value).toBe("secondary")
  expect(document.querySelectorAll("option")).toHaveLength(2)
  await act(async () => button("Compare with Azure")!.click())
  expect(document.body.textContent).toContain("Entra Conditional Access")
  expect(document.body.textContent).toContain("Europe/Berlin")
  expect(document.body.textContent).toContain("90 days")
  expect(button("Replace shared scope with mine")).toBeUndefined()
  await act(async () => button("Use Azure settings")!.click())
  expect(azure).toHaveBeenLastCalledWith("secondary", { action: "accept", review: "review" })
  expect(document.body.textContent).toContain("Revision 3")
  expect(button("Disconnect")).toBeDefined()
})

it("shows conflicting choices and never sends the displayed values back as write instructions", async () => {
  azureStatus.mockResolvedValue({ account: "firststore", enabled: true, owner: true, problem: "review" })
  azure.mockResolvedValueOnce({ account: "firststore", enabled: true, owner: true, preview: { id: "compare", local, remote, policy } })
    .mockResolvedValueOnce({ account: "firststore", enabled: true, owner: true, problem: "changed" })
  root = createRoot(document.body.appendChild(document.createElement("main")))
  await act(async () => root.render(createElement(AzureSettingsSync, { active: true })))
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Compare both versions")
  await act(async () => button("Compare with Azure")!.click())
  await act(async () => button("Replace shared scope with mine")!.click())
  expect(azure).toHaveBeenLastCalledWith("primary", { action: "publish", review: "compare" })
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Compare again")
})

it("offers explicit disconnect for a damaged record and distinguishes service retention", async () => {
  azureStatus.mockResolvedValue({ account: "firststore", enabled: true, owner: false, problem: "damaged" })
  root = createRoot(document.body.appendChild(document.createElement("main")))
  await act(async () => root.render(createElement(AzureSettingsSync, { active: true })))
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("disconnect and rejoin")
  expect(document.body.textContent).toContain("Windows service has its own schedule and retention")
  expect(document.body.textContent).toContain("nobody takes over automatically")
  expect(button("Compare with Azure")).toBeUndefined()
  expect(button("Refresh")).toBeUndefined()
  expect(button("Disconnect")).toBeDefined()
})
