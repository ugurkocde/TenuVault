import { act, createElement } from "react"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { tenantPermissionPacks } from "../../src/shared/services/permission-packs"
import { START_NOW_REMOVED_REASON, TENUVAULT_APP_UNAVAILABLE, TENUVAULT_CLIENT_ID, type TenantConnection } from "../../src/shared/tenant-connection"
import { PermissionRoutes } from "../../src/renderer/components/ServicesSettings"
import { TenuVaultConsent } from "../../src/renderer/components/TenuVaultConsent"
import { TenantConnectionSettings } from "../../src/renderer/components/TenantConnectionSettings"

const tenantId = "aaaaaaaa-1111-1111-1111-111111111111"
const clientId = "bbbbbbbb-1111-1111-1111-111111111111"

const useLicense = vi.hoisted(() => vi.fn())
const openExternal = vi.hoisted(() => vi.fn(async () => undefined))
const auth = vi.hoisted(() => ({
  // App sign-in has its own test; a tenant whose state cannot be read shows nothing about it.
  appSignIn: async () => { throw new Error("not connected") },
  onAccountsChanged: () => () => undefined,
  tenuvaultAppAvailable: vi.fn(async () => true),
  packConsentPlan: vi.fn(),
  packConsent: vi.fn(),
  restorePackConsent: vi.fn(),
  switchConnection: vi.fn(),
  connection: vi.fn(async (): Promise<TenantConnection | null> => ({
    version: 1, origin: "wizard", method: "ownApp", clientId, createdAt: "", updatedAt: "",
  })),
}))
vi.mock("../../src/renderer/lib/license", () => ({ useLicense }))

vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: {
    app: { openExternal },
    auth,
  },
}))

