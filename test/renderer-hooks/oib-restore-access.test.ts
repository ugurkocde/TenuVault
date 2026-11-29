import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { graphPermissions } from "../../src/shared/services/manifest"
import { resourcePackScopes, tenantPermissionPacks } from "../../src/shared/services/permission-packs"
import { TENUVAULT_CLIENT_ID } from "../../src/shared/tenant-connection"

const TENANT = "8c6f2b1e-4d3a-4f7b-9e21-6a5d0c3b7f14"
const OWN = "5c3b8e21-7a4f-4d19-9c6e-2f81d0a4b7e3"
const state = vi.hoisted(() => ({
  appId: "",
  granted: [] as string[],
  graphScopes: [] as string[],
  preview: vi.fn(async () => new Promise(() => {})),
}))

vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: {
    health: {
      check: vi.fn(async (tenantId: string) => ({
        tenantId, clientId: state.appId, granted: state.granted,
        services: [{ id: "intune", access: "backup", enabled: true, areas: [] }],
      })),
    },
    auth: { connection: vi.fn(async () => ({ clientId: state.appId, graphScopes: state.graphScopes })) },
    services: { status: vi.fn(async () => ({})), previewAddition: state.preview, cancelAddition: vi.fn(async () => {}) },
  },
}))
vi.mock("~/contexts/TenantContext", () => ({ useTenants: () => [], useSelectedTenant: () => ({ selectedTenant: null }) }))
vi.mock("../../src/renderer/components/oib/common", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/renderer/components/oib/common")>(),
  useOibTenant: () => ({ tenant: { tenantId: TENANT, appId: state.appId, name: "Contoso Ltd" }, plan: "pro", can: () => true }),
}))

import { ReviewDeploy } from "../../src/renderer/components/oib/ReviewDeploy"
import { ReviewAssign } from "../../src/renderer/components/oib/ManageAssignments"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// The action bar measures itself for the page padding.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

// Replacing a deployed Settings Catalog policy writes to Intune like a restore.
const batches = [{ platform: "windows" as const, commit: "commit", reference: "OpenIntuneBaseline v3.6", items: [
  { source: "Win - OIB - Device Security.json", mode: "update" as const, targetId: "policy", folder: "ConfigurationPolicies", name: "Win - OIB - Device Security" },
] }]
const BACKUP = [...graphPermissions({ intune: { access: "backup" } }, "delegated")]
const RESTORE = [...graphPermissions({ intune: { access: "restore" } }, "delegated")]

let root: Root
let container: HTMLDivElement
let client: QueryClient
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
  client = new QueryClient()
})
afterEach(() => {
  act(() => root.unmount())
  client.clear()
  container.remove()
})

async function review() {
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client },
    createElement(ReviewDeploy, { batches, flow: "existing", next: () => [] })))))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return [...container.querySelectorAll("button")].find(button => button.textContent === "Continue")!
}

it("asks an own registration without restore permissions for restore access before an OIB deployment, as the first restore does", async () => {
  state.appId = OWN
  state.granted = BACKUP
  const blocked = await review()
  expect(container.textContent).toContain("Needs restore access for Intune.")
  expect(container.textContent).toContain("Add restore access first.")
  expect(blocked.disabled).toBe(true)
  // Adding them in the app is a request from a restore, so restore permissions are allowed at backup access.
  const press = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(element => element.textContent === label)
    expect(button, label).toBeDefined()
    await act(async () => button!.click())
  }
  await press("Add in the app")
  await press("Sign in to preview")
  expect(state.preview).toHaveBeenCalledExactlyOnceWith(TENANT, expect.arrayContaining(["DeviceManagementConfiguration.ReadWrite.All"]), true)

  act(() => root.unmount())
  root = createRoot(container)
  state.granted = RESTORE
  const allowed = await review()
  expect(container.textContent).not.toContain("Needs restore access")
  expect(allowed.disabled).toBe(false)
})

it("lets a TenuVault app tenant at backup level deploy with the restore pack it already holds", async () => {
  state.appId = TENUVAULT_CLIENT_ID
  state.graphScopes = resourcePackScopes(tenantPermissionPacks({ intune: { access: "backup" } }, { azure: false, audit: false }), "graph")
  const blocked = await review()
  expect(container.textContent).toContain("Needs restore access for Intune.")
  expect(blocked.disabled).toBe(true)

  act(() => root.unmount())
  root = createRoot(container)
  state.graphScopes = resourcePackScopes(tenantPermissionPacks({ intune: { access: "restore" } }, { azure: false, audit: false }), "graph")
  const allowed = await review()
  expect(container.textContent).not.toContain("Needs restore access")
  expect(allowed.disabled).toBe(false)
})

it("asks for restore access before an OIB assignment change, as the first restore does", async () => {
  state.appId = OWN
  state.granted = BACKUP
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "oib-assignments-read"
    ? { policies: [], groupNames: {}, filterNames: {}, groupsReadable: true }
    : { filters: [], groups: [], readable: true, missing: [], counts: {} })))
  const assign = async () => {
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client },
      createElement(ReviewAssign, { batches, onBack: () => {}, onFinished: () => {}, next: [] })))))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
  try {
    await assign()
    expect(container.textContent).toContain("Needs restore access for Intune.")
    expect(container.textContent).toContain("Add restore access first.")
    act(() => root.unmount())
    root = createRoot(container)
    state.granted = RESTORE
    await assign()
    expect(container.textContent).not.toContain("Needs restore access")
    expect(container.textContent).not.toContain("Add restore access first.")
  } finally {
    vi.unstubAllGlobals()
  }
})

it("reports another deployment target as blocked until it has restore access, so the review keeps its action disabled", async () => {
  const { RestoreTargetAccess } = await import("../../src/renderer/components/RestoreAccess")
  state.appId = OWN
  const target = async () => {
    const onBlockedChange = vi.fn()
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client },
      createElement(RestoreTargetAccess, { credentials: { tenantId: TENANT, appId: OWN }, folders: ["ConfigurationPolicies"], name: "Fabrikam Inc", onBlockedChange })))))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    return onBlockedChange
  }
  state.granted = BACKUP
  const blocked = await target()
  expect(container.textContent).toContain("Needs restore access for Intune.")
  expect(blocked).toHaveBeenLastCalledWith(true)

  act(() => root.unmount())
  root = createRoot(container)
  client.clear()
  state.granted = RESTORE
  const ready = await target()
  expect(container.textContent).not.toContain("Needs restore access")
  expect(ready).toHaveBeenLastCalledWith(false)
})
