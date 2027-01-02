import type { EffectiveAccess, AccessSnapshot, Assignment, Principal, ActivityPage, ManagedChannel } from "./managed-access"
import type { ManagedStatus } from "./managed-backup"
import type { RetentionPolicy } from "./backup-retention"
import type { Language, LanguagePreference } from "./localize"
import type { AzureStorageAccount } from "./azure-discovery"
import type { PackConsentAction, PackConsentPlan, PackConsentResult } from "./pack-consent"
import type { AppSignInState, ReaderCredentialChoice, ReaderCredentialKind, WindowsCertificate, WindowsCertificateStore } from "./app-sign-in"
import type { ConnectionSwitchResponse, ConnectionTarget, TenantConnection, BackupScopeCoverage, WizardSignInMethod, WizardSignInResponse, WizardFinishResponse } from "./tenant-connection"
import type { PermissionAdditionPreview, PermissionAdditionResult } from "./registration-additions"
import type { AppSourcesBridge } from "./app-sources/types"
import type { OptionalPermissionStatus } from "./services/optional-permissions"
import type { PlanIpcError } from "./plan-errors"
import type { BackupScope } from "./intune/scope"
import type { ReportPayload } from "./oib/report"
import type { PdfBranding } from "./pdf/theme"
import type { AccessLevel, ModuleCheck, ModuleId, ServiceSelection } from "./services/modules"
import type { ConnectionHealthReport } from "./connection-health/model"
import type { PermissionChoice } from "./services/manifest"
import type { FeedbackInput, FeedbackSendResult, FeedbackSnapshot } from "./feedback"
import type { AppearanceSetting, SettingsExportOptions, TransferApplyResult, TransferPreview } from "./settings-transfer"

/** The saved PDF branding and whether any tenant on this machine is on a plan that applies it. */
export interface PdfBrandingState {
  branding: PdfBranding | null
  available: boolean
}

/** The last Backup Reader confidence test: a real Intune read, and for Azure tenants a container check. */
export interface BackupReaderTestResult {
  at: string
  /** A Microsoft Graph read with the reader's token succeeded. */
  graph: boolean
  /** The reader could list the backup container; null when backups stay on this device. */
  storage: boolean | null
  audit?: boolean | null
  auditCreated?: boolean
  /** Why a part failed, in words the card can show. */
  message?: string
}

/** A tenant's Backup Reader, the optional read-only identity for scheduled backups. Never includes a private key. */
export interface BackupReaderStatus {
  tenantId: string
  /** The Backup Reader app registration's application (client) ID; empty until verified. */
  clientId: string
  state: "pending" | "verified"
  /** How the reader proves itself. The certificate fields are empty for a managed identity. */
  credential: ReaderCredentialKind
  /** Where Windows keeps the certificate; only for one of the Windows certificate store. */
  store?: WindowsCertificateStore
  /** The certificate's key is held by the TPM. */
  hardware?: boolean
  /** The managed identity's object ID, which its permissions are assigned to. */
  principalId?: string
  /** The managed identity is a user-assigned one, not the computer's own. */
  userAssigned?: boolean
  /** The certificate to upload (pending or renewal) or in use (verified). */
  certificatePem: string
  thumbprintSha256: string
  /** SHA-1 thumbprint, the value Entra ID and the setup script show for this certificate. */
  thumbprint: string
  /** The certificate's subject name, which names the computer it belongs to. */
  certificateName: string
  /** Expiry of the certificate in use, or of the pending one before the first verification. */
  notAfter: string
  verifiedRoles: string[] | null
  /** When Microsoft last accepted the certificate and roles; null before the first verification. */
  verifiedAt: string | null
  /** The public certificate file last saved for the shown certificate, so setup can resume days later. */
  exportedCertificate: { fileName: string; at: string } | null
  lastTest: BackupReaderTestResult | null
  /** The last scheduled backup that actually ran with the reader. */
  lastRun: { at: string; status: string } | null
  /** Types the tenant backs up that scheduled backups leave out because the reader cannot read them. */
  excludedTypes: string[]
  /**
   * How the reader's Microsoft Graph permissions differ from the verified ones, as the last token
   * showed. Scheduled backups keep using only what was verified until the admin verifies again.
   */
  roleChange: { added: string[]; removed: string[]; at: string } | null
  /** A renewal certificate is waiting to be uploaded and verified. */
  renewalPending: boolean
}

export interface BackupReaderState {
  /** Installed Windows and macOS builds; scheduled backups do not run elsewhere. */
  supported: boolean
  /** The tenant's plan includes the Backup Reader. */
  available: boolean
  /** Whether this computer offers its certificate store and a managed identity as credentials. */
  windowsCredentials: boolean
  /** App sign-in is on, so every backup and read uses the reader, not only scheduled backups. */
  appSignIn?: true
  reader: BackupReaderStatus | null
  /** The services configured for scheduled backups for the selected tenant. */
  services: ServiceSelection["services"]
  /**
   * The setup script parameters for the first setup of this tenant's reader, with a leading space:
   * the services it backs up. Empty for a tenant that backs up Intune, as before.
   */
  setupArguments: string
  auditPending?: number | null
  auditStuck?: number
  auditSetupRequired?: boolean
  /** The tenant's Azure backup storage account; omitted when backups stay on this device. */
  storageAccountName?: string
  /** After a verification: the reader works for Microsoft Graph but cannot write backups to the tenant's Azure storage. */
  warning?: string
}

/** Serialized request forwarded from the renderer `fetch` bridge to the main-process API host. */
export interface ApiRequest {
  method: string
  path: string
  headers: Record<string, string>
  body?: Uint8Array
}

export interface ApiResponse {
  status: number
  statusText: string
  headers: Record<string, string>
  /** Raw bytes, so binary downloads such as zip files survive IPC unchanged. */
  body: Uint8Array
}

/** Where the in-app setup is; `reused` once an existing TenuVault app registration was found. */
export type SetupProgress = {
  phase: "signingIn" | "registration" | "consent" | "publishing"
  reused?: boolean
  /** Set with `signingIn` once Microsoft has answered and the sign-in is completed: the browser step is over. */
  completing?: boolean
}
/** The app registration the in-app setup made or found. `ready` is false while Microsoft's sign-in service does not know it yet. */
export interface RegistrationResult {
  displayName: string
  /** How many existing registrations qualified for reuse. */
  candidateCount: number
  /** Default permissions a reused registration has no tenant-wide admin consent for. The setup leaves them as they are. */
  missingConsent: string[]
  tenantId: string
  clientId: string
  username: string
  reused: boolean
  ready: boolean
}

