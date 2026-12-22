import type { AppearanceSetting, SetupStorage, TransferApplyResult } from "./settings-transfer"

export const APPEARANCE_STORAGE_KEY = "tenuvault-appearance"

export interface HostedSettingsDocument {
  app: Record<string, unknown>
  tenant: Record<string, unknown>
}

export type HostedSettingsErrorKind = "sign-in" | "offline" | "unavailable" | "too-large" | "invalid" | "local" | "not-licensed" | "admin-required"

export interface ScheduleOwner { installId: string; since: string }

export const STORAGE_ROLES = ["Storage Blob Data Contributor", "Reader"] as const
export const RUNBOOK_ROLES = ["Reader"] as const
export const UNCONFIRMED_SCHEDULE_OWNER = "Paused: could not confirm that this computer owns the schedule. Sign in and sync settings."
export const OTHER_SCHEDULE_OWNER = "Paused: another computer runs this tenant's schedule"
export const scheduleOwnerHelp = (enabled: boolean) => enabled
  ? "In Settings > Import and export, select “Run the schedule here instead” to take over. If it is unavailable, check your access to the shared setup first."
  : "In Settings > Import and export, check the schedule owner, turn sync on to take over, or stop sharing for everyone."
export const SHARED_ACCESS_TITLE = "Shared setup, waiting for your access"
export const SHARED_ACCESS_PAUSE = "Azure backups and the shared schedule are paused in this profile until you have access."

export type SharedStorage = Extract<SetupStorage, { kind: "azure" }>
export interface SharedAccessCheck {
  missing: readonly string[]
  unconfirmed?: readonly string[]
}
export interface SharedAccess {
  storage?: SharedStorage & SharedAccessCheck
  runbook?: SharedAccessCheck & { automationAccount: string; resourceGroup: string; subscriptionId?: string }
}
export const needsSharedAccess = (access?: SharedAccess) =>
  Object.values(access ?? {}).some(check => !!(check?.missing.length || check?.unconfirmed?.length))

export interface SharedSetupState {
  scheduleUsesValidatedStorage?: boolean
  needsAccess?: SharedAccess
  alternate?: boolean
}

/** The app settings that are shared, all about how long backups are kept. */
export const HOSTED_PREFERENCES = ["retentionDays", "retentionMonths", "retentionYears"] as const

export interface RetentionReview { localDays: number; sharedDays: number }

export interface HostedSettingsState extends SharedSetupState {
  tenantId: string
  enabled: boolean
  sharing: boolean
  phase: "idle" | "syncing" | "synced" | "error" | "not-available"
  updatedAt?: string
  retentionReview?: RetentionReview
  notice?: string
  otherScheduleOwnerSince?: string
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
  useDifferentSetup: (tenantId: string, confirm: boolean, onboarding?: boolean) => Promise<void>
  useSharedSetup: (tenantId: string) => Promise<void>
  onboarding: (tenantId: string, wizardId?: string) => Promise<SharedSetupState & { storage?: SharedStorage; notice?: string; community?: boolean }>
  resolveRetention: (tenantId: string, review: RetentionReview, decision: "apply" | "keep") => Promise<void>
  refreshOwner: (tenantId: string) => Promise<void>
  claimSchedule: (tenantId: string) => Promise<void>
  stopSharing: (tenantId: string) => Promise<void>
  onChanged: (listener: (state: HostedSettingsState) => void) => () => void
  onApplied: (listener: (event: HostedSettingsApplied) => void) => () => void
}
