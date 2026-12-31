import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const fixture = vi.hoisted(() => ({ check: vi.fn(), save: vi.fn() }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {
  license: { open: vi.fn(async () => undefined) }, health: { check: fixture.check }, reports: { saveFile: fixture.save },
  auth: { refreshRestoreAccess: vi.fn(async () => {}), connection: vi.fn(async () => null) },
} }))
vi.mock("@desktop/lib/plan-dialog", () => ({ showFeaturePlanError: vi.fn(() => false) }))

import { RecoveryDrill } from "../../src/portal/components/backup/recovery-drill"
import type { Plan } from "../../src/shared/plans"

const TENANT = "11111111-1111-1111-1111-111111111111"
const BACKUP = "backup-2026-11-28-080000"
const roots: Root[] = []
const requests: Array<{ path: string; body: Record<string, any> }> = []

const drill = (deleted = false) => ({
  id: "drill-1", status: "completed", error: null, startedAt: "2026-11-29T10:00:00Z", backupId: BACKUP, backupTakenAt: "2026-11-28T08:00:00Z",
  sourceTenantId: TENANT, targetTenantId: TENANT, restoreSeconds: 12.4, verifySeconds: 2.1, totalSeconds: 14.5, restoreReportedSeconds: 12, prefix: "[Drill]",
  items: [{ path: `${BACKUP}/DeviceConfigurations/Wifi.json`, folder: "DeviceConfigurations", typeLabel: "device configuration profiles", name: "Wifi", sourceId: "src", newId: "copy-1", copyName: "[Drill] Wifi",
    restoreOutcome: "created", restoreError: null, restoredAt: null, verifyOutcome: "match", verifyError: null, differences: [], moreDifferences: 0,
    deleteOutcome: deleted ? "deleted" : null, deleteMessage: null, deletedAt: null }],
  summary: { items: 1, created: 1, failed: 0, matched: 1, differs: 0, unverified: 0, deleted: deleted ? 1 : 0, pendingCopies: deleted ? 0 : 1, itemsPerMinute: 4.8, backupAgeHours: 26 },
})

beforeEach(() => {
  requests.length = 0
  fixture.check.mockReset().mockResolvedValue({ tenantId: TENANT, clientId: "app", granted: null, services: [] })
  vi.stubGlobal("crypto", { randomUUID: () => "progress-0001" })
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    const body = JSON.parse(String(init?.body ?? "{}"))
    requests.push({ path, body })
    if (path === "/api/recovery-drill") {
      if (body.action === "get-status") return Response.json({ drills: [] })
      if (body.action === "run") return Response.json({ drill: drill() })
      if (body.action === "get-drill") return Response.json({ drill: drill() })
      if (body.action === "delete-copies") return Response.json({ drill: drill(true) })
    }
    if (path === "/api/list-backup-contents") return Response.json({ content: { groups: [
      { folder: "DeviceConfigurations", label: "device configuration profiles", policies: [{ path: `${BACKUP}/DeviceConfigurations/Wifi.json`, displayName: "Wifi" }] },
      { folder: "ConditionalAccessPolicies", label: "Conditional Access policies", policies: [{ path: `${BACKUP}/ConditionalAccessPolicies/Block.json`, displayName: "Block" }] },
    ] } })
    if (path === "/api/restore-preview") return Response.json({ items: [{ path: `${BACKUP}/DeviceConfigurations/Wifi.json`, name: "Wifi" }] })
    return Response.json({ error: "not found" }, { status: 404 })
  }))
})
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

