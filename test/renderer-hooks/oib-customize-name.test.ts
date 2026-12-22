import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const state = vi.hoisted(() => ({
  tenant: { id: 1, name: "Contoso", credentials: { tenantId: "tenant-a" } },
  customizeOib: vi.fn(async () => ({ baseline: { id: "baseline-1" } })),
}))

vi.mock("~/contexts/TenantContext", () => ({ useSelectedTenant: () => ({ selectedTenant: state.tenant }) }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {} }))
vi.mock("../../src/renderer/components/oib/common", async (original) => ({
  ...(await original<typeof import("../../src/renderer/components/oib/common")>()),
  useOibTenant: () => ({ tenant: null, plan: "pro", can: () => true }),
}))
vi.mock("../../src/renderer/components/PlanGate", () => ({
  GatedButton: ({ children, onClick, disabled }: { children: string; onClick: () => void; disabled?: boolean }) => createElement("button", { type: "button", onClick, disabled }, children),
}))
vi.mock("../../src/renderer/components/NavPlanBadge", () => ({ NavPlanBadge: () => null }))
vi.mock("../../src/renderer/features/custom-baselines/api", () => ({ customizeOib: state.customizeOib }))

import { CustomizeCard } from "../../src/renderer/pages/OibPage"
import type { Selections } from "../../src/renderer/components/oib/common"

const COMMIT = "a".repeat(40)
const roots: Root[] = []

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  vi.clearAllMocks()
})

const button = (label: string) => [...document.body.querySelectorAll("button")].find((entry) => entry.textContent === label)
const nameInput = () => document.body.querySelector<HTMLInputElement>('[role="dialog"] input')

function type(element: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value)
  element.dispatchEvent(new Event("input", { bubbles: true }))
}

describe("Customize on the OpenIntuneBaseline page", () => {
  it("creates nothing until the admin names the baseline and confirms", async () => {
    const container = document.body.appendChild(document.createElement("div"))
    const root = createRoot(container)
    roots.push(root)
    const selections = { windows: { commit: COMMIT, tag: "v3.8" } } as unknown as Selections
    act(() => root.render(createElement(MemoryRouter, { initialEntries: ["/portal/oib"] }, createElement(Routes, null,
      createElement(Route, { path: "/portal/oib", element: createElement(CustomizeCard, { selections, versions: null }) }),
      createElement(Route, { path: "/portal/baselines/:id", element: createElement("p", null, "Baseline opened") }),
    ))))

    await act(async () => { button("Customize")!.click() })
    expect(nameInput()?.value).toBe("My OpenIntuneBaseline Windows v3.8")
    await act(async () => { button("Cancel")!.click() })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(state.customizeOib).not.toHaveBeenCalled()

    await act(async () => { button("Customize")!.click() })
    await act(async () => { type(nameInput()!, "  ") })
    expect(button("Create baseline")!.disabled).toBe(true)
    await act(async () => { type(nameInput()!, " Contoso workstations ") })
    await act(async () => { button("Create baseline")!.click() })
    expect(state.customizeOib).toHaveBeenCalledTimes(1)
    expect(state.customizeOib).toHaveBeenCalledWith(state.tenant, "windows", COMMIT, "Contoso workstations", "v3.8")
    expect(document.body.textContent).toContain("Baseline opened")
  })
})