export interface SignedInAccount {
  tenantId: string
  clientId: string
  username: string
  name?: string
  /** The tenant reads with its app and no admin is signed in. Anything that changes the tenant needs a sign-in. */
  app?: true
  /** App sign-in is on, so this admin's sign-in ends by itself at this time unless it is used again. */
  until?: string
}

/** License state of one tenant on this machine. */
export interface TenantLicenseStatus {
  organizationRenewalPending?: true
  /** The signed trial plan for notices, even after coverage ends. */
  trialPlan?: "pro" | "msp"
  trialEndsAt?: string | null
  canEnd?: boolean
  trialRefusalPermanent?: boolean
  trialRefusal?: string
  trialAcknowledged?: boolean
  trialEmail?: string
  trialUsageRevision?: number
  trialExtensionUnavailable?: boolean
  trialExtensionAvailableAt?: string
  trialCanExtend?: boolean
  /** This installation ended the trial early and can still switch back to it. */
  trialCanResume?: boolean
  /** The trial's original end, until which it can be resumed. */
  trialResumeUntil?: string
  coverageEnded?: boolean
  tenantId: string
  /** An admin is signed in to the tenant in this app. */
  signedIn: boolean
  /** An activation for the tenant is stored on this machine, whether or not its token is still valid. */
  activated: boolean
  /** The tenant may be used: a verified, unexpired entitlement token is bound to it and to this installation. */
  entitled: boolean
  /** Where the entitlement comes from: this machine's key, or the organization license shared with the tenant. */
  source: "key" | "tenant" | "trial" | null
  /** Community when the tenant uses the free plan (it then has no entitlement token). */
  plan: "community" | "pro" | "msp" | null
  auditLog?: false
  cisRemediation?: false
  /** Tenants the license covers in total. */
  tenants: number | null
  /** Offline deadline of the cached token, capped at the signed trial end for trials. */
  expiresAt: string | null
  /** When the license key expires, if supplied by the service. Separate from the offline token expiry. */
  validUntil: string | null
  /** The license is a no-card trial key; validUntil is when the trial ends. */
  trial?: boolean
  /** Key licenses: whether other admins in the tenant may use it, as last confirmed by the licensing service. */
  shared: boolean | null
  /** Key licenses: sharing could not be confirmed without a fresh sign-in. */
  shareNeedsSignIn: boolean
  /** Organization licenses: the masked key, such as ****ABCDEF. */
  displayKey: string | null
  /** Key and organization licenses: an opaque value equal for tenants licensed by the same key; never the key or its id. */
  licenseGroup?: string
  /** Why the last activation or refresh for this tenant failed. */
  message: string | null
}

export interface LicenseStatus {
  tenantTrialPolicy?: { days?: number; extensionDays?: number; extensionWindowDays?: number; extensionGraceDays?: number }
  tenantTrialsEnabled?: boolean
  /** The last health check failed. A disabled trial programme is a successful check. */
  trialHealthUnavailable?: boolean
  /** The trial service refused a tenant trial on this installation because it has started all trials it may. */
  tenantTrialInstallLimit?: boolean
  hasKey: boolean
  /** Saved key outcome, separate from tenant coverage and sign-in guidance. */
  keyState: "none" | "pending" | "active" | "failed"
  /** Refusal or verification reason when the saved key has no valid activation. */
  keyMessage: string | null
  /** The last four characters of the key, such as ****ABCD. */
  keyHint: string | null
  /** False when OS encryption is unavailable: the license is kept in memory only. */
  persisted: boolean
  /** The last call to the licensing service did not reach it. */
  offline: boolean
  message: string | null
  /** Plan and tenant allowance of this machine's key, from its latest valid token. */
  plan: "pro" | "msp" | null
  auditLog?: false
  cisRemediation?: false
  tenantLimit: number | null
  /** Earliest license key expiry among the tenants, trial keys excluded, or null when none is supplied. */
  validUntil: string | null
  /** This machine's key is a no-card trial key, from its latest valid token. */
  trial?: boolean
  /** When this machine's trial key ends, or null without a running trial key. */
  trialEndsAt?: string | null
  /** When this machine's saved trial key ended, while no other key of this machine is active. */
  trialEndedAt?: string | null
  trialEndedPlan?: "pro" | "msp"
  /** The one tenant the free Community plan covers, once a tenant has used it. */
  communityChoiceTenantIds?: string[]
  communityChoicePendingTenantIds?: string[]
  /** Connected tenants whose coverage ended: their existing backups can be read and downloaded, nothing else. */
  backupsReadOnlyTenantIds?: string[]
  communityTenantId: string | null
  /** Signed-in tenants and tenants with a stored activation. */
  tenants: TenantLicenseStatus[]
}

export interface SignInRequiredEvent {
  tenantId: string
  clientId: string
  message: string
  /** The resource scope that needs the sign-in. */
  scope: string
}

/** A proxy that asked TenuVault to sign in (HTTP 407), waiting for the admin's answer. */
export interface ProxySignInPrompt {
  id: number
  /** The proxy's host:port. */
  proxy: string
  /** The authentication scheme the proxy asked for, such as basic or digest. */
  scheme: string
  realm: string
  /** The proxy did not accept the previous credentials. */
  rejected: boolean
  /** Remembered credentials survive a restart; false when OS encryption is unavailable. */
  persistent: boolean
}

export interface ProxySignInAnswer {
  username: string
  password: string
  /** Keep the credentials for the next requests (and restarts, when `persistent`). */
  remember: boolean
}

/** A remembered proxy sign-in, without its password. */
export interface ProxyCredentialSummary {
  proxy: string
  username: string
  /** Saved in the encrypted store; false when kept for this session only. */
  saved: boolean
}

export interface BackupSettings {
  /** Folder that holds encrypted backups for tenants that store backups on this device. */
  localFolder: string
  labFolderReadOnly?: boolean
  canCopyLabBackups?: boolean
  /** Non-secret identifier of the current backup encryption key. */
  keyFingerprint: string
  /** The recorded recovery export covers all backup keys in this profile. */
  recoveryExported: boolean
  /** Encrypted backup files exist in the local folder. Null means the scan could not rule them out. */
  hasLocalBackups: boolean | null
}

/** What a tenant backs up. `saved` is false while the tenant uses the default. */
export interface BackupScopeSetting {
  /** Prevent a form from overwriting a background update on a profile using Azure settings sync. */
  scopeVersion?: string
  /** Current service choices, returned with the scope but never persisted in it. */
  selection?: ServiceSelection
  /** Last verified limits of this computer's reader. Never persist these as scope exclusions. */
  readerCoverage?: { excludedTypes: string[]; manual: boolean }
  scope: BackupScope
  saved: boolean
}

