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
  categories: string[]
  total: number
  page: number
}

export interface ExplorerUsage {
  name: string
  assignment: "assigned" | "unassigned" | "unknown"
  values: string[]
}

export interface ExplorerTenantSettings {
  scannedAt: string | null
  partial: boolean
  policies: ExplorerUsage[]
}

export const EXPLORER_PAGE_SIZE = 40