async function render(plan: Plan, statuses: string[] = ["Completed"]) {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RecoveryDrill, {
    tenant: { name: "Contoso", credentials: { tenantId: TENANT, appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: statuses.map((status, position) => ({ id: position === 0 ? BACKUP : `${BACKUP}-${position}`, timestamp: `2026-11-28T0${8 - position}:00:00Z`, type: "manual" as const, status, totalPolicies: 2, scope: null, size: 1, duration: 4, changes: null, comparedWith: null })),
    plan, active: true, copyTargets: [{ tenantId: "22222222-2222-2222-2222-222222222222", appId: "app", name: "Fabrikam Lab" }],
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  return container
}

const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.trim().startsWith(text))
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

it("shows the locked preview on Community", async () => {
  const container = await render("community")
  expect(container.textContent).toContain("Recovery drills with a timed restore")
  expect(button("Start timed drill")).toBeUndefined()
})

it("walks through the steps, keeps other tenants for MSP and deletes copies only after confirmation", async () => {
  const container = await render("pro")
  // Pro drills run in the same tenant; the lab tenant is offered as an MSP upgrade.
  expect([...container.querySelectorAll("option")].map((option) => option.textContent)).not.toContain("Fabrikam Lab")
  expect(container.textContent).toContain("included in TenuVault Enterprise")
  await act(async () => button("Choose items")!.click())
  await settle()
  expect(container.textContent).toContain("Recovery drills cover Intune configuration only.")
  const start = button("Start timed drill")!
  expect(start.disabled).toBe(true)
  const boxes = [...container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
  expect(boxes).toHaveLength(2)
  expect(boxes[1]!.disabled).toBe(true)
  await act(async () => boxes[0]!.click())
  expect(button("Start timed drill")!.disabled).toBe(false)
  await act(async () => button("Start timed drill")!.click())
  await settle()
  const run = requests.find((entry) => entry.body.action === "run")!
  expect(run.body).toMatchObject({ tenantId: TENANT, backupId: BACKUP, paths: [`${BACKUP}/DeviceConfigurations/Wifi.json`], progressId: "progress-0001" })
  expect(run.body.targetTenants).toBeUndefined()
  expect(container.textContent).toContain("1 of 1 match the backup")
  expect(container.textContent).toContain("What this drill does not prove")
  expect(container.textContent).toContain("1 Intune item from the backup of")
  expect(container.textContent).toContain("restored into Contoso (same tenant)")

  await act(async () => button("Delete drill copies")!.click())
  expect(requests.some((entry) => entry.body.action === "delete-copies")).toBe(false)
  expect(document.body.textContent).toContain("Delete drill copies?")
  expect(document.body.textContent).toContain("copy-1")
  await act(async () => button("Cancel")!.click())
  expect(requests.some((entry) => entry.body.action === "delete-copies")).toBe(false)

  await act(async () => button("Delete drill copies")!.click())
  await act(async () => button("Delete 1 copy")!.click())
  await settle()
  const removal = requests.find((entry) => entry.body.action === "delete-copies")!
  expect(removal.body).toMatchObject({ drillId: "drill-1", confirm: "drill-1" })
  expect(container.textContent).toContain("No drill copies left")
})

it("offers other connected tenants on MSP and checks restore access in the tenant the copies go to", async () => {
  const container = await render("msp")
  expect([...container.querySelectorAll("option")].map((option) => option.textContent)).toContain("Fabrikam Lab")
  const select = [...container.querySelectorAll("select")].find((entry) => [...entry.options].some((option) => option.textContent === "Fabrikam Lab"))!
  await act(async () => {
    select.value = "22222222-2222-2222-2222-222222222222"
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await act(async () => button("Choose items")!.click())
  await settle()
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')][0]!.click())
  await settle()
  const checked = fixture.check.mock.calls.map((call) => call[0])
  expect(checked).toContain("22222222-2222-2222-2222-222222222222")
  expect(checked).not.toContain(TENANT)
  expect(container.textContent).toContain("Creates 1 unassigned copy in Fabrikam Lab.")
})

it("offers a backup that completed with warnings, with the neutral note, and leaves out cancelled, failed and running ones", async () => {
  const container = await render("pro", ["CompletedWithWarnings", "Cancelled", "Failed", "Running", "Completed"])
  const options = [...container.querySelectorAll("option")].map((option) => option.textContent ?? "").filter((text) => text.includes("items"))
  expect(options).toHaveLength(2)
  expect(options.filter((text) => text.includes("(warnings, "))).toHaveLength(1)
  expect(container.textContent).toContain("This backup completed with warnings. Some items may be missing.")
  const select = container.querySelector("select")!
  await act(async () => {
    select.value = `${BACKUP}-4`
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(container.textContent).not.toContain("This backup completed with warnings. Some items may be missing.")
})

it("says there is no usable backup when only unfinished ones exist", async () => {
  const container = await render("pro", ["Cancelled", "Failed"])
  expect(container.textContent).toContain("No usable backup yet")
  expect(button("Choose items")!.disabled).toBe(true)
})

it("allows an Intune-only operator to drill locally and blocks a target without Intune restore", async () => {
  Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true })
  Object.defineProperty(window, "tenuvault", { configurable: true, value: { backups: {
    effectiveAccess: async (id: string) => ({ governed: true, available: true, mode: "roles",
      rights: { restore: [id === TENANT ? "intune" : "entra"] } }), onAccessChanged: () => () => {},
  } } })
  try {
    for (const local of [true, false]) {
      const container = await render("msp")
      const select = [...container.querySelectorAll("select")].find(entry => entry.value === TENANT)!
      if (!local) await act(async () => {
        select.selectedIndex = 1
        select.dispatchEvent(new Event("change", { bubbles: true }))
      })
      await act(async () => button("Choose items")!.click())
      await settle()
      await act(async () => container.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click())
      expect(button("Start timed drill")!.disabled).toBe(!local)
      act(() => roots.pop()!.unmount())
    }
  } finally {
    Reflect.deleteProperty(window, "tenuvault")
    Reflect.deleteProperty(navigator, "platform")
  }
})
