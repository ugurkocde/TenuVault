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
  it("keeps off services and directory groups visible under Everything", () => {
    const host = mount(POLICIES_ONLY)
    click(host.querySelectorAll<HTMLInputElement>('input[name="backup-scope"]')[1]!)
    expect(host.textContent).toContain("Entra Conditional Access")
    expect(host.textContent).toContain("Groups")
    expect(host.textContent).toContain("macOS PKG")
    expect(host.querySelector('a[href="/portal/settings?section=services"]')).toBeTruthy()
    expect(host.querySelector('a[href="/portal/app-backup"]')).toBeTruthy()
  })

  it("distinguishes manual coverage from the reader and lists only selected unread types", () => {
    const host = document.body.appendChild(document.createElement("div"))
    const root = createRoot(host)
    roots.push(root)
    const render = (manual: boolean, excluded: string[]) => act(() => root.render(createElement(MemoryRouter, null,
      createElement(BackupScopePicker, {
        value: { excluded }, tenantId: "tenant-a", onChange: () => {},
        selection: { services: ["intune", "conditionalAccess"] },
        readerCoverage: { excludedTypes: ["Apps", "ConditionalAccessPolicies", "Groups"], manual },
      }))))
    render(false, ["Apps"])
    expect(host.querySelector("summary")?.textContent).toContain("Backup Reader schedule · 1")
    expect(host.querySelector("details li")?.textContent).toMatch(/conditional access policies/i)
    expect(host.querySelector('a[href*="tenant=tenant-a"]')).toBeTruthy()
    render(true, [])
    expect(host.querySelector("summary")?.textContent).toContain("Backup Reader on this computer · 2")
    render(true, ["Apps", "ConditionalAccessPolicies"])
    expect(host.querySelector("summary")).toBeNull()
  })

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
