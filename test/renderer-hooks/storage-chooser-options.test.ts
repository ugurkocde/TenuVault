import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: {
    backups: {
      settings: async () => ({ localFolder: "/backups", keyFingerprint: "AAAA", recoveryExported: false, hasLocalBackups: false }),
      inventoryProblem: async () => null,
    },
  },
}))
vi.mock("../../src/renderer/lib/license", () => ({ useTenantPlan: () => "pro" }))

import { StorageChooser } from "../../src/renderer/components/StorageChooser"

const TENANT = "11111111-1111-1111-1111-111111111111"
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

it.each(["", TENANT])("offers local and Azure storage immediately for tenant %s", async tenantId => {
  await renderChooser(tenantId)
  expect(container.textContent).toContain("This device")
  expect(container.textContent).toContain("Azure")
})
