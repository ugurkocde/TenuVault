import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { graphPermissions } from "../../src/shared/services/manifest"
import { resourcePackScopes, tenantPermissionPacks } from "../../src/shared/services/permission-packs"
import { TENUVAULT_CLIENT_ID } from "../../src/shared/tenant-connection"
import { GROUP_CHECK_REQUIRED } from "../../src/shared/group-access"
import { OPTIONAL_PERMISSIONS } from "../../src/shared/services/optional-permissions"
import { servicesStatusKey } from "../../src/renderer/features/notifications/optional-permissions"
import { clearJob, onJobFinished } from "../../src/renderer/components/oib/jobs"
import type { DeployBatch } from "../../src/renderer/components/oib/deploy-sequence"

const TENANT = "8c6f2b1e-4d3a-4f7b-9e21-6a5d0c3b7f14"
const OWN = "5c3b8e21-7a4f-4d19-9c6e-2f81d0a4b7e3"
const EXTRA = "dfe0b8c5-1111-4444-8888-4d7e72e46f21"
const state = vi.hoisted(() => ({
  appId: "",
  extra: false,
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
    auth: { refreshRestoreAccess: vi.fn(async () => {}), connection: vi.fn(async () => ({ clientId: state.appId, graphScopes: state.graphScopes })) },
    services: { status: vi.fn(async () => ({})), previewAddition: state.preview, cancelAddition: vi.fn(async () => {}) },
  },
}))
vi.mock("~/contexts/TenantContext", () => ({ useTenants: () => state.extra ? [{ id: EXTRA, name: "Secondary test tenant", credentials: { tenantId: EXTRA, appId: state.appId } }] : [], useSelectedTenant: () => ({ selectedTenant: null }) }))
vi.mock("../../src/renderer/components/oib/common", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/renderer/components/oib/common")>(),
  useOibTenant: () => ({ tenant: { tenantId: TENANT, appId: state.appId, name: "Primary test tenant" }, plan: "pro", can: () => true }),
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
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { action?: string }
    if (body.action !== "oib-review-update") throw new Error("Unexpected request")
    return Response.json({ reviews: [{
      source: batches[0]!.items[0]!.source, name: "Device Security", fingerprint: "a".repeat(64), baseKnown: true,
      conflicts: [], kept: 1, updated: 1, removed: [], warnings: [], blockers: [],
    }] })
  }))
})
afterEach(() => {
  act(() => root.unmount())
  client.clear()
  container.remove()
  vi.unstubAllGlobals()
})

async function review(selection: DeployBatch[] = batches) {
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client },
    createElement(ReviewDeploy, { batches: selection, flow: "existing", next: () => [] })))))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return [...container.querySelectorAll("button")].find(button => button.textContent === "Continue")!
}