export interface ScheduleInput {
  tenantId: string
  enabled: boolean
  frequency: "interval" | "daily" | "weekly" | "monthly"
  /** "HH:MM", the first run time or the anchor for an interval. */
  time: string
  times?: string[]
  /** 0 = Sunday. Legacy single weekday. */
  weekday?: number
  weekdays?: number[]
  intervalHours?: 1 | 2 | 3 | 4 | 6 | 8 | 12
  /** -1 is the last day of the month. */
  monthDay?: number
  timeZone?: string
  blackout?: { start: string; end: string }
}

export interface BackupSchedule extends ScheduleInput {
  fallbackWeekday?: number
  fallbackStartsAt?: string
  fallbackNoticeFor?: string
  azurePauseNotified?: boolean
  choicePauseNotified?: boolean
  signInMethodPauseNotified?: boolean
  pausedAfterSyncRemoval?: boolean
  pausedReason?: string
  /** When the schedule was last changed; slots before it are not caught up. */
  since: string
  /** The last successful automatic backup. */
  lastRunAt?: string
  /** When the last automatic attempt finished, including failures. */
  lastAttemptAt?: string
  /** Scheduled slot whose attempt budget is recorded, as an ISO timestamp. */
  attemptSlot?: string
  /** Failed attempts in the most recent attempted slot; reset on success. */
  attempts: number
  lastStatus?: "Completed" | "Failed" | "Cancelled"
  lastMessage?: string
  nextRunAt: string | null
}

/** A backup TenuVault did not run because of licensing or a schedule check. */
export interface BackupRefusal {
  at: string
  tenantId: string
  tenantName: string
  /** Started by the tenant's schedule, or by "Back up all tenants now" in the tray. */
  trigger: "scheduled" | "tray"
  reason: string
}

/** A backup attempt that failed, kept on this device. One that also left a folder is counted from the folder. */
export interface FailedBackupAttempt {
  at: string
  tenantId: string
  /** The backup job's id, which its folder records as RunId; a unique id when no job ran. */
  runId: string
  trigger: "manual" | "scheduled" | "tray"
  /** Scheduled only: the slot it ran for, as an ISO timestamp. */
  slot?: string
  /** Set when Microsoft or the storage could not be reached. */
  unreachable?: boolean
  accessRefused?: boolean
  /** The first line of the failure, shortened. */
  message: string
}

/** Whether this install shares setup diagnostics (see docs-site security/data-flows, Setup diagnostics). */
export interface SetupDiagnosticsStatus {
  /**
   * unasked: a new install that has not answered; granted: shared; declined: "Don't share" or
   * turned off in Settings; ineligible: installed before this feature, never asked; ended: 30 days
   * after install, nothing more is sent.
   */
  state: "unasked" | "granted" | "declined" | "ineligible" | "ended"
  /** Set by the DisableSetupDiagnostics policy: nothing is asked or sent and the toggle is locked off. */
  policy: boolean
  /** Whether the reminder may be shown next to the error of this step that the app just showed. */
  reminder: { setup: boolean; signin: boolean }
}

/** The setup steps the renderer reports itself; the main process records the others where it knows the outcome. */
export type RendererSetupEvent =
  | { name: "welcome_continue" }
  | { name: "setup_route"; props: { route: "auto" | "script" | "manual" | "handoff" } }
  | { name: "script_saved" }
  | { name: "storage"; props: { kind: "local" | "azure" } }

export interface BackgroundLaunchStatus {
  supported: boolean
  installed: boolean
  active: boolean
  error?: string
}

/** The rule cleanup applies: all backups for `days` (0 keeps everything), then the monthly and yearly copies. */
export interface BackupRetention extends RetentionPolicy {
  days: number
}

export interface AppPreferences {
  /** Check for scheduled backups even after quitting TenuVault. */
  closedAppBackups: boolean
  /** Start TenuVault (hidden, in the tray) when the admin signs in to the computer. */
  startAtLogin: boolean
  /** Keep running in the tray when the window closes, so schedules keep working. */
  keepRunningInTray: boolean
  /** Delete backups older than this many days after each backup. 0 keeps everything. */
  retentionDays: number
  retentionMonths?: number
  retentionYears?: number
  /** Whether the one-time successful backup note has been shown on this machine. */
  firstBackupNoteSeen: boolean
  autoUpdate: boolean
  /** Follow nightly prereleases instead of stable releases. Defaults to on for nightly builds. */
  nightlyUpdates: boolean
  /** Language of dialogs, notifications, the tray and reports. The window keeps its own copy to start in it. */
  language?: LanguagePreference
  /** ISO timestamp of the last dismissal of the Community notice on this machine. */
  communityBannerDismissedAt?: string
  /** ISO timestamp of the last dismissal of a trial reminder on this machine. */
  trialReminderDismissedAt?: string
  /** Lowercase tenant IDs whose Pro trial card on the dashboard was dismissed or refused by the trial service. */
  trialOfferHiddenTenantIds?: string[]
  /** Set when an administrator turned automatic updates off by policy. */
  autoUpdateManaged: boolean
  /** The language "system" stands for. Resolved in the main process, so that the window and dialogs agree. */
  systemLanguage: Language
}

export type UpdateStatus = (
  | { state: "idle" | "checking" | "not-available" | "disabled" }
  | { state: "downloading"; version: string; percent: number }
  | { state: "ready"; version: string }
  | { state: "installing"; version: string; onQuit: boolean }
  | { state: "error"; message: string; phase?: "download" | "install" }
) & {
  /** The previous installation attempt left the same build running. Survives background checks. */
  previousInstall?: { runningVersion: string; version: string; onQuit: boolean }
}

/** One line of a release's notes, with its pull request or issue link when it has one. */
export interface WhatsNewChange {
  text: string
  group?: string
  url: string | null
  /** The link label as written in the notes, such as "#123". */
  reference: string | null
}

/** One published release in the What's new list, newest first in the state. */
export interface WhatsNewEntry {
  version: string
  channel: "stable" | "nightly"
  title: string
  /** ISO publication time, or an empty string when GitHub did not report one. */
  publishedAt: string
  /** The release page on GitHub. */
  url: string
  changes: WhatsNewChange[]
  issues: WhatsNewChange[]
  /** Newer than the newest release the admin has already seen notes for. */
  unseen: boolean
  /**
   * This release or an older one is what runs here. Newer entries are only
   * listed so the update card can show the notes of a pending update.
   */
  installed: boolean
}

