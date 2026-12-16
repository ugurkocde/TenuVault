import type { AppearanceSetting, TransferApplyResult } from "./settings-transfer"

export const APPEARANCE_STORAGE_KEY = "tenuvault-appearance"

export interface HostedSettingsDocument {
  app: Record<string, unknown>
  tenant: Record<string, unknown>
}

export type HostedSettingsErrorKind = "sign-in" | "offline" | "unavailable" | "too-large" | "invalid" | "local" | "not-licensed"

export interface ScheduleOwner { installId: string; since: string }

export interface HostedSettingsState {
  tenantId: string
  enabled: boolean
  sharing: boolean
  phase: "idle" | "syncing" | "synced" | "error" | "not-available"
  updatedAt?: string
  notice?: string
  otherScheduleOwnerSince?: string
  needsAccess?: { storage?: string; runbook?: string }
  error?: { kind: HostedSettingsErrorKind; message: string }
}

export interface HostedSettingsApplied {
  tenantId: string
  reason: "sign-in" | "manual" | "conflict"
  result: TransferApplyResult
}

export interface HostedSettingsBridge {
  ready: (appearance: AppearanceSetting) => Promise<void>
  state: (tenantId: string) => Promise<HostedSettingsState>
  setEnabled: (tenantId: string, enabled: boolean) => Promise<void>
  sync: (tenantId: string) => Promise<void>
  retry: (tenantId: string) => Promise<void>
  claimSchedule: (tenantId: string) => Promise<void>
  stopSharing: (tenantId: string) => Promise<void>
  onChanged: (listener: (state: HostedSettingsState) => void) => () => void
  onApplied: (listener: (event: HostedSettingsApplied) => void) => () => void
}
