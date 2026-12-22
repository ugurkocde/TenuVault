import { describe, expect, it } from "vitest"
import { windowChromeOptions, windowsTitleBarOverlay } from "../src/main/window-chrome"

describe("window chrome", () => {
  it("places the macOS traffic lights inside the sidebar", () => {
    expect(windowChromeOptions("darwin", "light")).toEqual({
      titleBarStyle: "hidden",
      trafficLightPosition: { x: 28, y: 26 },
    })
  })

  it.each([
    { theme: "light", color: "#f4f3f1", symbolColor: "#161514" },
    { theme: "dark", color: "#121110", symbolColor: "#f4f3f1" },
  ] as const)("uses the $theme canvas and foreground for Windows caption buttons", ({ theme, color, symbolColor }) => {
    const overlay = { color, symbolColor, height: 32 }
    expect(windowsTitleBarOverlay(theme)).toEqual(overlay)
    expect(windowChromeOptions("win32", theme)).toEqual({ titleBarStyle: "hidden", titleBarOverlay: overlay })
  })

  it("leaves the Linux frame to Electron", () => {
    expect(windowChromeOptions("linux", "dark")).toEqual({})
  })
})
