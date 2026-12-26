import { afterEach, describe, expect, it, vi } from "vitest"
import type { WindowChromeKind } from "../../src/shared/ipc"

function mockAppearance(kind: WindowChromeKind, saved: string | null = "system") {
  const setItem = vi.fn(async () => undefined)
  const scheme = Object.assign(new EventTarget(), { matches: false })
  const setTheme = vi.fn(async () => undefined)
  vi.stubGlobal("matchMedia", () => scheme)
  vi.stubGlobal("tenuvault", { windowChrome: { kind, setTheme }, storage: { setItem, getItemSync: () => saved } })
  return {
    setItem, setTheme,
    changeSystemTheme(dark: boolean) {
      scheme.matches = dark
      scheme.dispatchEvent(new Event("change"))
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  localStorage.clear()
  document.documentElement.classList.remove("dark")
})

describe("caption button appearance", () => {
  it("seeds window chrome from the existing renderer preference on first launch", async () => {
    localStorage.setItem("tenuvault-appearance", "dark")
    const { setItem, setTheme } = mockAppearance("windows", null)
    await import("../../src/renderer/lib/appearance")
    expect(setItem).toHaveBeenCalledExactlyOnceWith("tenuvault-appearance", "dark")
    expect(setTheme).toHaveBeenCalledWith("dark")
  })

  it("applies the saved Windows appearance and sends only effective theme changes", async () => {
    const { setTheme, changeSystemTheme } = mockAppearance("windows", "dark")
    const { setAppearance } = await import("../../src/renderer/lib/appearance")
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(setTheme.mock.calls).toEqual([["dark"]])

    changeSystemTheme(true)
    setAppearance("system", false)
    expect(setTheme).toHaveBeenCalledTimes(1)

    changeSystemTheme(false)
    expect(document.documentElement.classList.contains("dark")).toBe(false)
    expect(setTheme.mock.calls).toEqual([["dark"], ["light"]])
  })

  it.each(["mac", "native"] as const)("keeps %s theme changes in the renderer", async kind => {
    const { setTheme, changeSystemTheme } = mockAppearance(kind)
    await import("../../src/renderer/lib/appearance")
    changeSystemTheme(true)
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(setTheme).not.toHaveBeenCalled()
  })
})
