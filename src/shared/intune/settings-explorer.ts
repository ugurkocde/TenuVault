export interface ExplorerSetting {
  id: string
  name: string
  category: string
  description: string
  options: string[]
}

export interface ExplorerCatalogPage {
  available: boolean
  entries: ExplorerSetting[]
  total: number
  page: number
}

export interface ExplorerCatalogCategories {
  available: boolean
  categories: string[]
}

export function settingScope(id: string): "Device" | "User" | "Apple" | "Linux" | null {
  if (id.startsWith("device_")) return "Device"
  if (id.startsWith("user_")) return "User"
  if (id.startsWith("com.apple.")) return "Apple"
  if (id.startsWith("linux_")) return "Linux"
  return null
}

export interface ExplorerUsage {
  name: string
  assignment: "assigned" | "unassigned" | "unknown"
  values: string[]
  /** Intune policy ID and registry folder, for the admin center link. */
  id: string
  folder: string
  /** Deployed from OpenIntuneBaseline. */
  oib: boolean
}

export interface ExplorerTenantSettings {
  scannedAt: string | null
  partial: boolean
  policies: ExplorerUsage[]
}

export const EXPLORER_PAGE_SIZE = 40
