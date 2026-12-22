import { act, createElement, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Promotion, ReferenceResolution } from "../../src/renderer/features/promotion/api"
import type { Tenant } from "../../src/portal/contexts/TenantContext"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const promotion = (id: string) => ({ id, title: `Promotion ${id}`, createdAt: "2026-10-01T00:00:00Z", items: [], summary: "", status: "in-review" })

vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: unknown[] }) => {
    if (queryKey[1] === "policies") return {}
    const selected = queryKey[2] as string | null | undefined
    if (queryKey.length === 2) return { data: { promotions: [promotion("a"), promotion("b")] }, refetch: vi.fn() }
    // Both details are cached, so switching shows the other one at once.
    return selected
      ? { data: { promotion: promotion(selected), changeSet: { id: `change-${selected}` }, rollbackChangeSet: { id: `rollback-${selected}` } }, refetch: vi.fn() }
      : { data: undefined, refetch: vi.fn() }
  },
}))
vi.mock("~/contexts/TenantContext", () => ({ useTenantById: () => undefined, useTenants: () => [] }))
const plan = vi.hoisted(() => vi.fn())
vi.mock("../../src/renderer/features/promotion/MappingEditor", () => ({ MappingEditor: () => null }))
vi.mock("../../src/renderer/lib/toast", () => ({ toast: () => undefined }))
vi.mock("../../src/renderer/features/promotion/api", async (original) => ({
  ...await original<typeof import("../../src/renderer/features/promotion/api")>(),
  getPromotion: vi.fn(), listPromotions: vi.fn(), planPromotion: plan,
}))
// Shows the change set it was first mounted with, so kept state is visible.
vi.mock("../../src/renderer/features/shared/ChangeSetFlow", () => ({
  ChangeSetFlow: ({ changeSet, actions }: { changeSet: { id: string }; actions: Record<string, unknown> | null }) => {
    const [mounted] = useState(changeSet.id)
    return createElement("p", { "data-flow": "", "data-actions": Object.keys(actions ?? {}).sort().join(" ") }, mounted)
  },
}))

import { PromotionPlanner } from "../../src/renderer/features/promotion/PromotionPlanner"
import PromotionTab from "../../src/renderer/features/promotion/PromotionTab"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
})

describe("Promotion change set review", () => {
  it("starts a fresh review when another promotion is selected", () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    const tenant = { id: 1, name: "Prod", credentials: { tenantId: "tenant" } } as unknown as Tenant
    act(() => root.render(createElement(PromotionTab, { tenant, plan: "msp", allowed: true })))
    const rows = () => [...container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")]
    const flows = () => [...container.querySelectorAll("[data-flow]")].map((node) => node.textContent)
    act(() => rows()[0]!.click())
    expect(flows()).toEqual(["change-a", "rollback-a"])
    act(() => rows()[1]!.click())
    expect(flows()).toEqual(["change-b", "rollback-b"])
  })
})

it("restores confirmed mappings when replanning a blocked promotion", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  roots.push(root)
  const tenant = { credentials: { tenantId: "destination" } } as Tenant
  const mapped = { kind: "group", sourceId: "group", targetId: "mapped", state: "mapped" } as ReferenceResolution
  const references = [mapped, mapped, { ...mapped, sourceId: "unverified", state: "mapped-unverified" }]
  const blocked = { ...promotion("blocked"), status: "blocked", sourceTenantId: "source", includeAssignments: false, items: [{ sourceId: "policy", destinationId: null, references }] } as Promotion
  plan.mockResolvedValue({ promotion: blocked })
  await act(async () => root.render(createElement(PromotionPlanner, { tenant, sources: [{ credentials: { tenantId: "source" } } as Tenant], blocked, onPlanned: vi.fn() })))
  await act(async () => [...document.querySelectorAll("button")].find(node => node.textContent === "Plan again")!.click())
  expect(plan.mock.lastCall?.[1].mappings).toEqual([
    { kind: "group", sourceId: "group", targetId: "mapped", confirmed: true },
    { kind: "group", sourceId: "unverified", targetId: "mapped", confirmed: true },
  ])
})

it("offers only rollback actions for stored promotions after a downgrade", () => {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  const tenant = { credentials: { tenantId: "destination" } } as Tenant
  act(() => root.render(createElement(PromotionTab, { tenant, plan: "community", allowed: false })))
  act(() => container.querySelector<HTMLButtonElement>("button[aria-pressed]")!.click())
  const [change, rollback] = [...container.querySelectorAll("[data-flow]")]
  expect(change?.getAttribute("data-actions")).toBe("rollbackCreate rollbackPreview")
  expect(rollback?.getAttribute("data-actions")).toContain("approve")
})
