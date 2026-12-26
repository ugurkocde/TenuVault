import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const fixture = vi.hoisted(() => ({ check: vi.fn(), connection: vi.fn(), consent: vi.fn(), plan: vi.fn() }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {
  license: { open: vi.fn(async () => undefined) }, services: { cancelAddition: vi.fn(async () => undefined) }, health: { check: fixture.check },
  auth: { refreshRestoreAccess: vi.fn(async () => {}), connection: fixture.connection, restorePackConsent: fixture.consent, packConsentPlan: fixture.plan },
} }))
vi.mock("@desktop/lib/plan-dialog", () => ({ showFeaturePlanError: vi.fn() }))

import { RestoreWizard } from "../../src/portal/components/backup/restore-wizard"

const SOURCE = "11111111-1111-4111-8111-111111111111"
const DEV = { tenantId: "22222222-2222-4222-8222-222222222222", appId: "app-b", name: "Contoso Dev", domain: "contosodev.onmicrosoft.com" }
const OTHER = { tenantId: "33333333-3333-4333-8333-333333333333", appId: "app-c", name: "Fabrikam", domain: "fabrikam.onmicrosoft.com" }
const contents = { content: { groups: [{ folder: "DeviceConfigurations", label: "configuration profile", area: "Devices", policies: [{ path: "DeviceConfigurations/a.json", displayName: "Profile A" }, { path: "DeviceConfigurations/b.json", displayName: "Profile B" }] }] } }
const preview = { items: [{ path: "DeviceConfigurations/a.json", name: "Profile A" }, { path: "DeviceConfigurations/b.json", name: "Profile B" }] }

const roots: Root[] = []
let restoreBodies: Array<Record<string, unknown>>
beforeEach(() => {
  restoreBodies = []
  fixture.check.mockReset().mockResolvedValue({ tenantId: "tenant", clientId: "app", granted: null, services: [] })
  fixture.plan.mockReset().mockResolvedValue({ packs: [] })
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    if (url.endsWith("/api/list-backup-contents")) return Response.json(contents)
    if (url.endsWith("/api/restore-preview")) return Response.json(preview)
    if (body.approvalAction === "detect") return Response.json({ enabled: false })
    if (body.approvalAction) return Response.json({ records: [] })
    if (url.endsWith("/api/restore-backup")) {
      restoreBodies.push(body)
      return Response.json({ success: true, message: "Copied", details: { restoredCount: 2, results: [] } })
    }
    return Response.json({})
  }))
})
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function render(props: { plan: "pro" | "msp"; otherTenant?: typeof DEV | null }) {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso Ltd", credentials: { tenantId: SOURCE, appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 2, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", plan: props.plan, community: false, canCopyToTenants: props.plan === "msp",
    copyCandidates: [DEV, OTHER], otherTenant: props.otherTenant,
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  return container
}

const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.trim().startsWith(text))
const toOptions = async (container: HTMLElement) => {
  await act(async () => button(container, "Select all")!.click())
  await act(async () => button(container, "Next")!.click())
}

it("offers Pro a copy into the other tenant of its license and restores unassigned copies there only", async () => {
  const container = await render({ plan: "pro", otherTenant: DEV })
  await toOptions(container)
  const where = container.querySelector<HTMLElement>('[data-testid="restore-destinations"]')!
  expect(where.textContent).toContain("Copy to Contoso Dev")
  expect(where.textContent).toContain("The copies are created unassigned")
  // Every other tenant is shown with the MSP badge and cannot be chosen.
  const msp = where.querySelector<HTMLElement>('[data-testid="msp-destinations"]')!
  expect(msp.textContent).toContain("Fabrikam")
  expect(msp.textContent).toContain("Enterprise")
  expect(msp.textContent).toContain("Restoring into any number of tenants is included in Enterprise.")
  expect(where.querySelectorAll('input[type="checkbox"]')).toHaveLength(1)
  expect(container.textContent).toContain("TenuVault Pro restores a backup into the other tenant of your Pro license")
  await act(async () => where.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  await act(async () => button(container, "Review")!.click())
  await act(async () => button(container, "Restore 2 items")!.click())
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  // No one-time confirmation: the copy runs straight away.
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(restoreBodies).toHaveLength(1)
  expect(restoreBodies[0]).toMatchObject({ tenantId: SOURCE, mode: "copy", assignments: false, targetTenants: [{ tenantId: DEV.tenantId, appId: DEV.appId }] })
})

it("asks Pro to connect the other tenant when it is not connected", async () => {
  const container = await render({ plan: "pro", otherTenant: null })
  await toOptions(container)
  const where = container.querySelector<HTMLElement>('[data-testid="restore-destinations"]')!
  expect(where.textContent).toContain("Connect the other tenant of your Pro license")
  expect(where.querySelector('input[type="checkbox"]')).toBeNull()
})

it("keeps MSP choosing any number of connected tenants", async () => {
  const container = await render({ plan: "msp" })
  await toOptions(container)
  expect(container.querySelector('[data-testid="restore-destinations"]')).toBeNull()
  const boxes = container.querySelectorAll<HTMLInputElement>('[aria-label="Tenants to copy to"] input[type="checkbox"]')
  expect(boxes).toHaveLength(2)
  await act(async () => boxes[0]!.click())
  await act(async () => boxes[1]!.click())
  await act(async () => button(container, "Review")!.click())
  await act(async () => button(container, "Restore 2 items")!.click())
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect((restoreBodies[0]?.targetTenants as unknown[])?.length).toBe(2)
})
