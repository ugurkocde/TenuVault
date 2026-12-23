import type { InstallerType, installers } from "./installers"
import type { AcknowledgementRequired } from "../disclaimer"

interface SourceDescriptor {
  id: string
  tenantId: string
  fileName: string
  appName: string
  bytes: number
  keyId: string
  sha256: string
  createdAt: string
}

/** Local archives are not captured backups and must never become restore inputs. */
export interface LocalAppArchive extends SourceDescriptor {
  provenance: "administrator-selected"
  format: "intunewin"
}

export interface CaptureIdentity {
  tenantId: string
  appId: string
  appType: InstallerType
  contentVersion: string
  /** Windows uses a prefixed DoFileId fingerprint. Mac delivery receipts use the committed Graph file ID. */
  contentFileId: string
}

export interface CapturedAppSource extends SourceDescriptor {
  provenance: "intune-capture"
  format: (typeof installers)[InstallerType]["format"]
  configurationSha256?: string
  receipt: CaptureIdentity & (
    | { schema: 1; encryptedSha256: string; encryptedBytes: number }
    | { schema: 2; delivery: "mac-agent"; container: "pkg" | "dmg"; encryptedSha256?: never; encryptedBytes?: never }
  )
}

export type StoredAppSource = LocalAppArchive | CapturedAppSource

export interface MacDeviceCheck {
  mdm: "enrolled" | "not-enrolled" | "unknown"
  agentVerified: boolean
}

export interface RecoveryDeviceStatus {
  mac?: MacDeviceCheck
  platform: "win32" | "darwin" | "linux"
  enrollment: "matched" | "different-tenant" | "not-enrolled" | "unknown"
  certificate: "matched" | "missing" | "ambiguous" | "access-denied" | "unknown"
  elevated: boolean
  /** Metadata-only checks cannot establish content authorization; do not gate Backup on this value. */
  captureAvailable: false
  reason: string
}

export interface AppSourceState {
  storeName: string
  sources: StoredAppSource[]
  warnings: string[]
  unreadableSources?: boolean
}

export interface AppAssignmentUserContext {
  label: string
  selection: string | null
  candidates: Array<{ key: string; label: string; primary: boolean }>
}

export interface AppAssignmentCheck {
  appId: string
  checkedAt: string
  status: "device-targeted" | "user-targeted" | "review" | "unavailable" | "unsupported"
  summary: string
  steps: string[]
  notes: string[]
  warnings: string[]
  userContext: AppAssignmentUserContext | null
  assignments: Array<{
    id: string
    intent: string
    target: string
    /** The target is the name of a group, not a built-in target. */
    targetNamed?: boolean
    match: "included" | "excluded" | "not-member" | "unknown"
    detail: string
    filter: { name: string; mode: string; rule: string | null } | null
  }>
}

export type AppCapturePhase = "authorizing" | "mac-approval" | "mac-waiting" | "windows-approval" | "downloading" | "verifying"
export interface AppCaptureProgress { phase: AppCapturePhase; receivedBytes: number; totalBytes: number | null }

export interface AppSourcesBridge {
  deviceSignIn: (tenantId: string) => Promise<AppDeviceCode>
  deviceSignInStatus: (tenantId: string) => Promise<AppDeviceSignInStatus | null>
  cancelDeviceSignIn: (tenantId: string) => Promise<void>
  restoreReview: (tenantId: string, sourceId: string) => Promise<AppRestoreReview>
  loadRestoreSettings: (tenantId: string, sourceId: string) => Promise<AppRestoreReview>
  restore: (tenantId: string, operationId: string, sourceId: string, targetTenantId: string, name: string, settingsHash: string) => Promise<AppRestoreResult | AcknowledgementRequired>
  restoreProgress: (tenantId: string, operationId: string) => Promise<AppRestoreProgress | null>
  assignments: (tenantId: string, appId: string, userSelection?: string) => Promise<AppAssignmentCheck>
  capture: (tenantId: string, operationId: string, appId: string) => Promise<CapturedAppSource>
  captureProgress: (tenantId: string, operationId: string) => Promise<AppCaptureProgress | null>
  details: (tenantId: string, appId: string) => Promise<IntuneAppDetails>
  printDetails: (tenantId: string, appId: string) => Promise<boolean>
  downloadScript: (tenantId: string, appId: string, scriptId: string) => Promise<boolean>
  apps: (tenantId: string) => Promise<{ apps: IntuneBackupApp[]; fetchedAt: string }>
  list: (tenantId: string) => Promise<AppSourceState>
  chooseStore: (tenantId: string) => Promise<boolean>
  export: (tenantId: string, operationId: string, sourceId: string) => Promise<boolean>
  openFolder: (tenantId: string, sourceId: string) => Promise<void>
  cancel: (tenantId: string, operationId: string) => Promise<void>
  deviceStatus: (tenantId: string) => Promise<RecoveryDeviceStatus>
  signIn: (tenantId: string) => Promise<void>
}

export interface AppDeviceCode { verificationUri: string; userCode: string; expiresAt: string }
export interface AppDeviceSignInStatus { status: "waiting" | "completed" | "failed"; error?: string }

export interface MacAppSettings {
  primaryBundleId: string
  minimumOS: string | null
  ignoreVersionDetection: boolean | null
  includedApps: Array<{ bundleId: string; bundleVersion: string }>
}

export interface AppRestoreReview {
  mac?: MacAppSettings & { scripts: IntuneAppScript[] }
  settingsHash: string | null
  observedAt: string | null
  currentSettings: boolean
  name: string
  version: string | null
  publisher: string | null
  installCommand: string | null
  uninstallCommand: string | null
  runAs: string | null
  detectionRules: number
  requirementRules: number
  blocker: string | null
}
export interface AppRestoreResult { appId: string; tenantId: string; name: string; contentVersion: string; sourceId: string }
export interface AppRestoreProgress {
  phase: "verifying" | "creating" | "uploading" | "committing" | "publishing" | "completed"
  uploadedBytes: number
  totalBytes: number
}

export interface IntuneBackupApp {
  appType?: InstallerType
  id: string
  name: string
  publisher: string
  version?: string | null
  icon?: string | null
  modifiedAt?: string | null
  installContext?: string | null
  assigned?: boolean | null
}
export interface IntuneAppScript {
  id: string
  name: string
  kind: "install" | "uninstall" | "detection" | "requirement" | "pre-install" | "post-install"
  content: string | null
  signatureCheck: boolean | null
  runAs32Bit: boolean | null
}
export interface IntuneAppAssignment {
  intent: string
  target: string
  groupId: string | null
  filterId: string | null
  filterType: string | null
}
export interface IntuneAppDetails extends IntuneBackupApp {
  mac?: MacAppSettings
  macContentVersion?: string | null
  description: string
  createdAt: string | null
  fileName: string | null
  packageBytes: number | null
  installCommand: string | null
  uninstallCommand: string | null
  restartBehavior: string | null
  maxRunTimeMinutes: number | null
  scripts: IntuneAppScript[]
  scriptWarning: string | null
  assignments: IntuneAppAssignment[] | null
  assignmentWarning: string | null
  rules: Array<{ type: string; purpose: string; properties: Record<string, string | number | boolean | null> }>
}
