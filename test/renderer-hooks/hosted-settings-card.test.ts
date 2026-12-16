import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import type { HostedSettingsState } from "../../src/shared/hosted-settings"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TENANT = "aaaaaaaa-1111-4111-8111-111111111111"
const bridge = vi.hoisted(() => ({ hostedSettings: {
  state: vi.fn(), onChanged: vi.fn(), setEnabled: vi.fn(), sync: vi.fn(), retry: vi.fn(), stopSharing: vi.fn(),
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
  await act(async () => root.render(createElement(HostedSettingsCard, { active: true })))
  const status = container.querySelector('[aria-live="polite"]')!
  const toggle = container.querySelector<HTMLInputElement>('[role="switch"]')!
  expect(toggle.checked).toBe(false)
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
})
