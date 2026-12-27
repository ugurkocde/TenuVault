import { APPEARANCE_STORAGE_KEY } from "../../shared/settings-transfer"
import type { WindowChromeTheme } from "../../shared/ipc"

export type Appearance = 'system' | 'light' | 'dark'
export function getAppearance(): Appearance {
  const value = localStorage.getItem(APPEARANCE_STORAGE_KEY)
  return value === 'light' || value === 'dark' ? value : 'system'
}
let overlayTheme: WindowChromeTheme | undefined
export function applyAppearance(value = getAppearance()) {
  const dark = value === 'dark' || (value === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.classList.toggle('dark', dark)
  const chrome = window.tenuvault?.windowChrome
  const theme = dark ? "dark" : "light"
  if (chrome?.kind === "windows" && overlayTheme !== theme) {
    overlayTheme = theme
    void chrome.setTheme(theme).catch((error: unknown) => {
      if (overlayTheme === theme) overlayTheme = undefined
      console.warn("[appearance]", error)
    })
  }
}
export function setAppearance(value: Appearance, save = true) {
  localStorage.setItem(APPEARANCE_STORAGE_KEY, value)
  applyAppearance(value)
  if (save) void window.tenuvault?.storage?.setItem?.(APPEARANCE_STORAGE_KEY, value).catch((error: unknown) => console.warn("[appearance]", error))
}
const storedAppearance = window.tenuvault?.storage?.getItemSync?.(APPEARANCE_STORAGE_KEY)
if (storedAppearance === "system" || storedAppearance === "light" || storedAppearance === "dark") setAppearance(storedAppearance, false)
else setAppearance(getAppearance())
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyAppearance())
