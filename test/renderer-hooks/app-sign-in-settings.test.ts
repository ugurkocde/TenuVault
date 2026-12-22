import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { AppSignInState, WindowsCertificate } from "../../src/shared/app-sign-in"

const state = vi.hoisted(() => ({ appSignIn: vi.fn(), setAppSignIn: vi.fn(), end: vi.fn(), certificates: vi.fn(), confirm: vi.fn(async () => true), license: { tenants: [] as unknown[] } }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {
  auth: { appSignIn: state.appSignIn, setAppSignIn: state.setAppSignIn, endAdministratorSignIn: state.end, onAccountsChanged: () => () => undefined },
  backupReader: { windowsCertificates: state.certificates },
} }))
vi.mock("../../src/renderer/lib/license", () => ({ useLicense: () => ({ status: state.license }) }))
vi.mock("../../src/renderer/lib/toast", () => ({ toast: vi.fn() }))
vi.mock("~/components/ConfirmDialog", () => ({ useConfirm: () => ({ confirm: state.confirm, confirmDialog: null }) }))

import { AppSignInSettings } from "../../src/renderer/components/AppSignInSettings"
import { ReaderCredentialPicker } from "../../src/renderer/components/ReaderCredentialPicker"

const TENANT = "11111111-1111-1111-1111-111111111111"
const OFF: AppSignInState = { enabled: false, active: false, ready: true, changing: false, administrator: null }
const ON: AppSignInState = { enabled: true, active: true, ready: true, changing: false, administrator: null }
let root: Root
let container: HTMLElement
const render = (element: React.ReactElement) => act(async () => root.render(createElement(MemoryRouter, null, element)))
const button = (text: string) => [...container.querySelectorAll("button")].find((entry) => entry.textContent === text)

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  state.license = { tenants: [] }
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove() })

it("turns app sign-in on only after the admin confirmed being signed out", async () => {
  state.appSignIn.mockResolvedValue(OFF)
  state.setAppSignIn.mockResolvedValue(ON)
  const onChanged = vi.fn()
  await render(createElement(AppSignInSettings, { tenantId: TENANT, onChanged }))
  state.confirm.mockResolvedValueOnce(false)
  await act(async () => button("Use app sign-in")!.click())
  expect(state.setAppSignIn).not.toHaveBeenCalled()
  await act(async () => button("Use app sign-in")!.click())
  expect(state.setAppSignIn).toHaveBeenCalledExactlyOnceWith(TENANT, true)
  expect(container.textContent).toContain("Restores and other changes ask for an administrator.")
  expect(onChanged).toHaveBeenCalledOnce()
})

it("links to the setup while the tenant has no usable Backup Reader", async () => {
  state.appSignIn.mockResolvedValue({ ...OFF, ready: false })
  await render(createElement(AppSignInSettings, { tenantId: TENANT, onChanged: vi.fn() }))
  expect(button("Use app sign-in")).toBeUndefined()
  expect(container.querySelector("a")?.getAttribute("href")).toContain("section=background#backup-reader")
})

it("shows the admin who signed in for a change and can end that sign-in", async () => {
  state.license = { tenants: [{ tenantId: TENANT, source: "tenant" }] }
  state.appSignIn.mockResolvedValue({ ...ON, administrator: { username: "admin@contoso.test", until: "2026-12-22T10:15:00Z" } })
  state.end.mockResolvedValue(ON)
  await render(createElement(AppSignInSettings, { tenantId: TENANT, onChanged: vi.fn() }))
  expect(container.textContent).toContain("admin@contoso.test is signed in for changes until")
  expect(container.textContent).toContain("renewed with an administrator's sign-in")
  await act(async () => button("Sign out now")!.click())
  expect(state.end).toHaveBeenCalledExactlyOnceWith(TENANT)
  expect(container.textContent).not.toContain("admin@contoso.test")
})

it("does not let the administrator be signed out while a change runs", async () => {
  state.appSignIn.mockResolvedValue({ ...ON, changing: true, administrator: { username: "admin@contoso.test", until: "2026-12-22T10:15:00Z" } })
  await render(createElement(AppSignInSettings, { tenantId: TENANT, onChanged: vi.fn() }))
  expect(button("Sign out now")?.disabled).toBe(true)
  expect(container.textContent).toContain("A change is running. You can sign out when it finishes.")
})

const certificate: WindowsCertificate = { store: "LocalMachine", thumbprint: "AB".repeat(20), thumbprintSha256: "CD".repeat(32), subject: "Contoso backup", issuer: "Contoso CA", notBefore: "2026-01-01T00:00:00Z", notAfter: "2027-01-01T00:00:00Z", certificatePem: "", provider: "Microsoft Platform Crypto Provider", hardware: true }

it("offers Windows credentials on Windows only, and never a managed identity as a renewal", async () => {
  const onChoose = vi.fn()
  await render(createElement(ReaderCredentialPicker, { windows: false, disabled: false, busy: false, onChoose }))
  expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(0)
  await act(async () => button("Set up the Backup Reader")!.click())
  expect(onChoose).toHaveBeenCalledWith({ kind: "generated" })
  await render(createElement(ReaderCredentialPicker, { windows: true, renewal: true, disabled: false, busy: false, onChoose }))
  expect(container.textContent).not.toContain("Managed identity")
})

it("chooses a certificate of this PC by its thumbprint", async () => {
  state.certificates.mockResolvedValue([certificate])
  const onChoose = vi.fn()
  await render(createElement(ReaderCredentialPicker, { windows: true, disabled: false, busy: false, onChoose }))
  await act(async () => container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.click())
  expect(container.textContent).toContain("The key is held by the TPM.")
  await act(async () => button("Set up the Backup Reader")!.click())
  expect(onChoose).toHaveBeenCalledExactlyOnceWith({ kind: "windowsStore", store: "LocalMachine", thumbprintSha256: certificate.thumbprintSha256 })
})
