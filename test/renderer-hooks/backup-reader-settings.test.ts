import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, expect, it, vi } from "vitest"
import type { AppSignInState } from "../../src/shared/app-sign-in"
import type { BackupReaderState } from "../../src/shared/ipc"

vi.mock("~/contexts/TenantContext", () => ({
  useSelectedTenant: () => ({ selectedTenant: null }),
  useTenants: () => [
    { id: 1, name: "Contoso", credentials: { tenantId: "contoso" } },
    { id: 2, name: "Fabrikam", credentials: { tenantId: "fabrikam" } },
  ],
}))
const { status, appSignIn, setAppSignIn, confirm } = vi.hoisted(() => ({ status: vi.fn(), appSignIn: vi.fn(), setAppSignIn: vi.fn(), confirm: vi.fn() }))
vi.mock("~/components/ConfirmDialog", () => ({ useConfirm: () => ({ confirm, confirmDialog: null }) }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { app: {}, auth: { appSignIn, setAppSignIn, onAccountsChanged: () => () => undefined }, backupReader: { status } } }))
vi.mock("../../src/renderer/lib/license", () => ({ useLicense: () => ({ status: null }) }))
vi.mock("../../src/renderer/lib/toast", () => ({ toast: vi.fn() }))

import { BackupReaderSettings } from "../../src/renderer/components/BackupReaderSettings"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OFF: AppSignInState = { enabled: false, active: false, ready: false, changing: false, administrator: null }
beforeEach(() => {
  vi.resetAllMocks()
  appSignIn.mockResolvedValue(OFF)
})

it("names the configured services for the selected tenant, including Conditional Access by itself", async () => {
  const state = (services: BackupReaderState["services"]): BackupReaderState => ({ supported: true, available: true, windowsCredentials: false, reader: null, setupArguments: "", services })
  let finish!: (value: BackupReaderState) => void
  status.mockImplementation((tenant: string) => tenant === "contoso"
    ? Promise.resolve(state(["conditionalAccess"]))
    : new Promise<BackupReaderState>(resolve => { finish = resolve }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(BackupReaderSettings))))
    expect(container.textContent).toContain("This tenant backs up Entra ID (Conditional Access only).")
    const select = container.querySelector("select")!
    await act(async () => {
      select.value = "fabrikam"
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })
    expect(container.textContent).not.toContain("This tenant backs up")
    await act(async () => finish(state(["intune", "entra"])))
    expect(container.textContent).toContain("This tenant backs up Entra ID and Intune.")
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})

const verified: BackupReaderState = { supported: true, available: true, windowsCredentials: true, setupArguments: "", services: ["intune"], reader: {
  tenantId: "contoso", clientId: "b41f7c02-93de-4a56-8f10-d27e5c6a9b38", state: "verified", credential: "generated", certificatePem: "", thumbprintSha256: "", thumbprint: "AB", certificateName: "Backup Reader",
  notAfter: "2099-01-01T00:00:00Z", verifiedRoles: [], verifiedAt: null, exportedCertificate: null, lastTest: null, lastRun: null, excludedTypes: [], roleChange: null, renewalPending: false,
} }

async function show(run: (container: HTMLElement, button: () => HTMLButtonElement | undefined) => Promise<void>) {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(BackupReaderSettings))))
    await run(container, () => [...container.querySelectorAll("button")].find((entry) => entry.textContent === "Use app sign-in"))
  } finally {
    act(() => root.unmount())
    container.remove()
  }
}

it("turns app sign-in on from the verified reader, only after the admin confirmed", async () => {
  status.mockResolvedValue(verified)
  appSignIn.mockResolvedValue({ ...OFF, ready: true })
  setAppSignIn.mockResolvedValue({ ...OFF, ready: true, enabled: true, active: true })
  await show(async (container, button) => {
    confirm.mockResolvedValueOnce(false)
    await act(async () => button()!.click())
    expect(setAppSignIn).not.toHaveBeenCalled()
    confirm.mockResolvedValueOnce(true)
    await act(async () => button()!.click())
    expect(setAppSignIn).toHaveBeenCalledExactlyOnceWith("contoso", true)
    expect(button()).toBeUndefined()
    expect(container.textContent).toContain("This tenant is read with the Backup Reader.")
  })
})

it("keeps the button and shows why when app sign-in could not be turned on", async () => {
  status.mockResolvedValue(verified)
  appSignIn.mockResolvedValue({ ...OFF, ready: true })
  setAppSignIn.mockRejectedValue(new Error("A backup of this tenant is running with your sign-in."))
  confirm.mockResolvedValue(true)
  await show(async (container, button) => {
    await act(async () => button()!.click())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("A backup of this tenant is running with your sign-in.")
    expect(button()?.disabled).toBe(false)
  })
})

it.each([
  ["the reader cannot be used", OFF],
  ["app sign-in is on but paused", { ...OFF, enabled: true }],
])("does not offer app sign-in while %s", async (_when, state) => {
  status.mockResolvedValue(verified)
  appSignIn.mockResolvedValue(state)
  await show(async (_container, button) => expect(button()).toBeUndefined())
})
