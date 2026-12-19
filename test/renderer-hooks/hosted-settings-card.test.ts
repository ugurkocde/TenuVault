import { MemoryRouter } from "react-router-dom"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import type { HostedSettingsState } from "../../src/shared/hosted-settings"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TENANT = "aaaaaaaa-1111-4111-8111-111111111111"
const bridge = vi.hoisted(() => ({ hostedSettings: {
  resolveRetention: vi.fn(), state: vi.fn(), onChanged: vi.fn(), setEnabled: vi.fn(), sync: vi.fn(), retry: vi.fn(), stopSharing: vi.fn(),
} }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge }))
vi.mock("../../src/portal/contexts/TenantContext", () => ({
  useTenants: () => [{ id: 1, name: "Example tenant", credentials: { tenantId: TENANT } }],
}))

import { HostedSettingsCard } from "../../src/renderer/components/HostedSettingsCard"

const container = document.createElement("div")
const roots: ReturnType<typeof createRoot>[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  container.remove()
  vi.resetAllMocks()
})

it("shows off, syncing, synced and retryable error states for the tenant", async () => {
  const off: HostedSettingsState = { tenantId: TENANT, enabled: false, sharing: false, phase: "idle" }
  bridge.hostedSettings.state.mockResolvedValue(off)
  let publish: (state: HostedSettingsState) => void = () => { throw new Error("Missing subscription") }
  bridge.hostedSettings.onChanged.mockImplementation((listener) => { publish = listener; return vi.fn() })
  const root = createRoot(container)
  roots.push(root)
  document.body.append(container)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(HostedSettingsCard, { active: true }))))
  const status = container.querySelector('[aria-live="polite"]')!
  const toggle = container.querySelector<HTMLInputElement>('[role="switch"]')!
  expect(toggle.checked).toBe(false)
  expect(container.querySelector("strong")?.textContent).toBe("Optional and off by default for each tenant.")
  expect(container.textContent).toContain("TenuVault checks for shared settings at sign-in.")
  expect(container.textContent).toContain("The first upload happens after an admin turns on sharing.")
  expect(container.textContent).toContain("Tenant settings and backup retention sync automatically when a Global Administrator or Intune Administrator signs in to the same tenant, including on a new device.")
  expect(container.textContent).toContain("Turn off the switch to stop syncing in this profile.")
  expect(container.textContent).toContain("TenuVault stores these settings in Ireland (EU) and can read them.")
  expect(container.textContent).toContain("Excluded. Backup contents, keys, credentials")
  expect(status.textContent).toContain("Sync is off in this profile")
  await act(async () => toggle.click())
  expect(bridge.hostedSettings.setEnabled).toHaveBeenCalledWith(TENANT, true)
  act(() => publish({ ...off, phase: "syncing" }))
  expect(status.textContent).toContain("Synchronizing settings")
  expect(toggle.disabled).toBe(true)
  act(() => publish({ ...off, enabled: true, sharing: true, phase: "synced", updatedAt: new Date().toISOString() }))
  expect(toggle.checked).toBe(true)
  expect(status.textContent).toContain("Settings in sync · updated just now")
  act(() => publish({ ...off, enabled: true, sharing: true, phase: "error", error: { kind: "offline", message: "Could not reach TenuVault." } }))
  expect(status.textContent).toContain("Could not reach TenuVault.")
  await act(async () => status.querySelector("button")!.click())
  expect(bridge.hostedSettings.retry).toHaveBeenCalledWith(TENANT)
  act(() => publish({ ...off, enabled: true, sharing: true, phase: "error", error: { kind: "admin-required", message: "Check that the app registration includes directory roles in the ID token." } }))
  expect(status.textContent).toContain("Check that the app registration includes directory roles in the ID token.")
  expect(toggle.disabled).toBe(false)
  await act(async () => toggle.click())
  expect(bridge.hostedSettings.setEnabled).toHaveBeenCalledWith(TENANT, false)
  expect(bridge.hostedSettings.stopSharing).not.toHaveBeenCalled()
  act(() => publish({ ...off, sharing: true }))
  const stop = container.querySelector<HTMLButtonElement>('[aria-label="Stop sharing for everyone in this tenant"]')!
  await act(async () => stop.click())
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain("TenuVault will delete the settings it stores for this tenant.")
  expect(dialog.textContent).toContain("Settings already applied on each computer stay there.")
  const confirm = [...dialog.querySelectorAll("button")].find(node => node.textContent === "Stop sharing")!
  await act(async () => confirm.click())
  expect(bridge.hostedSettings.stopSharing).toHaveBeenCalledWith(TENANT)
  const notice = "Another admin changed alert rules at the same time. Your change was not shared."
  act(() => publish({ ...off, enabled: true, sharing: true, phase: "synced", notice }))
  expect(container.textContent).toContain(notice)
  expect(container.textContent).not.toContain("Settings in sync")
})

