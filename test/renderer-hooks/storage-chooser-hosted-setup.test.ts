import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { HostedSettingsState } from "../../src/shared/hosted-settings"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const hostedSettings = vi.hoisted(() => ({ state: vi.fn(), onChanged: vi.fn(() => vi.fn()) }))
vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: {
    hostedSettings,
    backups: {
      settings: async () => ({ localFolder: "/backups", keyFingerprint: "AAAA", recoveryExported: false, hasLocalBackups: false }),
      inventoryProblem: async () => null,
    },
  },
}))
vi.mock("../../src/renderer/lib/license", () => ({ useTenantPlan: () => "pro" }))

import { StorageChooser } from "../../src/renderer/components/StorageChooser"

const TENANT = "11111111-1111-1111-1111-111111111111"
const CHECKING = "Checking for a shared backup setup…"
const container = document.createElement("div")
let root: Root

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

async function renderChooser(tenantId: string) {
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root.render(createElement(StorageChooser, { tenantId, clientId: "client", onChange: vi.fn() })))
}

describe("StorageChooser hosted setup", () => {
  it("shows storage options immediately when no tenant is selected", async () => {
    await renderChooser("")

    expect(hostedSettings.state).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain(CHECKING)
    expect(container.textContent).toContain("This device")
  })

  it("checks while the hosted state is pending and shows storage options after it rejects", async () => {
    let reject!: (error: Error) => void
    const promise = new Promise<HostedSettingsState>((_, rejectState) => { reject = rejectState })
    hostedSettings.state.mockReturnValueOnce(promise)
    await renderChooser(TENANT)

    expect(hostedSettings.state).toHaveBeenCalledExactlyOnceWith(TENANT)
    expect(container.textContent).toContain(CHECKING)
    expect(container.textContent).not.toContain("This device")

    await act(async () => reject(new Error("Hosted settings unavailable")))

    expect(container.textContent).not.toContain(CHECKING)
    expect(container.textContent).toContain("This device")
  })
})