it.each([
  { source: "key", pending: false, warning: false },
  { source: "tenant", pending: false, warning: true },
  { source: "tenant", pending: true, warning: true },
])("shows the switch warning and renewal status for $source (pending: $pending)", async ({ source, pending, warning }) => {
  auth.connection.mockResolvedValue({ version: 1, origin: "wizard", method: "ownApp", clientId, createdAt: "", updatedAt: "" })
  auth.tenuvaultAppAvailable.mockResolvedValue(true)
  auth.packConsentPlan.mockResolvedValue(null)
  useLicense.mockReturnValue({ status: { tenants: [{ tenantId, source, organizationRenewalPending: pending }] } })
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = environment.IS_REACT_ACT_ENVIRONMENT
  environment.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(TenantConnectionSettings, { tenantId, clientId, onChanged: vi.fn() })))
    const button = container.querySelector("button")
    expect(button?.textContent).toBe("Change app registration")
    await act(async () => button?.click())
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Change app registration")
    expect(document.querySelector('[role="dialog"]')?.textContent?.includes("Ask the license key holder")).toBe(warning)
    expect(container.textContent?.includes("Your current license coverage lasts")).toBe(pending)
    expect(container.textContent).not.toContain("Start now")
  } finally {
    act(() => root.unmount())
    container.remove()
    environment.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

it("shows the Choose a sign-in method card for a migrated Start now tenant and offers both methods", async () => {
  auth.connection.mockResolvedValue({ version: 1, origin: "wizard", method: null, clientId: "", needsSignInMethod: true, createdAt: "", updatedAt: "" })
  auth.tenuvaultAppAvailable.mockResolvedValue(true)
  auth.packConsentPlan.mockResolvedValue({ packs: tenantPermissionPacks({ intune: { access: "backup" } }, { azure: false, audit: false }) })
  auth.switchConnection.mockReset().mockResolvedValue({ result: { connection: { method: "tenuvaultApp", clientId: TENUVAULT_CLIENT_ID }, missing: [] } })
  useLicense.mockReturnValue({ status: { tenants: [] } })
  const onChanged = vi.fn()
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = environment.IS_REACT_ACT_ENVIRONMENT
  environment.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const button = (label: string) => [...document.querySelectorAll("button")].find(item => item.textContent?.trim() === label)
  try {
    await act(async () => root.render(createElement(TenantConnectionSettings, { tenantId, clientId: "", onChanged })))
    expect(container.textContent).toContain("Choose a sign-in method")
    expect(container.textContent).toContain(START_NOW_REMOVED_REASON)
    expect(button("TenuVault app")).toBeDefined()
    expect(button("Your own app registration")?.disabled).toBe(false)
    await act(async () => button("Your own app registration")!.click())
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Use your own app registration")
  } finally {
    act(() => root.unmount())
    container.remove()
    environment.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

it("shows own registration as the working path when the TenuVault app kill switch is off", async () => {
  auth.connection.mockResolvedValue({ version: 1, origin: "wizard", method: null, clientId: "", needsSignInMethod: true, createdAt: "", updatedAt: "" })
  auth.tenuvaultAppAvailable.mockResolvedValue(false)
  auth.packConsentPlan.mockResolvedValue(null)
  useLicense.mockReturnValue({ status: { tenants: [] } })
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = environment.IS_REACT_ACT_ENVIRONMENT
  environment.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const button = (label: string) => [...document.querySelectorAll("button")].find(item => item.textContent?.trim() === label)
  try {
    await act(async () => root.render(createElement(TenantConnectionSettings, { tenantId, clientId: "", onChanged: vi.fn() })))
    expect(container.textContent).toContain(TENUVAULT_APP_UNAVAILABLE)
    expect(button("TenuVault app")?.disabled).toBe(true)
    expect(button("Your own app registration")?.disabled).toBe(false)
  } finally {
    act(() => root.unmount())
    container.remove()
    environment.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

it.each([true, false])("offers both sign-in options to a tenant connected before 0.6 (TenuVault app available: %s)", async available => {
  const stale = "eeeeeeee-1111-1111-1111-111111111111"
  auth.connection.mockResolvedValue({ version: 1, origin: "legacy", method: "ownApp", clientId: stale, ownClientId: stale, createdAt: "", updatedAt: "" })
  auth.tenuvaultAppAvailable.mockResolvedValue(available)
  auth.packConsentPlan.mockReset().mockResolvedValue(available ? { packs: tenantPermissionPacks({ intune: { access: "backup" } }, { azure: false, audit: false }) } : null)
  useLicense.mockReturnValue({ status: { tenants: [] } })
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = environment.IS_REACT_ACT_ENVIRONMENT
  environment.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const button = (label: string) => [...document.querySelectorAll("button")].find(item => item.textContent?.trim() === label)
  try {
    await act(async () => root.render(createElement(TenantConnectionSettings, { tenantId, clientId, onChanged: vi.fn() })))
    expect(container.textContent).toContain("Sign-in method: Your own app registration")
    expect(auth.packConsentPlan).toHaveBeenCalledWith(tenantId)
    expect(container.textContent).not.toMatch(/recommended/i)
    expect(Boolean(button("Use TenuVault app"))).toBe(available)
    expect(container.textContent?.includes(TENUVAULT_APP_UNAVAILABLE)).toBe(!available)
    await act(async () => button("Change app registration")!.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector("h2")?.textContent).toBe("Change app registration")
    // The registration in use is the profile's, not the one recorded at upgrade.
    const input = dialog.querySelector("input")!
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
    const enter = (value: string) => act(async () => {
      setValue.call(input, value)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const signIn = () => [...dialog.querySelectorAll("button")].find(item => item.textContent === "Sign in")!
    await enter(clientId)
    expect(signIn().disabled).toBe(true)
    await enter(stale)
    expect(signIn().disabled).toBe(false)
  } finally {
    act(() => root.unmount())
    container.remove()
    environment.IS_REACT_ACT_ENVIRONMENT = previous
  }
})


it.each(["settings", "services", "restore"] as const)("recovers a %s pack with the pack sign-in action", async path => {
  const restoring = path === "restore"
  const plan = { packs: tenantPermissionPacks({}, { azure: false, audit: false }) }
  auth.connection.mockResolvedValue({ version: 1, origin: "wizard", method: "tenuvaultApp", clientId: TENUVAULT_CLIENT_ID, createdAt: "", updatedAt: "" })
  auth.tenuvaultAppAvailable.mockResolvedValue(true)
  auth.packConsentPlan.mockResolvedValue(plan)
  const action = restoring ? auth.restorePackConsent : auth.packConsent
  action.mockReset().mockResolvedValueOnce({ status: "received" })
    .mockResolvedValueOnce({ status: "waiting", issue: { code: "sign_in_required", message: "Sign in again." } })
    .mockResolvedValueOnce({ status: "verified" })
  auth.switchConnection.mockClear()
  useLicense.mockReturnValue({ status: { tenants: [] } })
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = environment.IS_REACT_ACT_ENVIRONMENT
  environment.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const onRestoreVerified = vi.fn()
  const settings = createElement(TenantConnectionSettings, { tenantId, clientId: TENUVAULT_CLIENT_ID, onChanged: vi.fn() })
  const click = async (label: string, scope: ParentNode = document) => {
    const control = [...scope.querySelectorAll<HTMLElement>("button, a")].find(element => element.textContent?.trim() === label)
    expect(control).toBeDefined()
    await act(async () => control!.click())
  }
  try {
    await act(async () => root.render(path === "services"
      ? createElement(MemoryRouter, { initialEntries: ["/portal/settings?section=services"] }, createElement(Routes, null,
          createElement(Route, { path: "/portal/settings", element: createElement(PermissionRoutes, { report: { tenantId, clientId: TENUVAULT_CLIENT_ID }, missing: ["User.Read"] }) }),
        ))
      : restoring ? createElement(TenuVaultConsent, { tenantId, plan, active: true, restore: { id: "intune", label: "Intune" }, onRestoreVerified })
        : settings))
    if (path === "services") {
      const link = container.querySelector("a")!
      expect(link.getAttribute("href")).toBe(`/portal/settings?section=signin#sign-in-${tenantId}`)
      await act(async () => root.render(settings))
    }
    await click(restoring ? "Allow restore for Intune" : "Review permission packs")
    const dialog = () => document.querySelector('[role="dialog"]')!
    await click("Open admin consent", dialog())
    await click("Check again", dialog())
    await click("Sign in", dialog())
    expect(action.mock.calls.map(args => args[2])).toEqual(["open", "check", "request"])
    expect(auth.switchConnection).not.toHaveBeenCalled()
    if (restoring) expect(onRestoreVerified).toHaveBeenCalledOnce()
    else expect(dialog().textContent).toContain("Permissions verified")
  } finally {
    act(() => root.unmount())
    container.remove()
    environment.IS_REACT_ACT_ENVIRONMENT = previous
  }
})