it.each([
  { scenario: "keeps primary selections after a successful lookup and negative permission status", readable: true },
  { scenario: "keeps primary selections after a refused lookup and negative permission status", readable: false },
  { scenario: "keeps secondary tenant selections when permission status turns negative without a successful lookup", readable: false, extra: true },
  { scenario: "allows unassigned deployment after removing selections that became inaccessible", readable: true, remove: true },
])("$scenario", async ({ readable, extra, remove }) => {
  state.appId = OWN
  state.granted = RESTORE
  state.extra = !!extra
  const target = extra ? EXTRA : TENANT
  const group = { id: "33333333-3333-3333-3333-333333333333", displayName: "Pilot devices", kind: "security", dynamic: false }
  const excluded = { ...group, id: "44444444-4444-4444-4444-444444444444", displayName: "Excluded devices" }
  const filter = { id: "55555555-5555-5555-5555-555555555555", displayName: "Pilot filter", platform: "windows10AndLater", managementType: "devices" }
  let searchDenied = false
  const calls: Array<{ action: string; assignments?: unknown; query?: string; ids?: string[]; tenantId?: string; bulk?: boolean }> = []
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as (typeof calls)[number]
    calls.push(body)
    if (body.action === "oib-groups") return Response.json({ readable: !searchDenied, groups: [body.query === "Excluded" ? excluded : group] })
    if (body.action === "oib-filters") return Response.json({ filters: [filter] })
    if (body.action === "oib-group-lookup" && extra) return Response.json({ error: "Lookup unavailable" }, { status: 503 })
    if (body.action === "oib-group-lookup") return Response.json({
      readable,
      groups: readable ? [group, excluded].filter(entry => body.ids?.includes(entry.id) && (!remove || entry.id !== group.id)) : [],
      missing: remove && body.ids?.includes(group.id) ? [group.id] : [],
    })
    if (body.action === "oib-deploy") {
      if (body.assignments && !readable) return Response.json({ error: GROUP_CHECK_REQUIRED }, { status: 403 })
      return Response.json({ reference: "OpenIntuneBaseline", created: [], updated: [], failed: [], backupMode: "none" })
    }
    return Response.json({ filters: [], counts: {} })
  }))
  const button = (label: string) => [...container.querySelectorAll("button")].find(element => element.textContent?.trim() === label)!
  let jobId: string | undefined
  const unsubscribe = onJobFinished(job => { jobId = job.id })
  const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView")
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => {} })
  try {
    const selection = batches.map(batch => ({ ...batch, items: batch.items.map(item => ({ ...item, mode: "create" as const, scope: "device" as const })) }))
    await review(selection)
    if (extra) await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Also deploy to"] input')!.click())
    const editor = extra ? container.querySelector("details:has(input[aria-label='Device groups'])")! : container
    if (editor instanceof HTMLDetailsElement) editor.open = true
    const search = async (label: string, value: string) => {
      const input = editor.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
        input.dispatchEvent(new Event("input", { bubbles: true }))
      })
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 320)) })
    }
    await search("Device groups", "Pilot")
    await act(async () => button("Pilot devicesSecurity").click())
    if (remove) {
      expect(button("Continue").disabled).toBe(true)
      await search("Excluded device groups", "Excluded")
      await act(async () => button("Excluded devicesSecurity").click())
      const select = editor.querySelector<HTMLSelectElement>('select[aria-label="Windows filter"]')!
      await act(async () => {
        select.value = filter.id
        select.dispatchEvent(new Event("change", { bubbles: true }))
      })
      searchDenied = true
      await search("Device groups", "Another group")
      expect(editor.querySelector('input[aria-label="Device groups"]')).toBeNull()
      expect(editor.querySelector('[role="alert"] h4')?.textContent).toContain("verify the chosen groups")
      const included = editor.querySelector('[aria-label="Device groups"]')!
      expect(included.textContent).toContain("Pilot devices")
      expect(included.closest("[hidden]")).toBeNull()
      expect(editor.querySelector('[aria-label="Excluded device groups"]')?.textContent).toContain("Excluded devices")
      expect(editor.querySelector('[aria-label="Assignment filters"]')?.textContent).toContain("Pilot filter")
      const warning = [...editor.querySelectorAll('[role="alert"]')].find(element => element.textContent?.includes("Remove it to continue."))!
      expect(warning.closest("[hidden]")).toBeNull()
      expect(button("Continue").disabled).toBe(true)
      await act(async () => editor.querySelector<HTMLButtonElement>('[aria-label="Remove Excluded devices"]')!.click())
      expect(editor.querySelector('[aria-label="Excluded device groups"]')).toBeNull()
      await act(async () => button("Remove all").click())
      expect(editor.textContent).toContain("You can still deploy. The new policies will be unassigned.")
      expect(button("Continue").disabled).toBe(false)
    }
    const permission = OPTIONAL_PERMISSIONS.find(entry => entry.id === "groupRead")!
    const denyGroupRead = () => act(async () => {
      client.setQueryData(servicesStatusKey(target, OWN), { optional: [{ ...permission, granted: false }] })
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    if (extra) {
      await denyGroupRead()
      expect(editor.querySelector('[role="alert"] h4')?.textContent).toContain("verify the chosen groups")
    }
    await act(async () => button("Continue").click())
    if (remove) expect(container.textContent).toContain("In Primary test tenant they stay unassigned.")
    if (!extra) await denyGroupRead()
    await act(async () => button(extra ? "Deploy to 2 tenants" : "Deploy").click())
    const deployed = calls.filter(call => call.action === "oib-deploy")
    if (remove) {
      expect(deployed).toHaveLength(1)
      expect(deployed[0]).not.toHaveProperty("assignments")
    } else {
      expect(deployed.find(call => call.tenantId === target)?.assignments).toMatchObject({ deviceGroups: [{ id: group.id }] })
    }
    if (extra) {
      expect(deployed.map(call => call.tenantId)).toEqual([TENANT, EXTRA])
      expect(deployed[0]).not.toHaveProperty("assignments")
      expect(deployed[1]).toHaveProperty("bulk", true)
    }
    if (!readable) expect(container.textContent).toContain(GROUP_CHECK_REQUIRED)
  } finally {
    state.extra = false
    unsubscribe()
    if (jobId) await act(async () => clearJob(jobId!))
    if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoView)
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView")
    vi.unstubAllGlobals()
  }
})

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
      createElement(RestoreTargetAccess, { credentials: { tenantId: TENANT, appId: OWN }, folders: ["ConfigurationPolicies"], name: "Secondary test tenant", onBlockedChange })))))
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
