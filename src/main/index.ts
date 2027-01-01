import { readHistorySnapshots } from "../portal/app/api/restore-preview/route"
import { safetyWorkloads } from "./managed-backup/safety"
import { executionMetadata } from "./api/execution-metadata"
import { auditFacts, saveCloudLink } from "./api/audit-coverage"
import { auditedSetter, auditChange, auditGateOperation, operationAudit } from "./api/operation-audit"
import { failWorker } from "./managed-backup/entry"
import { saveRecoveryIndex, saveServiceKey } from "./managed-backup/export"
import { launchWorker } from "./managed-backup/launch"
import { folderTarget, s3ErrorMessage } from "./managed-backup/targets"
import { recoveryIndex, reviewStoredCopy } from "./managed-backup/copies"
import { parseRecoveryIndex, readRecoveryIndex } from "./managed-backup/recovery-index"
import { AccessGate, namedTenants, requestWorkloads, resolvePrincipal, serviceMode } from "./managed-backup/gate"
import { requiresRestore, rules } from "./managed-backup/rules"
import { sharedHistory } from "./managed-backup/history"
import { ACCESS_ERRORS, can, WORKLOADS, type Assignment, type ManagedChannel } from "../shared/managed-access"
import { historySession, managedRequest, ManagedConnections, submitDesktopAudit } from "./managed-backup/client"
import { parseBackupName } from "../shared/intune/backup-names"
import { BlobWriter } from "./backup/blob-writer"
import { writeStagingRecord, type StagingHold } from "./backup/copy-staging"
import { DesktopCopies, checkedS3, copyHoldAlerts, copyRequestTenant, sameCopyLocation, visibleCopyStatus } from "./managed-backup/desktop"
import { copyDestinations, copyLabel, unfinishedCopies, type CopyAction, type CopyLocation, type ManagedAction } from "../shared/managed-backup"
import { resolveBundledMcpBridgePath, type McpBridgeChannelName } from "./mcp/bridge-path"
import { mcpIsAllowedInstallDeeplink } from "./mcp/client-detect"
import { mcpDefaultExecFileRunner, mcpIsSupportedClientId } from "./mcp/client-install"
import { McpClientSetupService } from "./mcp/client-service"
import { nativeMcpOwnerVerification } from "./mcp/owner-verification"
import { McpActivity } from "./mcp/activity"
import { createMcpActionReview, mcpToView } from "./mcp/action-review"
import { mcpActionToolsRoute } from "./mcp/action-tools-route"
import { mcpMissingScopesForFolders } from "./mcp/restore-guards"
import { canExecuteMcpAction, readMcpConfig, sharedMcpTenants, signedInMcpTenants } from "./mcp/config"
import { PendingActionQueue, type McpPendingAction } from "./mcp/pending-actions"
import { mcpBackupRoute } from "./mcp/read-backup-route"
import { McpRouteAdapter } from "./mcp/route-adapter"
import { LocalMcpServer } from "./mcp/server"
import { createMcpActionExecutor, registerMcpTools } from "./mcp/tools"
import { WATCHER_ALERTS_SCHEMA } from "../shared/notifications/alerts"
import { stagedPackActions } from "./auth/staged-pack-actions"
import { discoverAzureResources } from "../shared/azure-discovery"
import { ORGANIZATIONS, resolveOnboardingTenant } from "./auth/onboarding-tenant"
import { START_NOW_REMOVED_REASON, TENUVAULT_APP_UNAVAILABLE, TENUVAULT_CLIENT_ID } from "../shared/tenant-connection"
import { WizardSignIn, wizardChoice, wizardFailure } from "./auth/wizard-sign-in"
import { PackConsentFlow } from "./auth/pack-consent"
import { ConnectionSwitchError } from "./auth/switch-failure"
import { admittedPermissionPacks, APPLICATION_METADATA_RESTORE_PACK, AZURE_STORAGE_PACKS, tenantPermissionPacks, resourcePackScopes, resourceScopes, isPackWriteScope, missingPackScopes, type PermissionPack } from "../shared/services/permission-packs"
import { syncWatcherAlerts } from "./features/notifications/service"
import type { AuditWatchRecord } from "./features/notifications/model"
import { DOMAINS } from "./features/domains"
import { backupStoragePath } from "../shared/backup-storage"
import { DirectoryRestoreStore } from "./storage/directory-restore-store"
import { privilegedRestoreEnabled } from "../shared/intune/directory-review-folders"
import { AppMetadataAccess } from "./restore/app-metadata-access"
import { DirectoryRestoreService } from "./restore/directory-service"
import { directoryRestoreRetryAppMetadataRemoval, directoryRestoreUnfinished, setDirectoryRestoreService } from "./restore/directory-dispatch"
import { IdentityRestoreService } from "./restore/service"
import { restoreSignIn } from "./restore/restore-actor"
import { RecoveryAccounts } from "./restore/safety-resolvers"
import { setObjectIdMapStore } from "./restore/object-id-map"
import { restoreSafetyRoutes } from "./restore/routes"
import { setIdentityRestorePreviews, setIdentityRestoreDispatch } from "./restore/dispatch"
import { importLargeArchive, reviewLargeArchive, saveArchiveResponse } from "./backup/large-archive"
import { AddPermissionsFlow, permissionAdditionScopes, signInForPermissionAddition, verifyPermissionAdditionToken } from "./auth/add-permissions-flow"
import { additionPermissions } from "./services/addition-permissions"
import { checkOnboardingPermissions, saveOnboardingServices } from "./services/onboarding"
import { checkpointBackupAudit, reconcileBackupAudit, recordBackupAudit } from "./backup/audit"
import { BackupRunHistory } from "./backup/run-history"
import { POST as listBackups } from "../portal/app/api/list-backups/route"
import { auditUserFromToken, AuditSink, setMainAuditSink } from "./api/audit-sink"
import { AuditContainerMissingError, AuditStorageService } from "../portal/lib/audit/storage"
import { captureMacInstaller } from "./app-backup/macos-helper"
import { authorizeMacSession, macDelivery } from "./app-backup/mac-delivery"
import { requestWindowsContent } from "./app-backup/windows-helper"
import { requireCaptureEnabled } from "./app-backup/capture-policy"
import { checkCaptureMetadata } from "./app-backup/capture-preflight"
import { restoreAppWithAudit } from "./app-backup/restore"
import { restoreDestinationPlan } from "./app-backup/restore-plan"
import { readRestoreSnapshot, sameRestoreSettings } from "./app-backup/restore-snapshot"
import { downloadCapturedContent } from "./app-backup/capture-download"
import { AppSourceService } from "./app-sources/service"
import { checkRecoveryDevice } from "./app-backup/device-check"
import { readAppBackupAccount } from "./app-backup/account"
import { appBackupClientId, appRestoreToken } from "./app-backup/sign-in"
import { readAppBackupDetails } from "./app-backup/app-details"
import { printAppDetails } from "./app-backup/print"
import { downloadAppScript } from "./app-backup/script-download"
import { appDetailsHtml } from "../shared/app-sources/details-report"
import { readAppBackupApps } from "./app-backup/inventory"
import { AppRegistrationSetup, setupLoginHint } from "./auth/app-registration-setup"
import { copySignInLink } from "./auth/sign-in-link"
import { trialBackupObserver } from "./license/usage-actions"
import { cachedTrialUsage, trialWorkflowsConfigured } from "./license/usage"
import { notifyTenantTrial, runTrialNotificationCheck } from "./license/notifications"
import { licenseStatusHandler } from "./license/status"
import { withBackupRead } from "./license/backup-reads"
import { proPair } from "./license/same-license"
import { otherTenantOfLicense } from "../shared/other-tenant-restore"
import { CommunityChoicePendingError, CommunityLimitError, withPlanError } from "../shared/plan-errors"
import { licenseBuyUrl, licenseCheckoutUrl, trialCheckoutUrl } from "./license/buy-url"
import { requestTrialKey } from "./license/trial"
import { assertArchiveFileSize, importConfirmedArchive, reviewArchive } from "./backup/archive"
import { readdir, readFile, stat, writeFile } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { pathToFileURL } from "node:url"
import { isGuid, isMicrosoftLoginUrl, sameRendererDocument } from "../shared/security"
import { rendererStorageKey, rendererStorageValue } from "./renderer-storage"
import { prepareGeneratedFile, prepareSaveFile, type PreparedFile } from "./save-file"
import { pdfBrandingFor, PdfBrandingPolicy, PdfBrandingStore, setPdfBrandingPolicy, validateBranding } from "./pdf-branding"
import { APPEARANCE_STORAGE_KEY, type AppearanceSetting } from "../shared/settings-transfer"
import { SettingsTransfer } from "./settings-transfer/service"
import { AzureSettings } from "./settings-transfer/azure"
import type { AzureSettingsAction } from "../shared/azure-settings"
import { readSettingsFile, writeSettingsFile } from "./settings-transfer/file"
import { settingsFileName } from "../shared/settings-transfer"
import { prepareOibReportFile, printHtmlToPdf } from "./report-export"
import { nativeText, setMainLanguage, setupScriptFile } from "./language"
import { known, resolveLanguage, say, sayLocale, type LanguagePreference } from "../shared/localize"
import { dialog, noticeText } from "./native-dialog"
import { app, autoUpdater as nativeUpdater, BrowserWindow, clipboard, ipcMain, nativeImage, nativeTheme, net, Notification, powerMonitor, safeStorage, session, shell } from "electron"
import { createChromiumFetch } from "./chromium-fetch"
import { ProxyAuth, ProxyPrompts, type ProxyAuthAttempt, type ProxyChallenge } from "./proxy-auth"
import { basename, dirname, join } from "node:path"
import type { ApiRequest, AppPreferences, BackupRetention, ScheduleInput, SignedInAccount } from "../shared/ipc"
import { COPY_READY, BACKUP_RUN_RECORD_FILE, INTERNAL_API_ORIGIN, LOCAL_STORAGE_PREFIX, RESOURCE_SCOPES, localStorageAccountName } from "../shared/constants"
import { parseObject, captureDownloadAudit, createAuditRecorder } from "./api/audit"
import { setAuditOutboxStore } from "../portal/lib/audit/outbox"
import { backupRoutes, surfaceTokenErrors } from "./api/desktop-routes"
import { createBridgedFetch } from "./api/fetch-bridge"
import { rejectProxyAuthResponses, withNetworkErrors } from "./api/network-error"
import { ApiHost } from "./api/host"
import { routes } from "./api/routes"
import { setAuditArchiveSaver } from "../portal/app/api/download-backup/route"
import { isFreshIdToken, AuthManager, isResourceScope, requireOwnReauthenticationClient } from "./auth/msal"
import { TenantConnections } from "./auth/tenant-connections"
import { buildPackReviewPlan, createRestoreAccessRefresh, createRestorePackVerification } from "./auth/restore-access-refresh"
import { ConnectionCapabilities } from "./auth/connection-capabilities"
import { connectionChoice, connectionCoverage } from "./auth/connection-coverage"
import { BackupEngine, verifyStorageAccess, type BackupJob } from "./backup/engine"
import { BackupScheduler, retireSharedSchedules, notifiedStatus, reportsResult, runUnattended, scheduledResult } from "./backup/scheduler"
import { runTrayBackups } from "./backup/tray-backup"
import { announceCommunityChoice, prepareScheduledCoverage, scheduledCoverage } from "./backup/schedule-prepare"
import { isCommunitySchedule } from "../shared/schedule-slots"
import { prepareScheduleInput } from "./backup/schedule-input"
import { BackgroundLaunch } from "./backup/background-launch"
import { instanceAction, isToastEmbeddingLaunch, runHeadless, scheduledRunLog } from "./backup/headless-run"
import { BackupScopes } from "./backup/scopes"
import { includedTypes, normalizeScope, type BackupScope } from "../shared/intune/scope"
import { RefusalLog, refuseUnlicensedBackup } from "./backup/refusals"
import { FailedAttemptLog, recordPlanRefusal } from "./backup/failed-attempts"
import { BACKUP_TOAST_PROTOCOL, backupToastArgument, parseBackupToastArgument, parseBackupToastArgv, parseForwardedBackupToast } from "../shared/backup-toast"
import { backupTenantLabel, navigateToBackupSchedule, notifyBackupFailure } from "./backup/notifications"
import { BackupKeys } from "./backup/keys"
import { readBackupSettings } from "./backup/settings"
import { folderToOpen, localDamageReport, localInventoryProblem } from "./backup/local-inventory"
import { labDownloadDestination, labDownloadStream, stageLabDownload, type SaveDownload } from "./backup/lab-download"
import { copyVerifiedBackups, copyLabBackups, guardLabBackupWrites, isStableBackupFolder, LAB_FOLDER_ERROR } from "./backup/lab-folder"
import { legacyAzureReader, legacyRecoveryFingerprint, registerStorageToken } from "./storage/azure-seal"
import { createArmCaller } from "./azure/arm"
import { ContainerPolicies, findStorageAccount } from "./azure/container-policy"
import { BackupReaderService, readerConfidenceRead } from "./auth/backup-reader"
import { tokenRouting } from "./auth/token-routing"
import { AppSignIn, SWEEP_MS } from "./auth/app-sign-in"
import { certificateHelper, listWindowsCertificates, signWithWindowsCertificate } from "./auth/windows-certificates"
import { managedIdentityTokens } from "./auth/managed-identity"
import { ADMINISTRATOR_NEEDED, ADMIN_SESSION_MINUTES, APP_SIGN_IN_NAME, administratorTargets, type ReaderCredentialChoice } from "../shared/app-sign-in"
import { readerSetupArguments } from "../shared/services/manifest"
// The same setup script the docs site downloads and the card copies, bundled so Save writes it exactly.
import readerSetupScript from "../../resources/New-TenuVaultBackupReader.ps1?raw"
import desktopSetupScript from "../../resources/New-TenuVaultDesktopApp.ps1?raw"
import { SETUP_SCRIPT_FILE_NAME, setupIdsFromClipboard } from "../shared/app-registration"
import { licenseKeyFromClipboard } from "./license/clipboard-key"
import { assertStorageAccountName } from "../shared/storage-account"
import { hostname } from "node:os"
import { handleLocalBlobRequest, isLocalAccount, localRoutesRunning, withRouteTenant } from "./storage/blob-emulator"
import { LocalBlobStore } from "./storage/local-blob-store"
import { setRestoreApprovalStore } from "./storage/restore-approvals"
import { setRestoreJournalStore, setRestoreJournalAuthorization, guardedRestoreJournal } from "./storage/restore-journal"
import { accountStore, connectionCache, secureCachePlugin, stageConnectionCache } from "./auth/stores"
import {
  LICENSE_API_BASE,
  LICENSE_BUY_URL,
  LICENSE_PORTAL_URL,
  LICENSE_PUBLIC_KEYS,
  LICENSE_REFRESH_MS,
} from "./license/config"
import { LicenseService } from "./license/service"
import { captureFeedbackSnapshot, FeedbackSnapshots, watchFeedbackRenderer } from "./feedback/capture"
import { feedbackContext, postFeedback, sendFeedbackDraft } from "./feedback/send"
import { knownFeedbackPage, type FeedbackSendResult, type FeedbackSnapshot } from "../shared/feedback"
import { planGuard } from "./api/plan-gates"
import { cisGuard } from "./api/cis-gate"
import { DisclaimerAcknowledgements, disclaimerGuard } from "./disclaimer"
import { migrateLegacyOibRuns, setOibFeatures, setOibStore } from "./oib/service"
import { setOibCacheDir } from "./oib/source"
import { setSettingsCatalogSource } from "./settings-catalog/catalog"
import { setFrameworkStore } from "./frameworks/workspaces"
import { internalCisBenchmarksEnabled, isAdmittedAssessStatus, setCisRemediationProvider, setCisEntitlementProvider, setFrameworkExportSaver, setInternalCisBenchmarksProvider } from "./frameworks/service"
import { setCisContentEnvOverrideAllowed, setCisContentFallbackBaseUrl, setCisContentFetch } from "./frameworks/cis-content"
import { setNativeFrameworkStore, setNativeFrameworkAuthorization, setNativeFrameworkNotifier } from "./frameworks/native"
import { savedRetentionPolicy } from "../shared/backup-retention"
import { allows, allowsSecondaryCopies, effectiveRetentionDays, PlanRequired } from "../shared/plans"
import { hasEncryptedStores, LateResultError, osCipher } from "./storage/os-cipher"
import { APP_STATE_START_OVER_BUTTON, APP_STATE_START_OVER_DETAIL, LockedStoreError, SecureStore, UnreadableStoreError, type Cipher } from "./storage/secure-store"
import { Preferences } from "./preferences"
import { AppTray } from "./tray"
import { windowChromeOptions, windowsTitleBarOverlay } from "./window-chrome"
import { checkAppAssignments } from "./app-backup/assignments"
import { readAssignmentDevice } from "./app-backup/assignment-device"
import { installedBySetup, isNightly, policyEnabled, setupDiagnosticsDisabledByPolicy, Updates, updatesDisabledByPolicy } from "./updates"
import { SetupDiagnostics } from "./setup-diagnostics/service"
import { firstLaunchProps, isNetworkFolder, rendererEvent } from "./setup-diagnostics/events"
import { firstBackupEvent, isSetupError, licenseEvent, licenseFailureEvent, signInEvent } from "./setup-diagnostics/hooks"
import { WhatsNew } from "./whats-new"
import { featureRoutes, startFeatures } from "./features"
import { comparisonReadNoticesText } from "../shared/intune/backup-read-coverage"
import { emitBackupOutcome, emitCredentialExpiring, emitDriftOutcome, emitLateBackup, emitRestoreOutcome, emitTenantCredentialsExpiring } from "./features/notifications/producers"
import { flushNotificationOutboxes } from "./features/notifications/service"

/** A scheduled slot that starts this long after its time was missed, not merely delayed by a queue. */
const LATE_SLOT_MS = 60 * 60_000
import type { FeatureDeps } from "./features/deps"
import { backupAuthorization, featureAccess, inRecovery, withRecoveryBackups } from "./features/recovery"
import { TenantRecords } from "./features/records"
import { DriftJobs, driftScanRoutes } from "./drift/jobs"
import { driftAttributionRoutes } from "./drift/attribution"
import { recoverStaging } from "./documentation/files"
import { DocumentationService } from "./documentation/service"
import { useSavedFile } from "./documentation/saved-file"
import { documentationAction } from "./documentation/errors"
import { afterScheduledBackup, alertOnBackupComparison } from "./features/reports"
import { MODULES, MODULE_BY_ID, type ModuleId } from "../shared/services/modules"
import type { PackConsentResult } from "../shared/pack-consent"
import { ModuleSettings } from "./services/settings"
import { servicesStatus } from "./services/status"
import { requireServiceAccess } from "./services/access"
import { ConnectionHealth, selectedTenant } from "./connection-health/service"

const RENDERER_STORAGE_PREFIX = "renderer."
const LOCAL_FOLDER_KEY = "backup.localFolder"

const workerMode = process.argv.includes("--managed-worker")
if (workerMode) {
  if (__TV_LAB_BUILD__) app.exit(1)
  else void launchWorker(app, LICENSE_PUBLIC_KEYS).then(() => app.exit(0), failWorker)
}

const useToastActivator = !workerMode && process.platform === "win32" && app.isPackaged && !__TV_LAB_BUILD__
const logToastActivation = useToastActivator ? scheduledRunLog(app.getPath("logs"), "backup-toast.log") : undefined
let backupToastProtocolRegistered = false
let resolveEmbeddingActivation: ((argument: string) => void) | undefined
const embeddingActivation = useToastActivator && isToastEmbeddingLaunch(process.argv)
  ? new Promise<string>(resolve => { resolveEmbeddingActivation = resolve })
  : undefined
const TOAST_ACTIVATION_TIMEOUT_MS = 5_000
if (embeddingActivation) logToastActivation?.("embedding-launch")
type BackupToastActivation = ReturnType<typeof parseBackupToastArgument>
const pendingToastActivations: BackupToastActivation[] = []
let handleToastActivation: ((activation: BackupToastActivation) => void) | undefined

function routeToastActivation(activation: BackupToastActivation): void {
  if (handleToastActivation) handleToastActivation(activation)
  else pendingToastActivations.push(activation)
}

if (__TV_LAB_BUILD__) {
  app.setName("TenuVault Lab")
  app.setAppUserModelId("com.tenuvault.desktop.lab")
  // An explicit --user-data-dir (smoke runs, screenshot scripts) keeps its own profile, as in the
  // production build, so a throwaway profile never opens the real Lab profile.
  if (!app.commandLine.hasSwitch("user-data-dir")) {
    app.setPath("userData", join(app.getPath("appData"), "TenuVault Lab"))
    app.setPath("sessionData", app.getPath("userData"))
  }
} else if (useToastActivator) {
  app.setAppUserModelId("com.tenuvault.desktop")
  app.setToastActivatorCLSID("{DA355A15-77F2-40D3-AB4C-19A7C416B97F}")
  Notification.handleActivation(details => {
    const type = details.type === "click" ? "click" : details.type === "action" ? "action" : details.type === "reply" ? "reply" : "other"
    const argument = typeof details.arguments === "string" ? details.arguments : ""
    const activation = type === "click" ? parseBackupToastArgument(argument) : undefined
    logToastActivation?.(`activation-callback type=${type} empty=${argument.length === 0} length=${argument.length} parsed=${!!activation}`)
    if (type !== "click") return
    // Keep waiting for the backup activation if an unrelated click arrives first.
    if (resolveEmbeddingActivation && !activation) return
    routeToastActivation(activation)
    if (activation) resolveEmbeddingActivation?.(backupToastArgument(activation.tenantId, activation.toastId))
  })
}

const launchedFromBackupToast = useToastActivator && instanceAction(process.argv) === "open"
  ? parseBackupToastArgv(process.argv)
  : undefined
const protocolLaunchData = launchedFromBackupToast
  ? { backupToastArgument: backupToastArgument(launchedFromBackupToast.tenantId, launchedFromBackupToast.toastId) }
  : undefined
if (launchedFromBackupToast) logToastActivation?.("protocol-launch")
// A second instance would share the encrypted stores and overwrite the first one's changes.
const shouldStart = !workerMode && (!!embeddingActivation || app.requestSingleInstanceLock(protocolLaunchData))
if (shouldStart && launchedFromBackupToast) routeToastActivation(launchedFromBackupToast)
if (!workerMode && !shouldStart) app.exit(0)

// Route code that calls its own API (audit logging) builds URLs from this origin.
process.env.NEXT_PUBLIC_APP_URL = INTERNAL_API_ORIGIN

let saveLabDownload: SaveDownload | undefined
let mainWindow: BrowserWindow | null = null
let getWindowAppearance = (): AppearanceSetting => "system"
/** Set when the app should really exit instead of hiding in the tray. */
let quitting = false
/** Started by the operating system at login: stay in the tray until opened. */
let headless = workerMode || instanceAction(process.argv) === "tick"
const startedHidden = headless || process.argv.includes("--hidden") || app.getLoginItemSettings().wasOpenedAtLogin
let openRequested = false
let tickRequested = false
let startInteractive: (() => void) | undefined
let pendingBackupSchedule: string | undefined
let tickScheduler: (() => void) | undefined
let closedAppBackupsActive = false
let logScheduledRun: ReturnType<typeof scheduledRunLog> | undefined

/** The encryption of the stores. Only a development build runs without the operating system's. */
async function storeCipher(): Promise<{ cipher: Cipher; encrypted: boolean }> {
  try {
    // Linux without a credential store, or one that refused: "v10" data uses a key anyone can look up.
    const linux = process.platform === "linux"
    if (linux && safeStorage.getSelectedStorageBackend() === "basic_text") throw new LockedStoreError()
    return { cipher: await osCipher(safeStorage, linux ? "v10" : undefined), encrypted: true }
  } catch (error) {
    // Without encryption, an encrypted profile would look unreadable and the app would offer to start over.
    if (app.isPackaged || error instanceof LateResultError || hasEncryptedStores(app.getPath("userData"))) throw error
    console.warn("[storage] OS encryption unavailable, storing data unencrypted (development only).", error)
    return { cipher: { encrypt: (text) => Buffer.from(text, "utf8"), decrypt: (data) => data.toString("utf8") }, encrypted: false }
  }
}

/**
 * Tells a waiting user why TenuVault closes when the credential store refused access. Not after a start
 * in the background: the message would keep the app running, and scheduled runs would leave it to that app.
 */
function reportLockedStore(error: unknown): void {
  if (error instanceof LockedStoreError && (!startedHidden || openRequested)) dialog.showErrorBox("TenuVault cannot unlock its saved data.", error.message)
}

/**
 * Opens an encrypted store. If it cannot be decrypted (for example because another user saved
 * it), the user chooses between quitting, so nothing is lost, and starting over.
 * `startOver` says what starting over means for this store; the default fits the stores
 * that hold sign-ins and the license.
 */
function openStore(filePath: string, cipher: Cipher, startOver = "your saved data is kept as a backup, and you sign in to your tenants and activate your license again.", startOverButton = "Start over", onStartOver?: () => void): SecureStore | null {
  const store = new SecureStore(filePath, cipher)
  try {
    store.open()
    return store
  } catch (error) {
    if (!(error instanceof UnreadableStoreError)) throw error
    if (headless) throw error
    console.error("[storage]", error)
    const choice = dialog.showMessageBoxSync({
      type: "error",
      title: "TenuVault",
      message: "TenuVault cannot unlock its saved data.",
      detail:
        process.platform === "darwin"
          ? `The data may have been saved with another Keychain, for example that of another macOS user. Start the app as that user, or start over: ${startOver}`
          : `The data may have been created by another Windows user. Start the app as that user, or start over: ${startOver}`,
      buttons: ["Quit", startOverButton],
      defaultId: 0,
      cancelId: 0,
    })
    if (choice !== 1) return null
    console.warn(`[storage] Moved unreadable store to ${store.moveAside()}`)
    onStartOver?.()
    return store
  }
}

/** Answers proxy sign-in challenges once the encrypted store is open (set in bootstrap). */
let proxyAuth: ProxyAuth | null = null
const NO_PROXY_AUTH: ProxyAuthAttempt = { login: () => Promise.resolve(null), responded: () => {} }

/** Answers a proxy challenge Electron reports without its request; server challenges keep the default cancel. */
function answerProxyLogin(id: string, authInfo: ProxyChallenge, callback: (username?: string, password?: string) => void): void {
  void (proxyAuth?.attemptFor(id) ?? NO_PROXY_AUTH).login(authInfo).then(
    (answer) => (answer ? callback(answer.username, answer.password) : callback()),
    () => callback(),
  )
}

/**
 * Requests to Microsoft, Azure and licensing use Chromium's network stack, which follows the
 * system proxy (including PAC) and certificate store. Node's fetch uses neither, so behind a
 * corporate proxy or HTTPS inspection it fails with "fetch failed". It is built on net.request
 * because net.fetch cancels every authentication challenge, so a proxy that asks for a sign-in
 * (HTTP 407) gets one here (see proxy-auth.ts). A 407 that is still left is thrown as proxy
 * authentication, so the error guidance names it.
 */
const chromiumFetch: typeof fetch = rejectProxyAuthResponses(createChromiumFetch((options) => net.request(options), () => proxyAuth?.attempt() ?? NO_PROXY_AUTH))