export interface WhatsNewState {
  currentVersion: string
  /** The newest version whose notes the admin has seen. Seeded to the installed version on first run. */
  lastSeenVersion: string | null
  /**
   * Recent releases of the channel the installed build follows, newest first.
   * Installed releases without any notes are left out.
   */
  entries: WhatsNewEntry[]
  /** Any unseen entry: the What's new entry point shows its dot. */
  hasUnseen: boolean
  /** Installed releases were found, but none of them has notes to show. */
  maintenanceOnly: boolean
  /** An unseen stable release on a stable build: the one-time dialog applies. */
  announceStable: boolean
  /** Why the notes could not be loaded, when there is nothing cached either. */
  error: string | null
}

export interface AppInfo {
  version: string
  platform: NodeJS.Platform
  trayIconLoaded: boolean
  /** The server-issued internal CIS claim, as derived by the main process. It enables Build Kit import only. Off when absent. */
  internalCisBenchmarks?: boolean
}

/** One service module for a tenant: whether it is on, and what the signed-in app registration may do with it. */
export interface ServiceModuleStatus {
  id: ModuleId
  label: string
  description: string
  /** The admin can turn the service on or off for the tenant. */
  switchable: boolean
  enabled: boolean
  /** What TenuVault asks for at setup: restore permissions are expected only for a service set to restore. */
  access: AccessLevel
  roles: string
  /** Restore permissions this module adds on top of the default setup, and the setup switch for new app registrations. */
  restoreAccess?: { permissions: Array<{ name: string; id: string }>; newSetupSwitch: string }
  /** Null when the permissions could not be read, for example while signed out. */
  check: ModuleCheck | null
}

export interface ServicesStatus {
  tenantId: string
  modules: ServiceModuleStatus[]
  /** Enabled services with no readable backup types from the sign-in or the scheduled Backup Reader. */
  needsAccess?: BackupScopeCoverage["service"][]
  /** Optional delegated permissions and whether the token carries them; absent from older answers. */
  optional?: OptionalPermissionStatus[]
  /** When the token behind the check was issued; consent changes made later show after "Check again". */
  checkedAt: string | null
  /** Why the permissions could not be checked. */
  error?: string
}

/** A guarded MCP action waiting for the admin, as the confirmation modal shows it. */
export interface McpPendingActionView {
  actionId: string
  kind: "restore" | "backup"
  planHash?: string
  clientName: string
  reason?: string
  tenantId: string
  tenantName: string
  targetTenantId?: string
  targetTenantName?: string
  backupId?: string
  planNote?: string
  mode?: "copy" | "replace"
  includeAssignments?: boolean
  items: Array<{ folder: string; itemId: string; displayName: string; predicted: string; blocker?: string; diffSummary: string[] }>
  excludedFolders?: string[]
  retryOf?: string
  disclaimerRequired: boolean
  missingScopes: string[]
  requiresUserAction?: "disclaimer_required" | "consent_scopes" | "sign_in"
  expiresAt: string
  createdAt: string
  status: string
}

/** A local AI client the MCP screen can detect and set up. */
export type McpClientId = "claude-desktop" | "claude-code" | "codex" | "copilot-cli" | "vscode" | "cursor" | "devin" | "windsurf" | "windows-odr" | "other"

export type McpClientStatus = "not_detected" | "detected" | "connected" | "needs_repair"

/** One client card on the MCP screen, as detected in the main process. */
export interface McpClientCard {
  id: McpClientId
  label: string
  status: McpClientStatus
  /** False for a client that cannot run on this OS (the card stays hidden). */
  availableOnPlatform: boolean
  /** Windows ODR only: shown with an Experimental badge. */
  experimental?: boolean
  /** The config file TenuVault reads or writes for this client, when it has one. */
  configPath: string | null
  /** The bridge command currently in the client config, when an entry exists. */
  installedCommand: string | null
  /** The client config exists but cannot be parsed; TenuVault will not overwrite it. */
  configParseError: boolean
  /** Best-effort "the client app is running" signal; null when unknown. */
  clientRunning: boolean | null
  canInstall: boolean
  canUninstall: boolean
  detail: string
  /** Copyable config snippet for manual setup. Never contains a token. */
  copySnippet: string
  /** Copyable CLI command for manual setup, when the client has one. */
  copyCommand: string | null
}

export interface McpInstallResult {
  clientId: McpClientId
  ok: boolean
  method: "config" | "cli" | "deeplink" | "snippet" | "odr" | "none"
  message: string
  configPath?: string
  backupPath?: string | null
  /** Manual-setup snippet, set when the config file could not be edited safely. */
  snippet?: string
  /** The client is running and needs a full quit and restart (Claude Desktop). */
  restartNeeded?: boolean
  /** The client needs its MCP list refreshed (Windsurf). */
  refreshNeeded?: boolean
}

export interface McpSelfTestResult {
  ok: boolean
  latencyMs: number | null
  error: string | null
}

/** MCP screen settings and live server state. Never includes the Advanced HTTP token. */
export interface McpSettingsView {
  enabled: boolean
  disabledByPolicy: boolean
  /** Shared by all local clients. Changing the sidebar selection does not change this list. */
  allowedTenantIds: string[]
  mode: "read-only" | "guarded-actions"
  autoAllowStartBackup: boolean
  autoLaunch: boolean
  advancedHttpEnabled: boolean
  /** Effective preferred port (the saved choice, or the channel default). */
  advancedHttpPort: number
  hasAdvancedHttpToken: boolean
  /** At least one connected tenant is covered by Pro or MSP. */
  entitled: boolean
  serverRunning: boolean
  /** The port the running server actually bound, when running. */
  serverPort: number | null
  /** Direct local HTTP endpoint, when Advanced HTTP is on and the server runs. */
  httpEndpoint: string | null
  pendingCount: number
  serverName: string
  bridgePath: string
  /** macOS: TenuVault runs translocated or from a read-only image, so config writes are blocked. */
  translocationBlocked: boolean
  translocationMessage: string | null
}

export interface McpSettingsPatch {
  enabled?: boolean
  allowedTenantIds?: string[]
  mode?: "read-only" | "guarded-actions"
  autoAllowStartBackup?: boolean
  autoLaunch?: boolean
  advancedHttpEnabled?: boolean
  advancedHttpPort?: number
}

/** One MCP Activity Feed row. `clientName` is self-reported by the client and unverified. */
export interface McpActivityView {
  id: string
  timestamp: string
  clientName: string
  tool: string
  tenantId?: string
  status: string
  summary: string
}

export interface McpScreenState {
  settings: McpSettingsView
  eligibleTenantIds: string[]
  clients: McpClientCard[]
  /** Clients whose installed entry points at a stale bridge path. */
  repairNeeded: McpClientId[]
  activity: McpActivityView[]
  pendingActions: McpPendingActionView[]
  otherSnippets: { stdio: string; http: string | null }
}

