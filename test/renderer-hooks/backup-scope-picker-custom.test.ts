import { act, createElement, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import { MemoryRouter } from "react-router-dom"
import { BackupScopePicker } from "../../src/renderer/components/BackupScopePicker"
import { POLICIES_ONLY, type BackupScope } from "../../src/shared/intune/scope"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
})

function Harness({ initial }: { initial: BackupScope }) {
  const [scope, setScope] = useState(initial)
  return createElement(BackupScopePicker, { selection: { services: ["intune"] }, value: scope, onChange: setScope })
}

function mount(initial: BackupScope) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(createElement(MemoryRouter, null, createElement(Harness, { initial }))))
  return container
}

const footer = (container: HTMLElement) => [...container.querySelectorAll("p")].find((p) => / of \d+ types/.test(p.textContent ?? ""))?.textContent ?? ""
const areaBoxes = (container: HTMLElement) => [...container.querySelectorAll<HTMLButtonElement>('button[role="checkbox"][aria-label^="Back up "]')]
const button = (container: HTMLElement, text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!
const click = (element: HTMLElement) => act(() => element.click())
const chooseCustom = (container: HTMLElement) => click(container.querySelectorAll<HTMLInputElement>('input[name="backup-scope"]')[2]!)

describe("Custom backup scope", () => {
  it("starts with nothing selected when Custom is chosen", () => {
    const container = mount(POLICIES_ONLY)
    chooseCustom(container)
    expect(footer(container)).toMatch(/^0 of \d+ types/)
    expect(areaBoxes(container).length).toBeGreaterThan(0)
    expect(areaBoxes(container).every((box) => box.getAttribute("data-state") === "unchecked")).toBe(true)
    expect(button(container, "Unselect all").disabled).toBe(true)
  })

  it("selects and unselects every type", () => {
    const container = mount(POLICIES_ONLY)
    chooseCustom(container)
    click(button(container, "Select all"))
    expect(footer(container)).toMatch(/^All of \d+ types/)
    expect(areaBoxes(container).every((box) => box.getAttribute("data-state") === "checked")).toBe(true)
    expect(button(container, "Select all").disabled).toBe(true)
    expect(container.querySelector<HTMLInputElement>('input[name="backup-scope"]:checked')?.parentElement?.textContent).toContain("Custom")
    click(button(container, "Unselect all"))
    expect(footer(container)).toMatch(/^0 of \d+ types/)
  })

  it("keeps a saved custom selection", () => {
    const container = mount({ excluded: ["DeviceConfigurations"] })
    const text = footer(container)
    expect(text).toMatch(/^\d+ of \d+ types/)
    const [, chosen, total] = text.match(/^(\d+) of (\d+) types/) ?? []
    expect(Number(chosen)).toBe(Number(total) - 1)
    expect(button(container, "Select all").disabled).toBe(false)
  })
})