async function bootstrap(): Promise<void> {
  const startedScheduled = headless
  if (startedScheduled) {
    app.dock?.hide()
    logScheduledRun = scheduledRunLog(app.getPath("logs"))
    logScheduledRun("Run started")
  }
  const pendingRunWork = new Set<Promise<unknown>>()
  const finishRunWork = (work: Promise<unknown>) => {
    if (!headless) return
    pendingRunWork.add(work)
    void work.then(() => pendingRunWork.delete(work), () => pendingRunWork.delete(work))
  }
  const showBackupNotice = (notice: Notification) => {
    if (headless) {
      // Give Electron time to hand the notification to the OS before exiting.
      finishRunWork(new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); resolve() }
        const timer = setTimeout(finish, 3_000)
        notice.once("show", finish)
        notice.once("failed", finish)
      }))
    }
    notice.show()
  }
  /** Title and body in the language of the interface. A tenant name in them is never translated. */
  const notifyAndOpen = (title: string, body: string) => {
    if (!Notification.isSupported()) return
    const notice = new Notification({ title, body })
    notice.on("click", showWindow)
    showBackupNotice(notice)
  }
  // The saved choice is encrypted, so a store that cannot be opened reports it in the system language.
  const languageOf = (preference: LanguagePreference = "system") =>
    preference === "system" ? resolveLanguage(app.getLocale()) : preference
  const useLanguage = (preference?: LanguagePreference) =>
    setMainLanguage(languageOf(preference)).catch((error: unknown) => console.warn("[language]", error))
  await useLanguage()
  const { cipher, encrypted } = await storeCipher()
  const userData = app.getPath("userData")
  // Starting over empties the app store, but the install is not new: it is never asked about setup diagnostics.
  let startedOver = false
  const appStore = openStore(join(userData, "app-state.bin"), cipher, APP_STATE_START_OVER_DETAIL, APP_STATE_START_OVER_BUTTON, () => { startedOver = true })
  const tokenStore = appStore && openStore(join(userData, "token-cache.bin"), cipher)
  // Records of the review, evidence and change workflows, kept apart so the app state stays small.
  const workspaceStore = tokenStore && openStore(join(userData, "workspace.bin"), cipher, "your saved review records (baselines, promotions and health reviews) are kept as a backup copy and start empty. Tenant access and your license are not affected.")
  // Drift results are large and rewritten on every scan, so they do not share a file with the records.
  let driftStore: SecureStore | undefined
  if (!appStore || !tokenStore || !workspaceStore) {
    app.quit()
    return
  }
  // Read before anything writes: only an install without any saved state is asked about setup diagnostics.
  const freshInstall = appStore.keys().length === 0 && !startedOver
  const schedulesReady = retireSharedSchedules(appStore)

  // Proxy sign-ins: asked once per proxy in the window, remembered in the encrypted store
  // (for this session only without OS encryption).
  const proxyPrompts = new ProxyPrompts((prompts) => {
    mainWindow?.webContents.send("proxy:prompts", prompts)
    if (prompts.length && !mainWindow?.isVisible() && Notification.isSupported()) {
      const notice = new Notification(noticeText({ title: "Your proxy asks TenuVault to sign in", body: "Open TenuVault to enter the proxy credentials." }))
      notice.on("click", () => showWindow())
      notice.show()
    }
  })
  proxyAuth = new ProxyAuth({
    store: appStore,
    persist: encrypted,
    prompt: (request) => headless ? Promise.resolve(null) : proxyPrompts.ask(request),
    onChange: () => mainWindow?.webContents.send("proxy:savedChanged"),
  })
  const savedProxyAuth = proxyAuth
  handleTrusted("proxy:pending", () => proxyPrompts.pending())
  handleTrusted("proxy:answer", (_event, id: unknown, answer: unknown) => proxyPrompts.answer(id, answer))
  handleTrusted("proxy:saved", () => savedProxyAuth.list())
  handleTrusted("proxy:forget", async () => {
    savedProxyAuth.forget()
    // Chromium keeps accepted credentials for the session; clear them so the next challenge asks.
    await session.defaultSession.clearAuthCache().catch((error: unknown) => console.warn("[proxy] Could not clear the sign-in cache:", error))
    return savedProxyAuth.list()
  })

  // App sign-in: tenants that read with their Backup Reader instead of an admin's session. Set once the reader exists.
  let appSignIn: AppSignIn | undefined
  const readsWithApp = (tenantId: string) => appSignIn?.active(tenantId) === true
  let onMcpSignOut: ((tenantId: string) => void) | undefined
  let onReportAccountChange: ((tenantId: string) => void) | undefined
  const notifyAccountChange = (tenantId: string) => {
    onReportAccountChange?.(tenantId)
    // Sign-out removes the account before MSAL finishes clearing its cache. Invalidate all pending
    // observations now, including the reader's, even when that later cache operation fails.
    if (!accounts.get(tenantId)) {
      // With app sign-in on, reading goes on without the admin, for this window and for MCP clients.
      if (readsWithApp(tenantId)) health.connectionsChanged(tenantId)
      else {
        health.signedOut(tenantId)
        onMcpSignOut?.(tenantId)
      }
    } else health.connectionsChanged(tenantId)
    mainWindow?.webContents.send("auth:accountsChanged", tenantId)
  }
  // MSAL token traffic goes through the bridged fetch, which is only created below (it needs
  // the license and token plumbing that auth feeds). AuthManager is handed this late-bound
  // delegate instead: it is first used for a sign-in, long after bootstrap assigns the bridge.
  // Token requests must stay on the bridge, which license-checks them and registers storage
  // tokens there; calling Chromium directly would skip both.
  let bridgedFetchImpl: typeof fetch | null = null
  const bridgedFetchLater: typeof fetch = (input, init) => {
    if (!bridgedFetchImpl) throw new Error("TenuVault is still starting. Try again in a moment.")
    return bridgedFetchImpl(input, init)
  }
  const cache = connectionCache(appStore, tokenStore)
  const stagedWizardProof = new Map<string, { idToken: string; clientId: string }>()
  const connections = new TenantConnections({
    store: appStore,
    legacyCache: tokenStore,
    signIn: {
      tenuvaultApp: async (tenant, clientId) => {
        const packs = await consentPlan(tenant)
        if (!packs) throw new ConnectionSwitchError("unavailable", TENUVAULT_APP_UNAVAILABLE)
        const signature = JSON.stringify(packs)
        const staged = stageConnectionCache(cache, clientId)
        const account = await auth.stageTenuVaultSignIn(tenant, staged.plugin, packs)
        if (JSON.stringify(await consentPlan(tenant)) !== signature) {
          throw new ConnectionSwitchError("conflict", "The permission packs changed during sign-in. Review them and try again.")
        }
        return { ...account, cacheWrites: staged.cacheWrites }
      },
      ownApp: async (tenant, clientId) => {
        const staged = stageConnectionCache(cache, clientId)
        return { ...(await auth.stageSignIn(tenant, clientId, staged.plugin)), cacheWrites: staged.cacheWrites }
      },
    },
    coverage: (tenant, method, accessToken, graphScopes, grantedScopes) => connectionCoverage(moduleSettings.get(tenant), method, accessToken, graphScopes, grantedScopes),
    backupCoverage: (tenant, method, accessToken, graphScopes, grantedScopes) => connectionCoverage(moduleSettings.get(tenant), method, accessToken, graphScopes, grantedScopes, true),
    beforeSwitch: (tenant, clientId) => license.rememberOrganizationClient(tenant, clientId),
    available: method => method === "tenuvaultApp" ? license.tenuvaultAppEnabled(true) : Promise.resolve(true),
  })
  connections.migrate()
  const accounts = accountStore(appStore, notifyAccountChange, tenant => {
    const record = connections.get(tenant)
    return !!record && record.method === "tenuvaultApp"
  })
  const capabilities = new ConnectionCapabilities(
    tenant => connections.get(tenant), tenant => admittedPacks(tenant),
    fresh => license.tenuvaultAppEnabled(fresh), () => license.connectMethodEnabledNow("tenuvaultApp"),
    tenant => refreshRestoreAccess(tenant),
  )
  const auth: AuthManager = new AuthManager({
    fetch: bridgedFetchLater,
    cachePlugin: (clientId) => secureCachePlugin(cache, clientId),
    authorizeInteractive: tenant => capabilities.requireInteractive(tenant),
    sharedScopes: async (tenant, scope, freshHealth) => {
      if (!await license.tenuvaultAppEnabled(freshHealth)) throw new Error(TENUVAULT_APP_UNAVAILABLE)
      const connection = connections.get(tenant)
      if (connection?.method !== "tenuvaultApp") throw new Error("Choose TenuVault app for this tenant first.")
      const resource = scope === RESOURCE_SCOPES.graph ? "graph" : scope === RESOURCE_SCOPES.storage ? "storage" : scope === RESOURCE_SCOPES.management ? "management" : null
      if (!resource) throw new Error("This Microsoft resource has no TenuVault permission pack.")
      const selected = resourcePackScopes(admittedPacks(tenant), resource)
      const scopes = resource === "graph" ? selected.filter(scope => connection.graphScopes?.includes(scope)) : selected
      if (!scopes.length) throw new Error("Review the permissions in Settings > Sign-in.")
      return resourceScopes(resource, scopes)
    },
    authorizeConnection: (tenant, client, scope) => capabilities.requireConnection(tenant, client, scope),
    authorizeSilentToken: (tenant, client, scope) => capabilities.requireConnectionEnabled(tenant, client, scope),
    authorizeIssuedToken: (tenant, client, scope, result) => capabilities.requireIssuedToken(tenant, client, scope, result.accessToken, result),
    openBrowser: (url) => {
      if (headless) return Promise.reject(new Error("Open TenuVault and sign in again."))
      if (!isMicrosoftLoginUrl(url)) {
        console.warn("[auth] Refused to open a sign-in URL that is not on the Microsoft login host.")
        return Promise.resolve()
      }
      return shell.openExternal(url)
    },
    accountStore: accounts,
  })

  // Every tenant is licensed on its own: its first use activates it with the licensing
  // service (see license/service.ts), later uses verify the cached token offline.
  const signedInTenants = () => [...new Set([...auth.accounts().map((account) => account.tenantId), ...connectedTenantIds().map((id) => id.toLowerCase()).filter(readsWithApp)])]
  const currentLicenseStatus = () => {
    const status = license.status(signedInTenants())
    announceCommunityChoice(appStore, Boolean(status.communityChoicePendingTenantIds?.length), () => {
      notifyAndOpen(say("Choose your Community tenant"), say("Open TenuVault and choose which tenant continues on Community to resume its backups."))
    })
    return status
  }
  let syncMcpListener: (() => void) | undefined
  const pushLicense = () => {
    const status = currentLicenseStatus()
    mainWindow?.webContents.send("license:changed", status)
    syncMcpListener?.()
  }
  const license = new LicenseService({
    store: appStore,
    // Without OS encryption the key is kept in memory only, never written in plaintext.
    persist: encrypted,
    publicKey: LICENSE_PUBLIC_KEYS,
    apiBase: LICENSE_API_BASE,
    appVersion: app.getVersion(),
    // The ID token proves the tenant for organization license sharing; its audience is
    // the app registration the tenant is signed in with.
    idToken: async (tenantId) => {
      const staged = stagedWizardProof.get(tenantId)
      if (!staged) return auth.getIdToken(tenantId)
      return isFreshIdToken(staged.idToken) ? staged.idToken : null
    },
    clientId: (tenantId) => stagedWizardProof.get(tenantId)?.clientId ?? accounts.get(tenantId)?.clientId ?? null,
    ownClientId: (tenantId) => {
      const connection = connections.get(tenantId)
      return connection ? connection.ownClientId ?? null : accounts.get(tenantId)?.clientId ?? null
    },
    // Keep licensing outside the local API/storage bridge below.
    fetch: chromiumFetch,
    onChange: pushLicense,
    initialTenantIds: (() => {
      try { return (JSON.parse(appStore.get(`${RENDERER_STORAGE_PREFIX}tenuvault_tenants`) ?? "[]") as Array<{ credentials?: { tenantId?: string } }>).flatMap(t => t.credentials?.tenantId ? [t.credentials.tenantId] : []) }
      catch { return [] }
    })(),
    connectedTenantIds: () => connectedTenantIds(),
  })
  const checkTrialNotifications = () => runTrialNotificationCheck(() => license.notifyTrials((tenantId, ended, end, canExtend, plan) => notifyTenantTrial(tenantProfile(tenantId)?.name ?? "this tenant", ended, () => { showWindow(); return mainWindow }, end, canExtend, plan)))
  const tallyBackup = trialBackupObserver((tenant, feature) => license.recordTrialUsage(tenant, feature))
  const prepareCoverage = prepareScheduledCoverage(license)
  // License check of the fetch bridge and the backup engine; a rollback in progress may use a
  // tenant whose license ended, and its backup keeps every older backup (features/recovery.ts).
  // tokenFor and preferences are declared below; they are only called once the app runs.
  const backupAccess = backupAuthorization({
    license,
    tokenFor: (tenantId, clientId, scope, forceRefresh) => tokenFor(tenantId, clientId, scope, forceRefresh),
    // Community keeps 30 days of history; Pro and Enterprise keep what the admin chooses (0 keeps everything).
    retentionDays: (tenantId) => effectiveRetentionDays(preferences.get().retentionDays, license.plan(tenantId)),
  })
  const { authorizeTenant } = backupAccess
  const managedExecutable = app.isPackaged ? join(process.resourcesPath, "managed", "TenuVault.Service.exe")
    : join(app.getAppPath(), "out", "helper", "managed", "TenuVault.Service.exe")
  const serviceCopyKey = (id: string, folder: string, instance?: string) =>
    "audit.serviceCopy." + id + "." + createHash("sha256").update(folder + (instance ?? "")).digest("hex")
  const lastServiceCopy = (id: string, instance?: string) => appStore.get(serviceCopyKey(id, localFolder(), instance))
  const managed = new ManagedConnections(appStore, managedExecutable, app.getVersion(), undefined, lastServiceCopy)
  const refreshAndRenew = () => license.refreshAll().finally(() => { void renewManaged() })
  const refreshLicenses = () => refreshAndRenew().catch((error: unknown) => console.warn("[license]", error))

  // Backups kept on this device: encrypted blob storage in a folder the admin chooses.
  const backupKeys = new BackupKeys(appStore)
  setRestoreJournalStore(appStore)
  setRestoreApprovalStore(appStore)
  const stableFolder = join(app.getPath("documents"), "TenuVault Backups")
  const labFolder = __TV_LAB_BUILD__ ? join(app.getPath("documents"), "TenuVault Lab Backups") : ""
  const guardBackupWrites = __TV_LAB_BUILD__ ? guardLabBackupWrites(stableFolder) : undefined
  if (guardBackupWrites) {
    saveLabDownload = (destination, content, signal) => labDownloadDestination(destination, guardBackupWrites)(content, signal)
    session.defaultSession.on("will-download", (event, item, contents) => {
      if (!mainWindow || contents !== mainWindow.webContents) { event.preventDefault(); return }
      const suggestedName = basename(item.getFilename())
      const done = new Promise<string>(resolve => item.once("done", (_event, state) => resolve(state)))
      const report = (error: unknown) => dialog.showErrorBox("Download could not be saved", error instanceof Error ? error.message : String(error))
      try {
        void stageLabDownload(guardBackupWrites, async path => {
          item.setSavePath(path)
          if (await done !== "completed" || !mainWindow) return
          const choice = await dialog.showSaveDialog(mainWindow, { title: "Save download", defaultPath: join(app.getPath("documents"), suggestedName) })
          if (!choice.canceled && choice.filePath) await saveLabDownload!(choice.filePath, labDownloadStream(path))
        }).catch(report)
      } catch (error) {
        event.preventDefault()
        report(error)
      }
    })
  }
  const localFolder = () => appStore.get(LOCAL_FOLDER_KEY) ?? (__TV_LAB_BUILD__ ? labFolder : stableFolder)
  const labReadOnly = (folder: string) => __TV_LAB_BUILD__ && isStableBackupFolder(folder, stableFolder)
  const labCopyKeyId = (key: Buffer) => createHash("sha256").update(key).digest("hex")
  const labCopyKeys = () => {
    const keys = backupKeys.existingKeyring()
    const pinned = appStore.get("backup.lab-copy-key")
    return pinned === null ? (keys.length === 1 ? keys : []) : keys.filter(key => labCopyKeyId(key) === pinned)
  }
  let localStore: LocalBlobStore | null = null
  const getLocalStore = () => (localStore ??= new LocalBlobStore(localFolder(), backupKeys.keyring(), undefined, guardBackupWrites))
  // The unreadable-backups warning reads inventories through its own store, so a check never shares
  // an index rebuild with a running backup or retention. Stores already coordinate through the folder.
  let checkStore: LocalBlobStore | null = null
  const getCheckStore = () => (checkStore ??= new LocalBlobStore(localFolder(), backupKeys.keyring(), undefined, guardBackupWrites))
  const backupSettings = async () => {
    const folder = localFolder()
    const settings = await readBackupSettings(folder, backupKeys)
    return __TV_LAB_BUILD__ && labReadOnly(folder) ? { ...settings, labFolderReadOnly: true, canCopyLabBackups: labCopyKeys().length > 0 } : settings
  }

  // Background requests never open a sign-in window; the renderer shows a prompt instead.
  const lastPrompt = new Map<string, number>()
  const askForSignIn = (tenantId: string, clientId: string, message: string, scope: string) => {
    const key = tenantId.toLowerCase()
    if (Date.now() - (lastPrompt.get(key) ?? 0) <= 3000) return
    lastPrompt.set(key, Date.now())
    mainWindow?.webContents.send("auth:signInRequired", { tenantId, clientId, message, scope })
  }
  const { administratorToken, appToken, personToken, readingAsApp, tokenFor } = tokenRouting({
    administrator: (tenantId, clientId, scope, forceRefresh) => auth.getAccessToken(tenantId, clientId, scope, forceRefresh),
    signedIn: (tenantId) => accounts.get(tenantId) !== null,
    readsWithApp,
    reader: (tenantId) => {
      const profile = tenantProfile(tenantId)
      return profile && backupReader.tokens({ tenantId, clientId: profile.clientId, storageAccountName: profile.storageAccountName, trigger: "manual" })
    },
    used: (tenantId) => appSignIn?.used(tenantId),
    askForSignIn: (tenantId, clientId, message, scope) => askForSignIn(tenantId, clientId, message, scope),
    registerStorageToken,
  })
  /** The app registration a tenant's requests name: the admin's sign-in, or with app sign-in the tenant's own. */
  const connectedClient = (tenantId: string) => accounts.get(tenantId)?.clientId ?? (readsWithApp(tenantId) ? tenantProfile(tenantId)?.clientId : undefined)
  /** Who acts in a tenant: the signed-in admin, or the app where nobody is signed in. */
  const actingAccount = (tenantId: string) => {
    const account = accounts.get(tenantId)
    if (account || !readsWithApp(tenantId)) return account
    const clientId = backupReader.status(tenantId)!.clientId
    return { tenantId: tenantId.toLowerCase(), clientId, username: `app:${clientId}`, name: APP_SIGN_IN_NAME }
  }

  const gate = new AccessGate({
    enabled: process.platform === "win32" && !__TV_LAB_BUILD__,
    tenants: connectedTenantIds,
    localTenants: async () => {
      try {
        return (await readdir(localFolder())).filter(name => /^tvlocal-/i.test(name)).map(name => name.slice(8))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
        throw new Error(ACCESS_ERRORS.unavailable)
      }
    },
    account: id => tenantProfile(id)?.storageAccountName,
    mode: id => serviceMode(managedExecutable, id),
    read: async id => (await managed.request(id, { action: "read" }, license.entitlementToken(id))).status,
    selection: id => moduleSettings.selection(id),
    jobTenant: job => engine.get(job)?.tenantId,
    changed: id => mainWindow?.webContents.send("backups:accessChanged", id),
    audit: (tenant, rule, scopes, refused) => {
      auditGateOperation(tenant, rule, refused)
      if (!refused) return
      const action = requiresRestore(rule) ? "restore" : rule === "backup.run" ? "backup" :
        rule === "raw.export" || rule === "recovery.key" ? "export" : rule === "history.read" ? "compare" : "settings"
      void managedRequest(managedExecutable, tenant, { action: "audit", event: {
        action, workloads: [...scopes], result: "refused",
      } }, null).catch(() => undefined)
    },
  })
  ipcAccess = gate
  const history = sharedHistory(gate, tenant => historySession(managedExecutable, tenant))
  const bridgeOptions: Parameters<typeof createBridgedFetch>[0] = {
    dispatch: (request) => host.dispatch(request),
    // Azure backups are written as plain JSON; backups sealed by earlier versions open with the device keyring.
    fetch: legacyAzureReader(withNetworkErrors(chromiumFetch), () => backupKeys.existingKeyring()),
    authorizeTenant,
    authorizeRequest: (url, input, init, tenant) => capabilities.authorizeRequest(url, input, init, tenant),
    authorizeResource: (tenant, scope) => capabilities.requireResource(tenant, scope),
    bindOwnClientCredentials: (tenant, client, scope, token, expiresIn) => capabilities.bindOwnClientCredentials(tenant, client, scope, token, expiresIn),
    handleLocalBlob: (request) => handleLocalBlobRequest(getLocalStore(), request),
    getDelegatedToken: async (tenant, clientId, scope, forceRefresh) => {
      const result = await tokenFor(tenant, clientId, scope, forceRefresh)
      return { accessToken: result.accessToken, expiresOn: result.expiresOn }
    },
  }
  const bridgedFetch = createBridgedFetch({ ...bridgeOptions, history })
  globalThis.fetch = bridgedFetch
  bridgedFetchImpl = bridgedFetch
  setNativeFrameworkAuthorization(async tenantId => {
    if (!connectedClient(tenantId)) throw new Error("Sign in to this tenant before opening framework history.")
    return license.requireEntitlement(tenantId)
  })
  const moduleSettings = new ModuleSettings(appStore)
  setRestoreJournalAuthorization(async (tenantId) => {
    const clientId = connectedClient(tenantId)
    if (!clientId) throw new Error("Sign in to this tenant before opening restore history.")
    await license.requireEntitlement(tenantId)
    const token = await tokenFor(tenantId, clientId, "https://graph.microsoft.com/.default", true)
    // One small read of a service the tenant backs up: Intune when it is on, as before.
    await requireServiceAccess(moduleSettings.selection(tenantId), (path) => bridgedFetch(`https://graph.microsoft.com/beta/${path}`, {
      headers: { Authorization: `Bearer ${token.accessToken}` }, signal: AbortSignal.timeout(15_000),
    }))
  })

  const recoveryAccounts = new RecoveryAccounts(appStore)
  const restoreConnection = async (tenant: string) => {
    const account = accounts.get(tenant)
    if (!account) throw new Error("Sign in to this tenant before restoring identity policies.")
    await license.requireEntitlement(tenant)
    const token = await administratorToken(tenant, account.clientId, "https://graph.microsoft.com/.default", true)
    return restoreSignIn(tenant, account, token)
  }
  // Read-only reconciliation of previously saved directory pages stays available after a plan ends.
  const directoryReconcileConnection = async (tenant: string) => {
    const account = accounts.get(tenant)
    if (!account) throw new Error("Sign in to this tenant before confirming saved directory restores.")
    const token = await administratorToken(tenant, account.clientId, "https://graph.microsoft.com/.default", true)
    return restoreSignIn(tenant, account, token)
  }
  // An in-place update needs the plan feature at execution as well, whatever the request said.
  const identityRestore = new IdentityRestoreService(guardedRestoreJournal(), recoveryAccounts, restoreConnection, bridgedFetch, async (tenant) => {
    // The same plan resolution as the route gate.
    const plan = await license.requireEntitlement(tenant).catch(() => null)
    if (!plan || !allows(plan, "replaceRestore")) throw new PlanRequired("replaceRestore")
  }, tenant => moduleSettings.selection(tenant))
  const directoryStore = new DirectoryRestoreStore(join(userData, "directory-restore"), cipher)
  setObjectIdMapStore(directoryStore)
  setIdentityRestorePreviews(identityRestore)
  setIdentityRestoreDispatch((tenant, request) => identityRestore.restore(tenant, request))

  // Every PDF export resolves branding per tenant here: saved branding applies only on a plan with pdfBranding.
  const pdfBranding = new PdfBrandingPolicy(
    new PdfBrandingStore(appStore, (bytes) => nativeImage.createFromBuffer(bytes)),
    (tenantId) => license.requireEntitlement(tenantId),
    () => license.status(signedInTenants()).tenants.map((tenant) => (tenant.entitled ? tenant.plan : null)),
  )
  setPdfBrandingPolicy(pdfBranding)

  // Nightly builds keep following nightlies until the admin switches back to stable.
  const preferences = new Preferences(appStore, { nightlyUpdates: isNightly(app.getVersion()) })
  await useLanguage(preferences.get().language)
  // Setup diagnostics of new installs that agree to share them, created before anything can finish a
  // backup. An unpackaged build sends only to a test endpoint.
  let diagnostics: SetupDiagnostics | undefined
  const initDiagnostics = async () => {
    diagnostics = new SetupDiagnostics({
      store: appStore,
      freshInstall,
      policy: await setupDiagnosticsDisabledByPolicy(),
      url: app.isPackaged ? `${LICENSE_API_BASE}/api/desktop-events` : process.env.TENUVAULT_DIAGNOSTICS_URL || null,
      fetch: chromiumFetch,
      envelope: { appVersion: app.getVersion(), os: process.platform, channel: isNightly(app.getVersion()) ? "nightly" : "stable" },
      firstLaunch: () => firstLaunchProps(process.getSystemVersion(), process.arch, autoUpdateManaged),
    })
    diagnostics.start()
    app.on("before-quit", () => diagnostics?.stop())
    powerMonitor.on("resume", () => diagnostics?.checkExpiry())
  }
  // OpenIntuneBaseline runs keep the IDs they created and what they replaced, so they can be undone after a restart.
  if (encrypted) setFrameworkStore(appStore)
  if (encrypted) setNativeFrameworkStore(appStore)
  // Public OpenIntuneBaseline content by commit, so packs are downloaded once rather than every session.
  setOibCacheDir(join(userData, "oib-cache"))
  // Settings Catalog names, descriptions and categories, published by the settings-catalog workflow.
  // An unpackaged build can read another URL or a local folder built by the workflow's script.
  const catalogOverride = process.env.TENUVAULT_SETTINGS_CATALOG_URL?.trim()
  setSettingsCatalogSource(app.isPackaged
    ? join(process.resourcesPath, "settings-catalog")
    : catalogOverride && !/^[a-z][a-z\d+.-]*:\/\//i.test(catalogOverride)
      ? catalogOverride
      : join(app.getAppPath(), "resources", "settings-catalog"))
  setAuditOutboxStore(encrypted ? appStore : undefined)
  // Roadmap workflow records.
  const records = new TenantRecords(workspaceStore)
  setOibStore(appStore, records)
  // Backups that failed before saving anything, counted on the Dashboard on every plan.
  const failedAttempts = new FailedAttemptLog(appStore)
  const runHistory = new BackupRunHistory(appStore)
  // Reader credentials stay in the backup engine and its audit delivery, outside delegated sign-in.
  const certificateStore = certificateHelper(app.isPackaged ? join(process.resourcesPath, "certificates", "TenuVault.Certificates.exe")
    : join(app.getAppPath(), "out", "helper", "TenuVault.Certificates.exe"))
  const backupReader = new BackupReaderService(tokenStore, {
    sources: {
      sign: (certificate, data, padding) => signWithWindowsCertificate(certificateStore, certificate, data, padding),
      managedIdentity: managedIdentityTokens(),
    },
    fetch: bridgedFetch, services: tenantId => moduleSettings.selection(tenantId),
    connectionChanged: (tenantId) => health.connectionsChanged(tenantId),
    bindToken: (tenant, client, scope, token, expiresOn) => capabilities.bindReaderToken(tenant, client, scope, token, expiresOn),
  })
  const readerScheduled = (tenantId: string) => {
    const plan = license.plan(tenantId)
    return Boolean(plan && allows(plan, "backupReader") && !connections.needsSignInMethod(tenantId))
  }
  appSignIn = new AppSignIn({
    store: appStore,
    ready: (tenantId) => {
      const reader = readerScheduled(tenantId) ? backupReader.status(tenantId) : null
      return reader?.state === "verified" && Date.parse(reader.notAfter) > Date.now()
    },
    account: (tenantId) => accounts.get(tenantId),
    signOut: (tenantId) => auth.signOut(tenantId),
    changed: () => pushLicense(),
  })
  /** Turns app sign-in off. Without an admin, the tenant is signed out from now on, for the window and for MCP clients. */
  const leaveAppSignIn = (tenantId: string) => {
    if (!appSignIn!.enabled(tenantId)) return
    appSignIn!.disable(tenantId)
    if (!accounts.get(tenantId)) notifyAccountChange(tenantId)
  }
  // Connection health: what the token checks and the backup runs of each tenant observed, and what
  // that adds up to. A check asks Microsoft for a new token without any window, so it goes straight
  // to the sign-in and not through tokenFor: a check that fails must never ask the window for a sign-in.
  const health = new ConnectionHealth({
    store: appStore,
    tenant: (tenantId) => {
      const profile = tenantProfile(tenantId)
      return profile && profile.clientId ? { clientId: profile.clientId, storage: isLocalAccount(profile.storageAccountName) ? "local" : "azure", storageId: profile.storageAccountName } : null
    },
    account: (tenantId) => accounts.get(tenantId)?.homeAccountId ?? null,
    settings: (tenantId) => moduleSettings.get(tenantId),
    token: (tenantId, clientId, resource) => auth.getAccessToken(tenantId, clientId, RESOURCE_SCOPES[resource], true),
    reader: (tenantId) => {
      const reader = backupReader.status(tenantId)
      return reader && { clientId: reader.clientId, credential: backupReader.connectionIdentity(tenantId)!, facts: { state: reader.state, notAfter: reader.notAfter, verifiedAt: reader.verifiedAt, verifiedRoles: reader.verifiedRoles, roleChange: reader.roleChange } }
    },
    readerScheduled,
    readsAsApp: readsWithApp,
    // A new token of the Backup Reader, asked for the way a scheduled backup does: only on a plan
    // that includes the reader, and after the license check. A tenant without either is not asked.
    readerToken: async (tenantId) => {
      const profile = tenantProfile(tenantId)
      if (!profile || !readerScheduled(tenantId)) return null
      const reader = backupReader.tokens({ tenantId, clientId: profile.clientId, storageAccountName: profile.storageAccountName, trigger: "scheduled" })
      if (!reader || !(await license.requireEntitlement(tenantId).then(() => true, () => false))) return null
      return reader.graph({ fresh: true })
    },
    changed: (tenantId) => mainWindow?.webContents.send("health:changed", tenantId),
  })
  const backupAuditActor = (tenantId: string) => {
    const account = actingAccount(tenantId)
    return { id: account?.username ?? "unknown", email: account?.username ?? "", name: account?.name ?? account?.username ?? "Unknown user" }
  }
  const copyStorage = ({ tenantId, storageAccountName, auth }: Pick<StagingHold, "tenantId" | "storageAccountName" | "auth">) =>
    new BlobWriter(bridgedFetch, storageAccountName, async () => {
      if (isLocalAccount(storageAccountName)) return ""
      const profile = tenantProfile(tenantId)
      if (!profile || profile.storageAccountName !== storageAccountName) throw new Error("Primary changed")
      if (auth === "delegated") return backupAccess.getToken(tenantId, profile.clientId, "https://storage.azure.com/.default")
      await license.requireEntitlement(tenantId)
      const tokens = readerScheduled(tenantId) && backupReader.tokens({ tenantId, storageAccountName, clientId: profile.clientId, trigger: "scheduled" })
      if (!tokens) throw new Error("Verify Backup Reader")
      const token = await tokens.storage()
      registerStorageToken(token, tenantId)
      return token
    })
  const copies: DesktopCopies = new DesktopCopies({
    store: appStore, keys: backupKeys, primary: localFolder, guard: guardBackupWrites,
    path: join(userData, "secondary-copies.sqlite"),
    authorize: tenant => gate.check(tenant, "config.edit", undefined, true),
    allowed: tenant => allowsSecondaryCopies(license.plan(tenant)) && !!tenantProfile(tenant),
    busy: tenant => engine.liveRuns(tenant).length > 0,
    account: tenant => tenantProfile(tenant)?.storageAccountName,
    afterDelivery: tenant => checkCopyHold(tenant, false, copies.status(tenant)),
    release: hold => writeStagingRecord(copyStorage(hold), hold, COPY_READY),
    source: intent => {
      const writer = copyStorage(intent)
      return path => writer.readArchiveBytes(path)
    },
  })
  const destinations = new Map<string, string[]>()
  const checkCopyHold = copyHoldAlerts((tenant, shared) => {
    notifyAndOpen(say("Copies are failing, retention is paused"), `${tenantProfile(tenant)?.name ?? say("This tenant")} · ${shared
      ? say("Open Storage and recovery and review Shared administration.")
      : say("Open Storage and recovery and review Secondary copies.")}`)
  })
  const deliverCopies = (tenant: string) => copies.deliver(tenant.toLowerCase()).catch(() => {
    console.warn("[secondary] Delivery pending. Check Storage and recovery.")
  })
  /** The daily window with the Windows service's policy for the same Azure account. Zero keeps everything. */
  const sharedRetentionDays = async (tenant: string, account: string, days: number): Promise<{ days: number; paused?: boolean }> => {
    const id = tenant.toLowerCase()
    if (azureSettings.follower(id, account)) return { days: 0, paused: true }
    if (process.platform !== "win32" || __TV_LAB_BUILD__) return { days }
    const governed = await gate.status(id)
    if (governed) return governed.account === account && !isLocalAccount(account)
      ? { days: governed.retentionDays ?? 0, paused: governed.stagingPending !== false || governed.running } : { days }
    const status = await managed.connectedStatus(id, license.entitlementToken(id))
    if (!status || status.account !== account) return { days }
    const paused = status.stagingPending !== false || !!status.running
    if (!status.policy) return { days, paused }
    return { days: status.policy.retentionDays ? Math.max(days, status.policy.retentionDays) : 0, paused }
  }
  const containerPolicies = new ContainerPolicies()
  // Disconnecting during a backup must not grant that run permission to delete.
  const cleanupHolds = new Map<string, "follower" | "unconfirmed">()
  const engine = new BackupEngine({
    copyConfigured: async job => {
      if (!destinations.has(job.id) || !allowsSecondaryCopies(license.plan(job.tenantId))) return false
      return await gate.canEditConfig(job.tenantId) ? true : "role-denied"
    },
    prepareCopy: run => {
      const expected = destinations.get(run.jobId)
      if (expected) copies.prepare(run, expected)
    },
    holdRetention: (tenant, job) => cleanupHolds.get(job) ?? copies.waiting(tenant, job),
    retentionRevoked: job => cleanupHolds.has(job),
    sharedRetention: async (tenant, account, days) => {
      const shared = await sharedRetentionDays(tenant, account, days)
      return shared.paused ? 0 : shared.days
    },
    containerPolicyDays: async (tenant, account, container, signal) => {
      const admin = accounts.get(tenant)
      if (!admin) return undefined
      const { clientId } = admin
      const profile = tenantProfile(tenant)
      const discoveryFetch: typeof fetch = (url, init) => fetchPendingAzure(url, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
      return containerPolicies.days({
        arm: adminArm(tenant, clientId), identity: `${admin.homeAccountId}/${clientId}`, account, container, signal,
        saved: profile?.storageAccountName === account && profile.subscriptionId && profile.resourceGroupName
          ? { subscriptionId: profile.subscriptionId, resourceGroupName: profile.resourceGroupName } : undefined,
        find: async () => findStorageAccount(discoveryFetch, await armToken(tenant, clientId), account),
      })
    },
    fetch: createBridgedFetch(bridgeOptions),
    authorizeRun: process.platform === "win32" && !__TV_LAB_BUILD__ ? (id, selection) => gate.authorizeRun(id, selection) : undefined,
    governedRetention: process.platform === "win32" && !__TV_LAB_BUILD__ ? async (id, account) => {
      if (azureSettings.follower(id, account)) return 0
      const service = await gate.status(id, true)
      if (!service) return
      if (inRecovery(id) || safetyWorkloads(id)) return 0
      await gate.check(id, "backup.run")
      if (!isLocalAccount(account) && service.account === account) {
        return service.stagingPending !== false || service.running ? 0 : service.retentionDays ?? 0
      }
    } : undefined,
    getToken: backupAccess.getToken,
    graphGrant: token => capabilities.graphGrant(token),
    wizardConnection: tenant => connections.get(tenant)?.origin === "wizard",
    services: (tenantId) => moduleSettings.selection(tenantId),
    readsAsApp: readingAsApp,
    unattendedTokens: (request) => {
      if (!readerScheduled(request.tenantId)) return null
      const reader = backupReader.tokens(request)
      if (!reader) return null
      return {
        ...reader,
        graph: async (options) => {
          await license.requireEntitlement(request.tenantId)
          return reader.graph(options)
        },
        storage: async () => {
          await license.requireEntitlement(request.tenantId)
          const token = await reader.storage()
          // Backups sealed by earlier versions are opened for the tenant of a registered storage token.
          registerStorageToken(token, request.tenantId)
          return token
        },
        // Answered from the reader's Graph token, so it is the run's first token request and gets the same check.
        excludedTypes: async () => {
          await license.requireEntitlement(request.tenantId)
          return (await reader.excludedTypes?.()) ?? []
        },
      }
    },
    retentionDays: tenant => azureSettings.follower(tenant, tenantProfile(tenant)?.storageAccountName)
      ? 0 : backupAccess.retentionDays(tenant),
    retentionTiers: () => savedRetentionPolicy(preferences.get()),
    recoveryKeyFingerprint: () => legacyRecoveryFingerprint(backupKeys.existingKeyring()),
    retentionProgress: {
      get: key => appStore.get(`backup.retention.${key}`),
      set: (key, prefix) => appStore.set(`backup.retention.${key}`, prefix),
      delete: key => appStore.delete(`backup.retention.${key}`),
    },
    // The connection is checked as a backup starts and after it ended. Neither waits for the other:
    // the backup runs whatever the check finds, and a check that fails is only an observation.
    // Whose sign-in the run reads with is noted as it starts, so its outcomes are credited to that sign-in.
    // Noted as the job is queued, with the tokens it captured, so a reader renewed during the wait is not credited.
    onQueued: (job, request) => {
      if (azureSettings.follower(job.tenantId, job.storageAccountName)) cleanupHolds.set(job.id, "follower")
      else if (headless && request?.trigger === "scheduled" && azureSettings.holdClosedAppCleanup(job.tenantId, job.storageAccountName)) {
        cleanupHolds.set(job.id, "unconfirmed")
      }
      if (!job.retryOf) {
        health.runStarted(job, request)
        try {
          const ids = copies.configs(job.tenantId).map(config => config.id)
          if (ids.length) destinations.set(job.id, ids)
        } catch { console.warn("[secondary] Check destination settings.") }
        if (!headless) void health.check(request.tenantId, "beforeBackup", { reader: job.authMode === "app-only" }).catch(() => undefined)
      }
    },
    archiveIntuneAudit: (tenantId) => license.auditLogAllowed(tenantId),
    onStarted: (job, request, tokens) => {
      runHistory.remember([job])
      checkpointBackupAudit(auditSink, job, request, tokens, backupAuditActor(job.tenantId), app.getVersion())
    },
    onOutcomes: (outcomes, request) => health.recordRun(outcomes, request),
    onToken: (runId, granted) => health.runToken(runId, granted),
    onFinished: (job, request, tokens) => {
      cleanupHolds.delete(job.id)
      if (destinations.delete(job.id)) {
        if (!job.commitUnconfirmed && job.status !== "Completed") {
          try { copies.cancelIntent(job.id) } catch { console.warn("[secondary] Check pending copies.") }
        }
        if (!headless) void deliverCopies(job.tenantId)
      }
      mainWindow?.webContents.send("backups:finished", { tenantId: job.tenantId, storageAccountName: job.storageAccountName })
      if (tokens) {
        finishRunWork(recordBackupAudit(auditSink, job, request, tokens, backupAuditActor(job.tenantId), app.getVersion())
          .catch(() => console.warn("[audit] Backup audit delivery requires attention")))
      }
      failedAttempts.finished(job, request)
      // An item-only retry keeps its audit record and refreshes the backup list.
      if (!job.retryOf) {
        // Manual backup outcomes notify here; scheduled and tray outcomes notify from the
        // scheduler path, which already suppresses repeated unreachable failures.
        if ((request.trigger ?? "manual") === "manual") void notifyBackupOutcome(job, "manual")
        // Check the Apple push certificate, VPP tokens and iOS app provisioning profiles saved by this backup.
        if (job.expiringCredentials?.length) finishRunWork(emitTenantCredentialsExpiring(featureDeps, job.tenantId, job.expiringCredentials, new Date().toISOString()).catch(() => undefined))
        // A complete backup is compared for mass change alerts, whatever started it.
        if (job.status === "Completed" && job.backupFolder && !job.failures && !/completed with \d+ warnings?/i.test(job.progressMessage)) {
          finishRunWork(alertOnBackupComparison(featureDeps, job.tenantId, job.backupFolder)
            .catch(() => console.warn("[notifications] The backup could not be compared for mass change alerts")))
        }
        // Every trigger counts, until the first backup that works.
        diagnostics?.record(firstBackupEvent(job))
        tallyBackup(job, request)
        health.runEnded(job.id)
        if (!headless) void health.check(request.tenantId, "afterBackup", { reader: job.authMode === "app-only", failed: job.status === "Failed" }).catch(() => undefined)
        if (job.authMode === "app-only") backupReader.recordRun(job.tenantId, scheduledResult(job).status, request.trigger, tokens && { registrationId: tokens.registrationId, certificate: tokens.readerCertificate })
      }
    },
  })

  const scopes = new BackupScopes(appStore)
  const signedInClient = (tenantId: string) => {
    const clientId = connectedClient(tenantId)
    if (!clientId) throw new Error("Sign in to this tenant first.")
    return clientId
  }
  const featureDeps: FeatureDeps = {
    canEditConfig: id => gate.canEditConfig(id),
    background: (id, rule, run) => gate.background(id, rule, run),
    holdAdministrator: tenantId => appSignIn!.hold([tenantId]),
    records,
    plan: (tenantId) => license.requireEntitlement(tenantId),
    proPair: (a, b) => proPair(license.status([]).tenants, a, b),
    tenant: (tenantId) => {
      const profile = tenantProfile(tenantId)
      return profile ? { tenantId: tenantId.toLowerCase(), ...profile } : null
    },
    tenants: () => connectedTenantIds(),
    actor: (tenantId) => {
      const account = accounts.get(tenantId)
      return account ? { id: account.username, name: account.name || account.username } : null
    },
    reads: readsWithApp,
    // Graph and the app's own routes; a rollback may use them under recovery authorization.
    ...featureAccess({
      license,
      records,
      signedInClient,
      tokenFor,
      personToken,
      fetch: bridgedFetch,
      dispatch: (request) => host.dispatch(request),
      tenantProfile: (tenantId) => tenantProfile(tenantId),
      authorizeWrites: (id, folders) => gate.check(id, "restore", folders?.length ? requestWorkloads({ folders }) : executionMetadata.getStore()?.intuneOnly ? ["intune"] : WORKLOADS),
      restoreAccessRecentlyVerified: tenant => restoreAccessRecentlyVerified(tenant),
      graphGrant: token => capabilities.graphGrant(token),
    }),
    // Outside the bridge: only customer-configured endpoints use it.
    externalFetch: withNetworkErrors(chromiumFetch),
    get printPdf(): FeatureDeps["printPdf"] {
      if (headless) return undefined
      return (html, options, signal) => printHtmlToPdf(html, options, (window) => new BrowserWindow(window), signal)
    },
    pdfBranding: (tenantId) => pdfBrandingFor(tenantId),
    appVersion: () => app.getVersion(),
    notify: notifyAndOpen,
    // The watcher writes heartbeat.json next to its state in the backup storage account. Only
    // its run time, error, alerts and run attribution are kept; the rest is not read.
    watcherHeartbeat: async (tenantId) => {
      const profile = tenantProfile(tenantId)
      if (!profile || isLocalAccount(profile.storageAccountName)) return { status: "missing" }
      // The name comes from renderer storage: validate it before a token goes to the host it names.
      try {
        assertStorageAccountName(profile.storageAccountName)
      } catch {
        return { status: "error", message: "The backup storage account name is not valid, so the watcher heartbeat was not read." }
      }
      const token = (await personToken(tenantId, profile.clientId, "https://storage.azure.com/.default")).accessToken
      const response = await bridgedFetch(`https://${profile.storageAccountName}.blob.core.windows.net/tenuvault-notification-state/heartbeat.json`, {
        headers: { authorization: `Bearer ${token}`, "x-ms-version": "2021-12-02" },
        signal: AbortSignal.timeout(15_000),
      })
      if (response.status === 404) return { status: "missing" }
      if (!response.ok) return { status: "error", message: `The storage account answered HTTP ${response.status} for the watcher heartbeat.` }
      // A file that exists but cannot be read says nothing about the watcher, so it is an
      // error to record, never a "no heartbeat" alert.
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
      if (!body || typeof body.runAt !== "string" || Number.isNaN(Date.parse(body.runAt))) {
        return { status: "error", message: "The watcher heartbeat file exists but has no readable run time." }
      }
      const lastError = typeof body.lastError === "string" ? body.lastError.slice(0, 300) : null
      // Which alerts the watcher runs; older runbooks write none, which reads as unknown.
      const alertsHash = typeof body.alertsHash === "string" ? body.alertsHash.slice(0, 80) : null
      const runbookVersion = typeof body.runbookVersion === "string" ? body.runbookVersion.slice(0, 20) : null
      const alertsSource = typeof body.alertsSource === "string" ? body.alertsSource.slice(0, 20) : null
      const alertsState = body.alertsState === "paused" || body.alertsState === "active" ? body.alertsState : null
      const guidOf = (value: unknown) => typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null
      const identityPrincipalId = guidOf(body.identityPrincipalId)
      const jobId = guidOf(body.jobId)
      return { status: "ok", runAt: body.runAt, lastError, alertsHash, runbookVersion, alertsSource, alertsState, supportsAlertsV2: body.watcherAlertsSchema === WATCHER_ALERTS_SCHEMA, identityPrincipalId, jobId }
    },
    withTenantConnection: (tenantId, run) => capabilities.withTenantConnection(tenantId, run),
    // The alerts the watcher reads on its next run, written next to its state (Alerts > Update watcher).
    watcherAlertsWrite: async (tenantId, text) => {
      const profile = tenantProfile(tenantId)
      if (!profile || isLocalAccount(profile.storageAccountName)) return { status: "error", message: "This tenant keeps its backups on this computer, so it has no Azure watcher to update." }
      try {
        assertStorageAccountName(profile.storageAccountName)
      } catch {
        return { status: "error", message: "The backup storage account name is not valid, so the watcher alerts were not written." }
      }
      const token = (await personToken(tenantId, profile.clientId, "https://storage.azure.com/.default")).accessToken
      const response = await bridgedFetch(`https://${profile.storageAccountName}.blob.core.windows.net/tenuvault-notification-state/alerts.json`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "x-ms-version": "2021-12-02", "x-ms-blob-type": "BlockBlob", "content-type": "application/json; charset=utf-8" },
        body: text,
        signal: AbortSignal.timeout(30_000),
      })
      if (response.ok) return { status: "ok" }
      if (response.status === 404) return { status: "error", message: "The storage account has no tenuvault-notification-state container. Run the watcher setup once, then try again." }
      if (response.status === 403) return { status: "error", message: "Your account cannot write to the watcher's state container. It needs Storage Blob Data Contributor on the backup storage account, as New-TenuVaultStorage.ps1 grants." }
      return { status: "error", message: `The storage account answered HTTP ${response.status} when the watcher alerts were written.` }
    },
    // Azure Resource Manager for the watcher setup, with the signed-in admin's token.
    // The caller only accepts ARM paths, so the token reaches no other host.
    arm: async (tenantId, request) => {
      const profile = tenantProfile(tenantId)
      if (!profile) throw new Error("Sign in to this tenant first.")
      const caller = createArmCaller({
        getToken: async () => (await tokenFor(tenantId, profile.clientId, RESOURCE_SCOPES.management)).accessToken,
        fetch: bridgedFetch,
      })
      return caller(request)
    },
    now: () => new Date(),
  }
  setOibFeatures(featureDeps)
  // Every change to a tenant waits until the admin accepted the disclaimer for that tenant.
  const disclaimer = new DisclaimerAcknowledgements(appStore)
  const checkDisclaimer = disclaimerGuard(disclaimer)
  // The internal CIS claim enables Build Kit import only; CIS Benchmarks follows the tenant's plan.
  setInternalCisBenchmarksProvider(() => license.cisInternal())
  setCisRemediationProvider((tenantId) => license.cisRemediationAllowed(tenantId))
  setCisEntitlementProvider((tenantId) => license.entitlementToken(tenantId))
  // Framework exports the main process built are saved here directly, so they never round-trip through the renderer.
  setAuditArchiveSaver((data, fileName) => saveFileWithDialog(prepareGeneratedFile(data, fileName, "utf8")))
  setFrameworkExportSaver((file) => saveFileWithDialog(prepareGeneratedFile(file.data, file.name, file.encoding)))
  setCisContentFallbackBaseUrl(LICENSE_API_BASE)
  // A packaged build sends the CIS entitlement token only to the built-in origin above.
  setCisContentEnvOverrideAllowed(!app.isPackaged)
  // Same network stack as licensing: system proxy, PAC, proxy sign-in and the OS certificate store.
  setCisContentFetch(chromiumFetch)
  const checkCis = cisGuard((tenantId) => license.entitlementToken(tenantId))
  // The pre-change backup of a rollback in progress is recovery and needs no plan (features/recovery.ts).
  // Pro restores a backup into the other tenant of its license; the rule reads the same license
  // status the restore wizard shows (shared/other-tenant-restore.ts).
  const planGate = withRecoveryBackups(planGuard(
    (tenantId) => license.requireEntitlement(tenantId).catch(() => null),
    (source, target) => otherTenantOfLicense(license.status([]).tenants, source, target),
    (tenantId) => license.auditLogAllowed(tenantId),
    (tenantId) => license.cisRemediationAllowed(tenantId),
  ))
  // Progress polls of an assessment the plan guard admitted at start read only that job, bound to
  // its tenant, so they do not stall behind a slow license refresh.
  const checkPlan = async (request: Request) => (await isAdmittedAssessStatus(request)) ? null : planGate(request)
  // Drift scans run in the background; each tenant's last result is kept in its own store, or in
  // memory for the session without OS encryption.
  const memoryResults = new Map<string, string>()
  const driftJobs = new DriftJobs({
    api: featureDeps.api,
    tenant: featureDeps.tenant,
    plan: featureDeps.plan,
    store: {
      get: key => driftStore ? driftStore.get(key) : memoryResults.get(key) ?? null,
      set: (key, value) => { if (driftStore) driftStore.set(key, value); else memoryResults.set(key, value) },
      delete: key => { if (driftStore) driftStore.delete(key); else memoryResults.delete(key) },
    },
    // When the window is not in front, a system notification says the scan finished; the app itself shows a toast.
    notify: (job) => {
      void (async () => {
        let localNotified = false
        const saved = job.status === "completed" ? driftJobs.result(job.tenantId) : null
        const scan = saved?.jobId === job.jobId ? saved : null
        const coverage = {
          unknownTypes: [...new Set([...scan?.unknownTypes ?? [], ...scan?.largeFolders ?? []])],
          legacyReadFailure: scan?.legacyReadFailure,
        }
        if (job.status === "completed" && job.summary) {
          const items = scan?.drifts.slice(0, 20).map((drift) => ({ title: `${drift.changeType}: ${drift.configName}`, detail: drift.type }))
          const result = await emitDriftOutcome(featureDeps, job.tenantId, {
            jobId: job.jobId,
            finishedAt: job.finishedAt ?? new Date().toISOString(),
            added: job.summary.added,
            modified: job.summary.modified,
            deleted: job.summary.deleted,
            ...coverage,
            items,
          }).catch(() => ({ created: 0, localCreated: false }))
          localNotified = result.localCreated
        }
        if (job.status === "cancelled" || mainWindow?.isFocused() || !Notification.isSupported()) return
        if (localNotified) return
        const tenant = tenantProfile(job.tenantId)?.name
        const compared = tenant
          ? say("The backups of {{tenant}} were compared. Click to review the drift.", { tenant })
          : say("The backups of your tenant were compared. Click to review the drift.")
        const notification = new Notification({
          title: job.status === "completed" ? nativeText("Drift scan ready") : nativeText("Drift scan failed"),
          body: job.status === "completed" ? [compared, ...comparisonReadNoticesText(coverage)].join(" ") : nativeText(job.error ?? "Open TenuVault for details."),
        })
        notification.on("click", () => {
          showWindow()
          void mainWindow?.webContents.executeJavaScript(`location.hash = ${JSON.stringify(`/portal/drift?tenant=${job.tenantId}`)}`)
        })
        notification.show()
      })()
    },
  })
  // With app sign-in on, a change asks for the admin before anything of it starts.
  const checkAdministrator = async (request: Request): Promise<Response | null> => {
    if (request.method !== "POST") return null
    const body: unknown = await request.clone().json().catch(() => null)
    if (!body || typeof body !== "object" || Array.isArray(body)) return null
    const tenant = administratorTargets(new URL(request.url).pathname.replace(/\/$/, ""), body as Record<string, unknown>).find(id => readsWithApp(id) && !accounts.get(id))
    if (!tenant) return null
    askForSignIn(tenant, tenantProfile(tenant)?.clientId ?? "", ADMINISTRATOR_NEEDED, RESOURCE_SCOPES.graph)
    return Response.json({ error: ADMINISTRATOR_NEEDED }, { status: 401 })
  }
  const host: ApiHost = new ApiHost({
    bindConnections: tenants => capabilities.bindConnections(tenants),
    holdAdministrator: tenants => appSignIn!.hold(tenants),
    beforeRoute: captureDownloadAudit,
    bindAccess: (request, body, metadata) => {
      const path = new URL(request.url).pathname.replace(/\/$/, "")
      const input = parseObject(body) ?? {}
      gate.bindAccess(path, input, metadata)
      if (metadata.trigger === "mcp") metadata.mcpGraphGrant = token => capabilities.graphGrant(token)
    },
    saveDownload: response => saveArchiveResponse(response, name => dialog.showSaveDialog(mainWindow!, { title: saveLabDownload ? "Export backup to a new file" : "Export backup", defaultPath: name, filters: [{ name: "Large backup archive", extensions: ["tar"] }] }), saveLabDownload),
    routes: {
      ...routes,
      "/api/history-snapshots": { POST: readHistorySnapshots },
      "/api/mcp/read-backup": mcpBackupRoute,
      "/api/mcp/action-tools": mcpActionToolsRoute,
      "/api/list-backups": { POST: request => listBackups(request, (tenant, account, runId) => {
        if (engine.isRunActive(tenant, account, runId)) return "running"
        if (runHistory.owns(tenant, account, runId)) return "incomplete"
      }) },
      ...backupRoutes(engine, (tenantId) => scopes.get(tenantId).scope),
      ...featureRoutes(featureDeps),
      ...driftScanRoutes(driftJobs),
      ...driftAttributionRoutes(driftJobs, featureDeps),
      ...restoreSafetyRoutes(guardedRestoreJournal(), recoveryAccounts, restoreConnection, async tenant => { await restoreConnection(tenant) }, identityRestore),
    },
    transform: surfaceTokenErrors,
    // Disabled CIS routes refuse before any licensing work. The plan comes next, so the
    // disclaimer is never accepted for a change the plan refuses anyway.
    guard: async (request, metadata) => (await gate.guard(request, metadata.trigger, metadata)) ?? (await capabilities.guard(request)) ?? (await checkCis(request)) ?? (await recordPlanRefusal(failedAttempts, request, await checkPlan(request))) ?? (await checkAdministrator(request)) ?? checkDisclaimer(request),
    onHandled: createAuditRecorder((request, metadata) => host.dispatch(request, metadata), (tenantId) => actingAccount(tenantId), (notice) => {
      void emitRestoreOutcome(featureDeps, notice.tenantId, {
        status: notice.status,
        jobId: notice.jobId,
        finishedAt: new Date().toISOString(),
        restored: notice.restored,
        failed: notice.failed,
        partial: notice.partial,
        message: notice.message,
      }).catch(() => undefined)
    }, (tenant, feature) => license.recordTrialUsage(tenant, feature)),
  })

  // Tenant profiles are kept by the renderer; scheduled backups read them from the store.
  const tenantProfile = (tenantId: string) => {
    try {
      const tenants = JSON.parse(connections.activeProfiles() ?? "[]") as Array<{
        name?: string
        domain?: string
        credentials?: { tenantId?: string; appId?: string }
        resources?: { storageAccountName?: string; subscriptionId?: string; resourceGroupName?: string; resourceGroupLocation?: string; automationAccountName?: string }
      }>
      const tenant = tenants.find((t) => t.credentials?.tenantId?.toLowerCase() === tenantId.toLowerCase())
      if (!tenant?.resources?.storageAccountName) return null
      const clientId = tenant.credentials?.appId ?? ""
      if (!clientId && !connections.needsSignInMethod(tenantId)) return null
      return {
        name: backupTenantLabel(tenant),
        defaultDomain: tenant.domain,
        clientId,
        storageAccountName: tenant.resources.storageAccountName,
        subscriptionId: tenant.resources.subscriptionId,
        resourceGroupName: tenant.resources.resourceGroupName,
        location: tenant.resources.resourceGroupLocation,
        automationAccountName: tenant.resources.automationAccountName,
      }
    } catch {
      return null
    }
  }

  // Hoisted: licence updates ask for the signed-in tenants while the app is still starting.
  function connectedTenantIds(): string[] {
    try {
      const tenants = JSON.parse(appStore!.get(`${RENDERER_STORAGE_PREFIX}tenuvault_tenants`) ?? "[]") as Array<{
        credentials?: { tenantId?: string }
      }>
      return tenants.map((t) => t.credentials?.tenantId).filter((id): id is string => Boolean(id))
    } catch {
      return []
    }
  }

  const packFeatures = (tenant: string) => {
    const profile = tenantProfile(tenant)
    const watch = records.list<AuditWatchRecord>(DOMAINS.notificationAuditWatch, tenant)[0]
    return {
      azure: Boolean(profile?.storageAccountName && !profile.storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)),
      audit: Boolean(watch?.conditionalAccess?.enabled && !watch.externalWatcher),
    }
  }
  /** The packs the tenant's sign-in asks for: backup, and restore only at the level the admin chose. */
  const currentPacks = (tenant: string) => tenantPermissionPacks(connectionChoice(moduleSettings.get(tenant)), packFeatures(tenant))
  /** The packs its tokens and writes may use: also the restore packs the TenuVault app already holds. */
  const admittedPacks = (tenant: string) => admittedPermissionPacks(connectionChoice(moduleSettings.get(tenant)), packFeatures(tenant), connections.get(tenant)?.graphScopes)
  const consentPlan = async (tenant: string) => {
    // Tenants connected before 0.6 can switch too: the switch adopts them first.
    if (!isGuid(tenant) || !tenantProfile(tenant) || !connections.get(tenant) || !await license.tenuvaultAppEnabled(true)) return null
    return currentPacks(tenant)
  }
  const connectedPackActions = (tenant: string) => {
    const staged = stageConnectionCache(cache, TENUVAULT_CLIENT_ID)
    const stored = accounts.get(tenant)
    const account = stored?.clientId === TENUVAULT_CLIENT_ID ? stored : null
    const ensureSameAccount = () => {
      if (accounts.get(tenant)?.homeAccountId !== stored?.homeAccountId) {
        throw new ConnectionSwitchError("wrong_account", "The sign-in changed. Check permissions again.")
      }
    }
    let browserAccountVerified = false
    return {
      saveVerifiedCache: () => {
        if (!account || !browserAccountVerified) return
        ensureSameAccount()
        for (const [key, value] of Object.entries(staged.cacheWrites())) cache.set(key, value)
      },
      signInForPack: async (id: string, pack: PermissionPack, checkOnly: boolean) => {
        ensureSameAccount()
        await auth.signInForPack(id, staged.plugin, pack, checkOnly, account?.homeAccountId, () => { browserAccountVerified = true }, account?.username)
        ensureSameAccount()
      },
      recheck: async (_id: string, pack: PermissionPack) => {
        ensureSameAccount()
        if (!account) throw new ConnectionSwitchError("sign_in_required", "Microsoft needs you to sign in. Select Sign in to continue.")
        await auth.silentPackCheck(account, staged.plugin, pack)
        ensureSameAccount()
      },
    }
  }
  const {
    packForService: restorePackForService, save: saveVerifiedRestorePack, verify: verifyRestorePack,
    recentlyVerified: restoreAccessRecentlyVerified,
  } = createRestorePackVerification({
    connections, accounts, moduleSettings,
    checkLicense: () => license.tenuvaultAppEnabled(true),
    licenseEnabled: () => license.connectMethodEnabledNow("tenuvaultApp"),
    silentPackCheck: (account, pack) => auth.silentPackCheck(account, stageConnectionCache(cache, TENUVAULT_CLIENT_ID).plugin, pack),
  })
  const refreshRestoreAccess = createRestoreAccessRefresh(tenant => {
    const record = connections.get(tenant)
    if (record?.method !== "tenuvaultApp" || !tenantProfile(tenant)) return []
    const granted = new Set(record.graphScopes)
    return MODULES.flatMap(({ id }) => {
      const pack = restorePackForService(tenant, id)
      return pack && missingPackScopes(pack.scopes, granted).some(isPackWriteScope) ? [pack] : []
    })
  }, verifyRestorePack)
  const packConsent = new PackConsentFlow({
    plan: consentPlan,
    openBrowser: url => shell.openExternal(url),
    signInForPack: (tenant, pack, checkOnly) => connectedPackActions(tenant).signInForPack(tenant, pack, checkOnly),
  })

  const metadataAccess = privilegedRestoreEnabled ? new AppMetadataAccess(directoryStore, {
    changed: tenant => {
      try { mainWindow?.webContents.send("auth:appMetadataRemovalChanged", tenant) } catch { /* The durable status is available when the window opens. */ }
    },
    available: async tenant => connections.get(tenant)?.method === "tenuvaultApp" && await license.tenuvaultAppEnabled(true),
    consent: (tenant, signal) => packConsent.act(tenant, APPLICATION_METADATA_RESTORE_PACK.id, "open",
      async () => connections.get(tenant)?.method === "tenuvaultApp" && await license.tenuvaultAppEnabled(true) ? [APPLICATION_METADATA_RESTORE_PACK] : null,
      { signal }).finally(returnToApp),
    token: async (tenant, requested, forRestore) => {
      const account = accounts.get(tenant)
      const connection = connections.get(tenant)
      if (!account || account.clientId !== TENUVAULT_CLIENT_ID || connection?.method !== "tenuvaultApp") throw new Error("Sign in to the TenuVault app in this tenant.")
      const ordinary = forRestore ? resourcePackScopes(admittedPacks(tenant), "graph").filter(scope => connection.graphScopes?.includes(scope)) : []
      const token = await auth.temporaryGraphToken(tenant, stageConnectionCache(cache, TENUVAULT_CLIENT_ID).plugin, [...new Set([...ordinary, ...requested])])
      const identity = restoreSignIn(tenant, account, token)
      capabilities.requireIssuedToken(tenant, account.clientId, RESOURCE_SCOPES.graph, token.accessToken, token)
      return identity
    },
    verifyOwner: async connection => {
      const current = await auth.cachedAccountIdentity(connection.tenantId)
      if (current.tenantId !== connection.tenantId || current.clientId !== connection.clientId || current.userId !== connection.userId) throw new Error("The signed-in account changed.")
    },
  }, bridgedFetch) : undefined
  setDirectoryRestoreService(new DirectoryRestoreService(directoryStore, recoveryAccounts, restoreConnection, tenant => auth.cachedAccountIdentity(tenant), bridgedFetch, tenant => {
    const id = backupReader.status(tenant)?.clientId
    return id ? [id] : []
  }, moduleSettings, undefined, tenant => connections.get(tenant)?.method ?? undefined, metadataAccess, async tenant => {
    const plan = await license.requireEntitlement(tenant).catch(() => null)
    if (!plan || !allows(plan, "directoryRestore")) throw new PlanRequired("directoryRestore")
  }, directoryReconcileConnection))

  // An admin's sign-in that a closed TenuVault left behind ends before anything can use it.
  void appSignIn.start()
  const missingReaderAuditContainers = new Set<string>()
  const readerAuditKey = (tenantId: string, account: string) => `${tenantId.toLowerCase()}:${account}`
  const originalReaderTokens = (tenantId: string, clientId: string, storageAccountName: string, registrationId?: string) => {
    capabilities.requireInteractive(tenantId)
    const tokens = backupReader.tokens({ tenantId, clientId, storageAccountName, trigger: "scheduled" })
    return tokens?.registrationId === registrationId ? tokens : null
  }
  const readerAuditToken = async (tenantId: string, clientId: string, storageAccountName: string, registrationId?: string) => {
    const tokens = originalReaderTokens(tenantId, clientId, storageAccountName, registrationId)
    if (!tokens) throw new Error("The original Backup Reader is unavailable")
    return tokens.storage()
  }
  // Without an admin, app sign-in delivers what admins did before too. The app may add audit events, never change them.
  const auditByApp = (tenantId: string) => !accounts.get(tenantId) && readsWithApp(tenantId)
  const fetchLocalAudit = (tenantId: string, account: string): typeof fetch =>
    (input, init) => withRouteTenant(tenantId, () => handleLocalBlobRequest(getLocalStore(), new Request(input, init)), account)
  const auditSink = new AuditSink({
    actor: backupAuditActor, facts: auditFacts(appStore),
    serviceStatus: async id => await gate.status(id) ?? managed.auditStatus(id, license.entitlementToken(id)),
    serviceCopy: id => lastServiceCopy(id, auditFacts(appStore).service(id)?.instance),
    store: encrypted ? appStore : undefined,
    bind: (tenantId) => {
      const profile = isGuid(tenantId) ? tenantProfile(tenantId) : null
      if (!profile) return undefined
      return { tenantId, storageAccountName: profile.storageAccountName, user: backupAuditActor(tenantId) }
    },
    transport: async (storageAccountName, entry) => {
      assertStorageAccountName(storageAccountName)
      const tenantId = entry.user.tenantId
      if (!tenantId || !isGuid(tenantId)) throw new Error("Audit tenant is unavailable")
      if ((await gate.status(tenantId))?.account === storageAccountName) {
        return { deliver: async item => {
          await submitDesktopAudit(storageAccountName, item,
            entry => managedRequest(managedExecutable, tenantId, { action: "audit", entry }, null),
            () => auditFacts(appStore).gap(tenantId, "queue", 1))
        } }
      }
      if (isLocalAccount(storageAccountName)) {
        if (storageAccountName !== localStorageAccountName(tenantId)) throw new Error("Audit storage belongs to another tenant")
        return new AuditStorageService({ storageAccountName, accessToken: "", fetch: fetchLocalAudit(tenantId, storageAccountName) })
      }
      const profile = tenantProfile(tenantId)
      const clientId = profile?.clientId
      if (!clientId) throw new Error("Audit tenant is unavailable")
      if (entry.job?.producer === "backup-reader") {
        const accessToken = await readerAuditToken(tenantId, clientId, storageAccountName, entry.job.registrationId)
        return new AuditStorageService({ storageAccountName, accessToken, provisionContainer: false, fetch: bridgedFetch })
      }
      if (auditByApp(tenantId)) return new AuditStorageService({ storageAccountName, accessToken: (await appToken(tenantId, RESOURCE_SCOPES.storage, false)).accessToken, provisionContainer: false, fetch: bridgedFetch })
      const accessToken = (await auth.getAccessToken(tenantId, clientId, RESOURCE_SCOPES.storage)).accessToken
      return new AuditStorageService({ storageAccountName, accessToken, fetch: bridgedFetch })
    },
    onDelivery: (account, entry, error) => {
      if (entry.job?.producer !== "backup-reader" || !entry.user.tenantId) return
      const key = readerAuditKey(entry.user.tenantId, account)
      if (error instanceof AuditContainerMissingError) missingReaderAuditContainers.add(key)
      if (!error) missingReaderAuditContainers.delete(key)
    },
  })
  setMainAuditSink(auditSink)

  if (encrypted) void recoverStaging(appStore).catch(() => console.warn("[reports] Interrupted export cleanup failed."))
  const documentation = new DocumentationService({
    deps: featureDeps, appStore, encrypted, fetch: bridgedFetch, backupFolder: localFolder,
    scheduledView: (id, folders) => gate.scheduledDocumentView(id, folders),
    access: (id, evidence, folders) => gate.check(id, evidence ? "audit.read" : "history.read", requestWorkloads({ folders }), true),
    token: async profile => await history.matches(profile.tenantId, profile.storageAccountName) ? "tenuvault-shared-storage" :
      (await tokenFor(profile.tenantId, profile.clientId, RESOURCE_SCOPES.storage)).accessToken,
    destination: async (name, format) => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      const result = await dialog.showSaveDialog(mainWindow, {
        title: "Save tenant report", defaultPath: join(app.getPath("documents"), name),
        filters: [{ name: format === "docx" ? "Word document" : format === "zip" ? "Evidence archive" : "PDF document", extensions: [format] }],
      })
      return result.canceled ? undefined : result.filePath
    },
    folder: async () => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      const result = await dialog.showOpenDialog(mainWindow, {
        title: "Choose a private folder for scheduled reports", properties: ["openDirectory", "createDirectory"],
      })
      return result.canceled ? undefined : result.filePaths[0]
    },
  })
  onReportAccountChange = tenantId => {
    documentation.clear(tenantId)
    if (!headless && isGuid(tenantId) && accounts.get(tenantId)) void documentation.sync(tenantId)
  }
  app.on("before-quit", () => documentation.clear())
  app.on("browser-window-created", (_event, window) => {
    window.webContents.on("did-start-navigation", details => {
      if (window === mainWindow && details.isMainFrame && !details.isSameDocument) documentation.clear()
    })
    window.once("closed", () => { if (window === mainWindow) documentation.clear() })
  })

  // The window and the hidden runner share Electron's profile lock. A prior holder's run cannot still be active.
  runHistory.remember(auditSink.backupCheckpoints())
  auditSink.recover()
  const recoverBackupAudits = () => auditSink.recoverBackups((binding, entry) => {
    const read = (folder: string) => readBackupAuditManifest(binding, entry, folder)
    return reconcileBackupAudit(entry, () => read(entry.resource.id), read, (folder) => readBackupAuditManifest(binding, entry, folder, BACKUP_RUN_RECORD_FILE))
  })
  // Ordinary and large backups keep their manifests in separate containers.
  const readBackupAuditManifest = async (binding: { tenantId: string; storageAccountName: string }, entry: Parameters<Parameters<typeof auditSink.recoverBackups>[0]>[1], folder: string, file: "metadata.json" | typeof BACKUP_RUN_RECORD_FILE = "metadata.json") => {
    const { tenantId, storageAccountName } = binding
    if (!/^backup-(?:large-|retry-)?\d{4}-\d{2}-\d{2}-\d{6}$/.test(folder)) return new Response(null, { status: 404 })
    assertStorageAccountName(storageAccountName)
    const url = `https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(`${folder}/${file}`)}`
    const signal = AbortSignal.timeout(15_000)
    if (isLocalAccount(storageAccountName)) {
      if (storageAccountName !== localStorageAccountName(tenantId)) throw new Error("Audit storage belongs to another tenant")
      return fetchLocalAudit(tenantId, storageAccountName)(url, { signal })
    }
    const clientId = tenantProfile(tenantId)?.clientId
    if (!clientId) throw new Error("Audit tenant is unavailable")
    let token: string
    if (entry.job?.producer === "backup-reader") {
      const tokens = originalReaderTokens(tenantId, clientId, storageAccountName, entry.job.registrationId)
      // Allow the existing administrator delivery flow when the original registration is gone.
      if (!tokens) return new Response(null, { status: 403 })
      token = await tokens.storage()
    } else {
      token = (await (auditByApp(tenantId) ? appToken(tenantId, RESOURCE_SCOPES.storage, false) : auth.getAccessToken(tenantId, clientId, RESOURCE_SCOPES.storage))).accessToken
    }
    return bridgedFetch(url, { signal, headers: { Authorization: `Bearer ${token}`, "x-ms-version": "2021-12-02" } })
  }
  let retryingAudit = false
  const retryAudit = async () => {
    if (retryingAudit) return
    retryingAudit = true
    try {
      await recoverBackupAudits()
      await auditSink.retry()
    } catch {
      console.warn("[audit] Queued audit events could not be retried")
    } finally {
      retryingAudit = false
    }
  }

  // Tenants connected by an older version, or whose license check never completed, are
  // checked once at start when their sign-in is available. The others are checked at
  // their next sign-in; until then the overview says the license is checked at first use.
  const checkUncheckedTenants = async () => {
    const signedIn = new Set(signedInTenants().map((id) => id.toLowerCase()))
    const activated = new Set(license.status([]).tenants.filter((t) => t.activated).map((t) => t.tenantId))
    const unchecked = connectedTenantIds()
      .map((id) => id.toLowerCase())
      .filter((id) => signedIn.has(id) && !activated.has(id))
    await license.retry([...new Set(unchecked)])
    pushLicense()
  }

  const waitForJob = (job: BackupJob) => engine.waitForJob(job)

  // A framework comparison runs in the background. When the window is not in front, a system
  // notification says it finished; the app itself shows a toast. Clicking opens the result.
  setNativeFrameworkNotifier((job) => {
    if (job.status === "cancelled" || mainWindow?.isFocused() || !Notification.isSupported()) return
    const tenant = tenantProfile(job.tenantId)?.name
    const compared = tenant
      ? say("The settings of {{tenant}} were compared. Click to review the results.", { tenant })
      : say("The settings of your tenant were compared. Click to review the results.")
    const notification = new Notification({
      title: nativeText(job.status === "completed" ? `${job.frameworkName} comparison ready` : `${job.frameworkName} comparison failed`),
      body: job.status === "completed" ? compared : nativeText(job.error ?? "Open TenuVault for details."),
    })
    notification.on("click", () => {
      showWindow()
      void mainWindow?.webContents.executeJavaScript(`location.hash = ${JSON.stringify(`/portal/frameworks/${job.frameworkId}?tenant=${job.tenantId}`)}`)
    })
    notification.show()
  })

  // WinRT can emit an instance click and COM can deliver the launch argument for the same toast.
  const openedBackupToasts = new Set<string>()
  const openBackupSchedule = (tenantId: string, toastId?: string) => {
    if (toastId) {
      if (openedBackupToasts.has(toastId)) return
      openedBackupToasts.add(toastId)
      if (openedBackupToasts.size > 128) openedBackupToasts.delete(openedBackupToasts.values().next().value!)
    }
    const tenant = tenantId.toLowerCase()
    const connected = isGuid(tenant) && connectedTenantIds().some(id => id.toLowerCase() === tenant)
    if (connected) {
      pendingBackupSchedule = `/portal/backup?tab=schedule&tenant=${tenant}`
    }
    logToastActivation?.(`open-backup-schedule connected=${connected} route-set=${connected}`)
    showWindow()
  }
  handleToastActivation = activation => {
    if (activation) openBackupSchedule(activation.tenantId, activation.toastId)
    else showWindow()
  }
  const pending = pendingToastActivations.splice(0)
  if (embeddingActivation || pending.length) logToastActivation?.(`pending-activations-drained count=${pending.length}`)
  for (const activation of pending) handleToastActivation(activation)
  const notifyFailure = (tenantId: string, name: string, message: string, trigger: "scheduled" | "tray") => {
    notifyBackupFailure({ tenantId, name }, message, trigger, openBackupSchedule, showBackupNotice, useToastActivator, backupToastProtocolRegistered)
  }

  const refusals = new RefusalLog(appStore, () => mainWindow?.webContents.send("schedules:refusalsChanged"))

  // Joined requests share one notification, one audit entry and the trigger that started the job.
  // notifyKey is the delivery identity of the shared outcome, chosen by the caller that started the job,
  // so a tray or scheduled request that joined it sends to the same event instead of a second one.
  const unattendedBackupTriggers = new WeakMap<BackupJob, { trigger: "scheduled" | "tray"; notified: boolean; notifyKey?: string }>()

  // Best-effort notification event for one finished backup job, with fixed summary text
  // only. Resolves true when a local channel intent was queued for this outcome. A scheduled
  // run is keyed by its slot, so the retries of one failing slot send one alert.
  const notifyBackupOutcome = async (job: BackupJob, trigger: string, key?: string): Promise<boolean> => {
    if (job.status === "Cancelled") return false
    const result = await emitBackupOutcome(featureDeps, job.tenantId, {
      status: notifiedStatus(job),
      coverage: job.coverage,
      backupFolder: job.backupFolder ?? null,
      naturalKey: key ?? job.backupFolder ?? `job:${job.id}`,
      finishedAt: job.endTime ?? new Date().toISOString(),
      totalPolicies: job.totalPolicies ?? null,
      failures: job.failures ?? 0,
      failedTypes: job.failedTypes ?? [],
      trigger,
      message: job.status === "Completed" && job.results?.assignedGroupsIncomplete
        ? "Some assigned Entra groups or their memberships could not be backed up in full. Open TenuVault to review the warnings."
        : null,
    }).catch(() => ({ created: 0, localCreated: false }))
    return result.localCreated
  }

  // An expiring Backup Reader certificate is easy to miss when nobody opens TenuVault, so every
  // scheduled run checks it. Notification channels get one alert per band (30 days, 7 days,
  // expired); without a local channel the system notification still reminds once a week.
  // After expiry, backups use the admin's sign-in again, so the check does not need a reader run.
  const remindBackupReaderRenewal = async (tenantId: string, name: string) => {
    const reader = backupReader.status(tenantId)
    if (reader?.state !== "verified") return
    const result = await emitCredentialExpiring(featureDeps, tenantId, { notAfter: reader.notAfter, renewalPending: reader.renewalPending, checkedAt: new Date().toISOString() })
      .catch(() => ({ created: 0, localCreated: false }))
    if (result.localCreated) return
    const daysLeft = Math.ceil((Date.parse(reader.notAfter) - Date.now()) / 86_400_000)
    const key = `backupReader.reminded.${tenantId.toLowerCase()}`
    if (daysLeft > 30 || Date.now() - Number(appStore.get(key) ?? 0) < 7 * 86_400_000) return
    appStore.set(key, String(Date.now()))
    if (Notification.isSupported()) {
      notifyAndOpen(
        daysLeft <= 0 ? say("Backup Reader certificate of {{name}} has expired", { name })
          : daysLeft === 1 ? say("Backup Reader certificate of {{name}} expires in 1 day", { name })
            : say("Backup Reader certificate of {{name}} expires in {{days}} days", { name, days: daysLeft }),
        reader.renewalPending
          ? say("A renewal certificate is waiting: upload it with the setup script, then verify it in Settings > Background backups.")
          : say("Renew it in Settings > Background backups so scheduled backups keep running without your sign-in."),
      )
    }
  }

  const runScheduledBackup = async (tenantId: string, trigger: "scheduled" | "tray", afterFailure = false, slot?: string) => {
    const profile = tenantProfile(tenantId)
    if (!profile) {
      const message = "This tenant is no longer connected."
      failedAttempts.record({ tenantId, trigger, slot, message })
      return { status: "Failed" as const, message }
    }
    const follows = () => trigger === "scheduled" && azureSettings.follower(tenantId, profile.storageAccountName)
    const blockedSchedule = () => {
      const problem = azureSettings.localStatus(tenantId).problem
      const message = problem === "damaged" ? "This profile’s sync record is damaged. Check Azure settings sync in Storage and recovery."
        : problem === "replaced" ? "The Azure settings file names a different publisher. If you did not expect this, check who changed the file."
          : "Another profile manages the schedule for this tenant in Azure."
      if (failedAttempts.record({ tenantId, trigger, slot, message, accessRefused: true })) {
        notifyFailure(tenantId, profile.name, message, trigger)
      }
      return { status: "Failed" as const, message }
    }
    if (follows()) return blockedSchedule()
    if (connections.needsSignInMethod(tenantId) || !profile.clientId) {
      const message = `${START_NOW_REMOVED_REASON} Choose a sign-in method.`
      failedAttempts.record({ tenantId, trigger, slot, message })
      notifyFailure(tenantId, profile.name, message, trigger)
      return { status: "Failed" as const, message }
    }
    // A tenant the license does not cover is not backed up. Its audit log lives in the
    // tenant's own storage, which is closed without a license too, so the refusal is
    // recorded in the refusal log on this device, notified and shown on the schedule.
    // Scheduled downgrades are reconciled before a slot; Azure writes still require Pro.
    const requirePlan = async (id: string) => {
      const plan = await license.requireEntitlement(id)
      if (!isLocalAccount(profile.storageAccountName) && !allows(plan, "azureStorage")) throw new PlanRequired("azureStorage")
    }
    const refused = await refuseUnlicensedBackup(
      { requireEntitlement: requirePlan, log: refusals, notify: (name, message) => notifyFailure(tenantId, name, message, trigger) },
      { tenantId, name: profile.name },
      trigger,
    )
    if (refused) {
      failedAttempts.record({ tenantId, trigger, slot, message: refused })
      return { status: "Failed" as const, message: refused }
    }
    // A paused schedule may have joined sync while the entitlement check was pending.
    if (follows()) return blockedSchedule()
    // A slot caught up well after its time (TenuVault was not running) says so first. Only the
    // first attempt of the slot reports it; retries of the same slot do not.
    if (trigger === "scheduled" && slot && !afterFailure && Date.now() - Date.parse(slot) > LATE_SLOT_MS) {
      finishRunWork(emitLateBackup(featureDeps, tenantId, slot).catch(() => undefined))
    }
    let origin: { trigger: "scheduled" | "tray"; notified: boolean; notifyKey?: string } = { trigger, notified: false }
    // A job that was already running was started by someone else: a manual backup notifies with its
    // folder, an unattended one through the shared origin. Only a job this scheduled call started
    // is keyed by its slot, so the retries of one failing slot send one alert.
    const liveBefore = new Set(engine.liveRuns(tenantId))
    const schedule = trigger === "scheduled" ? scheduler.stored().find(s => s.tenantId === tenantId) : undefined
    const job = await runUnattended(engine, { tenantId, clientId: profile.clientId, storageAccountName: profile.storageAccountName, scope: scopes.get(tenantId).scope, trigger, slot, scheduleNeedsPro: !!schedule && !isCommunitySchedule(schedule) }, (started) => {
      origin = unattendedBackupTriggers.get(started) ?? { trigger, notified: false }
      unattendedBackupTriggers.set(started, origin)
      return waitForJob(started)
    }, () => !follows())
    const result = scheduledResult(job)
    // A repeated failure to reach Microsoft or storage in the same slot was already reported.
    if (job.repeatedRefusal || !reportsResult(afterFailure, result)) return result
    const ok = result.status === "Completed"
    const cancelled = result.status === "Cancelled"
    origin.notifyKey ??= trigger === "scheduled" && slot && !liveBefore.has(job.id) ? `slot:${slot}` : job.backupFolder ?? `job:${job.id}`
    const localNotified = cancelled ? false : await notifyBackupOutcome(job, trigger, origin.notifyKey)
    // A change report of this backup, when the tenant asked for one; it needs the admin's sign-in.
    if (ok && trigger === "scheduled") {
      finishRunWork(afterScheduledBackup(featureDeps, tenantId, job.backupFolder ?? null).catch(() => undefined))
      finishRunWork(documentation.sync(tenantId, job.backupFolder ?? undefined))
    }
    // Also after runs with the admin's sign-in: an expired reader no longer runs, but still needs renewing.
    finishRunWork(remindBackupReaderRenewal(tenantId, profile.name).catch(() => undefined))
    if (!ok && !cancelled && !origin.notified) {
      origin.notified = true
      // The channel delivery above already toasted this failure when a local intent was queued.
      if (!localNotified) notifyFailure(tenantId, profile.name, job.exception ?? "Open TenuVault for details.", origin.trigger)
    }
    return result
  }

  let attemptedSlots = 0
  const scheduler = new BackupScheduler(appStore, async (tenantId, afterFailure, slot) => {
    const log = headless ? logScheduledRun : undefined
    if (log) attemptedSlots++
    const id = isGuid(tenantId) ? tenantId : "unknown"
    log?.(`Slot ${slot} tenant ${id} started`)
    try {
      const result = await runScheduledBackup(tenantId, "scheduled", afterFailure, slot)
      log?.(`Slot ${slot} tenant ${id} ${result.status}`)
      return result
    } catch (error) {
      log?.(`Slot ${slot} tenant ${id} failed`)
      throw error
    }
  }, () => {
    mainWindow?.webContents.send("schedules:changed", scheduler.list())
    if (!headless) tray.refresh()
    void reconcileBackgroundLaunch()
  }, () => new Date(), (tenantId) => scheduledCoverage(license, tenantId, tenantProfile(tenantId), connections.needsSignInMethod(tenantId)), async () => { await prepareCoverage(scheduler); pushLicense() }, (tenantId) => {
    notifyAndOpen(say("Backup schedule now weekly"), `${tenantProfile(tenantId)?.name ?? say("This tenant")}: ${say("Runs weekly on Community. Daily and flexible schedules need Pro or Enterprise.")}`)
  }, (tenantId, reason) => {
    if (reason === "choice") { pushLicense(); return }
    if (reason === "signInMethod") {
      notifyAndOpen(say("Scheduled backups paused"), `${tenantProfile(tenantId)?.name ?? say("This tenant")}: ${known(START_NOW_REMOVED_REASON)} ${say("Open TenuVault to choose a sign-in method.")}`)
      return
    }
    notifyAndOpen(say("Paused: Azure storage needs Pro"), `${tenantProfile(tenantId)?.name ?? say("This tenant")}: ${say("Open TenuVault to switch to local backups. Existing Azure backups are kept.")}`)
  }, tenantId => engine.hasLargeTypes(tenantId, scopes.get(tenantId).scope),
  schedulesReady ? undefined : () => retireSharedSchedules(appStore))

  const tray = new AppTray({
    open: showWindow,
    backupIssue: process.platform === "win32" && !__TV_LAB_BUILD__ ? async () => {
      for (const id of connectedTenantIds()) {
        const access = await gate.effective(id)
        if (!access.available) return access.message ?? ACCESS_ERRORS.denied
        if (access.governed && !can(access.rights, "backup.run", access.backupWorkloads)) {
          return "A Backup Operator assignment is required for every workload in this backup."
        }
      }
    } : undefined,
    backUpAll: () => {
      void runTrayBackups(connectedTenantIds(), (tenantId) => runScheduledBackup(tenantId, "tray"))
    },
    nextBackup: () => {
      const next = scheduler.next()
      if (!next) return null
      const name = tenantProfile(next.tenantId)?.name ?? next.tenantId
      return `${name}, ${next.at.toLocaleString(sayLocale("") || undefined, { timeZone: next.timeZone, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: next.timeZone ? "short" : undefined })}`
    },
    quit: () => {
      quitting = true
      app.quit()
    },
  })
  const updates = new Updates((status) => mainWindow?.webContents.send("updates:changed", status), appStore)
  // Squirrel closes windows before app's before-quit. Keep close-to-tray working until
  // the updater actually starts the quit, including when staging fails asynchronously.
  if (process.platform === "darwin") nativeUpdater.on("before-quit-for-update", () => { quitting = true })
  let autoUpdateManaged = (app.isPackaged && !installedBySetup(process.execPath))
  handleTrusted("diagnostics:status", () => diagnostics?.status())
  handleTrusted("diagnostics:consent", (_event, where: unknown, step: unknown) => diagnostics?.consent(where, step))
  handleTrusted("diagnostics:decline", () => diagnostics?.decline())
  handleTrusted("diagnostics:reminderShown", () => diagnostics?.reminderShown())
  handleTrusted("diagnostics:record", (_event, name: unknown, props: unknown) => diagnostics?.record(rendererEvent(name, props, () => isNetworkFolder(localFolder()))))
  const applyPreferences = (prefs: ReturnType<Preferences["get"]>) => {
    // A refused login item must not prevent the startup update check or a channel change.
    if (!__TV_LAB_BUILD__) updates.configure(prefs.autoUpdate && !autoUpdateManaged, prefs.nightlyUpdates)
    if (!__TV_LAB_BUILD__ && app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: prefs.startAtLogin, args: ["--hidden"] })
    }
    void reconcileBackgroundLaunch()
  }
  const currentPreferences = (): AppPreferences => ({
    ...preferences.get(),
    autoUpdate: preferences.get().autoUpdate && !autoUpdateManaged,
    autoUpdateManaged,
    systemLanguage: languageOf("system"),
  })
  keepInTray = () => preferences.get().keepRunningInTray

  const backgroundLaunch = new BackgroundLaunch({ platform: process.platform, packaged: !__TV_LAB_BUILD__ && app.isPackaged, executable: process.execPath, home: app.getPath("home"), data: app.getPath("userData"), uid: process.getuid?.(), systemRoot: process.env.SystemRoot })
  // Serialise changes to the task or agent. Slot progress writes do not change registration.
  let lastDesired: boolean | undefined
  let registrationPending = 0
  let backgroundLaunchPending = Promise.resolve({ supported: backgroundLaunch.supported, installed: false, active: false })
  const reconcileBackgroundLaunch = (force = false) => {
    const preference = preferences.get().closedAppBackups
    const hasSchedule = scheduler.hasEnabled()
    const desired = preference && hasSchedule
    if (!force && desired === lastDesired) return backgroundLaunchPending
    lastDesired = desired
    registrationPending++
    backgroundLaunchPending = backgroundLaunchPending.then(async () => {
      const status = await backgroundLaunch.reconcile(preference, hasSchedule)
      closedAppBackupsActive = status.active
      tray.setClosedAppBackupsActive(status.active)
      if (status.error) logScheduledRun?.("Operating system scheduler reconciliation failed")
      return status
    }).finally(() => { registrationPending-- })
    return backgroundLaunchPending
  }
  const initialReconciliation = reconcileBackgroundLaunch()
  // Finish an in-flight registration if the user quits immediately after editing a schedule.
  app.on("will-quit", event => {
    if (!registrationPending) return
    event.preventDefault()
    void backgroundLaunchPending.then(() => app.quit())
  })
  handleTrusted("backgroundLaunch:status", () => backgroundLaunchPending)
  handleTrusted("backgroundLaunch:retry", () => reconcileBackgroundLaunch(true))

  handleTrusted("schedules:list", () => scheduler.list())
  handleTrusted("schedules:set", (_event, schedule: ScheduleInput) => withPlanError(async () => {
    const id = schedule.tenantId.toLowerCase()
    if (schedule.enabled && process.platform === "win32" && !__TV_LAB_BUILD__) {
      const current = await managed.connectedStatus(id, license.entitlementToken(id))
      if (current?.policy?.schedule.enabled) throw new Error("Pause the shared schedule before enabling a personal schedule.")
    }
    const current = scheduler.list().find((saved) => saved.tenantId === id)
    scheduler.set(prepareScheduleInput(schedule, license.plan(schedule.tenantId), current))
    return scheduler.list()
  }))
  handleTrusted("schedules:remove", (_event, tenantId: string) => {
    scheduler.remove(tenantId)
    return scheduler.list()
  })
  handleTrusted("schedules:refusals", (_event, tenantId: unknown) => (typeof tenantId === "string" ? refusals.list(tenantId) : []))
  const retentionChanges = (changes: Partial<AppPreferences>) => {
    const before = preferences.get()
    return (["retentionDays", "retentionMonths", "retentionYears"] as const)
      .some(key => changes[key] !== undefined && changes[key] !== before[key]) ? connectedTenantIds() : []
  }
  const oneTenant = (id: string) => [id]
  // Install once on shared service instances before exposing them to IPC or imports.
  preferences.set = auditedSetter(preferences.set.bind(preferences), "Change retention", retentionChanges)
  const setPersonalSchedule = scheduler.set.bind(scheduler)
  scheduler.set = auditedSetter((input: ScheduleInput) => {
    if (input.enabled && azureSettings.follower(input.tenantId, tenantProfile(input.tenantId)?.storageAccountName)) {
      throw new Error("Another profile manages this schedule. Review Azure settings sync in Storage and recovery.")
    }
    return setPersonalSchedule(input)
  }, "Change schedule", input => [input.tenantId])
  scheduler.remove = auditedSetter(scheduler.remove.bind(scheduler), "Change schedule",
    id => scheduler.stored().some(item => item.tenantId.toLowerCase() === id.toLowerCase()) ? [id] : [])
  appSignIn.enable = auditedSetter(appSignIn.enable.bind(appSignIn), "Change app sign-in", oneTenant)
  appSignIn.disable = auditedSetter(appSignIn.disable.bind(appSignIn), "Change app sign-in", oneTenant)
  // Capture the administrator while signed in, but keep credential deletion after sign-out.
  const prepareReaderRemoval = (tenantId: string) => {
    let record: ReturnType<typeof operationAudit> | undefined
    try { if (backupReader.status(tenantId)) record = operationAudit(tenantId, "Remove Backup Reader") }
    catch { /* An unreadable credential must still be removable. */ }
    return () => {
      record?.("started")
      try { backupReader.remove(tenantId); record?.("succeeded", { count: 1 }) }
      catch (error) { record?.("failed", { count: 0 }); throw error }
    }
  }
  moduleSettings.setAccess = auditedSetter(moduleSettings.setAccess.bind(moduleSettings), "Change desktop access", oneTenant)
  moduleSettings.set = auditedSetter(moduleSettings.set.bind(moduleSettings), "Change desktop access", oneTenant)
  moduleSettings.setArea = auditedSetter(moduleSettings.setArea.bind(moduleSettings), "Change desktop access", oneTenant)
  license.releaseTenant = auditedSetter(license.releaseTenant.bind(license), "Release license", oneTenant)
  license.startTenantTrial = auditedSetter(license.startTenantTrial.bind(license), "Start tenant trial", oneTenant)
  license.setShared = auditedSetter(license.setShared.bind(license), "Change license sharing", oneTenant)
  license.deactivate = auditedSetter(license.deactivate.bind(license), "Remove license", connectedTenantIds)
  const activated = (id: string, key: string) => license.matchesInstalledKey(key) &&
    license.status([id]).tenants.some(t => t.tenantId === id.toLowerCase() && t.activated)
  license.setKey = auditedSetter(license.setKey.bind(license), "Activate license", (_key, targets) => targets, activated)
  license.replaceKey = auditedSetter(license.replaceKey.bind(license), "Replace license",
    (key, targets) => !license.hasInstalledKey() || license.matchesInstalledKey(key) ? [] : targets, activated)
  handleTrusted("preferences:get", () => currentPreferences())
  handleTrusted("preferences:set", async (_event, changes: Partial<AppPreferences>) => {
    const { autoUpdateManaged: _managed, systemLanguage: _system, ...rest } = changes
    if (rest.retentionMonths !== undefined || rest.retentionYears !== undefined) {
      const canEditTiers = connectedTenantIds().some((tenantId) => {
        const plan = license.plan(tenantId)
        return plan !== null && allows(plan, "customRetention")
      })
      if (!canEditTiers) throw new PlanRequired("customRetention")
    }
    applyPreferences(preferences.set(rest))
    if (rest.language) {
      await useLanguage(rest.language)
      tray.refresh()
    }
    return currentPreferences()
  })
  // The Backup Reader is set up per tenant in Settings > Background backups. Its setup is offered in installed Windows and macOS builds.
  const readerSupported = process.platform === "win32" || process.platform === "darwin"
  const pendingReaderAudit = (tenantId: string) => {
    try { return auditSink.pending(tenantId, "backup-reader") } catch { return null }
  }
  const readerState = (tenantId: string) => {
    const plan = license.plan(tenantId)
    const profile = tenantProfile(tenantId)
    const azureStorage = profile && !isLocalAccount(profile.storageAccountName) ? profile.storageAccountName : undefined
    const reader = backupReader.status(tenantId)
    const selection = moduleSettings.selection(tenantId)
    let auditStuck: number | undefined
    try { auditStuck = auditSink.stuckReaderCount(tenantId, reader?.state === "verified" ? reader.clientId : undefined) } catch { /* Pending count already reports the read failure. */ }
    return {
      supported: readerSupported,
      available: !!plan && allows(plan, "backupReader"),
      windowsCredentials: process.platform === "win32",
      ...(readsWithApp(tenantId) ? { appSignIn: true as const } : {}),
      auditPending: pendingReaderAudit(tenantId),
      auditStuck,
      auditSetupRequired: !!azureStorage && missingReaderAuditContainers.has(readerAuditKey(tenantId, azureStorage)),
      reader,
      services: selection.services,
      setupArguments: readerSetupArguments(selection),
      ...(azureStorage ? { storageAccountName: azureStorage } : {}),
    }
  }
  const readerTenant = (tenantId: unknown) => {
    if (typeof tenantId !== "string" || !tenantProfile(tenantId)) throw new Error("Connect this tenant first.")
    return tenantId
  }
  // The confidence test behind Verify and the card's Test button: one small read of a service the
  // tenant backs up, with the reader's token (so a green verification is not just token claims). A
  // tenant without Intune is never asked for an Intune read. For Azure tenants it also runs the
  // container check scheduled backups need (the TenuVault Backup Writer role from
  // New-TenuVaultStorage.ps1 -BackupReaderAppId). The result is recorded for the card's checklist;
  // a storage problem stays a warning, since the Graph part can still work.
  const testReader = async (tenantId: string): Promise<{ warning?: string }> => {
    capabilities.requireInteractive(tenantId)
    const profile = tenantProfile(tenantId)
    if (!profile) return {}
    const azure = !isLocalAccount(profile.storageAccountName)
    const tokens = backupReader.tokens({ tenantId, clientId: profile.clientId, storageAccountName: profile.storageAccountName, trigger: "scheduled" })
    if (!tokens) {
      const message = "No verified Backup Reader is available for this tenant, or its certificate has expired."
      backupReader.recordTest(tenantId, { graph: false, storage: azure ? false : null, message })
      return { warning: message }
    }
    let graph = false
    let graphMessage: string | undefined
    const read = readerConfidenceRead(moduleSettings.selection(tenantId), backupReader.status(tenantId)?.verifiedRoles ?? [])
    try {
      // The token is asked for first, so a reader Microsoft refuses says so whatever it could read.
      const token = await tokens.graph()
      if (!read) graphMessage = "The Backup Reader has no permission for the test read of a service this tenant backs up, so its Microsoft Graph access was not tested."
      else {
        const response = await chromiumFetch(`https://graph.microsoft.com/beta/${read.path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) })
        void response.body?.cancel().catch(() => undefined)
        graph = response.ok
        if (!graph) graphMessage = `Microsoft Graph answered ${response.status} for a Backup Reader read of ${read.label}.`
      }
    } catch (error) {
      graphMessage = error instanceof Error ? error.message : String(error)
    }
    let storage: boolean | null = null
    let warning: string | undefined
    if (azure) {
      const setup = `Run New-TenuVaultStorage.ps1 with -BackupReaderAppId ${backupReader.status(tenantId)?.clientId ?? ""} for storage account ${profile.storageAccountName}, wait a few minutes, then test again.`
      // The account name becomes the host of a request that carries the reader's storage token, so a
      // name that is not a plain Azure account name must never reach the URL.
      let nameValid = true
      try {
        assertStorageAccountName(profile.storageAccountName)
      } catch {
        nameValid = false
      }
      if (!nameValid) {
        storage = false
        warning = "Its Azure Storage access was not checked: the tenant's storage account name is not a valid Azure storage account name."
      } else {
        try {
          const response = await chromiumFetch(`https://${profile.storageAccountName}.blob.core.windows.net/intune-backups?restype=container&comp=list&maxresults=1`, {
            headers: { Authorization: `Bearer ${await tokens.storage()}`, "x-ms-version": "2023-11-03" },
            signal: AbortSignal.timeout(15_000),
          })
          void response.body?.cancel().catch(() => undefined)
          storage = response.ok
          if (response.status === 404) warning = `The Backup Reader works for Microsoft Graph, but the backup container does not exist in ${profile.storageAccountName}. ${setup}`
          else if (response.status === 403) warning = `The Backup Reader works for Microsoft Graph, but cannot write backups to ${profile.storageAccountName}. ${setup}`
          else if (!response.ok) warning = `The Backup Reader works for Microsoft Graph, but Azure Storage answered ${response.status}. ${setup}`
        } catch (error) {
          storage = false
          warning = `Its access to ${profile.storageAccountName} could not be checked: ${error instanceof Error ? error.message : String(error)}`
        }
      }
    }
    let audit: boolean | null = null
    let auditWarning: string | undefined
    let auditCreated: boolean | undefined
    if (azure) {
      try {
        assertStorageAccountName(profile.storageAccountName)
        const service = new AuditStorageService({ storageAccountName: profile.storageAccountName, accessToken: await tokens.storage(), provisionContainer: false, fetch: bridgedFetch })
        auditCreated = await service.testProducerAccess(tenantId)
        audit = true
        missingReaderAuditContainers.delete(readerAuditKey(tenantId, profile.storageAccountName))
      } catch (error) {
        audit = false
        if (error instanceof AuditContainerMissingError) missingReaderAuditContainers.add(readerAuditKey(tenantId, profile.storageAccountName))
        auditWarning = error instanceof Error && error.message.startsWith("The Backup Reader has excessive")
          ? error.message : "Audit storage access needs attention. Rerun the Azure storage setup for this Backup Reader."
      }
    }
    const message = [graph ? undefined : graphMessage, warning, auditWarning].filter(Boolean).join(" ") || undefined
    backupReader.recordTest(tenantId, { graph, storage, audit, auditCreated, ...(message ? { message } : {}) })
    return message ? { warning: message } : {}
  }
  const requireReaderPlan = async (tenantId: string) => {
    if (!readerSupported) throw new Error("The Backup Reader is available in the installed Windows and macOS apps.")
    const plan = await license.requireEntitlement(tenantId)
    if (!allows(plan, "backupReader")) throw new PlanRequired("backupReader")
  }
  handleTrusted("backupReader:status", (_event, tenantId: unknown) => readerState(readerTenant(tenantId)))
  handleTrusted("backupReader:deliverAudit", async (_event, tenantId: unknown) => {
    const id = readerTenant(tenantId)
    const profile = tenantProfile(id)!
    const reader = backupReader.status(id)
    const registrationId = reader?.state === "verified" ? reader.clientId : undefined
    if (!auditSink.stuckReaderCount(id, registrationId)) return readerState(id)
    const { accessToken } = await auth.getAccessToken(id, profile.clientId, RESOURCE_SCOPES.storage)
    const admin = auditUserFromToken(accessToken, id, true)
    if (!admin) throw new Error("Sign in as an administrator to deliver these audit events.")
    await auditSink.deliverStuckReader(id, registrationId, admin, account => {
      assertStorageAccountName(account)
      if (isLocalAccount(account)) {
        if (account !== localStorageAccountName(id)) throw new Error("Audit storage belongs to another tenant")
        return new AuditStorageService({ storageAccountName: account, accessToken: "", fetch: fetchLocalAudit(id, account) })
      }
      return new AuditStorageService({ storageAccountName: account, accessToken, fetch: bridgedFetch })
    })
    return readerState(id)
  })
  handleTrusted("backupReader:prepare", (_event, tenantId: unknown, choice?: unknown) => withPlanError(async () => {
    const tenant = readerTenant(tenantId)
    await requireReaderPlan(tenant)
    capabilities.requireInteractive(tenant)
    const wanted = (choice ?? { kind: "generated" }) as ReaderCredentialChoice
    if (wanted.kind === "generated") backupReader.prepare(tenant, hostname())
    else if (process.platform !== "win32") throw new Error("Windows certificates and managed identities are available on Windows.")
    else if (wanted.kind === "windowsStore") {
      // Taken from the store itself, so the window only names the certificate and never supplies one.
      const certificate = (await listWindowsCertificates(certificateStore)).find((entry) => entry.store === wanted.store && entry.thumbprintSha256 === wanted.thumbprintSha256)
      if (!certificate) throw new Error("This certificate is no longer in the Windows certificate store. Choose another one.")
      backupReader.prepareWindowsCertificate(tenant, certificate)
    } else if (wanted.kind === "managedIdentity") await backupReader.prepareManagedIdentity(tenant, typeof wanted.clientId === "string" ? wanted.clientId.trim() : undefined)
    else throw new Error("Choose how the Backup Reader proves itself.")
    return readerState(tenant)
  }))
  handleTrusted("backupReader:windowsCertificates", () => process.platform === "win32" ? listWindowsCertificates(certificateStore) : [])
  handleTrusted("backupReader:verify", (_event, tenantId: unknown, clientId: unknown, renewal: unknown) => withPlanError(async () => {
    const tenant = readerTenant(tenantId)
    await requireReaderPlan(tenant)
    capabilities.requireInteractive(tenant)
    await backupReader.verify(tenant, typeof clientId === "string" ? clientId.trim() : "", { renewal: renewal === true })
    // App sign-in can be turned on from now on, which the Sign-in settings show too.
    pushLicense()
    const { warning } = await testReader(tenant)
    return { ...readerState(tenant), ...(warning ? { warning } : {}) }
  }))
  handleTrusted("backupReader:test", (_event, tenantId: unknown) => withPlanError(async () => {
    const tenant = readerTenant(tenantId)
    await requireReaderPlan(tenant)
    const { warning } = await testReader(tenant)
    return { ...readerState(tenant), ...(warning ? { warning } : {}) }
  }))
  handleTrusted("backupReader:cancelRenewal", (_event, tenantId: unknown) => {
    const tenant = readerTenant(tenantId)
    backupReader.cancelRenewal(tenant)
    return readerState(tenant)
  })
  handleTrusted("backupReader:exportCertificate", async (_event, tenantId: unknown) => {
    const tenant = readerTenant(tenantId)
    const reader = backupReader.status(tenant)
    if (!reader) throw new Error("Create the Backup Reader certificate first.")
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: "Save Backup Reader certificate",
      defaultPath: join(app.getPath("documents"), `TenuVault Backup Reader ${reader.thumbprintSha256.slice(0, 8)}.cer`),
      filters: [{ name: "Certificate", extensions: ["cer"] }],
    })
    if (result.canceled || !result.filePath) return { saved: false }
    // Only the public certificate: the private key never leaves the encrypted store.
    await writeSelectedFile(result.filePath, reader.certificatePem)
    backupReader.recordExport(tenant, basename(result.filePath))
    return { saved: true, fileName: basename(result.filePath) }
  })
  handleTrusted("backupReader:exportScript", async (_event, tenantId: unknown) => {
    readerTenant(tenantId)
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: "Save Backup Reader setup script",
      defaultPath: join(app.getPath("documents"), "New-TenuVaultBackupReader.ps1"),
      filters: [{ name: "PowerShell script", extensions: ["ps1"] }],
    })
    if (result.canceled || !result.filePath) return { saved: false }
    await writeSelectedFile(result.filePath, setupScriptFile(readerSetupScript))
    return { saved: true }
  })
  handleTrusted("backupReader:remove", (_event, tenantId: unknown) => {
    const tenant = readerTenant(tenantId)
    const removeReader = prepareReaderRemoval(tenant)
    leaveAppSignIn(tenant)
    removeReader()
    pushLicense()
    return readerState(tenant)
  })
  handleTrusted("pdfBranding:get", () => ({ branding: pdfBranding.get(), available: pdfBranding.available() }))
  handleTrusted("pdfBranding:set", (_event, branding: unknown) => withPlanError(() => ({ branding: pdfBranding.set(branding), available: true })))
  handleTrusted("pdfBranding:clear", () => {
    pdfBranding.clear()
    return { branding: null, available: pdfBranding.available() }
  })
  const azureSettings: AzureSettings = new AzureSettings({
    store: appStore, modules: moduleSettings, scopes, fetch: bridgedFetch,
    canRefresh: tenant => gate.canEditConfig(tenant, false),
    replaced: tenant => {
      for (const id of engine.liveRuns(tenant)) cleanupHolds.set(id, "follower")
      notifyAndOpen(tenantProfile(tenant)?.name ?? say("This tenant"),
        say("The Azure settings file names a different publisher. If you did not expect this, check who changed the file."))
    },
    authorize: tenant => gate.check(tenant, "config.edit", undefined, true),
    connection: tenant => {
      const profile = tenantProfile(tenant)
      const signedIn = accounts.get(tenant)
      if (!profile || isLocalAccount(profile.storageAccountName)) return null
      return { account: profile.storageAccountName, clientId: profile.clientId,
        homeAccountId: signedIn?.clientId.toLowerCase() === profile.clientId.toLowerCase() ? signedIn.homeAccountId : "" }
    },
    policy: tenant => {
      const { retentionDays, retentionMonths, retentionYears } = preferences.get()
      const schedule = scheduler.stored().find(row => row.tenantId.toLowerCase() === tenant)
      return { schedule: schedule ? { ...schedule, tenantId: tenant } : null, retentionDays, retentionMonths: retentionMonths ?? 0, retentionYears: retentionYears ?? 0 }
    },
    token: async (tenant, clientId) => {
      if (!allows(await license.requireEntitlement(tenant), "azureStorage")) throw new PlanRequired("azureStorage")
      // Background refresh bypasses IPC, so recheck the Windows role before requesting a storage token.
      if (!await gate.canEditConfig(tenant)) throw new Error(ACCESS_ERRORS.denied)
      // Scheduled Backup Readers cannot write settings. Silent failures never open a prompt in the background.
      return (await auth.getAccessToken(tenant, clientId, RESOURCE_SCOPES.storage)).accessToken
    },
    busy: tenant => !!engine.liveRuns(tenant).length || quitting,
    changed: tenant => mainWindow?.webContents.send("health:changed", tenant),
    audit: async (tenant, change) => {
      await gate.check(tenant, "config.edit", undefined, true)
      return auditChange([tenant], "Sync Azure backup settings", change)
    },
  })
  handleTrusted("settings:azureStatus", (_event, tenant: string) => azureSettings.localStatus(tenant))
  handleTrusted("settings:azure", (_event, tenant: string, request: AzureSettingsAction) => azureSettings.run(tenant, request))
  // Settings files are built, read and applied here; the renderer only chooses which items to apply.
  const settingsTransfer = new SettingsTransfer({
    authorizeImport: (id, item) => gate.check(id, item === "connection" ? "status" : item === "schedule" ? "backup.run" : "config.edit", undefined, true),
    activeProfiles: () => connections.activeProfiles(),
    store: appStore,
    preferences,
    notifications: featureDeps,
    autoUpdateManaged: () => autoUpdateManaged,
    branding: { get: () => pdfBranding.get(), set: (value) => pdfBranding.set(value), available: () => pdfBranding.available(), validate: validateBranding },
    modules: moduleSettings,
    scopes,
    schedules: {
      list: () => scheduler.stored(),
      sharedEnabled: async id => process.platform === "win32" && !__TV_LAB_BUILD__ &&
        !!(await managed.connectedStatus(id, license.entitlementToken(id)))?.policy?.schedule.enabled,
      // The plan rule of the schedule settings, checked as an enabled schedule so a paused one gets it too;
      // the reviewed values are then saved as they are.
      set: (input) => {
        const current = scheduler.stored().find((schedule) => schedule.tenantId === input.tenantId.toLowerCase())
        prepareScheduleInput({ ...input, enabled: true }, license.plan(input.tenantId), current)
        return scheduler.set(input)
      },
    },
    plan: (tenantId) => license.plan(tenantId),
    appVersion: app.getVersion(),
  })
  async function armToken(tenant: string, clientId: string, wizardId?: string): Promise<string> {
    return clientId === TENUVAULT_CLIENT_ID
      ? azureStorageToken(tenant, wizardId, "management")
      : (await auth.getAccessToken(tenant, clientId, RESOURCE_SCOPES.management)).accessToken
  }
  function adminArm(tenant: string, clientId: string, wizardId?: string) {
    return createArmCaller({
      getToken: () => armToken(tenant, clientId, wizardId),
      fetch: fetchPendingAzure,
    })
  }
  const appearanceKey = RENDERER_STORAGE_PREFIX + APPEARANCE_STORAGE_KEY
  const getAppearance = (): AppearanceSetting => {
    const saved = appStore.get(appearanceKey)
    return saved === "light" || saved === "dark" ? saved : "system"
  }
  getWindowAppearance = getAppearance
  handleTrusted("windowChrome:setTheme", (_event, theme: unknown) => {
    if (theme !== "light" && theme !== "dark") throw new Error("Invalid window theme")
    if (process.platform === "win32") mainWindow?.setTitleBarOverlay(windowsTitleBarOverlay(theme))
  })
  handleTrusted("settings:export", (_event, options: unknown) =>
    saveFileWithDialog(prepareGeneratedFile(settingsTransfer.exportFile(options), settingsFileName(new Date()), "utf8"), "Export settings"))
  let openingSettingsFile = false
  handleTrusted("settings:import", async (_event, appearance: unknown) => {
    if (openingSettingsFile) throw new Error("A settings file is already being opened.")
    openingSettingsFile = true
    try {
      const selected = await dialog.showOpenDialog(mainWindow!, { title: "Import settings", properties: ["openFile"], filters: [{ name: "TenuVault settings", extensions: ["json"] }] })
      if (selected.canceled || !selected.filePaths[0]) return null
      return settingsTransfer.open(await readSettingsFile(selected.filePaths[0]), appearance)
    } finally {
      openingSettingsFile = false
    }
  })
  handleTrusted("settings:preview", (_event, importId: unknown, appearance: unknown) => settingsTransfer.preview(importId, appearance))
  handleTrusted("settings:apply", async (_event, importId: unknown, itemIds: unknown, appearance: unknown) => {
    const result = await settingsTransfer.applyReviewed(importId, itemIds, appearance)
    const alertItems = result.items.filter((item) => item.outcome === "applied" && item.id.startsWith(`${item.group}:notification-`))
    for (const tenantId of new Set(alertItems.map((item) => item.group))) {
      const sync = await syncWatcherAlerts(featureDeps, tenantId, featureDeps.actor(tenantId)?.name ?? null, allows(license.plan(tenantId) ?? "community", "notifications"))
      if (sync && !sync.ok) {
        for (const item of alertItems.filter((item) => item.group === tenantId)) {
          item.message = [item.message, `Saved locally. The Azure watcher update failed: ${sync.error}`].filter(Boolean).join(" ")
        }
      }
    }
    // Login item and update channel follow the preferences, as after a change in Settings, and only
    // when one of those was applied. The import is saved by then, so a failure here is reported, not thrown.
    const runtime = result.items.filter((entry) => entry.outcome === "applied" && ["app:startAtLogin", "app:autoUpdate", "app:nightlyUpdates"].includes(entry.id))
    if (runtime.length) {
      try {
        applyPreferences(preferences.get())
      } catch (error) {
        console.warn("[settings-transfer] Could not apply preferences to this computer:", error)
        for (const entry of runtime) entry.message = "Saved. TenuVault applies it to this computer at the next start."
      }
    }
    return result
  })
  handleTrusted("updates:status", () => updates.current())
  handleTrusted("updates:check", () => updates.check())
  handleTrusted("updates:install", async (_event, version: unknown) => {
    const status = updates.current()
    if (status.state === "ready" && status.version === version) await updates.install()
    return updates.current()
  })
  let whatsNew: WhatsNew | undefined
  handleTrusted("updates:whatsNew", () => whatsNew?.state())
  handleTrusted("updates:markWhatsNewSeen", () => whatsNew?.markSeen())

  handleTrusted("api", (_event, request: ApiRequest) => withBackupRead(request, () => host.handleIpc(request)))
  handleTrusted("disclaimer:accept", (_event, tenantIds: unknown) => {
    if (!Array.isArray(tenantIds) || !tenantIds.length || tenantIds.length > 500 || !tenantIds.every(isGuid)) throw new Error("Unknown tenant.")
    disclaimer.accept(tenantIds, (tenantId) => accounts.get(tenantId)?.username ?? null)
  })

  // A tenant is added only when the license covers it: this machine's key, or the
  // organization license shared with the tenant (checked with the new sign-in). The
  // check runs when the admin signs in and again when the tenant is saved; when it
  // fails, the new sign-in is removed so no tenant stays connected without a license.
  const requireForNewTenant = async (tenantId: string) => {
    try {
      const plan = await license.checkNewTenant(tenantId)
      const checked = license.status([]).tenants.find((tenant) => tenant.tenantId === tenantId.toLowerCase())
      diagnostics?.record(licenseEvent(plan, checked?.source, license.trialSkipReason(tenantId)))
    } catch (error) {
      const event = licenseFailureEvent(error)
      if (event) diagnostics?.record(event, "signin")
      // A tenant that is already connected keeps its sign-in; only a new one is rolled back.
      const connected = connectedTenantIds().some((id) => id.toLowerCase() === tenantId.toLowerCase())
      if (!connected) await auth.signOut(tenantId)
      const message = `The tenant was not added. ${error instanceof Error ? error.message : String(error)}`
      if (error instanceof CommunityChoicePendingError) throw error
      if (error instanceof CommunityLimitError) throw new CommunityLimitError(error.tenantId, message, connected)
      throw new Error(message)
    } finally {
      pushLicense()
    }
  }
  const wizardExistingTenant = (tenant: string) => Boolean(connections.get(tenant) || tenantProfile(tenant))
  const checkWizardTenant = (tenant: string) => {
    if (wizardExistingTenant(tenant)) throw new Error("This tenant is already connected to TenuVault.")
  }
  const registrationSetup = new AppRegistrationSetup({
    checkNewTenant: checkWizardTenant,
    fetch: bridgedFetchLater,
    openBrowser: url => shell.openExternal(url),
    progress: progress => {
      // The first report after the sign-in: the browser part of the setup is over.
      if (progress.phase === "registration" && progress.reused === undefined) returnToApp()
      mainWindow?.webContents.send("setup:progress", progress)
    },
    report: event => diagnostics?.record(event, isSetupError(event) ? "setup" : undefined),
  })
  // Creates (or finds) the tenant's app registration with a sign-in that is kept in memory only.
  // The sign-in that follows may skip the account picker once, for exactly this registration and
  // the account that just set it up; any other request for that is ignored.
  let setupSignIn: { tenantId: string; clientId: string; username: string } | null = null
  handleTrusted("setup:createRegistration", async (_event, options?: { tenant?: string; choice?: unknown }) => {
    setupSignIn = null
    const result = await registrationSetup.create(options)
    setupSignIn = { tenantId: result.tenantId, clientId: result.clientId, username: result.username }
    return result
  })
  const onboardingAccount = (tenantId: unknown, clientId: unknown): { tenantId: string; clientId: string } => {
    if (typeof tenantId !== "string" || typeof clientId !== "string" || !auth.accounts().some(account => account.tenantId.toLowerCase() === tenantId.toLowerCase() && account.clientId.toLowerCase() === clientId.toLowerCase())) throw new Error("Sign in to this tenant first.")
    return { tenantId, clientId }
  }
  handleTrusted("setup:checkPermissions", (_event, tenantId: unknown, clientId: unknown, choice: unknown) => {
    const account = onboardingAccount(tenantId, clientId)
    return checkOnboardingPermissions(choice, () => administratorToken(account.tenantId, account.clientId, RESOURCE_SCOPES.graph, true))
  })
  handleTrusted("setup:saveServices", (_event, tenantId: unknown, clientId: unknown, choice: unknown) => {
    const account = onboardingAccount(tenantId, clientId)
    if (tenantProfile(account.tenantId)) throw new Error("This tenant is already connected to TenuVault.")
    saveOnboardingServices(moduleSettings, account.tenantId, choice)
    mainWindow?.webContents.send("health:changed", account.tenantId)
  })
  handleTrusted("setup:cancelCreateRegistration", () => registrationSetup.cancel())
  // Try again on the setup sign-in: stops only a sign-in that still waits for the browser.
  handleTrusted("setup:cancelSignIn", () => registrationSetup.cancelSignIn())
  handleTrusted("auth:signIn", (event, tenant: string, clientId: string, options?: { loginHint?: unknown; wizard?: boolean; expectedTenant?: string }) => withPlanError(async () => {
    const expected = setupSignIn
    setupSignIn = null
    const loginHint = setupLoginHint(expected, tenant, clientId, options?.loginHint)
    // The window hears when the browser step ends, as soon as Microsoft has answered, and again
    // when the license check starts, so it stops offering ways to recover a browser sign-in.
    const phase = (value: "completing" | "license") => { if (!event.sender.isDestroyed()) event.sender.send("auth:signInPhase", value) }
    const stage = options?.wizard === true ? (wizardClientId: string) => {
      const pending = stageConnectionCache(cache, wizardClientId)
      return {
        cache: pending.plugin,
        beforeSave: (signedInTenant: string) => {
          checkWizardTenant(signedInTenant)
          if (options?.expectedTenant && options.expectedTenant.toLowerCase() !== signedInTenant) throw new Error("You signed in to a different tenant. Sign in with an account from this tenant.")
          for (const [key, value] of Object.entries(pending.cacheWrites())) cache.set(key, value)
        },
      }
    } : undefined
    const account = await auth.signIn(tenant, clientId, { ...(loginHint ? { loginHint } : {}), onBrowserDone: () => phase("completing"), stage }).finally(returnToApp).catch((error: unknown) => {
      const event = signInEvent(error)
      diagnostics?.record(event, isSetupError(event) ? "signin" : undefined)
      throw error
    })
    diagnostics?.record({ name: "signin", props: { result: "ok" } })
    phase("license")
    if (stage) await license.startOnboardingTrial(account.tenantId).catch(() => undefined).finally(pushLicense)
    else {
      await requireForNewTenant(account.tenantId)
    }
    // A tenant that is signed in to for the first time is not connected yet; its first check comes with its first backup.
    void health.check(account.tenantId, "signIn").catch(() => undefined)
    return account
  }))
  // Signing in again also renews the ID token an organization license is checked with.
  handleTrusted("auth:reauthenticate", async (_event, tenantId: unknown, clientId: unknown, scope?: unknown) => {
    if (!isGuid(tenantId) || !isGuid(clientId)) throw new Error("Choose a tenant and a valid application ID.")
    if (scope !== undefined && !isResourceScope(scope)) throw new Error("Unknown sign-in scope.")
    const account = await reauthenticate(tenantId, clientId, scope)
    void health.check(tenantId, "signIn").catch(() => undefined)
    try {
      await license.requireEntitlement(tenantId, { retry: true })
    } finally {
      pushLicense()
    }
    return account
  })
  const reauthenticate = async (tenantId: string, clientId: string, scope: string = RESOURCE_SCOPES.graph) => {
    requireOwnReauthenticationClient(clientId)
    return auth.reauthenticate(tenantId, clientId, scope).finally(returnToApp)
  }
  handleTrusted("auth:signOut", async (_event, tenantId: string) => {
    const removeReader = prepareReaderRemoval(tenantId)
    // First, so the sign-out is a full one: nothing keeps reading the tenant with its app.
    leaveAppSignIn(tenantId)
    await auth.signOut(tenantId)
    // The Backup Reader's private key goes with the tenant's sign-in on this computer.
    removeReader()
    health.signedOut(tenantId)
    pushLicense()
  })
  handleTrusted("auth:accounts", (): SignedInAccount[] => {
    const administrators = auth.accounts().map((account) => {
      const administrator = isGuid(account.tenantId) ? appSignIn!.state(account.tenantId).administrator : null
      return administrator ? { ...account, until: administrator.until } : account
    })
    const signedIn = new Set(administrators.map((account) => account.tenantId.toLowerCase()))
    return [...administrators, ...signedInTenants().filter((tenant) => !signedIn.has(tenant.toLowerCase())).flatMap((tenant) => {
      const account = actingAccount(tenant)
      return account ? [{ ...account, username: APP_SIGN_IN_NAME, app: true as const }] : []
    })]
  })
  const appSignInTenant = (tenantId: unknown) => {
    if (!isGuid(tenantId) || !tenantProfile(tenantId)) throw new Error("Connect this tenant first.")
    return tenantId.toLowerCase()
  }
  handleTrusted("auth:appSignIn", (_event, tenantId: unknown) => appSignIn!.state(appSignInTenant(tenantId)))
  handleTrusted("auth:setAppSignIn", (_event, tenantId: unknown, enabled: unknown) => withPlanError(async () => {
    const tenant = appSignInTenant(tenantId)
    if (enabled === true) {
      await requireReaderPlan(tenant)
      if (engine.liveRuns(tenant).length) throw new Error("A backup of this tenant is running with your sign-in. Wait for it to finish, then try again.")
      // Nothing may read with an identity that was never seen to read. The test also covers the backup storage.
      const { warning } = await testReader(tenant)
      if (warning) throw new Error(warning)
      await appSignIn!.enable(tenant)
    } else leaveAppSignIn(tenant)
    mainWindow?.webContents.send("health:changed", tenant)
    return appSignIn!.state(tenant)
  }))
  handleTrusted("auth:endAdministratorSignIn", async (_event, tenantId: unknown) => {
    const tenant = appSignInTenant(tenantId)
    if (appSignIn!.changing(tenant)) {
      throw new Error(`A change is running with this administrator's sign-in. It is signed out after the change finishes, ${ADMIN_SESSION_MINUTES} minutes after its last use.`)
    }
    if (appSignIn!.enabled(tenant)) await appSignIn!.end(tenant)
    return appSignIn!.state(tenant)
  })
  handleTrusted("auth:connection", (_event, tenantId: unknown) => {
    if (!isGuid(tenantId) || !tenantProfile(tenantId)) return null
    return connections.get(tenantId)
  })
  handleTrusted("auth:tenuvaultAppAvailable", () => license.tenuvaultAppEnabled(true))
  const WIZARD_LICENSE_KEY = "auth.wizardLicenseTenant"
  const releaseWizardLicense = async (tenant: string) => {
    if (!wizardExistingTenant(tenant) && !accounts.get(tenant)) await license.releaseTenant(tenant)
    if (appStore.get(WIZARD_LICENSE_KEY) === tenant) appStore.delete(WIZARD_LICENSE_KEY)
    pushLicense()
  }
  let cleanupWizard = Promise.resolve()
  const wizard = new WizardSignIn({
    // The bearer is staged in memory, before a connection exists for the normal fetch bridge.
    fetch: chromiumFetch,
    resolveTenant: input => resolveOnboardingTenant(input, bridgedFetchLater),
    connected: tenant => wizardExistingTenant(tenant) || Boolean(accounts.get(tenant)),
    enabled: () => license.tenuvaultAppEnabled(true),
    stage: async (tenant, _method, choice) => {
      await cleanupWizard
      const staged = stageConnectionCache(cache, TENUVAULT_CLIENT_ID)
      const packs = tenantPermissionPacks(choice!, { azure: false, audit: false })
      return { ...(await auth.stageTenuVaultSignIn(tenant, staged.plugin, packs, true).finally(returnToApp)), cacheWrites: staged.cacheWrites }
    },
    startTrial: async ({ account, idToken }) => {
      stagedWizardProof.set(account.tenantId, { idToken: idToken!, clientId: account.clientId })
      try {
        await license.startOnboardingTrial(account.tenantId).catch(() => undefined)
      } finally {
        stagedWizardProof.delete(account.tenantId)
        pushLicense()
      }
    },
    checkLicense: async ({ account, idToken }) => {
      appStore.set(WIZARD_LICENSE_KEY, account.tenantId)
      stagedWizardProof.set(account.tenantId, { idToken: idToken!, clientId: account.clientId })
      try {
        await license.checkNewTenant(account.tenantId)
      } finally {
        stagedWizardProof.delete(account.tenantId)
        pushLicense()
      }
    },
    releaseLicense: async ({ account, idToken }) => {
      stagedWizardProof.set(account.tenantId, { idToken: idToken!, clientId: account.clientId })
      try { await releaseWizardLicense(account.tenantId) }
      finally { stagedWizardProof.delete(account.tenantId) }
    },
    enroll: ({ method, staged }, profile, choice) => {
      const tenant = staged.account.tenantId
      connections.enroll(tenant, { method }, profile, staged, moduleSettings.choiceEntries(tenant, choice))
      try { appStore.delete(WIZARD_LICENSE_KEY); notifyAccountChange(tenant); mainWindow?.webContents.send("health:changed", tenant); pushLicense() } catch { console.warn("[auth] Could not notify the window of the sign-in change") }
      void health.check(tenant, "signIn").catch(() => undefined)
    },
  })
  handleTrusted("auth:wizardStage", (_event, tenant, method, choice) => wizard.stage(tenant, method, choice))
  handleTrusted("auth:wizardFinish", (_event, id, profile, choice) => wizard.finish(id, profile, choice))
  handleTrusted("auth:wizardDiscard", (_event, id) => wizard.discard(id))
  handleTrusted("auth:wizardPackConsent", async (_event, input, value, pack, action) => {
    const choice = (() => { try { return wizardChoice(value) } catch { return null } })()
    if (!choice || !await license.tenuvaultAppEnabled(true)) return { status: "error", issue: { code: "unavailable", message: "This permission request is unavailable." } }
    let tenant: string
    try { tenant = await resolveOnboardingTenant(input, bridgedFetchLater) }
    catch (error) { return { status: "error", issue: wizardFailure(error).error } }
    // A new tenant must finish the initial sign-in before a pack check has a tenant and account.
    if (tenant === ORGANIZATIONS && action !== "open" && action !== "handoff") return { status: "error", issue: { code: "invalid_request", message: "Sign in first to check permissions." } }
    const held = wizard.pendingPackSignIn(tenant)
    const heldCache = held?.cacheWrites?.()
    const options = stagedPackActions(auth, heldCache ? { get: key => heldCache[key] ?? null } : cache, held?.account)
    const packs = tenantPermissionPacks(choice, { azure: false, audit: false })
    const onboarding: PermissionPack = { id: "onboarding-backup", label: "selected backup", resource: "graph", scopes: [...new Set(packs.flatMap(item => item.scopes))] }
    const result = await packConsent.act(tenant, pack, action, async id => {
      if (wizardExistingTenant(id) || !await license.tenuvaultAppEnabled(true) || wizardExistingTenant(id)) return null
      return [onboarding, ...packs]
    }, options).finally(returnToApp)
    if (result.status !== "verified" || !held || pack !== onboarding.id) return result
    const refreshed = await wizard.refreshPackSignIn(held, choice, onboarding.scopes, options.cacheWrites)
    return refreshed ? { status: "verified", wizard: refreshed }
      : { status: "error", issue: { code: "wrong_account", message: "The sign-in changed. Check backup access again." } }
  })
  handleTrusted("setup:enrollOwnApp", (_event, tenant, clientId, profile, value, importId) => {
    try {
      const signedIn = isGuid(tenant) && isGuid(clientId) ? accounts.get(tenant.toLowerCase()) : null
      if (!signedIn || signedIn.clientId.toLowerCase() !== clientId.toLowerCase()) throw new ConnectionSwitchError("sign_in_required", "Sign in to this tenant first.")
      if (typeof profile !== "string" || profile.length > 64_000) throw new ConnectionSwitchError("invalid_request", "Choose valid backup storage.")
      const choice = wizardChoice(value)
      connections.enroll(signedIn.tenantId, { method: "ownApp", clientId }, profile, { account: signedIn, accessToken: "" }, {
        ...moduleSettings.choiceEntries(signedIn.tenantId, choice), ...managed.enrollment(signedIn.tenantId, clientId, importId),
      })
      try { notifyAccountChange(signedIn.tenantId); mainWindow?.webContents.send("health:changed", signedIn.tenantId) } catch { console.warn("[auth] Could not notify the window of the sign-in change") }
      return { result: true }
    } catch (error) { return wizardFailure(error) }
  })
  // Pending storage uses only these operations. Ordinary tokens and saved permission plans still
  // follow the current profile until the storage selection is committed.
  const azureStorageSession = (tenant: string, wizardId: unknown) => {
    if (wizardId !== undefined) {
      const staged = wizard.azureStorageSignIn(wizardId, tenant)
      return staged && { account: staged.account, cache: staged.cacheWrites?.() }
    }
    const account = accounts.get(tenant)
    if (tenantProfile(tenant) && connections.get(tenant)?.method === "tenuvaultApp" && account?.clientId === TENUVAULT_CLIENT_ID) return { account, cache: undefined }
  }
  const pendingAzurePlan = async (tenant: string, wizardId: unknown) => {
    if (wizardId === undefined) return license.requireEntitlement(tenant, { retry: true })
    if (!license.plan(tenant)) await wizard.checkAzureStorageLicense(wizardId, tenant)
    return license.plan(tenant)
  }
  const azureStorageToken = async (tenantId: unknown, wizardId: unknown, resource: "management" | "storage") => {
    if (!isGuid(tenantId)) throw new Error("Choose a valid tenant.")
    const tenant = tenantId.toLowerCase()
    const before = azureStorageSession(tenant, wizardId)
    if (!before || !await license.tenuvaultAppEnabled(true)) throw new Error("Sign in to the TenuVault app in this tenant.")
    const plan = await pendingAzurePlan(tenant, wizardId)
    if (!plan || !allows(plan, "azureStorage")) throw new PlanRequired("azureStorage")
    const staged = stageConnectionCache(wizardId === undefined ? cache : { get: key => before.cache?.[key] ?? null }, TENUVAULT_CLIENT_ID)
    const token = await auth.azureStorageToken(before.account, staged.plugin, resource)
    if (azureStorageSession(tenant, wizardId)?.account.homeAccountId !== before.account.homeAccountId ||
      !license.connectMethodEnabledNow("tenuvaultApp")) throw new Error("The sign-in changed. Choose storage again.")
    return token
  }
  handleTrusted("auth:azureStoragePackConsent", async (_event, tenantId: unknown, pack: unknown, action: unknown, wizardId?: unknown) => {
    const tenant = isGuid(tenantId) ? tenantId.toLowerCase() : ""
    const session = azureStorageSession(tenant, wizardId)
    const staged = stageConnectionCache(wizardId === undefined ? cache : { get: key => session?.cache?.[key] ?? null }, TENUVAULT_CLIENT_ID)
    const changed = () => new ConnectionSwitchError("wrong_account", "The sign-in changed. Choose storage again.")
    const currentSession = () => {
      if (!session || azureStorageSession(tenant, wizardId)?.account.homeAccountId !== session.account.homeAccountId ||
        !license.connectMethodEnabledNow("tenuvaultApp")) throw changed()
      return session
    }
    let browserAccountVerified = false
    const result = await packConsent.act(tenant, pack, action, async id => {
      if (!session || !await license.tenuvaultAppEnabled(true) || !azureStorageSession(id, wizardId)) return null
      const plan = await pendingAzurePlan(id, wizardId).catch(() => null)
      return plan && allows(plan, "azureStorage") && azureStorageSession(id, wizardId) ? AZURE_STORAGE_PACKS : null
    }, {
      signInForPack: async (id, selectedPack, checkOnly) => {
        const { account } = currentSession()
        await auth.signInForPack(id, staged.plugin, selectedPack, checkOnly, account.homeAccountId, () => { browserAccountVerified = true }, account.username)
        currentSession()
      },
      recheck: async (_id, selectedPack) => {
        const { account } = currentSession()
        await auth.silentPackCheck(account, staged.plugin, selectedPack)
        currentSession()
      },
    }).finally(returnToApp)
    if (result.status !== "verified" || !browserAccountVerified) return result

    // Discovery and Check access must use the renewed cache after the browser verifies this account.
    try {
      currentSession()
      const writes = staged.cacheWrites()
      if (wizardId === undefined) {
        for (const [key, value] of Object.entries(writes)) cache.set(key, value)
      } else {
        const pending = wizard.azureStorageSignIn(wizardId, tenant)
        const previous = pending?.cacheWrites
        if (!pending || Object.keys(writes).some(key => previous?.()[key] !== session?.cache?.[key])) throw changed()
        pending.cacheWrites = () => {
          previous?.()
          return writes
        }
      }
      return result
    } catch {
      const error = changed()
      return { status: "error", issue: { code: error.code, message: error.message } }
    }
  })
  const fetchPendingAzure = withNetworkErrors((input, init) => chromiumFetch(input, { ...init, redirect: "error" }))
  handleTrusted("backups:discoverAzureStorage", async (_event, tenant, wizardId) => {
    const token = await azureStorageToken(tenant, wizardId, "management")
    const result = await discoverAzureResources(fetchPendingAzure, token)
    if (!result) throw new Error("Failed to access Azure subscriptions")
    return result.storageAccounts
  })
  handleTrusted("auth:packConsentPlan", async (_event, tenant: unknown) => {
    if (typeof tenant !== "string") return null
    const id = tenant.toLowerCase()
    await capabilities.refreshRestoreAccessBounded(id)
    const packs = await consentPlan(id)
    if (!packs) return null
    return buildPackReviewPlan(packs, connections.get(id), service => restorePackForService(id, service))
  })
  const actOnConnectedPack = async (tenant: string, pack: unknown, action: unknown, plan: typeof consentPlan | (() => Promise<PermissionPack[]>)) => {
    const options = connectedPackActions(tenant)
    const result = await packConsent.act(tenant, pack, action, plan, options).finally(returnToApp)
    if (result.status === "verified") {
      try {
        options.saveVerifiedCache()
      } catch {
        return { status: "error", issue: { code: "wrong_account", message: "The sign-in changed. Check permissions again." } } satisfies PackConsentResult
      }
    }
    return result
  }
  handleTrusted("auth:packConsent", async (_event, tenant: unknown, pack: unknown, action: unknown): Promise<PackConsentResult> => {
    const id = typeof tenant === "string" ? tenant.toLowerCase() : ""
    const record = isGuid(id) ? connections.get(id) : null
    const account = record?.method === "tenuvaultApp" ? accounts.get(id) : null
    const selected = account?.clientId === TENUVAULT_CLIENT_ID ? currentPacks(id).find(item => item.id === pack) : undefined
    const result = await actOnConnectedPack(id, pack, action, consentPlan)
    if (result.status !== "verified") return result
    if (selected?.resource === "graph" && record && (
      accounts.get(id)?.homeAccountId !== account?.homeAccountId ||
      JSON.stringify(currentPacks(id).find(item => item.id === pack)) !== JSON.stringify(selected) ||
      !license.connectMethodEnabledNow("tenuvaultApp") ||
      !connections.addVerifiedGraphScopes(id, record, selected.scopes, {})
    )) {
      return { status: "error", issue: { code: "wrong_account", message: "The sign-in or permission pack changed. Check permissions again." } }
    }
    void health.check(id, "again").catch(() => undefined)
    return result
  })
  handleTrusted("auth:restorePackConsent", async (_event, tenantId: unknown, service: unknown, action: unknown): Promise<PackConsentResult> => {
    const unavailable: PackConsentResult = { status: "error", issue: { code: "unavailable", message: "Restore access is unavailable for this connection and service." } }
    if (!isGuid(tenantId) || typeof service !== "string" || !MODULE_BY_ID.has(service as ModuleId)) return unavailable
    const tenant = tenantId.toLowerCase()
    const id = service as ModuleId
    if (!tenantProfile(tenant) || !await license.tenuvaultAppEnabled(true)) return unavailable
    const record = connections.get(tenant)
    if (record?.method !== "tenuvaultApp") return unavailable
    const pack = restorePackForService(tenant, id)
    if (!pack?.scopes.some(isPackWriteScope)) return unavailable
    const account = accounts.get(tenant)
    const checked = await actOnConnectedPack(tenant, pack.id, action, async () => [pack])
    if ((action !== "check" && action !== "request") || checked.status !== "verified") return checked
    if (!account || !saveVerifiedRestorePack(tenant, id, record, account.homeAccountId, pack)) return unavailable
    void health.check(tenant, "again").catch(() => undefined)
    return { status: "verified" }
  })
  handleTrusted("auth:refreshRestoreAccess", async (_event, tenant: unknown) => {
    if (isGuid(tenant)) await capabilities.refreshRestoreAccessBounded(tenant)
  })
  handleTrusted("auth:switchConnection", async (_event, tenantId: unknown, target: unknown) => auditChange(isGuid(tenantId) ? [tenantId] : [], "Change sign-in method", async () => {
    const outcome = await connections.switchForIpc(tenantId, target, returnToApp)
    if ("error" in outcome) return outcome
    const { account, ...result } = outcome.result
    try { notifyAccountChange(account.tenantId) } catch { console.warn("[auth] Could not notify the window of the sign-in change") }
    try { pushLicense() } catch { console.warn("[auth] Could not notify the window of the license status") }
    try { mainWindow?.webContents.send("schedules:changed", scheduler.list()); tray.refresh() } catch { /* Schedule list refreshes on open. */ }
    void Promise.resolve().then(() => health.check(account.tenantId, "signIn")).catch(() => undefined)
    return { result }
  }))
  handleTrusted("auth:savedDirectoryRestores", (_event, tenantId: unknown) => {
    if (typeof tenantId !== "string") throw new Error("Choose a signed-in tenant.")
    return directoryRestoreUnfinished(tenantId)
  })
  if (privilegedRestoreEnabled) handleTrusted("auth:appMetadataRemoval", (_event, tenant: unknown, retry: unknown) => {
    if (!isGuid(tenant)) throw new Error("Choose a signed-in tenant.")
    const id = tenant.toLowerCase()
    if (!accounts.get(id)) throw new Error("Sign in to this tenant.")
    return retry === true ? directoryRestoreRetryAppMetadataRemoval(id) : metadataAccess?.status(id)
  })
  // Stops waiting for a sign-in the admin abandoned in the browser.
  handleTrusted("auth:cancelSignIn", () => { const consent = packConsent.cancel(); return auth.cancelInteractive() || consent })
  // Copies the sign-in address a waiting sign-in opened, for another browser. Only whether it was
  // copied goes back; the address goes from here to the clipboard.
  handleTrusted("auth:copySignInLink", (_event, kind: unknown) => copySignInLink(kind, { signin: () => auth.signInLink(), setup: () => registrationSetup.signInLink() }, (text) => clipboard.writeText(text)))
  handleTrusted("auth:reopenSignIn", async (_event, kind: unknown) => {
    const url = kind === "signin" ? auth.signInLink() : kind === "setup" ? registrationSetup.signInLink() : kind === "consent" ? packConsent.signInLink() : null
    if (!url || !isMicrosoftLoginUrl(url)) return false
    await shell.openExternal(url)
    return true
  })
  // The setup script leaves its two closing lines on the clipboard; only those two IDs are passed on.
  // Electron reads the clipboard asynchronously, so the text has to be awaited before it is parsed.
  handleTrusted("setup:clipboardIds", async () => setupIdsFromClipboard(await clipboard.readText()))
  // The guided setup saves the app registration script it ships with; nothing else is written.
  handleTrusted("setup:saveScript", async () => {
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: "Save the TenuVault setup script",
      defaultPath: join(app.getPath("documents"), SETUP_SCRIPT_FILE_NAME),
      filters: [{ name: "PowerShell script", extensions: ["ps1"] }],
    })
    if (result.canceled || !result.filePath) return { saved: false }
    await writeSelectedFile(result.filePath, setupScriptFile(desktopSetupScript))
    diagnostics?.record({ name: "script_saved" })
    return { saved: true, folder: dirname(result.filePath), fileName: basename(result.filePath) }
  })

  const isTenantId = (value: unknown): value is string =>
    typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  const withStatus = async (action: () => Promise<void>) => {
    try {
      await action()
      return license.status(signedInTenants())
    } finally {
      pushLicense()
    }
  }
  handleTrusted("license:chooseCommunity", (_event, tenantId: unknown) => withStatus(async () => {
    if (!isTenantId(tenantId)) throw new Error("Unknown tenant.")
    license.chooseCommunity(tenantId)
  }))
  handleTrusted("license:startTenantTrial", (_event, tenant: unknown) => {
    if (!isTenantId(tenant)) throw new Error("Unknown tenant.")
    return withStatus(() => license.startTenantTrial(tenant))
  })
  handleTrusted("license:tenantTrialAction", (_event, tenant: unknown, action: unknown, email: unknown) => {
    if (!isTenantId(tenant)) throw new Error("Unknown tenant.")
    if (action !== "extend_trial" && action !== "end_trial" && action !== "resume_trial" && action !== "trial_contact" && action !== "acknowledge") throw new Error("Unknown trial action.")
    if (email !== undefined && (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new Error("Enter a valid email address.")
    const proof = action === "trial_contact" ? wizard.trialContactProof(tenant) : undefined
    if (!proof) return withStatus(() => license.tenantTrialAction(tenant, action, email as string | undefined))
    return withStatus(async () => {
      try { await license.tenantTrialAction(tenant, action, email as string | undefined, proof) }
      catch { throw new Error("Could not save the trial contact. Check your sign-in and try again.") }
    })
  })
  const trialUsage = cachedTrialUsage(appStore, workspaceStore)
  handleTrusted("license:trialWorkflowsConfigured", (_event, tenant: unknown) => isTenantId(tenant) && trialWorkflowsConfigured(workspaceStore, tenant.toLowerCase()))
  handleTrusted("license:trialUsage", (_event, tenant: unknown) => {
    if (!isTenantId(tenant)) return null
    const period = license.trialUsagePeriod(tenant.toLowerCase())
    return period ? trialUsage(tenant.toLowerCase(), period.since, period.until, license.trialUsageTally(tenant.toLowerCase())) : null
  })
  handleTrusted("license:retryTrialHealth", () => license.checkTrialHealth(true))
  handleTrusted("license:status", licenseStatusHandler(license, currentLicenseStatus))
  handleTrusted("license:refresh", () => withStatus(refreshAndRenew))
  handleTrusted("license:setKey", (_event, key: unknown) => {
    if (typeof key !== "string" || key.length > 256) throw new Error("Enter a valid license key.")
    return withStatus(() => license.setKey(key, signedInTenants()))
  })
  handleTrusted("license:replaceKey", (_event, key: unknown) => {
    if (typeof key !== "string" || key.length > 256) throw new Error("Enter a valid license key.")
    return withStatus(() => license.replaceKey(key, signedInTenants()))
  })
  handleTrusted("license:retry", (_event, tenantId: unknown) => {
    if (tenantId !== undefined && tenantId !== null && !isTenantId(tenantId)) throw new Error("Unknown tenant.")
    return withStatus(() => license.retry(tenantId ? [tenantId] : signedInTenants()))
  })
  handleTrusted("license:setShared", (_event, tenantId: unknown, shared: unknown) => {
    if (!isTenantId(tenantId)) throw new Error("Unknown tenant.")
    if (typeof shared !== "boolean") throw new Error("Choose whether to share the license.")
    return withStatus(() => license.setShared(tenantId, shared))
  })
  handleTrusted("license:deactivate", () => withStatus(() => license.deactivate()))
  handleTrusted("license:checkNewTenant", (_event, tenantId: unknown) => {
    if (!isTenantId(tenantId)) throw new Error("Unknown tenant.")
    return withPlanError(() => withStatus(() => requireForNewTenant(tenantId)))
  })
  // Releasing needs the sign-in for organization licenses, so it runs before the sign-out.
  // A key activation the service could not release is kept and released at the next start.
  // The tenant's schedule goes with it.
  handleTrusted("license:releaseTenant", (_event, tenantId: unknown) => {
    if (!isTenantId(tenantId)) throw new Error("Unknown tenant.")
    return withStatus(async () => {
      const removeReader = prepareReaderRemoval(tenantId)
      scheduler.remove(tenantId)
      documentation.scheduler.remove(tenantId)
      await license
        .releaseTenant(tenantId)
        .catch((error: unknown) => console.warn(`[license] Could not release ${tenantId}:`, error))
      await auth.signOut(tenantId)
      removeReader()
      health.forget(tenantId)
    })
  })
  handleTrusted("license:open", async (_event, target: unknown, options?: { source?: unknown; plan?: unknown; interval?: unknown }) => {
    // With a trial key, the checkout is created for the trial's customer; if that fails,
    // the plain checkout still opens.
    const trialToken = target === "checkout" ? license.trialCheckoutToken() : null
    const forTrial = trialToken ? await trialCheckoutUrl(LICENSE_API_BASE, trialToken, options ?? {}, chromiumFetch) : null
    const url = target === "buy"
      ? licenseBuyUrl(LICENSE_BUY_URL, options?.source)
      : target === "checkout"
        ? forTrial ?? licenseCheckoutUrl(LICENSE_API_BASE, options?.plan, options?.source, options?.interval)
        : target === "portal" ? LICENSE_PORTAL_URL : null
    if (!url || new URL(url).protocol !== "https:") throw new Error("Refused to open an unexpected link.")
    await shell.openExternal(url)
  })

  handleTrusted("license:startTrial", (_event, email: unknown, options?: { source?: unknown }) =>
    requestTrialKey(LICENSE_API_BASE, email, options?.source, chromiumFetch))
  // While a trial key is on its way, the renderer asks for a key the admin copied from the email.
  handleTrusted("license:clipboardKey", async () => {
    const key = licenseKeyFromClipboard(await clipboard.readText())
    return key && !license.isSavedKey(key) ? key : null
  })

  ipcMain.on("storage:getSync", (event, key: unknown) => {
    if (!trustedSender(event)) { event.returnValue = null; return }
    try {
      const name = rendererStorageKey(key)
      event.returnValue = name === "tenuvault_tenants" ? connections.activeProfiles() : appStore.get(RENDERER_STORAGE_PREFIX + name)
    } catch {
      event.returnValue = null
    }
  })
  handleTrusted("storage:set", (_event, key: unknown, value: unknown) => {
    const name = rendererStorageKey(key)
    const text = rendererStorageValue(value)
    // The first tenant saved on this computer is the end of the setup.
    const firstTenant = name === "tenuvault_tenants" && connectedTenantIds().length === 0
    const previousTenants = name === "tenuvault_tenants" ? connectedTenantIds() : []
    if (name === "tenuvault_tenants") {
      const previous = new Map(previousTenants.map(id => [id, tenantProfile(id)]))
      connections.saveProfiles(text)
      void retryAudit()
      for (const [id, profile] of previous) {
        const next = tenantProfile(id)
        if (!profile || !next) continue
        if (profile.storageAccountName !== next.storageAccountName) operationAudit(id, "Change storage")("succeeded", { count: 1 })
        if (profile.clientId !== next.clientId) operationAudit(id, "Change sign-in method")("succeeded", { count: 1 })
      }
    } else if (name.startsWith("tenuvault_cloud_backup_")) saveCloudLink(appStore, RENDERER_STORAGE_PREFIX + name, text)
    else appStore.set(RENDERER_STORAGE_PREFIX + name, text)
    if (name === "tenuvault_tenants") for (const tenant of new Set([...previousTenants, ...connectedTenantIds()])) health.connectionsChanged(tenant)
    if (firstTenant && connectedTenantIds().length > 0) diagnostics?.record({ name: "tenant_added" })
  })
  handleTrusted("storage:remove", (_event, key: unknown) => {
    const name = rendererStorageKey(key)
    const previousTenants = name === "tenuvault_tenants" ? connectedTenantIds() : []
    if (name === "tenuvault_tenants") connections.saveProfiles(null)
    else if (name.startsWith("tenuvault_cloud_backup_")) saveCloudLink(appStore, RENDERER_STORAGE_PREFIX + name, null)
    else appStore.delete(RENDERER_STORAGE_PREFIX + name)
    for (const tenant of previousTenants) health.connectionsChanged(tenant)
  })

  let importingArchive = false
  handleTrusted("backups:importArchive", async () => {
    if (importingArchive) throw new Error("An archive import is already open")
    importingArchive = true
    try {
      const selected = await dialog.showOpenDialog(mainWindow!, { title: "Review backup archive", properties: ["openFile"], filters: [{ name: "TenuVault backup", extensions: ["zip", "tar"] }] })
      if (selected.canceled || !selected.filePaths[0]) return { imported: false }
      const large = selected.filePaths[0].toLowerCase().endsWith(".tar")
      if (!large) assertArchiveFileSize((await stat(selected.filePaths[0])).size)
      const archive = large ? await reviewLargeArchive(selected.filePaths[0]) : await reviewArchive(await readFile(selected.filePaths[0]))
      await gate.check(archive.tenantId, "raw.export")
      const confirm = async () => (await dialog.showMessageBox(mainWindow!, { type: "warning", title: "Review backup archive", message: `Import ${archive.count} policy snapshots?`, detail: `Source tenant: ${archive.tenantId}\nBackup: ${archive.backupId}\nSHA-256: ${archive.digest}\n\nThe archive declares its source identity; it is not signed. Use files supplied by a source you trust. Snapshots will be encrypted on this device. Import does not change Intune. Use the tenant's local backup storage and the existing restore preview to restore later.`, buttons: ["Cancel", "Import locally"], defaultId: 0, cancelId: 0 })).response === 1
      // The license check can claim a slot for the archive's tenant, so it runs only once the import is confirmed.
      if ("path" in archive) {
        if (!(await confirm())) return { imported: false }
        await license.checkNewTenant(archive.tenantId, { retry: false })
        await importLargeArchive(getLocalStore(), archive)
      } else if (!(await importConfirmedArchive(getLocalStore(), archive, confirm, (tenantId) => license.checkNewTenant(tenantId, { retry: false })))) return { imported: false }
      return { imported: true, tenantId: archive.tenantId, backupId: archive.backupId }
    } finally { importingArchive = false }
  })
  handleTrusted("backups:settings", () => backupSettings())
  handleTrusted("backups:retention", async (_event, tenantId: unknown): Promise<BackupRetention> => {
    if (typeof tenantId !== "string") return { days: 0 }
    const days = backupAccess.retentionDays(tenantId)
    const account = tenantProfile(tenantId)?.storageAccountName
    // Cleanup keeps everything while the service cannot be asked, so nothing is shown as a copy either.
    if (account && !isLocalAccount(account) && (await gate.status(tenantId))?.account === account) {
      const policy = await sharedRetentionDays(tenantId, account, days)
      return { days: policy.paused ? 0 : policy.days }
    }
    const shared = days > 0 && account && !isLocalAccount(account) ? await sharedRetentionDays(tenantId, account, days).catch(() => ({ days: 0 })) : { days }
    return { ...savedRetentionPolicy(preferences.get()), days: shared.days }
  })
  handleTrusted("backups:inventoryProblem", (_event, tenantId: unknown) => {
    if (!isGuid(tenantId)) throw new Error("Unknown tenant.")
    return localInventoryProblem(getCheckStore(), localFolder(), tenantId)
  })
  handleTrusted("backups:exportDamagedFiles", async (_event, tenantId: unknown) => {
    if (!isGuid(tenantId) || tenantProfile(tenantId)?.storageAccountName !== localStorageAccountName(tenantId)) {
      throw new Error("Select a tenant with backups on this device.")
    }
    const store = getCheckStore()
    const { csv, count } = await localDamageReport(store, tenantId)
    if (store !== getCheckStore()) throw new Error("Backup settings changed. Refresh the backup list and try again.")
    if (!count) return { saved: false, count }
    const { saved } = await saveFileWithDialog(prepareGeneratedFile(csv, "TenuVault backup files to review.csv", "utf8"), "Save backup file list")
    return { saved, count }
  })
  handleTrusted("backups:cancel", async (_event, jobId: unknown) => {
    if (typeof jobId !== "string") throw new Error("Choose a running backup.")
    const job = engine.cancel(jobId)
    if (!job) throw new Error("This backup job is no longer available.")
    await engine.waitForJob(job)
  })
  handleTrusted("backups:scope", (_event, tenantId: unknown) => {
    if (typeof tenantId !== "string") throw new Error("Choose a tenant.")
    const reader = readerScheduled(tenantId) ? backupReader.status(tenantId) : null
    const readerCoverage = reader?.state === "verified" && Date.parse(reader.notAfter) > Date.now()
      ? { excludedTypes: reader.excludedTypes, manual: readsWithApp(tenantId) } : undefined
    return { ...scopes.get(tenantId), selection: moduleSettings.selection(tenantId), readerCoverage, scopeVersion: azureSettings.scopeVersion(tenantId) }
  })
  const servicesFor = (tenantId: unknown, clientId: unknown, refresh: boolean) => {
    if (typeof tenantId !== "string" || typeof clientId !== "string") throw new Error("Choose a tenant.")
    return servicesStatus(tenantId, moduleSettings, (force) => (accounts.get(tenantId) ? administratorToken : tokenFor)(tenantId, clientId, RESOURCE_SCOPES.graph, force), refresh,
      undefined,
      () => {
        if (!readerScheduled(tenantId)) return undefined
        const report = health.report(tenantId)
        return report.clientId.toLowerCase() === clientId.toLowerCase() ? report.readerReadableServices : undefined
      })
  }
  handleTrusted("services:status", (_event, tenantId: unknown, clientId: unknown, refresh: unknown) => servicesFor(tenantId, clientId, refresh === true))
  handleTrusted("services:setEnabled", (_event, tenantId: unknown, clientId: unknown, id: unknown, enabled: unknown, confirmation: unknown) => {
    // Both IDs are checked before saving, so a refused request never changes what backups include.
    if (typeof tenantId !== "string" || typeof clientId !== "string") throw new Error("Choose a tenant.")
    const module = MODULES.find(service => service.id === id)
    if (enabled === false && module?.defaultOn && (!confirmation || typeof confirmation !== "object" || !("confirmed" in confirmation) || confirmation.confirmed !== true)) {
      throw new Error(`Confirm turning off ${module.label}: new manual and scheduled backups will leave out this service.`)
    }
    moduleSettings.set(tenantId, id, enabled)
    mainWindow?.webContents.send("health:changed", tenantId)
    return servicesFor(tenantId, clientId, false)
  })
  // What TenuVault asks for at setup, and the opt-in areas, per service. Both answer with the
  // tenant's connection health, which says what each service and area may do with the choice.
  const connectedTenant = (tenantId: unknown) => {
    if (typeof tenantId !== "string" || !tenantProfile(tenantId)) throw new Error("Connect this tenant first.")
    return tenantId
  }
  handleTrusted("settings:joinManaged", async (_event, tenant: unknown, appearance: unknown) => {
    if (!isGuid(tenant) || process.platform !== "win32" || __TV_LAB_BUILD__) throw new Error("Enter the shared Windows tenant ID.")
    const id = tenant.toLowerCase()
    const { status } = await managed.request(id, { action: "read" }, null)
    if (!status.connection || !isGuid(status.connection.clientId)) throw new Error("Ask the first operator to save this tenant's shared settings.")
    const preview = settingsTransfer.open(writeSettingsFile({
      exportedAt: new Date().toISOString(), appVersion: app.getVersion(),
      tenants: [{ tenantId: id, name: status.connection.name, connection: status.connection, backupScope: status.mode !== "roles" || can(status.rights, "config.edit") ? status.policy?.scope : undefined }],
    }), appearance)
    managed.preview(id, status.connection.clientId, preview.importId)
    return preview
  })
  handleTrusted("backups:disconnectManaged", (_event, tenant: unknown) => {
    managed.disconnect(connectedTenant(tenant))
  })
  const sharedRequest = async (tenant: unknown, action: ManagedAction) => {
    if (process.platform !== "win32" || __TV_LAB_BUILD__) throw new Error("Shared scheduling requires a Windows installation.")
    const id = connectedTenant(tenant).toLowerCase()
    return managed.request(id, action, license.entitlementToken(id))
  }
  handleTrusted("backups:effectiveAccess", (_event, tenant: string) => gate.effective(tenant))
  handleTrusted("backups:access", async (_event, tenant) => (await sharedRequest(tenant, { action: "access" })).access!)
  handleTrusted("backups:saveAccess", async (_event, tenant, expected: number, assignments: Assignment[]) => {
    const response = await auditChange([tenant], "Change desktop access",
      () => sharedRequest(tenant, { action: "saveAccess", expected, assignments }))
    await gate.effective(tenant, true)
    mainWindow?.webContents.send("backups:accessChanged", tenant)
    return response.access!
  })
  handleTrusted("backups:resolvePrincipal", (_event, tenant, value) => {
    if (process.platform !== "win32" || __TV_LAB_BUILD__) throw new Error("Shared scheduling requires a Windows installation.")
    connectedTenant(tenant)
    return resolvePrincipal(managedExecutable, value)
  })
  handleTrusted("backups:activity", async (_event, tenant, before?: number) => {
    const page = (await sharedRequest(tenant, { action: "activity", before })).activity!
    // Only resolve actors from the authorized page. Auditors cannot look up arbitrary accounts.
    await Promise.all([...new Set(page.entries.map(entry => entry.actor))].map(async sid => {
      const principal = await resolvePrincipal(managedExecutable, sid).catch(() => undefined)
      if (principal?.sid === sid) for (const entry of page.entries) if (entry.actor === sid) entry.principal = principal
    }))
    return page
  })
  handleTrusted("backups:runManaged", async (_event, tenant) => (await sharedRequest(tenant, { action: "run" })).status)
  handleTrusted("backups:saveChannels", async (_event, tenant, channels: ManagedChannel[]) =>
    (await sharedRequest(tenant, { action: "notifications", channels })).status)
  handleTrusted("backups:managed", async (_event, tenant: unknown, action: ManagedAction) => {
    if (process.platform !== "win32" || __TV_LAB_BUILD__) throw new Error("Shared scheduling requires a Windows installation.")
    const id = connectedTenant(tenant).toLowerCase()
    const token = license.entitlementToken(id)
    const governed = await gate.status(id)
    if (!governed && !token && action.action !== "activity" && action.action !== "read" && action.action !== "discard" && action.action !== "recoverAudit") throw new Error("Activate Pro or Enterprise for this tenant first.")
    const send = (request: ManagedAction) => request.action === "save"
      ? auditChange([id], "Change shared schedule and retention", () => managed.request(id, request, token))
      : managed.request(id, request, token)
    if (action.action === "save") {
      const profile = tenantProfile(id)!
      const storage = profile.storageAccountName === localStorageAccountName(id) ? { kind: "local" as const }
        : { kind: "azure" as const, storageAccountName: profile.storageAccountName, subscriptionId: profile.subscriptionId,
            resourceGroupName: profile.resourceGroupName, location: profile.location }
      action = { action: "save", expected: action.expected, policy: action.policy,
        connection: !governed || can(governed.rights, "config.edit") ? { clientId: profile.clientId, name: profile.name, storage } : undefined }
      const current = scheduler.stored().find(item => item.tenantId.toLowerCase() === id)
      if (current?.enabled && action.policy.schedule.enabled) throw new Error("Pause the personal schedule for this tenant before enabling its shared schedule.")
    }
    if (action.action === "index") {
      const { destinationId } = action
      const current = (await send({ action: "read" })).status
      const selected = copyDestinations(current.copies).find(item => item.destinationId === destinationId)
      const indexSaved = await saveRecoveryIndex(mainWindow!, id, true,
        async before => (await send({ action: "index", before, destinationId })).index, saveLabDownload, selected?.location?.kind)
      return { ...(await send({ action: "read" })).status, indexSaved }
    }
    if (action.action === "history") {
      if (governed) throw new Error("Copy service history is unavailable in roles mode. Open shared backups in History.")
      const current = (await send({ action: "read" })).status
      if (current.account !== localStorageAccountName(id) || current.running || !process.env.ProgramData) throw new Error("Check service storage and wait for the backup to finish.")
      const source = join(process.env.ProgramData, "TenuVaultBackup-" + id, "Backups")
      const choice = await dialog.showMessageBox(mainWindow!, { type: "question", title: "Copy service history",
        message: `Copy encrypted service backups and audit entries for ${id} to this profile?`,
        detail: "Import the service recovery key first. Existing backups will be kept. No changes will be made to Microsoft Intune.",
        buttons: ["Cancel", "Copy and verify"], defaultId: 0, cancelId: 0 })
      if (choice.response !== 1) return current
      assertLocalFolderIdle(false)
      importingArchive = true
      try {
        const snapshot = new Date().toISOString()
        const folder = localFolder()
        const { copied, skipped, auditSkipped = 0 } = await copyVerifiedBackups(source, folder, backupKeys.existingKeyring(), path => {
          if (isStableBackupFolder(path, source) || isStableBackupFolder(source, path)) throw new Error("Choose a separate local folder.")
        }, current.account)
        if (!auditSkipped && current.auditPending === 0) {
          appStore.set(serviceCopyKey(id, folder, current.auditInstance), snapshot)
        }
        await dialog.showMessageBox(mainWindow!, { type: skipped || auditSkipped || current.auditPending !== 0 ? "warning" : "info", title: "Shared backup history",
          message: `Verified ${copied} backup folders. Skipped ${skipped} backup folders and ${auditSkipped} audit files.`,
          detail: current.auditPending == null ? "Refresh service status before copying history again."
            : current.auditPending > 0 ? "Choose Recover waiting entries before copying service history again."
            : "If backups are missing, check the service recovery key and try again after the backup finishes." })
      } finally { importingArchive = false }
      return current
    }
    if (action.action === "recovery") return saveServiceKey(mainWindow!, id, send)
    if (action.action === "certificate") {
      const result = await dialog.showSaveDialog(mainWindow!, {
        title: "Save the public Backup Reader certificate",
        defaultPath: "TenuVault-service-" + id + ".cer",
      })
      if (result.canceled || !result.filePath) return (await send({ action: "read" })).status
      const response = await send(action)
      if (!response.file) throw new Error("The service returned no file.")
      await writeSelectedFile(result.filePath, response.file, { mode: 0o600 })
      return response.status
    }
    if (action.action === "discard") {
      const current = (await send({ action: "read" })).status
      const { destinationId } = action
      const list = copyDestinations(current.copies)
      const selected = destinationId ? list.find(item => item.destinationId === destinationId) : list.length === 1 ? list[0] : undefined
      if (current.revision !== action.expected || !selected || unfinishedCopies(selected) !== action.pending) throw new Error("Reload shared settings first.")
      const choice = await dialog.showMessageBox(mainWindow!, { type: "warning", title: "Discard pending service copies",
        message: `Discard ${action.pending} pending copies for ${id} and stop shared copies?`,
        detail: [copyLabel(selected), nativeText("Primary backups, the shared schedule and delivered objects are kept.")].join("\n"),
        buttons: ["Cancel", "Discard and stop"], cancelId: 0, defaultId: 0 })
      return choice.response === 1 ? (await send(action)).status : current
    }
    if (!["read", "verify", "save", "acknowledge", "cancelRenewal", "recoverAudit", "retryCopies"].includes(action.action)) throw new Error("Unknown shared action")
    const response = await send(action)
    managed.connect(id, response.status)
    if (action.action === "read" && response.status.mode === "roles" && response.status.caller) {
      const account = await resolvePrincipal(managedExecutable, response.status.caller).catch(() => undefined)
      if (account?.sid === response.status.caller) response.status.callerName = account.name
    }
    return response.status
  })
  const renewManaged = async () => {
    if (process.platform !== "win32" || __TV_LAB_BUILD__) return
    for (const id of connectedTenantIds()) {
      if (!isGuid(id)) continue
      await managed.connectedStatus(id, license.entitlementToken(id))
        .then(status => checkCopyHold(id, true, status?.copies)).catch(() => undefined)
    }
  }
  handleTrusted("backups:copies", async (_event, tenant: unknown, action: CopyAction) => {
    const id = copyRequestTenant(tenant, action, connectedTenant)
    const governed = await gate.status(id)
    const canSaveIndex = !governed || can(governed.rights, "raw.export", WORKLOADS)
    const { destinationId } = action
    const status = () => action.offline === true ? { pending: 0, failed: 0 } : visibleCopyStatus(copies.status(id), governed?.rights)
    if (action.action === "status") {
      if (governed && !canSaveIndex && !can(governed.rights, "config.edit")) return { pending: 0, failed: 0 }
      return visibleCopyStatus(copies.status(id, destinationId), governed?.rights)
    }
    if (action.action === "inspect") return copies.inspect(id, destinationId)
    if (action.action === "history") {
      const current = visibleCopyStatus(copies.status(id, destinationId), governed?.rights)
      if (!current.lastObject) return current
      const text = await recoveryIndex(id, async before => copies.recoveryPage(id, before, destinationId))
      return { ...current, history: parseRecoveryIndex(text, id) }
    }
    if (action.action === "openIndex") {
      const { filePaths } = await dialog.showOpenDialog(mainWindow!, {
        title: "Import recovery index", properties: ["openFile"], filters: [{ name: "Recovery index", extensions: ["json"] }],
      })
      const history = filePaths[0] ? await readRecoveryIndex(filePaths[0], id) : undefined
      return { ...status(), history }
    }
    const saveIndex = async (selected = copies.config(id, destinationId)) => {
      await gate.check(id, "raw.export")
      if (!selected) throw new Error("Choose a secondary destination.")
      return saveRecoveryIndex(mainWindow!, id, false, async before => copies.recoveryPage(id, before, selected.id), saveLabDownload, selected.location.kind)
    }
    if (action.action === "index") return { ...status(), indexSaved: await saveIndex() }
    if (action.action === "abandon") {
      const current = copies.config(id, destinationId)
      if (!current) return copies.status(id)
      const pending = unfinishedCopies(copies.status(id, current.id))
      const offer = canSaveIndex && !!copies.status(id, current.id).lastObject
      const choice = await dialog.showMessageBox(mainWindow!, { type: "warning", title: "Stop secondary copies",
        message: `Discard ${pending} pending copies for ${id}?`,
        detail: [current.location.kind === "folder" ? current.location.root : `s3://${current.location.bucket}/${current.location.prefix}`,
          nativeText("This removes the encrypted queue from this computer and stops future transfers. Already delivered objects and your primary backups are kept.")].join("\n"),
        buttons: ["Cancel", "Discard and stop", ...(offer ? ["Save recovery index first…"] : [])], cancelId: 0, defaultId: 0 })
      if (choice.response === 2) await saveIndex()
      if (choice.response === 1) {
        await gate.check(id, "config.edit", undefined, true)
        if (engine.liveRuns(id).length || unfinishedCopies(copies.status(id, current.id)) !== pending) throw new Error("The queue changed. Review it again.")
        copies.abandon(id, current.id)
      }
      return status()
    }
    if (action.action === "recover" || action.action === "file") {
      // An imported folder index can suggest a catalog, never authorize reading its path.
      const file = action.action === "file" ? (await dialog.showOpenDialog(mainWindow!, action.name ? {
        title: "Choose the folder containing the backup", properties: ["openDirectory"],
      } : {
        title: "Choose a secondary copy", properties: ["openFile"], filters: [{ name: "TenuVault copy", extensions: ["tvc", "json"] }],
      })).filePaths[0] : undefined
      if (action.action === "file" && !file) return status()
      assertLocalFolderIdle(false)
      importingArchive = true
      let close: (() => void) | undefined
      try {
        const name = action.action === "recover" ? action.name : action.name || basename(file!)
        if (typeof name !== "string" || !/^[a-f0-9]{64}\.(?:tvc|json)$/.test(name)) throw new Error("Choose a recovery object")
        const json = name.endsWith(".json")
        const archive = action.action === "recover" ? await copies.review(id, name, action.backup, action.source, destinationId)
          : await reviewStoredCopy(folderTarget(randomUUID(), action.name ? file! : dirname(file!), json), name, json ? [] : backupKeys.existingKeyring(), id, action.backup ?? "")
        if ("close" in archive && typeof archive.close === "function") close = archive.close as () => void
        if (action.verifyOnly === true) {
          return { ...status(), verifiedCopy: { backupId: archive.backupId, count: archive.count } }
        }
        const confirm = async () => (await dialog.showMessageBox(mainWindow!, { type: "warning", title: "Recover secondary copy",
          message: `Import ${archive.backupId} to encrypted local storage?`,
          detail: [
            json && nativeText("JSON copies can be modified by anyone with write access. Only import a trusted backup."),
            nativeText(`Captured ${new Date(parseBackupName(archive.backupId)!.timestamp).toLocaleString(sayLocale("") || undefined)}`),
            nativeText(`Tenant ${id}`),
            nativeText(`${archive.count} snapshots. This does not change Microsoft Intune.`),
            "path" in archive && nativeText("Import reads the archive a second time and may incur storage transfer costs."),
          ].filter(Boolean).join("\n"),
          buttons: ["Cancel", "Import locally"], defaultId: 0, cancelId: 0 })).response === 1
        const beforeImport = async () => {
          await gate.check(id, "raw.export")
          await license.checkNewTenant(id, { retry: false })
        }
        if ("path" in archive) {
          if (!await confirm()) return status()
          await beforeImport()
          await importLargeArchive(getLocalStore(), archive)
        } else if (!await importConfirmedArchive(getLocalStore(), archive, confirm, beforeImport)) return status()
        return { ...status(), importedCopy: archive.backupId }
      } finally { close?.(); importingArchive = false }
    }
    if (action.action === "retry") {
      try { await copies.deliver(id, true, destinationId) } catch (error) { throw new Error(s3ErrorMessage(error) ?? "Delivery failed. Check destination access and retry.") }
      return copies.status(id)
    }
    let location: CopyLocation | null = null
    if (action.action === "folder") {
      const selection = await dialog.showOpenDialog(mainWindow!, { title: "Select a separate backup destination", properties: ["openDirectory", "createDirectory"] })
      if (selection.canceled || !selection.filePaths[0]) return status()
      location = { kind: "folder", root: selection.filePaths[0] }
    } else if (action.action === "s3") location = checkedS3(action.location)
    else if (action.action !== "disable") throw new Error("Invalid destination")
    const previous = () => location && destinationId === undefined ? undefined : copies.config(id, destinationId)
    const current = previous()
    if (destinationId !== undefined && current?.id !== destinationId) throw new Error("The destination changed. Review it again.")
    const display = location ?? current?.location
    if (!display) throw new Error("Choose a secondary destination.")
    const label = display.kind === "folder" ? display.root :
      `s3://${display.bucket}/${display.prefix}\n${nativeText(`Region ${display.region} · AWS account ${display.owner}`)}${display.kmsKey ? `\n${display.kmsKey}` : ""}`
    const offer = canSaveIndex && current && copies.status(id, current.id).lastObject && (!location || !sameCopyLocation(current.location, location))
    const consent = await dialog.showMessageBox(mainWindow!, { type: "warning", title: "Secondary backup destination",
      message: location?.kind === "s3" && location.format === "json"
        ? "Send readable JSON backups here? Anyone with permission to read these objects can see sensitive settings."
        : location ? "Send encrypted copies of future complete backups here?" : "Stop sending secondary copies?",
      detail: [`Tenant ${id}`, label, ...(location ? ["Creates a small .check file to verify write and read access."] : [])].map(nativeText).join("\n"), buttons: ["Cancel", location ? "Enable copies" : "Stop copies", ...(offer ? ["Save recovery index first…"] : [])], defaultId: 0, cancelId: 0 })
    if (consent.response === 2) await saveIndex(current)
    if (consent.response === 1) {
      await gate.check(id, "config.edit", undefined, true)
      if (engine.liveRuns(id).length) throw new Error("Wait for this backup to finish.")
      if (previous()?.id !== current?.id) throw new Error("The destination changed. Review it again.")
      if (location) await copies.enroll(id, location, destinationId)
      else copies.configure(id, null, current?.id)
    }
    return status()
  })
  const permissionAdditions = new AddPermissionsFlow({
    fetch: bridgedFetch,
    connection: async (tenantId, restoring) => {
      connectedTenant(tenantId)
      if (connections.get(tenantId)?.method === "tenuvaultApp") throw new Error("Review the TenuVault app permissions in Settings > Sign-in.")
      capabilities.requireWrite([tenantId])
      const account = accounts.get(tenantId.toLowerCase())
      const profile = tenantProfile(tenantId)
      if (!account || !profile || account.clientId.toLowerCase() !== profile.clientId.toLowerCase()) throw new Error("Sign in to the connected registration first.")
      const settings = moduleSettings.get(tenantId)
      const token = await auth.getAccessToken(tenantId, account.clientId, RESOURCE_SCOPES.graph)
      return { tenantId, clientId: account.clientId, username: account.username, homeAccountId: account.homeAccountId, scopes: permissionAdditionScopes(token), allowed: additionPermissions(settings, restoring) }
    },
    signIn: (connection, signal) => signInForPermissionAddition(connection, chromiumFetch, url => shell.openExternal(url), signal),
    // A token from Microsoft, not the cache. The health check runs once the new scopes are in it.
    refresh: async (connection, approved) => {
      const token = await auth.getAccessToken(connection.tenantId, connection.clientId, RESOURCE_SCOPES.graph, true)
      verifyPermissionAdditionToken(token, approved)
      await health.check(connection.tenantId, "again")
    },
    waiting: tenantId => mainWindow?.webContents.send("services:additionWaiting", tenantId),
    checkHealth: async connection => { await health.check(connection.tenantId, "again") },
  })
  handleTrusted("services:previewAddition", (_event, tenantId: unknown, missing: unknown, restoring: unknown) => permissionAdditions.preview(tenantId, missing, restoring === true))
  handleTrusted("services:confirmAddition", (_event, tenantId: unknown, id: unknown) => permissionAdditions.confirm(tenantId, id))
  handleTrusted("services:recheckAddition", (_event, tenantId: unknown) => permissionAdditions.recheck(tenantId))
  handleTrusted("services:cancelAddition", (_event, tenantId: unknown) => { if (typeof tenantId === "string") permissionAdditions.cancel(tenantId) })
  handleTrusted("services:setAccess", (_event, tenantId: unknown, id: unknown, access: unknown) => {
    const tenant = connectedTenant(tenantId)
    moduleSettings.setAccess(tenant, id, access)
    mainWindow?.webContents.send("health:changed", tenant)
    return health.report(tenant)
  })
  handleTrusted("services:setArea", (_event, tenantId: unknown, id: unknown, area: unknown, enabled: unknown) => {
    const tenant = connectedTenant(tenantId)
    moduleSettings.setArea(tenant, id, area, enabled)
    mainWindow?.webContents.send("health:changed", tenant)
    return health.report(tenant)
  })
  handleTrusted("health:report", (_event, tenantId: unknown) => health.report(connectedTenant(tenantId)))
  // `again` is the admin asking to check again, which always asks Microsoft; without it a page that opens gets a recent check's answer.
  handleTrusted("health:check", (_event, tenantId: unknown, again: unknown) => health.check(connectedTenant(tenantId), again === true ? "again" : "opened"))
  handleTrusted("health:acknowledge", (_event, tenantId: unknown, receipt: unknown) => health.acknowledge(connectedTenant(tenantId), receipt))
  handleTrusted("backups:failedAttempts", (_event, tenantId: unknown) => (typeof tenantId === "string" ? failedAttempts.list(tenantId) : []))
  handleTrusted("backups:liveRuns", (_event, tenantId: unknown) => (
    typeof tenantId === "string" ? engine.liveRuns(tenantId).filter(runId => !engine.get(runId)?.retryOf) : []
  ))
  handleTrusted("backups:setScope", (_event, tenantId: unknown, scope: unknown, scopeVersion: unknown) => {
    if (typeof tenantId !== "string" || !scope || typeof scope !== "object") throw new Error("Choose what to back up.")
    if (azureSettings.scopeVersion(tenantId) !== scopeVersion) {
      throw new Error(say("Backup choices changed. Close this editor, reopen it and review the current scope."))
    }
    const normalized = normalizeScope(scope as BackupScope)
    if (includedTypes(normalized, moduleSettings.selection(tenantId)).length === 0) throw new Error("Choose at least one type to back up.")
    return { ...scopes.set(tenantId, normalized), scopeVersion: azureSettings.scopeVersion(tenantId) }
  })
  // Every local storage request resolves the folder when it is made, so a change while a backup,
  // restore, download or import uses it would split that work across two folders.
  const assertLocalFolderIdle = (changingFolder = true) => {
    if (copies.readingPrimary() || (changingFolder && connectedTenantIds().some(id => isGuid(id) && isLocalAccount(tenantProfile(id)?.storageAccountName ?? "") && copies.waiting(id)))) {
      throw new Error("Secondary copies still need the backup folder. Wait for staging to finish or open Storage and recovery and choose Retry now or Discard pending and stop.")
    }
    if (importingArchive || engine.hasLocalWork() || localRoutesRunning()) {
      throw new Error("A backup, restore, download or archive import is using the backup folder. Wait for it to finish, then change the folder.")
    }
  }
  const setLocalFolder = (folder: string) => {
    guardBackupWrites?.(folder)
    const changed = localFolder() !== folder
    appStore.set(LOCAL_FOLDER_KEY, folder)
    localStore = null
    checkStore = null
    if (changed) for (const id of connectedTenantIds()) {
      if (tenantProfile(id)?.storageAccountName === localStorageAccountName(id)) operationAudit(id, "Change storage")("succeeded", { count: 1 })
    }
  }
  const useLabFolder = async (source: string, copy: boolean) => {
    if (!guardBackupWrites) throw new Error("The backup folder action is unavailable.")
    assertLocalFolderIdle()
    if (copy) {
      const keys = labCopyKeys()
      const confirmation = await dialog.showMessageBox(mainWindow!, {
        type: "question", title: "Copy and verify Lab backups?",
        message: "Continue only if TenuVault Lab created this recovery key and it was used exclusively by Lab to save backups.",
        detail: "TenuVault Lab copies backup files it can verify with that key. The original files stay in their folder.",
        buttons: ["Cancel", "Copy and verify"], defaultId: 0, cancelId: 0,
      })
      if (confirmation.response !== 1) return backupSettings()
      assertLocalFolderIdle()
      importingArchive = true
      try {
        const { copied, skipped } = await copyLabBackups(source, labFolder, keys, guardBackupWrites)
        setLocalFolder(labFolder)
        await dialog.showMessageBox(mainWindow!, {
          type: skipped ? "warning" : "info", title: "Lab backup copies",
          message: `Verified and copied ${copied} backup folders. Skipped ${skipped} unreadable or conflicting backups or files.`,
          detail: "The original files stay in their folder.",
        })
      } finally { importingArchive = false }
    } else setLocalFolder(labFolder)
    return backupSettings()
  }
  if (__TV_LAB_BUILD__) handleTrusted("backups:useLabFolder", (_event, copy: unknown) => useLabFolder(localFolder(), copy === true))
  handleTrusted("backups:chooseFolder", async () => {
    assertLocalFolderIdle()
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: "Choose where TenuVault stores backups",
      defaultPath: localFolder(),
      properties: ["openDirectory", "createDirectory"],
    })
    const folder = result.filePaths[0]
    if (!result.canceled && folder) {
      // Work may have started while the dialog was open.
      assertLocalFolderIdle()
      if (__TV_LAB_BUILD__ && labReadOnly(folder)) {
        const choice = await dialog.showMessageBox(mainWindow!, {
          type: "warning", title: "Use a separate backup folder", message: LAB_FOLDER_ERROR,
          buttons: ["Cancel", "Use the TenuVault Lab Backups folder", ...(labCopyKeys().length ? ["Copy verified Lab backups"] : [])],
          defaultId: 1, cancelId: 0,
        })
        if (choice.response !== 0) return useLabFolder(folder, choice.response === 2)
      } else setLocalFolder(folder)
    }
    return backupSettings()
  })
  handleTrusted("backups:openFolder", async (_event, tenantId: unknown) => {
    const { mkdir } = await import("node:fs/promises")
    const folder = localFolder()
    if (!__TV_LAB_BUILD__ || !labReadOnly(folder)) {
      guardBackupWrites?.(folder)
      await mkdir(folder, { recursive: true })
    }
    const failure = await shell.openPath(await folderToOpen(folder, tenantId))
    if (failure) throw new Error(failure)
  })
  handleTrusted("backups:exportRecoveryKey", async () => {
    const { fingerprint, recoveryKey, record } = backupKeys.prepareRecoveryExport()
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: "Save backup recovery key",
      defaultPath: join(app.getPath("documents"), `TenuVault recovery key ${fingerprint}.txt`),
      filters: [{ name: "Text", extensions: ["txt"] }],
    })
    if (result.canceled || !result.filePath) return { saved: false }
    await gate.ipc("backups:exportRecoveryKey", [])
    const { chmod } = await import("node:fs/promises")
    await writeSelectedFile(
      result.filePath,
      [
        "TenuVault backup recovery key",
        "",
        "Anyone with this key and your backup files can read your Intune configuration.",
        "Store it like a password, for example in your password manager, and delete this file.",
        "",
        `Key fingerprint: ${fingerprint}`,
        `Recovery key:    ${recoveryKey}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    )
    // The mode only applies to a new file; an overwritten file keeps its old permissions.
    // Windows has no owner-only mode bits, the profile folder's ACL protects the file there.
    if (!saveLabDownload && process.platform !== "win32") await chmod(result.filePath, 0o600)
    appStore.setMany(record)
    if (!backupKeys.recoveryExportRecorded()) throw new Error("The recovery key changed during export. Save the recovery key again.")
    return { saved: true, path: result.filePath }
  })
  handleTrusted("backups:importRecoveryKey", async (_event, recoveryKey: string) => {
    // The imported key encrypts every new backup on this device, so the admin confirms it here, not only in the renderer.
    const review = await dialog.showMessageBox(mainWindow!, { type: "warning", title: "Import recovery key", message: "Use this recovery key for new backups?", detail: "TenuVault encrypts new backups stored on this device with the imported key. Backups made with the previous key stay readable, and so do Azure backups that an earlier TenuVault version encrypted with the imported key. Import only a key you exported yourself or received from a source you trust.", buttons: ["Cancel", "Import key"], defaultId: 0, cancelId: 0 })
    if (review.response !== 1) return null
    if (__TV_LAB_BUILD__ && appStore.get("backup.lab-copy-key") === null) {
      const [key] = labCopyKeys()
      appStore.set("backup.lab-copy-key", key ? labCopyKeyId(key) : "")
    }
    backupKeys.importRecoveryKey(recoveryKey)
    localStore = null
    checkStore = null
    return backupSettings()
  })
  async function verifyAzureStorage(tenantId: string, clientId: string, account: string, wizardId?: unknown) {
    if (typeof clientId === "string" && clientId.toLowerCase() === TENUVAULT_CLIENT_ID) {
      if (isLocalAccount(account)) throw new Error("Choose an Azure storage account.")
      const token = await azureStorageToken(tenantId, wizardId, "storage")
      return verifyStorageAccess(fetchPendingAzure, account, async () => token)
    }
    capabilities.requireResource(tenantId, RESOURCE_SCOPES.storage)
    await license.requireEntitlement(tenantId, { retry: true })
    await verifyStorageAccess(bridgedFetch, account, async () =>
      (await administratorToken(tenantId, clientId, "https://storage.azure.com/.default")).accessToken,
    )
  }
  handleTrusted("backups:verifyAzureStorage", (_event, tenantId: string, clientId: string, account: string, wizardId?: unknown) =>
    verifyAzureStorage(tenantId, clientId, account, wizardId))

  const appRestorePlan = restoreDestinationPlan(license)
  const appSources = new AppSourceService({
    restorePlan: appRestorePlan,
    restoreOwner: () => {
      let id = appStore.get("appSources.restoreOwner")
      if (!id || !isGuid(id)) { id = randomUUID(); appStore.set("appSources.restoreOwner", id) }
      return id
    },
    signInWithDeviceCode: async (tenant, onCode, signal) => {
      const client = appBackupClientId(tenant, connections.activeProfiles())
      await auth.signInWithDeviceCode(tenant, client, onCode, signal)
      pushLicense()
    },
    loadRestoreSettings: async (tenant, appId) => readRestoreSnapshot(tenant, appId, (await auth.getAccessToken(tenant, signedInClient(tenant), RESOURCE_SCOPES.graph)).accessToken, bridgedFetch, "current-settings"),
    restoreAuthorization: (source, target) => capabilities.appRestoreAuthorization(source, target),
    restore: async (store, source, snapshot, target, name, signal, progress, operationId, authorizeRestore) => {
      if (!authorizeRestore) throw new Error("App restore is unavailable in this build.")
      capabilities.requireWrite([target])
      // An installer upload can take longer than an admin's sign-in lasts with app sign-in on.
      const release = appSignIn!.hold([target])
      try { return await disclaimer.run([target], () => restoreAppWithAudit(store, source, snapshot, target, name, {
        getGraphToken: () => appRestoreToken(auth, target, signedInClient(target), authorizeRestore),
        authorizeDispatch: authorizeRestore,
        authorizeUpload: authorizeRestore,
        confirmMissingCreation: async marker => {
          if (!mainWindow || mainWindow.isDestroyed()) return false
          const review = await dialog.showMessageBox(mainWindow, {
            type: "warning", title: "Review interrupted app restore", message: `Allow another attempt to create “${name}”?`,
            detail: `TenuVault could not find this restore in tenant ${target}. Check Intune for an unassigned app with the following note.\n\n${marker}\n\nContinue only if you verified the app was never created. An earlier request may still complete and create a duplicate.`,
            buttons: ["Cancel", "I checked Intune, try again"], defaultId: 0, cancelId: 0,
          })
          return review.response === 1
        },
        fetch: bridgedFetch, signal, progress, operationId,
      })) } finally { release() }
    },
    ensureKeys: () => { backupKeys.keyring() },
    capture: async (tenant, appId, jobId, store, signal, progress) => {
      capabilities.requireInteractive(tenant)
      if (process.platform === "darwin") {
        const client = signedInClient(tenant)
        return captureMacInstaller({
          tenant, appId, store, signal, progress, fetch: bridgedFetch,
          policy: { keys: LICENSE_PUBLIC_KEYS, appVersion: app.getVersion() },
          tokenForTenant: async id => {
            capabilities.requireInteractive(id)
            if (signedInClient(id) !== client) throw new Error("The Microsoft connection changed during capture.")
            return (await auth.getAccessToken(id, client, RESOURCE_SCOPES.graph, true)).accessToken
          },
          provider: {
            authorize: (token, fetchForJob) => authorizeMacSession(tenant, client, token, fetchForJob),
            open: async (request, name) => {
              if (!mainWindow || mainWindow.isDestroyed()) throw new Error("App Backup is unavailable.")
              signal.throwIfAborted()
              // A window-attached sheet can be blank on macOS. Keep consent
              // in a native app-modal alert, separate from the renderer.
              const review = await dialog.showMessageBox({
                type: "question", title: "Back up a macOS installer",
                message: `Allow TenuVault to wait for “${name.replace(/[\p{Cc}\p{Cf}]/gu, "")}”?`,
                detail: `Tenant ${tenant}\nApp ${appId}\n\nTenuVault registers a signed background helper on first use. With administrator approval it waits up to 15 minutes for this installer from Intune. You can disable the helper in Login Items & Extensions. Backup does not change assignments or start installation.`,
                buttons: ["Cancel", "Allow backup"], defaultId: 0, cancelId: 0,
              })
              if (review.response !== 1) throw new Error("Source operation cancelled.")
              signal.throwIfAborted()
              if (!mainWindow || mainWindow.isDestroyed()) throw new Error("App Backup is unavailable.")
              capabilities.requireInteractive(tenant)
              return macDelivery(join(process.resourcesPath, "..", "MacOS", "tenuvault-capture"), request, signal, progress)
            },
          },
        })
      }
      if (process.platform !== "win32") throw new Error("Back up Win32 installers on a Windows PC enrolled in this Intune tenant.")
      progress({ phase: "authorizing", receivedBytes: 0, totalBytes: null })
      await requireCaptureEnabled({ keys: LICENSE_PUBLIC_KEYS, appVersion: app.getVersion(), signal, fetch: bridgedFetch })
      const client = signedInClient(tenant)
      const token = await auth.getAccessToken(tenant, client, RESOURCE_SCOPES.graph, true)
      signal.throwIfAborted()
      await checkCaptureMetadata(appId, token.accessToken, bridgedFetch)
      const snapshot = await readRestoreSnapshot(tenant, appId, token.accessToken, bridgedFetch, "capture")
      if (snapshot.app["@odata.type"] !== "#microsoft.graph.win32LobApp") throw new Error("Select a Win32 app in this tenant.")
      signal.throwIfAborted()
      progress({ phase: "windows-approval", receivedBytes: 0, totalBytes: null })
      const helper = app.isPackaged ? join(process.resourcesPath, "app-backup", "TenuVault.Capture.exe") : join(app.getAppPath(), "out", "helper", "TenuVault.Capture.exe")
      capabilities.requireInteractive(tenant)
      const content = await requestWindowsContent(helper, { tenantId: tenant, appId, jobId, accessToken: token.accessToken }, signal, client)
      signal.throwIfAborted()
      const after = await readRestoreSnapshot(tenant, appId, token.accessToken, bridgedFetch, "capture")
      if (!sameRestoreSettings(snapshot, after) || snapshot.contentVersion !== content.identity.contentVersion) throw new Error("The app settings changed during capture. Start a new backup.")
      return downloadCapturedContent(store, content.identity, content, content.appName, { signal, fetch: bridgedFetch, progress, snapshot })
    },
    details: (tenant, id) => readAppBackupDetails(tenant, id, async tid => (await auth.getAccessToken(tid, signedInClient(tid), RESOURCE_SCOPES.graph)).accessToken, bridgedFetch),
    printDetails: details => printAppDetails(appDetailsHtml(details), options => new BrowserWindow(options)),
    downloadScript: script => downloadAppScript(script, async fileName => {
      const result = await dialog.showSaveDialog(mainWindow!, { title: "Download app script", defaultPath: fileName, filters: [fileName.endsWith(".sh") ? { name: "Shell script", extensions: ["sh"] } : { name: "PowerShell script", extensions: ["ps1"] }] })
      return result.canceled ? null : result.filePath ?? null
    }, saveLabDownload),
    assignments: (tenant, appId, selection) => checkAppAssignments(tenant, appId,
      async id => (await auth.getAccessToken(id, signedInClient(id), RESOURCE_SCOPES.graph)).accessToken,
      { selection, fetch: bridgedFetch, device: () => readAssignmentDevice(tenant, () => readAppBackupAccount(tenant,
        async id => (await auth.getAccessToken(id, signedInClient(id), RESOURCE_SCOPES.graph)).accessToken, bridgedFetch)) }),
    apps: (tenant) => readAppBackupApps(tenant, async id => (await auth.getAccessToken(id, signedInClient(id), RESOURCE_SCOPES.graph)).accessToken, bridgedFetch),
    knownTenant: (tenant) => connectedTenantIds().some(id => id.toLowerCase() === tenant),
    folder: (tenant) => appStore.get(`app-sources.folder.${tenant}`) ?? join(app.getPath("documents"), "TenuVault App Sources"),
    setFolder: (tenant, folder) => appStore.set(`app-sources.folder.${tenant}`, folder),
    keys: () => backupKeys.existingKeyring(),
    exportJournalFolder: () => join(app.getPath("userData"), "app-source-export-jobs"),
    pickFolder: async (current) => {
      const result = await dialog.showOpenDialog(mainWindow!, { title: "Choose or reconnect source store", defaultPath: current, properties: ["openDirectory", "createDirectory"] })
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    confirmNewStore: async () => {
      const result = await dialog.showMessageBox(mainWindow!, { type: "question", title: "Use a new backup folder?", message: "This folder has no app backups for the selected tenant.", detail: "Connect it as an empty folder, or cancel and select the retained backup folder. Existing folders stay where they are.", buttons: ["Cancel", "Use this folder"], defaultId: 0, cancelId: 0 })
      return result.response === 1
    },
    pickExport: async (fileName) => {
      const result = await dialog.showSaveDialog(mainWindow!, { title: "Export installer, choose a new file name", defaultPath: join(app.getPath("documents"), fileName), filters: [{ name: "Installer payload", extensions: [fileName.split(".").pop()!.toLowerCase()] }] })
      return result.canceled ? null : result.filePath ?? null
    },
    saveExport: guardBackupWrites && (async (destination, write, signal) => {
      const publish = labDownloadDestination(destination, guardBackupWrites)
      await stageLabDownload(guardBackupWrites, async path => {
        await write(path)
        await publish(labDownloadStream(path), signal)
      })
    }),
    openFolder: async folder => {
      if (await shell.openPath(folder)) throw new Error("The local backup folder could not be opened. Check that it is still connected.")
    },
    checkDevice: (tenant) => checkRecoveryDevice(tenant, () => readAppBackupAccount(tenant,
      async id => (await auth.getAccessToken(id, signedInClient(id), RESOURCE_SCOPES.graph)).accessToken, bridgedFetch)),
    signIn: async (tenant) => {
      const clientId = appBackupClientId(tenant, connections.activeProfiles())
      await reauthenticate(tenant, clientId, RESOURCE_SCOPES.graph)
      void health.check(tenant, "signIn").catch(() => undefined)
      pushLicense()
    },
  })
  app.on("before-quit", () => appSources.close())
  handleTrusted("appSources:deviceSignIn", (_event, tenant: unknown) => appSources.deviceSignIn(tenant))
  handleTrusted("appSources:deviceSignInStatus", (_event, tenant: unknown) => appSources.deviceSignInStatus(tenant))
  handleTrusted("appSources:cancelDeviceSignIn", (_event, tenant: unknown) => appSources.cancelDeviceSignIn(tenant))
  handleTrusted("appSources:restoreReview", (_event, tenant: unknown, source: unknown) => appSources.restoreReview(tenant, source))
  handleTrusted("appSources:loadRestoreSettings", (_event, tenant: unknown, source: unknown) => appSources.loadRestoreSettings(tenant, source))
  handleTrusted("appSources:restore", (_event, tenant: unknown, operation: unknown, source: unknown, target: unknown, name: unknown, settingsHash: unknown) => withPlanError(() => {
    if (isGuid(tenant)) capabilities.requireInteractive(tenant)
    if (isGuid(target)) capabilities.requireInteractive(target)
    return appSources.restore(tenant, operation, source, target, name, settingsHash)
  }))
  handleTrusted("appSources:restoreProgress", (_event, tenant: unknown, operation: unknown) => appSources.restoreProgress(tenant, operation))
  handleTrusted("appSources:capture", (_event, tenant: unknown, operation: unknown, id: unknown) => {
    if (process.platform === "darwin" && (!app.isPackaged || __TV_LAB_BUILD__)) throw new Error("macOS installer capture requires the signed TenuVault app.")
    if (isGuid(tenant)) capabilities.requireInteractive(tenant)
    return appSources.capture(tenant, operation, id)
  })
  handleTrusted("appSources:assignments", (_event, tenant: unknown, id: unknown, selection?: unknown) => appSources.assignments(tenant, id, selection))
  handleTrusted("appSources:captureProgress", (_event, tenant: unknown, operation: unknown) => appSources.captureProgress(tenant, operation))
  handleTrusted("appSources:list", (_event, tenant: unknown) => appSources.list(tenant))
  handleTrusted("appSources:chooseStore", (_event, tenant: unknown) => appSources.chooseStore(tenant))
  handleTrusted("appSources:export", (_event, tenant: unknown, operation: unknown, source: unknown) => appSources.export(tenant, operation, source))
  handleTrusted("appSources:openFolder", (_event, tenant: unknown, source: unknown) => appSources.openFolder(tenant, source))
  handleTrusted("appSources:cancel", (_event, tenant: unknown, operation: unknown) => appSources.cancel(tenant, operation))
  handleTrusted("appSources:deviceStatus", (_event, tenant: unknown) => appSources.checkDevice(tenant))
  handleTrusted("appSources:signIn", (_event, tenant: unknown) => appSources.signIn(tenant))
  handleTrusted("appSources:details", (_event, tenant: unknown, id: unknown) => appSources.details(tenant, id))
  handleTrusted("appSources:printDetails", (_event, tenant: unknown, id: unknown) => appSources.printDetails(tenant, id))
  handleTrusted("appSources:downloadScript", (_event, tenant: unknown, id: unknown, scriptId: unknown) => appSources.downloadScript(tenant, id, scriptId))
  handleTrusted("appSources:apps", (_event, tenant: unknown) => appSources.apps(tenant))

  handleTrusted("app:info", () => ({
    version: app.getVersion(),
    platform: process.platform,
    trayIconLoaded: tray.iconLoaded,
    internalCisBenchmarks: internalCisBenchmarksEnabled(),
  }))
  handleTrusted("app:openExternal", (_event, url: string) => openExternalSafely(url))

  // Share feedback: nothing is sent until the admin clicks Send. Opening the dialog records one
  // snapshot here (screenshot, app version, OS, plan and page); the dialog shows it and Send uses
  // exactly it. The screenshot stays in this process; the renderer only sees a small preview.
  const feedbackSnapshots = new FeedbackSnapshots()
  // A reload, crash or closed window ends the opening, so a capture still running is dropped.
  const feedbackRenderers = new WeakSet<Electron.WebContents>()
  handleTrusted("feedback:capture", async (event, page: unknown): Promise<FeedbackSnapshot | null> => {
    if (!feedbackRenderers.has(event.sender)) {
      feedbackRenderers.add(event.sender)
      watchFeedbackRenderer(event.sender, feedbackSnapshots)
    }
    return captureFeedbackSnapshot(
      feedbackSnapshots,
      async () => (mainWindow ? mainWindow.webContents.capturePage() : null),
      () => feedbackContext({
        appVersion: app.getVersion(),
        platform: process.platform,
        systemVersion: process.getSystemVersion(),
        status: license.status(signedInTenants()),
      }),
      knownFeedbackPage(page),
    )
  })
  handleTrusted("feedback:discardCapture", (_event, id: unknown) => feedbackSnapshots.discard(id))
  handleTrusted("feedback:send", async (_event, id: unknown, raw: unknown): Promise<FeedbackSendResult> => {
    // Only the current opening's snapshot is sendable; a stale ID gets the expired message.
    const result = await sendFeedbackDraft(raw, feedbackSnapshots.current(id), (payload) => postFeedback(chromiumFetch, LICENSE_API_BASE, payload))
    if (result.ok) feedbackSnapshots.discard(id)
    return result
  })
  handleTrusted("documentation:collect", (event, tenantId, workloads, job) => documentationAction(() =>
    documentation.collect(tenantId, workloads, job, progress => {
      if (!event.sender.isDestroyed()) event.sender.send("documentation:progress", progress)
    })))
  handleTrusted("documentation:searchSettings", (_event, handle, query) =>
    documentationAction(() => documentation.searchSettings(handle, query)))
  handleTrusted("documentation:exportLive", (event, handle, indexes, format, job) =>
    documentationAction(() => documentation.exportLive(handle, indexes, format, job, progress => {
      if (!event.sender.isDestroyed()) event.sender.send("documentation:progress", progress)
    })))
  handleTrusted("documentation:savedFile", (event, handle, job, action) =>
    documentationAction(() => documentation.savedFile(handle, job, action, (path, command, verify) => {
      if (!event.sender.isDestroyed()) event.sender.send("documentation:progress", { job, phase: "handoff" })
      return useSavedFile(mainWindow, path, command, verify)
    })))
  handleTrusted("documentation:preview", (_event, request, job) => documentationAction(() => documentation.preview(request, job)))
  handleTrusted("documentation:evidence", (_event, request, job) => documentationAction(() => documentation.evidence(request, job)))
  handleTrusted("documentation:evidenceBatch", (_event, requests, job) => documentationAction(() => documentation.evidenceBatch(requests, job)))
  handleTrusted("documentation:save", (_event, handle, format, acknowledged) => documentationAction(() => documentation.save(handle, format, acknowledged)))
  handleTrusted("documentation:cancel", (_event, id) => documentation.cancel(id))
  handleTrusted("documentation:schedule", (_event, tenant) => documentationAction(() => documentation.scheduler.status(tenant)))
  handleTrusted("documentation:configure", (_event, tenant, rule) => documentationAction(() => documentation.scheduler.configure(tenant, rule)))
  handleTrusted("documentation:retry", (_event, tenant) => documentationAction(() => documentation.retry(tenant)))
  handleTrusted("reports:savePdf", async (_event, report: unknown, fileName: unknown) =>
    saveFileWithDialog(await prepareOibReportFile(report, fileName, (html, options) => printHtmlToPdf(html, options, (window) => new BrowserWindow(window))), "Save PDF report"))
  handleTrusted("reports:saveFile", (_event, data: unknown, fileName: unknown, encoding: unknown) => saveExportFile(data, fileName, encoding))

  scopes.migrate(scheduler.stored().map((schedule) => schedule.tenantId))
  const retryCopies = async () => {
    const waiting = connectedTenantIds().filter(isGuid)
    await Promise.all(Array.from({ length: Math.min(3, waiting.length) }, async () => {
      while (waiting.length) await deliverCopies(waiting.shift()!)
    }))
  }
  const copyTimer = setInterval(() => void retryCopies(), 60_000)
  copyTimer.unref()
  if (!headless) void retryCopies()
  app.on("before-quit", () => { clearInterval(copyTimer); scheduler.stop() })
  tickScheduler = () => {
    if (!headless) void scheduler.tick().catch(() => console.warn("[backup-scheduler] Tick failed."))
  }
  const mcpActivity = new McpActivity(entry => mainWindow?.webContents.send("mcp:activity", entry))
  const mcpDisabledByPolicy = await policyEnabled("DisableLocalMcp")
  const mcpConfig = () => readMcpConfig(appStore, mcpDisabledByPolicy)
  const mcpConnections = {
    host,
    profile: featureDeps.tenant,
    requireEntitlement: (tenantId: string) => license.requireEntitlement(tenantId),
  }
  // Only setup may enumerate every covered connection. All tools, including
  // status checks and both sides of a restore, use the restricted adapter.
  const mcpSignedIn = () => signedInMcpTenants(connectedTenantIds(), signedInTenants())
  const mcpSetupCatalog = new McpRouteAdapter({ ...mcpConnections, tenants: mcpSignedIn })
  const mcpAdapter = new McpRouteAdapter({
    ...mcpConnections,
    tenants: () => sharedMcpTenants(mcpSignedIn(), mcpConfig()),
    guardedActionsEnabled: autoApproved => canExecuteMcpAction(mcpConfig(), autoApproved),
    hasSavedScope: tenantId => scopes.get(tenantId).saved,
    localStorageReady: () => backupKeys.existingKeyring().length > 0,
    hasSharedHistory: async (id, account) => (await gate.status(id))?.account === account,
    authorize: async (tenant, tool, input) => {
      const ids = namedTenants(input)
      ids.add(tenant)
      for (const id of ids) {
        const rule = rules.get("mcp/" + tool)
        const scopes = rule === "history.read" && !(input as Record<string, unknown>)?.folder
          ? await gate.historyScopes(id, tenantProfile(id)?.storageAccountName) : requestWorkloads(input as Record<string, unknown> ?? {})
        await gate.check(id, rule, tool === "start_backup" ? undefined : scopes)
      }
    },
  })
  let mcpSetupService: McpClientSetupService | null = null
  const mcpQueue = new PendingActionQueue({
    mcpExecute: createMcpActionExecutor(mcpAdapter),
    mcpNotify: (mcpPendingList) => {
      const mcpViews = mcpPendingList.map(mcpToView)
      mainWindow?.webContents.send("mcp:pendingAction", mcpViews)
      mcpSetupService?.notifyStatusChanged()
    },
    mcpActivity: (mcpDoneAction, mcpDoneStatus) => {
      mcpActivity.record({
        id: mcpDoneAction.mcpActionRef, clientName: mcpDoneAction.mcpClientLabel,
        tenantId: mcpDoneAction.mcpSourceTenant,
        tool: mcpDoneAction.mcpKind === "restore" ? "request_restore" : "start_backup",
        status: mcpDoneStatus,
        summary: mcpDoneAction.mcpResult?.mcpMessage ?? mcpDoneStatus.replaceAll("_", " "),
      })
    },
  })
  const mcpRecheckMissingScopes = async (mcpGateAction: McpPendingAction): Promise<string[]> => {
    if (!mcpGateAction.mcpMissingScopes.length || !mcpGateAction.mcpPlanData) return mcpGateAction.mcpMissingScopes
    try {
      const mcpGateTenant = mcpGateAction.mcpPlanData.mcpTargetTenant
      const mcpGateProfile = featureDeps.tenant(mcpGateTenant)
      if (!mcpGateProfile) return mcpGateAction.mcpMissingScopes
      const mcpGateToken = await auth.getAccessToken(mcpGateTenant, mcpGateProfile.clientId, RESOURCE_SCOPES.graph, true)
      const mcpGateGranted = capabilities.graphGrant(mcpGateToken.accessToken)
      return mcpMissingScopesForFolders(mcpGateAction.mcpPlanData.mcpItems.map(mcpGateItem => mcpGateItem.mcpFolderName), mcpGateGranted)
    } catch {
      return mcpGateAction.mcpMissingScopes
    }
  }
  const mcpBridgePathValue = resolveBundledMcpBridgePath({
    mcpBridgeIsPackaged: app.isPackaged,
    mcpBridgeResourcesPath: process.resourcesPath,
    mcpBridgeAppPath: app.getAppPath(),
    mcpBridgePlatformName: process.platform,
    mcpBridgeArchName: process.arch,
  })
  const verifyMcpOwner = nativeMcpOwnerVerification(mcpBridgePathValue, () => mainWindow)
  const review = createMcpActionReview(mcpQueue, mcpConfig, mcpRecheckMissingScopes,
    tenantId => disclaimer.required([tenantId]) !== null, verifyMcpOwner)
  handleTrusted("mcp:pendingAction", review.pending)
  handleTrusted("mcp:refreshActionGates", (_event, actionId: unknown) => review.refresh(actionId))
  handleTrusted("mcp:resolveAction", (_event, actionId: unknown, decision: unknown, hash: unknown) => review.resolve(actionId, decision, hash))
  const mcp = new LocalMcpServer({
    userData,
    channel: __TV_LAB_BUILD__ ? "lab" : "stable",
    port: __TV_LAB_BUILD__ ? 47622 : 47621,
    serverName: __TV_LAB_BUILD__ ? "tenuvault-lab" : "tenuvault",
    version: app.getVersion(),
    mcpPreferredPort: () => mcpConfig().advancedHttpPort,
    config: mcpConfig,
    mcpOnGuardedOff: () => mcpQueue.cancelAllPending(),
    requireEntitlement: () => mcpAdapter.requireAnyPlan(),
    hasCurrentEntitlement: () => {
      const eligible = new Set(mcpAdapter.tenantIds().filter(id => allows(license.plan(id) ?? "community", "mcpServer")))
      mcpQueue.retainTenants(id => eligible.has(id))
      return eligible.size > 0
    },
    onEntitlementLost: () => mcpSetupService?.notifyStatusChanged(),
    registerTools: server => registerMcpTools(server, {
      adapter: mcpAdapter,
      diagnostics: {
        settings: tenantId => {
          const { scope, saved } = scopes.get(tenantId)
          const schedule = scheduler.stored().find(entry => entry.tenantId.toLowerCase() === tenantId)
          return {
            configuredFolders: includedTypes(scope, moduleSettings.selection(tenantId)).map(type => type.folder),
            savedScope: saved, ...savedRetentionPolicy(preferences.get()), retentionDays: backupAccess.retentionDays(tenantId),
            schedule: schedule && { ...schedule, nextRunAt: scheduler.nextRun(schedule)?.toISOString() ?? null },
            attempts: failedAttempts.list(tenantId, { prune: false }),
            live: engine.liveRuns(tenantId).filter(runId => !engine.get(runId)?.retryOf),
          }
        },
        recoveryExportRecorded: () => backupKeys.recoveryExportRecorded(),
        connection: tenantId => health.snapshot(tenantId),
      },
      activity: mcpActivity,
      queue: mcpQueue,
      mcpConfigValue: mcpConfig,
      surfaceAction: () => returnToApp(),
      disclaimerRequired: (mcpTenantRefs) => disclaimer.required(mcpTenantRefs) !== null,
      tenantInfo: tenantId => ({
        defaultDomain: tenantProfile(tenantId)?.defaultDomain,
        isActive: selectedTenant(connections.activeProfiles(), appStore.get(`${RENDERER_STORAGE_PREFIX}tenuvault_selected_tenant`))?.toLowerCase() === tenantId,
        authState: connectedClient(tenantId) ? "signed_in" : "sign_in_required",
        hasWriteScopes: connections.get(tenantId)?.graphScopes?.some(scope => /\.ReadWrite(?:\.All)?$/i.test(scope)) ?? null,
        disclaimerAccepted: !disclaimer.required([tenantId]),
      }),
    }),
  })
  app.on("before-quit", () => {
    try { mcp.stop() } catch { console.warn("[mcp] Could not remove the runtime file.") }
  })
  syncMcpListener = () => {
    if (headless || quitting) return
    if (mcp.isRunning()) {
      mcp.reconcileEntitlement()
      return
    }
    void mcp.start().catch(error => {
      console.warn(error instanceof PlanRequired ? `[mcp] ${error.message}` : "[mcp] The local server could not start.")
    }).finally(() => mcpSetupService?.notifyStatusChanged())
  }

  // MCP screen backend: client detection/setup, settings, self-test. Only a
  // client id or a settings patch crosses IPC; bridge paths, deeplinks and
  // the Advanced HTTP token stay in main.
  const mcpBridgeChannelValue: McpBridgeChannelName = __TV_LAB_BUILD__ ? "lab" : "stable"
  mcpSetupService = new McpClientSetupService({
    verifyOwner: verifyMcpOwner,
    mcpServiceStore: appStore,
    mcpServiceUserDataDir: userData,
    mcpServiceInstallDeps: {
      mcpInstallEnv: {
        mcpClientPlatformName: process.platform,
        mcpClientHomeDir: app.getPath("home"),
        mcpClientEnvVars: process.env,
        mcpClientBridgeChannel: mcpBridgeChannelValue,
        mcpClientBridgePath: mcpBridgePathValue,
      },
      mcpInstallExecFile: mcpDefaultExecFileRunner,
      mcpInstallOpenExternal: (mcpDeeplinkUrl) => {
        if (!mcpIsAllowedInstallDeeplink(mcpDeeplinkUrl)) return Promise.reject(new Error("Refusing to open this link."))
        return shell.openExternal(mcpDeeplinkUrl)
      },
      mcpInstallRuntime: () => mcp.localRegistrationRuntime(),
      mcpInstallOdrManifestPath: join(userData, "mcp-odr-manifest.json"),
      mcpInstallAppVersionText: app.getVersion(),
    },
    mcpServiceExecPath: process.execPath,
    mcpServiceDisabledByPolicy: mcpDisabledByPolicy,
    mcpServiceEligibleTenantIds: async () => (await mcpSetupCatalog.entitledTenants()).map(entry => entry.tenantId),
    mcpServiceApplyConfigChange: (mcpPreviousConfig) => mcp.configChanged(mcpPreviousConfig),
    mcpServiceServerRunning: () => mcp.isRunning(),
    mcpServiceServerPort: () => mcp.currentPort(),
    mcpServiceServerEndpoint: () => mcp.currentEndpoint(),
    mcpServicePendingCount: () => mcpQueue.listPending().filter(action => action.mcpStatus === "pending_approval").length,
    mcpServicePendingViews: review.pending,
    mcpServiceRecentActivity: () => mcpActivity.recentAll(100),
    mcpServiceClipboardWrite: (mcpClipboardText) => clipboard.writeText(mcpClipboardText),
    mcpServiceDefaultPort: __TV_LAB_BUILD__ ? 47622 : 47621,
    mcpServiceOnStatusChanged: (mcpNextStatus) => mainWindow?.webContents.send("mcp:statusChanged", mcpNextStatus),
  })
  mcpSetupService.applySettingsPatch = auditedSetter(mcpSetupService.applySettingsPatch.bind(mcpSetupService), "Change MCP settings", connectedTenantIds)
  mcpSetupService.enforceManagedPolicy()
  onMcpSignOut = tenantId => {
    mcpSetupService?.invalidateVerifications()
    mcpQueue.tenantSignedOut(tenantId)
    if (mcp.isRunning() && !mcp.reconcileEntitlement()) return
    mcpSetupService?.notifyStatusChanged()
  }
  handleTrusted("mcp:getScreenState", () => mcpSetupService!.screenState())
  handleTrusted("mcp:setSettings", (_event, mcpSettingsPatchArg: unknown) => mcpSetupService!.applySettingsPatch(mcpSettingsPatchArg))
  handleTrusted("mcp:installClient", (_event, mcpClientIdArg: unknown) => {
    if (!mcpIsSupportedClientId(mcpClientIdArg)) throw new Error("Unknown MCP client.")
    return mcpSetupService!.installClient(mcpClientIdArg)
  })
  handleTrusted("mcp:uninstallClient", (_event, mcpClientIdArg: unknown) => {
    if (!mcpIsSupportedClientId(mcpClientIdArg)) throw new Error("Unknown MCP client.")
    return mcpSetupService!.uninstallClient(mcpClientIdArg)
  })
  handleTrusted("mcp:repairClients", () => mcpSetupService!.repairClients())
  handleTrusted("mcp:selfTest", () => mcpSetupService!.selfTest())
  handleTrusted("mcp:copyAdvancedHttpToken", () => mcpSetupService!.copyAdvancedHttpToken())
  handleTrusted("mcp:rotateAdvancedHttpToken", () => mcpSetupService!.rotateAdvancedHttpToken())
  handleTrusted("mcp:status", () => mcpSetupService!.sidebarStatus())
  handleTrusted("mcp:exportMcpb", async () => {
    const mcpMcpbExport = await mcpSetupService!.exportMcpb()
    const mcpSaveResult = await dialog.showSaveDialog(mainWindow!, {
      title: "Save Claude Desktop extension",
      defaultPath: join(app.getPath("documents"), mcpMcpbExport.fileName),
      filters: [{ name: "Claude Desktop extension", extensions: ["mcpb"] }],
    })
    if (mcpSaveResult.canceled || !mcpSaveResult.filePath) return { saved: false }
    await writeSelectedFile(mcpSaveResult.filePath, mcpMcpbExport.bytes)
    return { saved: true, path: mcpSaveResult.filePath }
  })

  const prepareInteractive = async () => {
    if (encrypted) {
      const store = openStore(join(userData, "drift-results.bin"), cipher, "saved drift results are kept as a backup copy and start empty; the next drift scan saves new ones. Tenant access and your license are not affected.")
      if (!store) {
        app.quit()
        return false
      }
      driftStore = store
    }
    // Move older records into the current desktop workflow stores.
    for (const key of workspaceStore.keys()) if (key.startsWith("drift.result.")) workspaceStore.delete(key)
    migrateLegacyOibRuns(appStore)
    whatsNew = new WhatsNew(appStore, { currentVersion: () => app.getVersion() })
    const discardedTenant = appStore.get(WIZARD_LICENSE_KEY)
    if (isGuid(discardedTenant)) {
      cleanupWizard = releaseWizardLicense(discardedTenant).catch(() => console.warn("[license] Could not clear an unfinished tenant sign-in"))
    }
    if (!__TV_LAB_BUILD__) updates.onLogin((authInfo, callback) => answerProxyLogin("updates", authInfo, callback))
    autoUpdateManaged ||= await updatesDisabledByPolicy()
    await initDiagnostics()
    // Like settings:apply: a login item the system refuses must not stop the app from starting.
    try {
      applyPreferences(preferences.get())
    } catch (error) {
      console.warn("[settings] Could not apply preferences to this computer:", error)
    }
    tray.create()
    scheduler.start()
    // Backups from the service or Azure can arrive while Desktop is closed or asleep.
    const syncReports = () => { if (!quitting) void documentation.sync() }
    syncReports()
    powerMonitor.on("resume", syncReports)
    setInterval(syncReports, 15 * 60_000).unref()
    const syncAzureSettings = () => {
      if (!quitting) void azureSettings.tick(connectedTenantIds()).catch(() => console.warn("[azure-settings] Check Storage and recovery."))
    }
    syncAzureSettings()
    powerMonitor.on("resume", syncAzureSettings)
    setInterval(syncAzureSettings, 60_000).unref()
    app.on("before-quit", startFeatures(featureDeps))
    setInterval(checkTrialNotifications, 60_000)
    setInterval(() => void refreshLicenses(), LICENSE_REFRESH_MS)
    void retryAudit()
    setInterval(retryAudit, 60_000)
    setInterval(() => void appSignIn!.sweep(), SWEEP_MS)
    void refreshLicenses().then(checkUncheckedTenants)
    return true
  }
  startInteractive = () => {
    if (!startInteractive) return
    startInteractive = undefined
    headless = false
    syncMcpListener?.()
    app.dock?.show().catch(() => undefined)
    void prepareInteractive().then(ready => {
      if (!ready) return
      interactiveReady = true
      if (openRequested) showWindow()
      else createWindow()
      // Only the selected tenant is checked when opening the application.
      const open = selectedTenant(appStore.get(`${RENDERER_STORAGE_PREFIX}tenuvault_tenants`), appStore.get(`${RENDERER_STORAGE_PREFIX}tenuvault_selected_tenant`))
      if (open) void health.check(open, "launch").catch(() => undefined)
    }).catch(error => {
      console.error("[app] Failed to open the desktop:", error)
      reportLockedStore(error)
      quitting = true
      app.quit()
    })
  }
  if (openRequested || !headless) startInteractive()
  if (tickRequested && !startedScheduled) tickScheduler()
  if (startedScheduled) {
    await runHeadless({
      schedulesReady,
      tick: async () => {
        await initialReconciliation
        if (preferences.get().closedAppBackups && scheduler.hasEnabled()) {
          const due = scheduler.stored().filter(schedule => scheduler.isDue(schedule)).map(schedule => schedule.tenantId)
          const unconfirmed = await azureSettings.refreshDue(due).catch(() => due)
          if (unconfirmed.length) logScheduledRun?.("Could not confirm Azure settings ownership. Skipping Azure cleanup for affected scheduled backups.")
          await scheduler.tick()
        } else logScheduledRun?.("No enabled closed-app schedules")
      },
      drain: async () => {
        await scheduler.drain()
        // Leave undelivered encrypted work for the next launch without holding the desktop lock indefinitely.
        let timeout: ReturnType<typeof setTimeout> | undefined
        try { await Promise.race([retryCopies(), new Promise(resolve => { timeout = setTimeout(resolve, 60_000) })]) }
        finally { clearTimeout(timeout) }
        while (pendingRunWork.size) await Promise.allSettled(pendingRunWork)
        await backgroundLaunchPending
        logScheduledRun?.(`Slots attempted: ${attemptedSlots}`)
      },
      retryAudit,
      flushNotifications: (signal) => flushNotificationOutboxes(featureDeps, signal),
      isHeadless: () => headless,
      quit: () => { quitting = true; app.quit() },
      log: (event) => logScheduledRun?.(event),
    })
    logScheduledRun = undefined
  }
}

/** Whether closing the window keeps TenuVault running in the tray (set once preferences load). */
let keepInTray = () => true

let interactiveReady = false

function showWindow(): void {
  if (!interactiveReady) {
    openRequested = true
    startInteractive?.()
    return
  }
  const schedule = pendingBackupSchedule
  pendingBackupSchedule = undefined
  // Start HashRouter on the schedule so the default Home redirect never runs.
  if (!mainWindow) createWindow(schedule)
  else if (schedule) {
    logToastActivation?.("navigate-to-backup-schedule used=true")
    navigateToBackupSchedule(mainWindow, schedule)
  }
  mainWindow?.show()
  if (mainWindow?.isMinimized()) mainWindow.restore()
  mainWindow?.focus()
}

/**
 * After a sign-in in the browser the admin is still looking at the browser. Bring TenuVault to
 * the front, and where the system does not allow that (Windows), flash its taskbar button.
 */
function returnToApp(): void {
  showWindow()
  if (process.platform === "darwin") app.focus({ steal: true })
  const window = mainWindow
  if (window && !window.isDestroyed() && !window.isFocused()) {
    window.flashFrame(true)
    window.once("focus", () => { if (!window.isDestroyed()) window.flashFrame(false) })
  }
}

function rendererUrl(): string {
  return !app.isPackaged && process.env.ELECTRON_RENDERER_URL
    ? process.env.ELECTRON_RENDERER_URL
    : pathToFileURL(join(import.meta.dirname, "../renderer/index.html")).href
}

function trustedSender(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  return !!mainWindow && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame && sameRendererDocument(event.senderFrame.url, rendererUrl())
}

let ipcAccess: AccessGate | undefined
const handleTrusted: typeof ipcMain.handle = (channel, listener) => {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trustedSender(event)) {
      throw new Error("Untrusted IPC sender")
    }
    await ipcAccess?.ipc(channel, args)
    return listener(event, ...args)
  })
}

async function openExternalSafely(url: string): Promise<void> {
  const parsed = new URL(url)
  if (parsed.protocol !== "https:" && parsed.protocol !== "mailto:") {
    return Promise.reject(new Error(`Refusing to open ${parsed.protocol} URL`))
  }
  return shell.openExternal(parsed.href)
}

/** Saves an export built by the renderer (CSV, JSON, text or a PDF as base64) where the admin chooses. */
async function saveExportFile(data: unknown, fileName: unknown, encoding: unknown): Promise<{ saved: boolean; path?: string }> {
  return saveFileWithDialog(prepareSaveFile(data, fileName, encoding))
}

/** Asks where to save a checked file, under Documents by default, and writes it. */
async function saveFileWithDialog(file: PreparedFile, title = `Save ${file.label} file`): Promise<{ saved: boolean; path?: string }> {
  const result = await dialog.showSaveDialog(mainWindow!, {
    title,
    defaultPath: join(app.getPath("documents"), file.name),
    filters: [{ name: file.label, extensions: [file.extension] }],
  })
  if (result.canceled || !result.filePath) return { saved: false }
  await writeSelectedFile(result.filePath, file.content)
  return { saved: true, path: result.filePath }
}

async function writeSelectedFile(path: string, content: string | Uint8Array, options?: { mode: number }): Promise<void> {
  if (saveLabDownload) await saveLabDownload(path, content)
  else await writeFile(path, content, options)
}

function createWindow(schedule?: string): void {
  const appearance = getWindowAppearance()
  const theme = appearance === "system" ? (nativeTheme.shouldUseDarkColors ? "dark" : "light") : appearance
  const window = new BrowserWindow({
    ...windowChromeOptions(process.platform, theme),
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    title: "TenuVault",
    show: false,
    backgroundColor: "#f9fafb",
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  })
  mainWindow = window
  if (process.platform === "darwin") {
    const sendFullscreen = (fullscreen: boolean) => window.webContents.send("windowChrome:fullscreenChanged", fullscreen)
    window.on("enter-full-screen", () => sendFullscreen(true))
    window.on("leave-full-screen", () => sendFullscreen(false))
    window.webContents.on("did-finish-load", () => sendFullscreen(window.isFullScreen()))
  }
  if (embeddingActivation || schedule) logToastActivation?.(`window-created schedule-hash=${!!schedule}`)

  mainWindow.once("ready-to-show", () => {
    if (!startedHidden) mainWindow?.show()
  })

  // Closing the window keeps TenuVault in the tray so scheduled backups keep running.
  let toldAboutTray = false
  mainWindow.on("close", (event) => {
    if (quitting || !keepInTray()) return
    event.preventDefault()
    mainWindow?.hide()
    if (!toldAboutTray && Notification.isSupported()) {
      toldAboutTray = true
      new Notification(noticeText({
        title: "TenuVault is still running",
        body: closedAppBackupsActive
          ? "Scheduled backups keep running even after you quit TenuVault."
          : "Scheduled backups keep running while TenuVault runs in the tray. Quit TenuVault from its tray icon.",
      })).show()
    }
  })

  // Links to external sites open in the default browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalSafely(url).catch((error: unknown) => console.warn(String(error)))
    return { action: "deny" }
  })
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const target = new URL(url)
    // Shared pages occasionally navigate with `location.href = "/portal/..."`; route those
    // through the hash router instead of loading a file path that does not exist.
    // On Windows the file URL keeps the drive letter: file:///C:/portal/backup.
    const portalPath = /^(?:\/[A-Za-z]:)?(\/portal(?:\/.*)?)$/.exec(target.pathname)?.[1]
    if (portalPath && (target.protocol === "file:" || target.origin === new URL(rendererUrl()).origin)) {
      event.preventDefault()
      const route = `${portalPath}${target.search}`
      void mainWindow?.webContents.executeJavaScript(`location.hash = ${JSON.stringify(route)}`)
    } else if (!sameRendererDocument(url, rendererUrl())) {
      event.preventDefault()
      void openExternalSafely(url).catch((error: unknown) => console.warn(String(error)))
    }
  })

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(process.env.ELECTRON_RENDERER_URL)
    if (schedule) url.hash = schedule
    void mainWindow.loadURL(url.href)
  } else {
    void mainWindow.loadFile(join(import.meta.dirname, "../renderer/index.html"), schedule ? { hash: schedule } : undefined)
  }
  mainWindow.on("closed", () => {
    mainWindow = null
  })
}

// Starting TenuVault again (or clicking the dock icon) shows the window hidden in the tray.
app.on("second-instance", (_event, argv, _cwd, additionalData) => {
  const action = instanceAction(argv)
  if (action === "open") {
    const activation = useToastActivator ? parseForwardedBackupToast(additionalData) : undefined
    if (activation) {
      logToastActivation?.(isToastEmbeddingLaunch(argv) ? "forwarded-activation-received" : "protocol-activation-received")
      routeToastActivation(activation)
    } else showWindow()
  }
  if (action === "tick") {
    if (tickScheduler) tickScheduler()
    else tickRequested = true
  }
})

app.on("before-quit", () => {
  quitting = true
})

app.on("window-all-closed", () => {
  if (!headless && process.platform !== "darwin") app.quit()
})

if (!workerMode) app.on("activate", () => showWindow())

// Window and utility process requests that meet a proxy asking for a sign-in. Server
// challenges (401) are not answered: without preventDefault Electron cancels them.
app.on("login", (event, _webContents, details, authInfo, callback) => {
  if (!authInfo.isProxy) return
  event.preventDefault()
  answerProxyLogin(`app:${details.url}`, authInfo, callback)
})

app.on("web-contents-created", (_event, contents) => {
  contents.on("will-attach-webview", (event) => event.preventDefault())
})

if (shouldStart) void app.whenReady().then(async () => {
  if (embeddingActivation) {
    // In Electron 44, handleActivation only installs the callback. Creating the
    // notification presenter through isSupported also registers the COM class factory.
    const started = performance.now()
    const supported = Notification.isSupported()
    logToastActivation?.(`embedding-presenter supported=${supported}`)
    // Wait so a secondary instance can pass the click along with its lock request.
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), TOAST_ACTIVATION_TIMEOUT_MS) })
    const argument = await Promise.race([embeddingActivation, timeout])
    resolveEmbeddingActivation = undefined
    clearTimeout(timer)
    logToastActivation?.(`embedding-wait result=${argument ? "activation" : "timeout"} elapsed-ms=${Math.round(performance.now() - started)}`)
    const acquired = app.requestSingleInstanceLock(argument ? { backupToastArgument: argument } : undefined)
    logToastActivation?.(`embedding-lock acquired=${acquired} forwarded-activation=${!acquired && !!argument}`)
    if (!acquired) {
      app.exit(0)
      return
    }
  }
  if (useToastActivator) {
    // Register for the current Windows user, including when a scheduled run posts the first toast.
    backupToastProtocolRegistered = app.setAsDefaultProtocolClient(BACKUP_TOAST_PROTOCOL)
    logToastActivation?.(`protocol-registration registered=${backupToastProtocolRegistered}`)
  }
  await bootstrap()
}).catch((error: unknown) => {
  logScheduledRun?.("Run failed during startup; quitting")
  console.error("[app] Failed to start:", error)
  reportLockedStore(error)
  quitting = true
  app.quit()
})