/** Compact MCP state for the sidebar status dot. */
export interface McpSidebarStatus {
  enabled: boolean
  serverRunning: boolean
  pendingCount: number
  mode: "read-only" | "guarded-actions"
}

export type WindowChromeKind = "mac" | "windows" | "native"
export type WindowChromeTheme = "light" | "dark"

/** API exposed to the renderer on `window.tenuvault` by the preload script. */
export interface TenuVaultBridge {
  windowChrome: {
    kind: WindowChromeKind
    setTheme: (theme: WindowChromeTheme) => Promise<void>
    onFullscreenChanged: (listener: (fullscreen: boolean) => void) => () => void
  }
  appSources: AppSourcesBridge
  api: (request: ApiRequest) => Promise<ApiResponse>
  auth: {
    signIn: (tenant: string, clientId: string, options?: { loginHint?: string; wizard?: boolean; expectedTenant?: string }) => Promise<SignedInAccount>
    signOut: (tenantId: string) => Promise<void>
    accounts: () => Promise<SignedInAccount[]>
    connection: (tenantId: string) => Promise<TenantConnection | null>
    /** Whether the tenant reads with its app, and the admin who signed in for a change. */
    appSignIn: (tenantId: string) => Promise<AppSignInState>
    /** Turns app sign-in on, which ends the admin's sign-in, or off. */
    setAppSignIn: (tenantId: string, enabled: boolean) => Promise<AppSignInState>
    /** Ends the admin's sign-in now instead of after its time. */
    endAdministratorSignIn: (tenantId: string) => Promise<AppSignInState>
    tenuvaultAppAvailable: () => Promise<boolean>
    wizardStage: (tenantId: string, method: WizardSignInMethod, choice?: PermissionChoice) => Promise<WizardSignInResponse>
    wizardFinish: (id: string, profile: string, choice: PermissionChoice) => Promise<WizardFinishResponse>
    wizardDiscard: (id: string) => Promise<void>
    wizardPackConsent: (tenantId: string, choice: PermissionChoice, packId: string, action: PackConsentAction) => Promise<PackConsentResult>
    packConsentPlan: (tenantId: string) => Promise<PackConsentPlan | null>
    packConsent: (tenantId: string, packId: string, action: PackConsentAction) => Promise<PackConsentResult>
    azureStoragePackConsent: (tenantId: string, packId: string, action: PackConsentAction, wizardId?: string) => Promise<PackConsentResult>
    refreshRestoreAccess: (tenantId: string) => Promise<void>
    restorePackConsent: (tenantId: string, service: import("./services/modules").ModuleId, action: PackConsentAction) => Promise<PackConsentResult>
    switchConnection: (tenantId: string, target: ConnectionTarget) => Promise<ConnectionSwitchResponse>
    onAppMetadataRemovalChanged: (cb: (tenantId: string) => void) => () => void
    appMetadataRemoval: (tenantId: string, retry?: boolean) => Promise<import("./app-metadata-removal").AppMetadataRemoval | undefined>
    savedDirectoryRestores: (tenantId: string) => Promise<{ owner: string; pages: Array<{ runId: string; path: string }> }>
    /** Called after an account is saved or removed, before any old verification is reused. */
    onAccountsChanged: (listener: (tenantId: string) => void) => () => void
    /** Signs in again to an existing tenant profile, for `scope` (Microsoft Graph when omitted). */
    reauthenticate: (tenantId: string, clientId: string, scope?: string) => Promise<SignedInAccount>
    /** Called when a background request needs the admin to sign in again. Returns an unsubscribe function. */
    onSignInRequired: (listener: (event: SignInRequiredEvent) => void) => () => void
    /**
     * Stops waiting for a sign-in open in the browser; the waiting call fails with "Sign-in cancelled."
     * Resolves with whether a sign-in was waiting for the browser.
     */
    cancelSignIn: () => Promise<boolean>
    /**
     * Called as the first sign-in leaves the browser step: `completing` as soon as Microsoft has
     * answered and the code is redeemed, `license` when the license check starts. The window then
     * stops offering ways to recover the browser sign-in. Returns an unsubscribe function.
     */
    onSignInPhase: (listener: (phase: "completing" | "license") => void) => () => void
    /**
     * Copies the Microsoft sign-in address the waiting first sign-in (`signin`) or setup sign-in
     * (`setup`) opened to the clipboard. Returns whether there was one; the address itself stays in
     * the main process.
     */
    reopenSignIn: (kind: "signin" | "setup" | "consent") => Promise<boolean>
    copySignInLink: (kind: "signin" | "setup") => Promise<boolean>
  }
  /** Sign-in for a proxy that requires authentication. */
  proxy: {
    /** The prompts waiting for an answer, for a window that loads while one is open. */
    pending: () => Promise<ProxySignInPrompt[]>
    /** Answers a prompt; null cancels it. */
    answer: (id: number, answer: ProxySignInAnswer | null) => Promise<void>
    /** Called whenever the open prompts change. Returns an unsubscribe function. */
    onPrompts: (listener: (prompts: ProxySignInPrompt[]) => void) => () => void
    /** Remembered proxy sign-ins, without passwords. */
    saved: () => Promise<ProxyCredentialSummary[]>
    /** Forgets every remembered proxy sign-in. */
    forget: () => Promise<ProxyCredentialSummary[]>
    /** Called when the remembered proxy sign-ins change. Returns an unsubscribe function. */
    onSavedChanged: (listener: () => void) => () => void
  }
  setup: {
    /**
     * Signs the admin in through Microsoft Graph Command Line Tools and creates the tenant's app
     * registration through Microsoft Graph, or finds the one TenuVault made earlier. The token
     * stays in the main process, in memory only. `tenant` is for guest and partner admins.
     */
    /** `choice` names the services, areas and access levels to ask permissions for; without it, what a setup always asked for. */
    checkPermissions: (tenantId: string, clientId: string, choice: PermissionChoice) => Promise<{ missing: string[]; error?: string; coverage?: BackupScopeCoverage[] }>
    enrollOwnApp: (tenantId: string, clientId: string, profile: string, choice: PermissionChoice, importId?: string) => Promise<WizardFinishResponse>
    saveServices: (tenantId: string, clientId: string, choice: PermissionChoice) => Promise<void>
    createRegistration: (options?: { tenant?: string; choice?: PermissionChoice }) => Promise<RegistrationResult>
    /** Stops waiting for the setup sign-in in the browser. */
    cancelCreateRegistration: () => Promise<void>
    /** Stops only a setup sign-in that still waits for the browser. Resolves with whether one was. */
    cancelSignIn: () => Promise<boolean>
    /** Called as the setup moves on. Returns an unsubscribe function. */
    onProgress: (listener: (progress: SetupProgress) => void) => () => void
    /**
     * The tenant ID and client ID the setup script left on the clipboard, or null. Both must be
     * there, and no other clipboard text is ever returned.
     */
    clipboardIds: () => Promise<{ tenantId: string; clientId: string } | null>
    /** Asks where to save the app registration setup script this build ships with, and writes it. */
    saveScript: () => Promise<{ saved: boolean; folder?: string; fileName?: string }>
  }
  backups: {
    cancel: (jobId: string) => Promise<void>
    importArchive: () => Promise<{ imported: boolean; tenantId?: string; backupId?: string }>
    effectiveAccess: (tenant: string) => Promise<EffectiveAccess>
    access: (tenant: string) => Promise<AccessSnapshot>
    saveAccess: (tenant: string, expected: number, assignments: Assignment[]) => Promise<AccessSnapshot>
    resolvePrincipal: (tenant: string, value: string) => Promise<Principal>
    activity: (tenant: string, before?: number) => Promise<ActivityPage>
    runManaged: (tenant: string) => Promise<ManagedStatus>
    saveChannels: (tenant: string, channels: ManagedChannel[]) => Promise<ManagedStatus>
    onAccessChanged: (listener: (tenant: string) => void) => () => void
    disconnectManaged: (tenant: string) => Promise<void>
    managed: (tenant: string, action: import("./managed-backup").ManagedAction) => Promise<import("./managed-backup").ManagedStatus>
    copies: (tenant: string, action: import("./managed-backup").CopyAction) => Promise<import("./managed-backup").CopyStatus>
    settings: () => Promise<BackupSettings>
    /** How long cleanup keeps this tenant's backups in the storage it uses now. */
    retention: (tenantId: string) => Promise<BackupRetention>
    /** Issues with existing local backups that may pause cleanup. New backups can still be saved. */
    inventoryProblem: (tenantId: string) => Promise<string | null>
    /** Saves the tenant's complete list of affected local files through a native dialog. */
    exportDamagedFiles: (tenantId: string) => Promise<{ saved: boolean; count: number }>
    /** Lets the admin pick a new folder. Existing backups stay where they are. */
    chooseFolder: () => Promise<BackupSettings>
    useLabFolder: (copy: boolean) => Promise<BackupSettings>
    /** Opens the backup folder, or the tenant's own folder in it when one is given and it exists. */
    openFolder: (tenantId?: string) => Promise<void>
    /** Saves the recovery key to a file the admin chooses. */
    exportRecoveryKey: () => Promise<{ saved: boolean; path?: string }>
    /** Null when the admin cancels the confirmation. */
    importRecoveryKey: (recoveryKey: string) => Promise<BackupSettings | null>
    /** Throws with an actionable message when the admin cannot write backups to the account. */
    discoverAzureStorage: (tenantId: string, wizardId?: string) => Promise<AzureStorageAccount[]>
    verifyAzureStorage: (tenantId: string, clientId: string, storageAccountName: string, wizardId?: string) => Promise<void>
    /** What the tenant backs up on schedule and by default. */
    scope: (tenantId: string) => Promise<BackupScopeSetting>
    setScope: (tenantId: string, scope: BackupScope, scopeVersion?: string) => Promise<BackupScopeSetting>
    /** The tenant's failed backup attempts, newest first. */
    failedAttempts: (tenantId: string) => Promise<FailedBackupAttempt[]>
    /** Run ids of the tenant's backups still running in this app, manual, scheduled or from the tray. */
    liveRuns: (tenantId: string) => Promise<string[]>
    onFinished: (listener: (run: { tenantId: string; storageAccountName: string }) => void) => () => void
  }
  services: {
    /** `restoring` marks a request from a restore, which may also add the restore permissions of the enabled services. */
    previewAddition: (tenantId: string, missing: readonly string[], restoring?: boolean) => Promise<PermissionAdditionPreview>
    confirmAddition: (tenantId: string, previewId: string) => Promise<PermissionAdditionResult>
    cancelAddition: (tenantId: string) => Promise<void>
    /** Requests a new token for a change Microsoft had not applied yet. Reads only. */
    recheckAddition: (tenantId: string) => Promise<PermissionAdditionResult>
    /** The tenant whose change was saved and now waits for Microsoft to apply it. */
    onAdditionWaiting: (listener: (tenantId: string) => void) => () => void
    /** The tenant's service modules that have types to back up, and what its app registration may do with each. `refresh` gets a new token, so recent consent changes show. */
    status: (tenantId: string, clientId: string, refresh?: boolean) => Promise<ServicesStatus>
    /** Turns a service module on or off for the tenant's backups. */
    setEnabled: (tenantId: string, clientId: string, id: ModuleId, enabled: boolean, confirmation?: { confirmed: true }) => Promise<ServicesStatus>
    /**
     * Sets what TenuVault asks for at setup for a service of the tenant: read access for backups, or
     * read and write access so it can also restore. Answers with the tenant's connection health,
     * which names the permissions the choice still needs.
     */
    setAccess: (tenantId: string, id: ModuleId, access: AccessLevel) => Promise<ConnectionHealthReport>
    /** Turns an opt-in area of a service on or off for the tenant's backups. Answers with the tenant's connection health. */
    setArea: (tenantId: string, id: ModuleId, area: string, enabled: boolean) => Promise<ConnectionHealthReport>
  }
  /**
   * Connection health of a connected tenant: the state of the admin's sign-in, of the Backup Reader
   * and of the storage sign-in, what each service and area may do and whether the last backup
   * proved it, and what changed. See shared/connection-health/model.
   */
  health: {
    /** What is known now, from what was observed so far. Asks Microsoft nothing. */
    report: (tenantId: string) => Promise<ConnectionHealthReport>
    /**
     * Checks the connection without any sign-in window. A page that opens gets the answer of a
     * check made within the last minute; `again` is the admin asking to check again, which always
     * asks Microsoft, also for the Backup Reader.
     */
    check: (tenantId: string, again?: boolean) => Promise<ConnectionHealthReport>
    /** Acknowledge exactly the changes of the displayed report, using its acknowledgement receipt. */
    acknowledge: (tenantId: string, receipt: string) => Promise<ConnectionHealthReport>
    /** Called with a tenant ID when what is known about that tenant changed. Returns an unsubscribe function. */
    onChanged: (listener: (tenantId: string) => void) => () => void
  }
  license: {
    trialWorkflowsConfigured: (tenantId: string) => Promise<boolean>
    trialUsage: (tenantId: string) => Promise<string | null>
    startTenantTrial: (tenantId: string) => Promise<LicenseStatus>
    tenantTrialAction: (tenantId: string, action: "extend_trial" | "end_trial" | "resume_trial" | "trial_contact" | "acknowledge", email?: string) => Promise<LicenseStatus>
    chooseCommunity: (tenantId: string) => Promise<LicenseStatus>
    status: () => Promise<LicenseStatus>
    retryTrialHealth: () => Promise<void>
    /** Refreshes every cached activation with the licensing service, so a plan or tenant quantity change shows without waiting for the next periodic check. */
    refresh: () => Promise<LicenseStatus>
    /** Saves the key and activates it for every signed-in tenant that is not licensed yet. */
    setKey: (key: string) => Promise<LicenseStatus>
    /**
     * Replaces this machine's key, for example a trial key with the paid key. The current
     * key stays active until the new one is accepted for a signed-in tenant.
     */
    replaceKey: (key: string) => Promise<LicenseStatus>
    /** Retries activation for one tenant, or for every signed-in tenant without a license. */
    retry: (tenantId?: string) => Promise<LicenseStatus>
    /** The key holder lets other admins of the tenant use the license, or stops. */
    setShared: (tenantId: string, shared: boolean) => Promise<LicenseStatus>
    /** Releases every activation of this machine and forgets the key. */
    deactivate: () => Promise<LicenseStatus>
    /**
     * Checks the license of a tenant that is being added. When the license does not cover
     * it, the new sign-in is removed and the error says why the tenant was not added.
     */
    checkNewTenant: (tenantId: string) => Promise<LicenseStatus>
    /** Releases the tenant's activation and signs out of it, when the tenant is removed from the app. */
    releaseTenant: (tenantId: string) => Promise<LicenseStatus>
    /**
     * Opens the plans page (buy), the checkout that asks for payment right away (checkout,
     * for the plan in options, Pro by default, monthly first unless interval says yearly) or the
     * customer portal (portal) in the browser. With a trial key, the checkout is created for the
     * trial's customer.
     */
    open: (target: "buy" | "checkout" | "portal", options?: { source: string; plan?: "pro" | "msp"; interval?: "monthly" | "yearly" }) => Promise<void>
    /**
     * Asks the licensing service to email a 30 day no-card Pro trial key to this address.
     * Resolves once the request was accepted; the key arrives by email.
     */
    startTrial: (email: string, options?: { source: string }) => Promise<void>
    /**
     * A TenuVault license key on the clipboard, or null. Other clipboard text and the key
     * already saved on this machine are never returned.
     */
    clipboardKey: () => Promise<string | null>
    /** Called whenever the license state changes in the main process. Returns an unsubscribe function. */
    onChanged: (listener: (status: LicenseStatus) => void) => () => void
  }
  schedules: {
    list: () => Promise<BackupSchedule[]>
    set: (schedule: ScheduleInput) => Promise<BackupSchedule[]>
    remove: (tenantId: string) => Promise<BackupSchedule[]>
    onChanged: (listener: (schedules: BackupSchedule[]) => void) => () => void
    /** Backups refused for the tenant's license, newest first. */
    refusals: (tenantId: string) => Promise<BackupRefusal[]>
    onRefusalsChanged: (listener: () => void) => () => void
  }
  backgroundLaunch: {
    status: () => Promise<BackgroundLaunchStatus>
    retry: () => Promise<BackgroundLaunchStatus>
  }
  preferences: {
    get: () => Promise<AppPreferences>
    set: (changes: Partial<AppPreferences>) => Promise<AppPreferences>
  }
  /** Customer branding of every PDF export; it applies to reports of tenants on a plan with pdfBranding. */
  pdfBranding: {
    get: () => Promise<PdfBrandingState>
    /** Rejects with a plan error when no tenant on this machine is on Pro or MSP. */
    set: (branding: PdfBranding) => Promise<PdfBrandingState>
    /** Back to the TenuVault design. */
    clear: () => Promise<PdfBrandingState>
  }
  /** Settings files: a copy of the app's settings to keep, or to set up another admin's TenuVault. */
  settingsTransfer: {
    azureStatus: (tenant: string) => Promise<import("./azure-settings").AzureLocalStatus>
    azure: (tenant: string, request: import("./azure-settings").AzureSettingsAction) => Promise<import("./azure-settings").AzureSettingsStatus>
    joinManaged: (tenant: string, appearance: AppearanceSetting) => Promise<TransferPreview>
    /** Builds the file in the main process and asks where to save it. */
    export: (options: SettingsExportOptions) => Promise<{ saved: boolean; path?: string }>
    /** Asks for a settings file and returns its preview, or null when no file was chosen. Rejects for a file that cannot be used. */
    import: (appearance: AppearanceSetting) => Promise<TransferPreview | null>
    /** The preview of a file that is still open, against the current settings. */
    preview: (importId: string, appearance: AppearanceSetting) => Promise<TransferPreview>
    /** Applies the chosen items and closes the file. */
    apply: (importId: string, itemIds: string[], appearance: AppearanceSetting) => Promise<TransferApplyResult>
  }
  /** The optional read-only Backup Reader for scheduled backups, per tenant. */
  backupReader: {
    status: (tenantId: string) => Promise<BackupReaderState>
    deliverAudit: (tenantId: string) => Promise<BackupReaderState>
    /**
     * Creates the certificate to upload (setup or renewal), or uses the chosen Windows certificate
     * or managed identity. Rejects with a plan error without Pro or MSP.
     */
    prepare: (tenantId: string, choice?: ReaderCredentialChoice) => Promise<BackupReaderState>
    /** The certificates of this user and computer that can sign for an app registration. */
    windowsCertificates: () => Promise<WindowsCertificate[]>
    /** Saves the public certificate for the setup script. */
    exportCertificate: (tenantId: string) => Promise<{ saved: boolean; fileName?: string }>
    /** Saves the setup script itself, so it can be sent to the Entra administrator as a file. */
    exportScript: (tenantId: string) => Promise<{ saved: boolean }>
    /** Checks the reader with Microsoft and records its permissions; `renewal` checks the waiting certificate. Rejects with the reason. */
    verify: (tenantId: string, clientId: string, renewal?: boolean) => Promise<BackupReaderState>
    /** Runs the confidence test (Intune read plus Azure container check) and records the result. */
    test: (tenantId: string) => Promise<BackupReaderState>
    /** Discards a renewal certificate that was not uploaded. */
    cancelRenewal: (tenantId: string) => Promise<BackupReaderState>
    /** Forgets the reader and its private key on this computer. */
    remove: (tenantId: string) => Promise<BackupReaderState>
  }
  updates: {
    status: () => Promise<UpdateStatus>
    check: () => Promise<UpdateStatus>
    /** Restart only for the build the user selected. Returns the current state if it changed. */
    install: (version: string) => Promise<UpdateStatus>
    onChanged: (listener: (status: UpdateStatus) => void) => () => void
    /** Recent release notes for the installed build's channel, with what is still unseen. */
    whatsNew: () => Promise<WhatsNewState>
    /** Records the installed version as the newest one whose notes were seen. */
    markWhatsNewSeen: () => Promise<WhatsNewState>
  }
  storage: {
    /** Synchronous so React state can be hydrated before the first render. */
    getItemSync: (key: string) => string | null
    setItem: (key: string, value: string) => Promise<void>
    removeItem: (key: string) => Promise<void>
  }
  app: {
    info: () => Promise<AppInfo>
    openExternal: (url: string) => Promise<void>
  }
  /** Setup diagnostics: asked once on the welcome screen, changed in Settings > About. */
  diagnostics: {
    status: () => Promise<SetupDiagnosticsStatus>
    /** Agrees to share. From the reminder next to an error, `step` names it, so that error is shared too. */
    consent: (where: "welcome" | "error" | "settings", step?: "setup" | "signin") => Promise<SetupDiagnosticsStatus>
    /** "Don't share" or turned off: the random ID and anything queued are deleted. */
    decline: () => Promise<SetupDiagnosticsStatus>
    /** The reminder next to a setup error was shown; it is not shown again. */
    reminderShown: () => Promise<void>
    /** Reports a setup step the renderer knows about. Nothing is kept unless the admin agreed. */
    record: (event: RendererSetupEvent) => Promise<void>
  }
  feedback: {
    /**
     * Records the snapshot of this opening in the main process: the window screenshot, app version,
     * OS, plan and the page (only a known section name is kept). Returns what the dialog shows,
     * with the opening ID, or null when a newer opening, a discard or a reload replaced it.
     */
    capture: (page?: string) => Promise<FeedbackSnapshot | null>
    /** Sends feedback with the snapshot of this opening and, when ticked, its screenshot. */
    send: (openingId: string, input: FeedbackInput) => Promise<FeedbackSendResult>
    /** Drops the snapshot of this opening and its screenshot. */
    discardCapture: (openingId: string) => Promise<void>
  }
  documentation: import("./documentation").DocumentationBridge
  reports: {
    /** Generates a PDF of an OpenIntuneBaseline report in the main process and asks where to save it. */
    savePdf: (report: ReportPayload, fileName: string) => Promise<{ saved: boolean; path?: string }>
    /** Asks where to save an export and writes it: CSV, JSON or text as UTF-8, a PDF as base64. The extension of `fileName` picks the format. */
    saveFile: (data: string, fileName: string, encoding?: "utf8" | "base64") => Promise<{ saved: boolean; path?: string }>
  }
  disclaimer: {
    /** Records that the admin accepted the current disclaimer for these tenants. */
    accept: (tenantIds: string[]) => Promise<void>
  }
  /** Guarded MCP actions waiting for the admin's in-app confirmation, plus MCP screen setup. */
  mcp: {
    pendingActions: () => Promise<McpPendingActionView[]>
    resolveAction: (actionId: string, decision: "approve" | "deny", planHash?: string) => Promise<void>
    /** Re-checks disclaimer and Graph scopes for one pending action in main. */
    refreshActionGates: (actionId: string) => Promise<McpPendingActionView[]>
    onPendingAction: (listener: (actions: McpPendingActionView[]) => void) => () => void
    /** Everything the MCP screen renders: settings, client cards, repair list, activity, pending approvals. */
    getScreenState: () => Promise<McpScreenState>
    /** Applies a settings patch in main (Pro-gated when enabling) and returns the fresh screen state. */
    setSettings: (patch: McpSettingsPatch) => Promise<McpScreenState>
    /** One-click client setup. Only the client id crosses IPC; main pins the bridge path and any deeplink. */
    installClient: (clientId: McpClientId) => Promise<McpInstallResult>
    uninstallClient: (clientId: McpClientId) => Promise<McpInstallResult>
    /** Rewrites every drifted client entry to the current bridge path. */
    repairClients: () => Promise<McpInstallResult[]>
    /** Saves a Claude Desktop `.mcpb` bundle for this OS and architecture where the admin chooses. */
    exportMcpb: () => Promise<{ saved: boolean; path?: string }>
    /** Runs the bridge `--self-test` end-to-end check. */
    selfTest: () => Promise<McpSelfTestResult>
    /** Copies the Advanced HTTP token in main. The token itself never crosses IPC. */
    copyAdvancedHttpToken: () => Promise<boolean>
    /** Replaces the Advanced HTTP token and returns the fresh screen state (without the token). */
    rotateAdvancedHttpToken: () => Promise<McpScreenState>
    /** Compact state for the sidebar status dot. */
    status: () => Promise<McpSidebarStatus>
    onActivity: (listener: (entry: McpActivityView) => void) => () => void
    onStatusChanged: (listener: (status: McpSidebarStatus) => void) => () => void
  }
}

