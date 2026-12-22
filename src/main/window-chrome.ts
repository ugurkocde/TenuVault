import type { BrowserWindowConstructorOptions, TitleBarOverlayOptions } from "electron"
import type { WindowChromeTheme } from "../shared/ipc"

export function windowsTitleBarOverlay(theme: WindowChromeTheme): TitleBarOverlayOptions {
  // Match the background and foreground variables in desktop.css.
  const dark = theme === "dark"
  return {
    color: dark ? "#121110" : "#f4f3f1",
    symbolColor: dark ? "#f4f3f1" : "#161514",
    height: 32,
  }
}

export function windowChromeOptions(platform: NodeJS.Platform, theme: WindowChromeTheme): BrowserWindowConstructorOptions {
  if (platform === "darwin") {
    return { titleBarStyle: "hidden", trafficLightPosition: { x: 28, y: 26 } }
  }
  if (platform === "win32") {
    return { titleBarStyle: "hidden", titleBarOverlay: windowsTitleBarOverlay(theme) }
  }
  return {}
}