const storage = { kind: "azure" as const, storageAccountName: "stdemobackups", resourceGroupName: "rg-demo-backup",
  subscriptionId: TENANT, location: "westeurope", missing: ["Storage Blob Data Contributor"], token: "secret-fixture" }
const runbook = { automationAccount: "aa-demo-backup", resourceGroup: "rg-demo-runner", subscriptionId: TENANT, missing: [], unconfirmed: ["Reader"] }

it.each([
  { name: "storage only", access: { storage }, expected: ["stdemobackups", "Missing Storage Blob Data Contributor"], absent: "aa-demo-backup" },
  { name: "runbook only", access: { runbook }, expected: ["aa-demo-backup", "TenuVault could not confirm your access. Required Reader."], absent: "stdemobackups" },
  { name: "both resources", access: { storage, runbook }, expected: ["stdemobackups", "aa-demo-backup"], absent: "Settings in sync" },
])("shows the waiting state for $name and checks again", async ({ access, expected, absent }) => {
  const writeText = vi.fn(async (_text: string) => {})
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  try {
    let publish: (state: HostedSettingsState) => void = () => {}
    const synced: HostedSettingsState = { tenantId: TENANT, enabled: true, sharing: true, phase: "synced" }
    bridge.hostedSettings.state.mockResolvedValue({ ...synced, needsAccess: access })
    bridge.hostedSettings.onChanged.mockImplementation(listener => { publish = listener; return vi.fn() })
    bridge.hostedSettings.sync.mockImplementation(async () => publish(synced))
    const root = createRoot(container)
    roots.push(root)
    document.body.append(container)
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(HostedSettingsCard, { active: true }))))
    expect(container.textContent).toContain("Shared setup, waiting for your access")
    for (const phrase of expected) expect(container.textContent).toContain(phrase)
    expect(container.textContent).not.toContain(absent)
    const button = (label: string) => [...container.querySelectorAll("button")].find(node => node.textContent === label)!
    await act(async () => button("Copy access request").click())
    expect(container.textContent).toContain("Copied")
    const request = writeText.mock.calls[0]?.[0] ?? ""
    expect(request).toContain("my account")
    expect(request).not.toMatch(/secret-fixture|token/)
    if (access.storage) expect(request).toContain("New-AzRoleAssignment -ObjectId $AdminGroupId")
    if (access.runbook) expect(request).toContain("/providers/Microsoft.Automation/automationAccounts/aa-demo-backup")
    await act(async () => button("Check again").click())
    expect(bridge.hostedSettings.sync).toHaveBeenCalledWith(TENANT)
    expect(container.textContent).toContain("Settings in sync")
    expect(container.textContent).not.toContain("waiting for your access")
  } finally {
    Reflect.deleteProperty(navigator, "clipboard")
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard)
  }
})

it("names affected tenants and requires confirmation only for the shorter period", async () => {
  bridge.hostedSettings.onChanged.mockReturnValue(vi.fn())
  const retentionReview = { localDays: 0, sharedDays: 30 }
  bridge.hostedSettings.state.mockResolvedValue({ tenantId: TENANT, enabled: true, sharing: true, phase: "synced", retentionReview })
  const root = createRoot(container)
  roots.push(root)
  document.body.append(container)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(HostedSettingsCard, { active: true }))))
  expect(container.textContent).toContain("Shared: 30 days. This computer: Keep everything.")
  expect(container.textContent).toContain("Affected tenants: Example tenant")
  const button = (label: string, parent: Element = container) => [...parent.querySelectorAll("button")].find(node => node.textContent === label)!
  await act(async () => button("Apply shorter period").click())
  expect(bridge.hostedSettings.resolveRetention).not.toHaveBeenCalled()
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain("backups older than 30 days are deleted")
  await act(async () => button("Apply shorter period", dialog).click())
  expect(bridge.hostedSettings.resolveRetention).toHaveBeenCalledWith(TENANT, retentionReview, "apply")
  await act(async () => button("Keep my period").click())
  expect(bridge.hostedSettings.resolveRetention).toHaveBeenCalledWith(TENANT, retentionReview, "keep")
})
