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
  /** With the configured-in-tenant filter: whether the tenant has a saved scan to filter by. */
  scanned?: boolean
}

export interface ExplorerCatalogCategories {
  available: boolean
  categories: string[]
}

export const SETTING_SCOPES = ["Device", "User", "Apple", "Linux"] as const
export type SettingScope = typeof SETTING_SCOPES[number]

export function settingScope(id: string): SettingScope | null {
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