/** Plan failures cross the preload boundary as data, then become renderer errors. */
export type TenuVaultPreloadBridge = Omit<TenuVaultBridge, "auth" | "license" | "schedules" | "pdfBranding" | "backupReader" | "appSources"> & {
  appSources: Omit<TenuVaultBridge["appSources"], "restore"> & {
    restore: (...args: Parameters<TenuVaultBridge["appSources"]["restore"]>) => Promise<Awaited<ReturnType<TenuVaultBridge["appSources"]["restore"]>> | PlanIpcError>
  }
  backupReader: Omit<TenuVaultBridge["backupReader"], "prepare" | "verify" | "test"> & {
    prepare: (tenantId: string, choice?: ReaderCredentialChoice) => Promise<BackupReaderState | PlanIpcError>
    verify: (tenantId: string, clientId: string, renewal?: boolean) => Promise<BackupReaderState | PlanIpcError>
    test: (tenantId: string) => Promise<BackupReaderState | PlanIpcError>
  }
  pdfBranding: Omit<TenuVaultBridge["pdfBranding"], "set"> & {
    set: (branding: PdfBranding) => Promise<PdfBrandingState | PlanIpcError>
  }
  auth: Omit<TenuVaultBridge["auth"], "signIn"> & {
    signIn: (tenant: string, clientId: string, options?: { loginHint?: string; wizard?: boolean; expectedTenant?: string }) => Promise<SignedInAccount | PlanIpcError>
  }
  license: Omit<TenuVaultBridge["license"], "checkNewTenant"> & {
    checkNewTenant: (tenantId: string) => Promise<LicenseStatus | PlanIpcError>
  }
  schedules: Omit<TenuVaultBridge["schedules"], "set"> & {
    set: (schedule: ScheduleInput) => Promise<BackupSchedule[] | PlanIpcError>
  }
}
