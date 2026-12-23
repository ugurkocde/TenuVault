export const WIN32 = "#microsoft.graph.win32LobApp"
export const PKG = "#microsoft.graph.macOSPkgApp"
export const DMG = "#microsoft.graph.macOSDmgApp"

export const installers = {
  [WIN32]: { label: "Win32", format: "win32-source-zip", extension: "zip" },
  [PKG]: { label: "macOS PKG", format: "macos-pkg", extension: "pkg" },
  [DMG]: { label: "macOS DMG", format: "macos-dmg", extension: "dmg" },
} as const

export type InstallerType = keyof typeof installers
export function isInstallerType(value: unknown): value is InstallerType {
  return typeof value === "string" && Object.hasOwn(installers, value)
}
export function isMacInstaller(value: unknown): value is typeof PKG | typeof DMG {
  return value === PKG || value === DMG
}
