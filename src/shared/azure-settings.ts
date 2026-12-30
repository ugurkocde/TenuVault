import type { BackupScope } from "./intune/scope"
import type { ScheduleInput } from "./ipc"
import type { ServiceSelection } from "./services/modules"

/** The only desktop settings shared through a customer's Azure storage account. */
export interface AzureCoverage {
  scope: BackupScope
  selection: ServiceSelection
}

export interface AzureDesktopPolicy {
  schedule: ScheduleInput | null
  retentionDays: number
  retentionMonths: number
  retentionYears: number
}

export type AzureSettingsAction =
  | { action: "status" | "review" | "refresh" | "disconnect" }
  | { action: "publish" | "accept"; review: string }

export interface AzureSettingsStatus {
  account: string
  enabled: boolean
  owner: boolean
  revision?: number
  updated?: string
  policy?: AzureDesktopPolicy
  problem?: "review" | "access" | "schedule" | "changed" | "invalid" | "busy" | "damaged" | "replaced" | "update" | "missing" | "rollback"
  preview?: {
    acceptOnly?: boolean
    republish?: boolean
    id: string
    local: AzureCoverage
    remote?: AzureCoverage
    policy: AzureDesktopPolicy
  }
}

export type AzureLocalStatus = Pick<AzureSettingsStatus, "account" | "enabled" | "owner" | "problem">
