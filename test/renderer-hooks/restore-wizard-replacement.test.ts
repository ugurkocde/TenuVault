import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const fixture = vi.hoisted(() => ({ check: vi.fn(), connection: vi.fn(), consent: vi.fn(), plan: vi.fn() }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {
  license: { open: vi.fn(async () => undefined) }, services: { cancelAddition: vi.fn(async () => undefined) }, health: { check: fixture.check },
  auth: { connection: fixture.connection, restorePackConsent: fixture.consent, packConsentPlan: fixture.plan },
} }))
vi.mock("@desktop/lib/plan-dialog", () => ({ showFeaturePlanError: vi.fn() }))

import { RestoreWizard } from "../../src/portal/components/backup/restore-wizard"
import type { ReplacementAccess } from "../../src/shared/replacement"

const SOURCE = "11111111-1111-4111-8111-111111111111"
const TARGET = "22222222-2222-4222-8222-222222222222"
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

async function render(access: ReplacementAccess, claim = vi.fn(async () => undefined), recorded?: { source: string; target: string; at: number }) {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: SOURCE, appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 2, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", plan: "pro", community: false, canCopyToTenants: false,
    copyCandidates: access.state === "allowed" || access.state === "required" ? [{ tenantId: TARGET, appId: "app-b", name: "Fabrikam" }] : [],
    replacement: { access: { [TARGET]: access }, recorded, tenantName: (id: string) => (id === SOURCE ? "Contoso" : id === TARGET ? "Fabrikam" : id), claim },
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  return { container, claim }
}

const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.trim().startsWith(text))
const toOptions = async (container: HTMLElement) => {
  await act(async () => button(container, "Select all")!.click())
  await act(async () => button(container, "Next")!.click())
}

it("asks once before the first copy into the replacement tenant, then copies unassigned", async () => {
  const { container, claim } = await render({ state: "required", canClaim: true })
  await toOptions(container)
  const where = container.querySelector('[data-testid="replacement-target"]')!
  expect(where.textContent).toContain("Copy to your replacement tenant")
  expect(where.textContent).toContain("Fabrikam")
  expect(container.textContent).toContain("TenuVault Pro copies backups into one replacement tenant per license.")
  await act(async () => where.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  await act(async () => button(container, "Review")!.click())
  await act(async () => button(container, "Restore 2 items")!.click())
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.textContent).toContain("Fabrikam becomes the replacement tenant for this Pro license.")
  expect(dialog.textContent).toContain("without contacting support")
  expect(restoreBodies).toHaveLength(0)
  await act(async () => button(dialog, "Set replacement tenant and copy")!.click())
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(claim).toHaveBeenCalledWith(TARGET)
  expect(restoreBodies).toHaveLength(1)
  expect(restoreBodies[0]).toMatchObject({ tenantId: SOURCE, mode: "copy", assignments: false, targetTenants: [{ tenantId: TARGET, appId: "app-b" }] })
})

it("copies straight away once the pair is set", async () => {
  const pair = { source: SOURCE, target: TARGET, at: 1_793_000_000 }
  const { container, claim } = await render({ state: "allowed", replacement: pair }, undefined, pair)
  await toOptions(container)
  expect(container.textContent).toContain("Replacement tenant: Contoso to Fabrikam")
  await act(async () => container.querySelector<HTMLInputElement>('[data-testid="replacement-target"] input[type="checkbox"]')!.click())
  await act(async () => button(container, "Review")!.click())
  await act(async () => button(container, "Restore 2 items")!.click())
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(claim).not.toHaveBeenCalled()
  expect(restoreBodies[0]).toMatchObject({ targetTenants: [{ tenantId: TARGET }] })
})

it("names the recorded pair and offers no other tenant", async () => {
  const pair = { source: SOURCE, target: "33333333-3333-4333-8333-333333333333", at: 1_793_000_000 }
  const { container } = await render({ state: "used", replacement: pair }, undefined, pair)
  await toOptions(container)
  const where = container.querySelector('[data-testid="replacement-target"]')!
  expect(where.querySelector('input[type="checkbox"]')).toBeNull()
  expect(where.textContent).toContain("Email support@tenuvault.com to change it.")
})

it("tells an organization license admin that the key holder sets the pair", async () => {
  const { container, claim } = await render({ state: "required", canClaim: false })
  await toOptions(container)
  await act(async () => container.querySelector<HTMLInputElement>('[data-testid="replacement-target"] input[type="checkbox"]')!.click())
  await act(async () => button(container, "Review")!.click())
  await act(async () => button(container, "Restore 2 items")!.click())
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.textContent).toContain("The license key holder must set the replacement tenant")
  expect(button(dialog, "Set replacement tenant and copy")).toBeUndefined()
  expect(claim).not.toHaveBeenCalled()
})
