import { contextBridge, ipcRenderer } from "electron"
import type { BackupSchedule, LicenseStatus, McpSidebarStatus, ProxySignInPrompt, SignInRequiredEvent, TenuVaultPreloadBridge, UpdateStatus } from "../shared/ipc"

/** Strips Electron's "Error invoking remote method 'x': Error: " prefix from IPC errors. */
async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return (await ipcRenderer.invoke(channel, ...args)) as T
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const cleaned = message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, "")
    throw new Error(cleaned.replace(/^LicenseDenied: /, ""))
  }
}

/** Subscribes to a main-process event; returns an unsubscribe function. */
function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const bridge: TenuVaultPreloadBridge = {
  windowChrome: {
    kind: process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : "native",
    setTheme: theme => invoke("windowChrome:setTheme", theme),
    onFullscreenChanged: listener => subscribe("windowChrome:fullscreenChanged", listener),
  },
  appSources: {
    deviceSignIn: tenant => invoke("appSources:deviceSignIn", tenant),
    deviceSignInStatus: tenant => invoke("appSources:deviceSignInStatus", tenant),
    cancelDeviceSignIn: tenant => invoke("appSources:cancelDeviceSignIn", tenant),
    restoreReview: (tenant, source) => invoke("appSources:restoreReview", tenant, source),
    loadRestoreSettings: (tenant, source) => invoke("appSources:loadRestoreSettings", tenant, source),
    restore: (tenant, operation, source, target, name, settingsHash) => invoke("appSources:restore", tenant, operation, source, target, name, settingsHash),
    restoreProgress: (tenant, operation) => invoke("appSources:restoreProgress", tenant, operation),
    assignments: (tenant, appId, selection) => invoke("appSources:assignments", tenant, appId, selection),
    capture: (tenant, operation, appId) => invoke("appSources:capture", tenant, operation, appId),
    captureProgress: (tenant, operation) => invoke("appSources:captureProgress", tenant, operation),
    details: (tenant, appId) => invoke("appSources:details", tenant, appId),
    printDetails: (tenant, appId) => invoke("appSources:printDetails", tenant, appId),
    downloadScript: (tenant, appId, scriptId) => invoke("appSources:downloadScript", tenant, appId, scriptId),
    apps: (tenant) => invoke("appSources:apps", tenant),
    list: (tenant) => invoke("appSources:list", tenant),
    chooseStore: (tenant) => invoke("appSources:chooseStore", tenant),
    export: (tenant, operation, source) => invoke("appSources:export", tenant, operation, source),
    openFolder: (tenant, source) => invoke("appSources:openFolder", tenant, source),
    cancel: (tenant, operation) => invoke("appSources:cancel", tenant, operation),
    deviceStatus: (tenant) => invoke("appSources:deviceStatus", tenant),
    signIn: (tenant) => invoke("appSources:signIn", tenant),
  },
  api: (request) => invoke("api", request),
  auth: {
    signIn: (tenant, clientId, options) => invoke("auth:signIn", tenant, clientId, options),
    signOut: (tenantId) => invoke("auth:signOut", tenantId),
    accounts: () => invoke("auth:accounts"),
    connection: tenantId => invoke("auth:connection", tenantId),
    tenuvaultAppAvailable: () => invoke("auth:tenuvaultAppAvailable"),
    wizardStage: (tenantId, method, choice) => invoke("auth:wizardStage", tenantId, method, choice),
    wizardFinish: (id, profile, choice) => invoke("auth:wizardFinish", id, profile, choice),
    wizardDiscard: id => invoke("auth:wizardDiscard", id),
    wizardPackConsent: (tenantId, choice, packId, action) => invoke("auth:wizardPackConsent", tenantId, choice, packId, action),
    packConsentPlan: tenantId => invoke("auth:packConsentPlan", tenantId),
    packConsent: (tenantId, packId, action) => invoke("auth:packConsent", tenantId, packId, action),
    azureStoragePackConsent: (tenantId, packId, action, wizardId) => invoke("auth:azureStoragePackConsent", tenantId, packId, action, wizardId),
    refreshRestoreAccess: (tenantId) => invoke("auth:refreshRestoreAccess", tenantId),
    restorePackConsent: (tenantId, service, action) => invoke("auth:restorePackConsent", tenantId, service, action),
    switchConnection: (tenantId, target) => invoke("auth:switchConnection", tenantId, target),
    onAppMetadataRemovalChanged: (listener) => subscribe<string>("auth:appMetadataRemovalChanged", listener),
    appMetadataRemoval: (tenantId, retry) => invoke("auth:appMetadataRemoval", tenantId, retry),
    savedDirectoryRestores: (tenantId) => invoke("auth:savedDirectoryRestores", tenantId),
    onAccountsChanged: (listener) => subscribe<string>("auth:accountsChanged", listener),
    reauthenticate: (tenantId, clientId, scope) => invoke("auth:reauthenticate", tenantId, clientId, scope),
    cancelSignIn: () => invoke("auth:cancelSignIn"),
    reopenSignIn: (kind) => invoke("auth:reopenSignIn", kind),
    copySignInLink: (kind) => invoke("auth:copySignInLink", kind),
    onSignInPhase: (listener) => subscribe<"completing" | "license">("auth:signInPhase", listener),
    onSignInRequired: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: SignInRequiredEvent) => listener(payload)
      ipcRenderer.on("auth:signInRequired", handler)
      return () => ipcRenderer.removeListener("auth:signInRequired", handler)
    },
  },
  proxy: {
    pending: () => invoke("proxy:pending"),
    answer: (id, answer) => invoke("proxy:answer", id, answer),
    onPrompts: (listener) => subscribe<ProxySignInPrompt[]>("proxy:prompts", listener),
    saved: () => invoke("proxy:saved"),
    forget: () => invoke("proxy:forget"),
    onSavedChanged: (listener) => subscribe<void>("proxy:savedChanged", () => listener()),
  },
  setup: {
    checkPermissions: (tenantId, clientId, choice) => invoke("setup:checkPermissions", tenantId, clientId, choice),
    enrollOwnApp: (tenantId, clientId, profile, choice, importId) => invoke("setup:enrollOwnApp", tenantId, clientId, profile, choice, importId),
    saveServices: (tenantId, clientId, choice) => invoke("setup:saveServices", tenantId, clientId, choice),
    createRegistration: (options) => invoke("setup:createRegistration", options),
    cancelCreateRegistration: () => invoke("setup:cancelCreateRegistration"),
    cancelSignIn: () => invoke("setup:cancelSignIn"),
    onProgress: (listener) => subscribe("setup:progress", listener),
    clipboardIds: () => invoke("setup:clipboardIds"),
    saveScript: () => invoke("setup:saveScript"),
  },
  backups: {
    cancel: (jobId) => invoke("backups:cancel", jobId),
    importArchive: () => invoke("backups:importArchive"),
    disconnectManaged: tenant => invoke("backups:disconnectManaged", tenant),
    managed: (tenant, action) => invoke("backups:managed", tenant, action),
    copies: (tenant, action) => invoke("backups:copies", tenant, action),
    settings: () => invoke("backups:settings"),
    inventoryProblem: (tenantId) => invoke("backups:inventoryProblem", tenantId),
    exportDamagedFiles: (tenantId) => invoke("backups:exportDamagedFiles", tenantId),
    chooseFolder: () => invoke("backups:chooseFolder"),
    useLabFolder: (copy) => invoke("backups:useLabFolder", copy),
    openFolder: (tenantId) => invoke("backups:openFolder", tenantId),
    exportRecoveryKey: () => invoke("backups:exportRecoveryKey"),
    importRecoveryKey: (recoveryKey) => invoke("backups:importRecoveryKey", recoveryKey),
    discoverAzureStorage: (tenantId, wizardId) => invoke("backups:discoverAzureStorage", tenantId, wizardId),
    verifyAzureStorage: (tenantId, clientId, storageAccountName, wizardId) =>
      invoke("backups:verifyAzureStorage", tenantId, clientId, storageAccountName, wizardId),
    scope: (tenantId) => invoke("backups:scope", tenantId),
    setScope: (tenantId, scope) => invoke("backups:setScope", tenantId, scope),
    failedAttempts: (tenantId) => invoke("backups:failedAttempts", tenantId),
    liveRuns: (tenantId) => invoke("backups:liveRuns", tenantId),
    onFinished: (listener) => subscribe("backups:finished", listener),
  },
  services: {
    previewAddition: (tenantId, missing, restoring) => invoke("services:previewAddition", tenantId, missing, restoring === true),
    confirmAddition: (tenantId, previewId) => invoke("services:confirmAddition", tenantId, previewId),
    cancelAddition: (tenantId) => invoke("services:cancelAddition", tenantId),
    recheckAddition: (tenantId) => invoke("services:recheckAddition", tenantId),
    onAdditionWaiting: (listener) => subscribe<string>("services:additionWaiting", listener),
    status: (tenantId, clientId, refresh) => invoke("services:status", tenantId, clientId, refresh === true),
    setEnabled: (tenantId, clientId, id, enabled, confirmation) => invoke("services:setEnabled", tenantId, clientId, id, enabled, confirmation),
    setAccess: (tenantId, id, access) => invoke("services:setAccess", tenantId, id, access),
    setArea: (tenantId, id, area, enabled) => invoke("services:setArea", tenantId, id, area, enabled),
  },
  health: {
    report: (tenantId) => invoke("health:report", tenantId),
    check: (tenantId, again) => invoke("health:check", tenantId, again === true),
    acknowledge: (tenantId, receipt) => invoke("health:acknowledge", tenantId, receipt),
    onChanged: (listener) => subscribe<string>("health:changed", listener),
  },
  license: {
    trialWorkflowsConfigured: (tenantId) => invoke("license:trialWorkflowsConfigured", tenantId),
    trialUsage: (tenantId) => invoke("license:trialUsage", tenantId),
    startTenantTrial: (tenantId) => invoke("license:startTenantTrial", tenantId),
    tenantTrialAction: (tenantId, action, email) => invoke("license:tenantTrialAction", tenantId, action, email),
    chooseCommunity: (tenantId) => invoke("license:chooseCommunity", tenantId),
    status: () => invoke("license:status"),
    retryTrialHealth: () => invoke("license:retryTrialHealth"),
    refresh: () => invoke("license:refresh"),
    setKey: (key) => invoke("license:setKey", key),
    replaceKey: (key) => invoke("license:replaceKey", key),
    retry: (tenantId) => invoke("license:retry", tenantId ?? null),
    setShared: (tenantId, shared) => invoke("license:setShared", tenantId, shared),
    deactivate: () => invoke("license:deactivate"),
    checkNewTenant: (tenantId) => invoke("license:checkNewTenant", tenantId),
    releaseTenant: (tenantId) => invoke("license:releaseTenant", tenantId),
    open: (target, options) => invoke("license:open", target, options),
    startTrial: (email, options) => invoke("license:startTrial", email, options),
    clipboardKey: () => invoke("license:clipboardKey"),
    onChanged: (listener) => subscribe<LicenseStatus>("license:changed", listener),
  },
  schedules: {
    list: () => invoke("schedules:list"),
    set: (schedule) => invoke("schedules:set", schedule),
    remove: (tenantId) => invoke("schedules:remove", tenantId),
    onChanged: (listener) => subscribe<BackupSchedule[]>("schedules:changed", listener),
    refusals: (tenantId) => invoke("schedules:refusals", tenantId),
    onRefusalsChanged: (listener) => subscribe<void>("schedules:refusalsChanged", () => listener()),
  },
  backgroundLaunch: {
    status: () => invoke("backgroundLaunch:status"),
    retry: () => invoke("backgroundLaunch:retry"),
  },
  preferences: {
    get: () => invoke("preferences:get"),
    set: (changes) => invoke("preferences:set", changes),
  },
  pdfBranding: {
    get: () => invoke("pdfBranding:get"),
    set: (branding) => invoke("pdfBranding:set", branding),
    clear: () => invoke("pdfBranding:clear"),
  },
  backupReader: {
    status: (tenantId) => invoke("backupReader:status", tenantId),
    deliverAudit: (tenantId) => invoke("backupReader:deliverAudit", tenantId),
    prepare: (tenantId) => invoke("backupReader:prepare", tenantId),
    exportCertificate: (tenantId) => invoke("backupReader:exportCertificate", tenantId),
    exportScript: (tenantId) => invoke("backupReader:exportScript", tenantId),
    verify: (tenantId, clientId, renewal) => invoke("backupReader:verify", tenantId, clientId, renewal === true),
    test: (tenantId) => invoke("backupReader:test", tenantId),
    cancelRenewal: (tenantId) => invoke("backupReader:cancelRenewal", tenantId),
    remove: (tenantId) => invoke("backupReader:remove", tenantId),
  },
  updates: {
    status: () => invoke("updates:status"),
    check: () => invoke("updates:check"),
    install: () => invoke("updates:install"),
    onChanged: (listener) => subscribe<UpdateStatus>("updates:changed", listener),
    whatsNew: () => invoke("updates:whatsNew"),
    markWhatsNewSeen: () => invoke("updates:markWhatsNewSeen"),
  },
  storage: {
    getItemSync: (key) => ipcRenderer.sendSync("storage:getSync", key) as string | null,
    setItem: (key, value) => invoke("storage:set", key, value),
    removeItem: (key) => invoke("storage:remove", key),
  },
  app: {
    info: () => invoke("app:info"),
    openExternal: (url) => invoke("app:openExternal", url),
  },
  diagnostics: {
    status: () => invoke("diagnostics:status"),
    consent: (where, step) => invoke("diagnostics:consent", where, step),
    decline: () => invoke("diagnostics:decline"),
    reminderShown: () => invoke("diagnostics:reminderShown"),
    record: (event) => invoke("diagnostics:record", event.name, "props" in event ? event.props : undefined),
  },
  feedback: {
    capture: (page) => invoke("feedback:capture", page),
    send: (openingId, input) => invoke("feedback:send", openingId, input),
    discardCapture: (openingId) => invoke("feedback:discardCapture", openingId),
  },
  hostedSettings: {
    ready: (appearance) => invoke("hostedSettings:ready", appearance),
    state: (tenant) => invoke("hostedSettings:state", tenant),
    setEnabled: (tenant, enabled) => invoke("hostedSettings:setEnabled", tenant, enabled),
    sync: (tenant) => invoke("hostedSettings:sync", tenant),
    retry: (tenant) => invoke("hostedSettings:retry", tenant),
    useDifferentSetup: (tenant, confirm, onboarding) => invoke("hostedSettings:useDifferentSetup", tenant, confirm, onboarding),
    useSharedSetup: (tenant) => invoke("hostedSettings:useSharedSetup", tenant),
    onboarding: (tenant, wizardId) => invoke("hostedSettings:onboarding", tenant, wizardId),
    resolveRetention: (tenant, review, decision) => invoke("hostedSettings:resolveRetention", tenant, review, decision),
    refreshOwner: (tenant) => invoke("hostedSettings:refreshOwner", tenant),
    claimSchedule: (tenant) => invoke("hostedSettings:claimSchedule", tenant, true),
    stopSharing: (tenant) => invoke("hostedSettings:stopSharing", tenant, true),
    onChanged: (listener) => subscribe("hostedSettings:changed", listener),
    onApplied: (listener) => subscribe("hostedSettings:applied", listener),
  },
  settingsTransfer: {
    joinManaged: (tenant, appearance) => invoke("settings:joinManaged", tenant, appearance),
    export: (options) => invoke("settings:export", options),
    import: (appearance) => invoke("settings:import", appearance),
    preview: (importId, appearance) => invoke("settings:preview", importId, appearance),
    apply: (importId, itemIds, appearance) => invoke("settings:apply", importId, itemIds, appearance),
  },
  reports: {
    savePdf: (report, fileName) => invoke("reports:savePdf", report, fileName),
    saveFile: (data, fileName, encoding = "utf8") => invoke("reports:saveFile", data, fileName, encoding),
  },
  disclaimer: {
    accept: (tenantIds) => invoke("disclaimer:accept", tenantIds),
  },
  mcp: {
    pendingActions: () => invoke("mcp:pendingAction"),
    resolveAction: (actionId, decision, planHash) => invoke("mcp:resolveAction", actionId, decision, planHash),
    refreshActionGates: (actionId) => invoke("mcp:refreshActionGates", actionId),
    onPendingAction: (listener) => subscribe("mcp:pendingAction", listener),
    getScreenState: () => invoke("mcp:getScreenState"),
    setSettings: (patch) => invoke("mcp:setSettings", patch),
    installClient: (clientId) => invoke("mcp:installClient", clientId),
    uninstallClient: (clientId) => invoke("mcp:uninstallClient", clientId),
    repairClients: () => invoke("mcp:repairClients"),
    exportMcpb: () => invoke("mcp:exportMcpb"),
    selfTest: () => invoke("mcp:selfTest"),
    copyAdvancedHttpToken: () => invoke("mcp:copyAdvancedHttpToken"),
    rotateAdvancedHttpToken: () => invoke("mcp:rotateAdvancedHttpToken"),
    status: () => invoke("mcp:status"),
    onActivity: (listener) => subscribe("mcp:activity", listener),
    onStatusChanged: (listener) => subscribe<McpSidebarStatus>("mcp:statusChanged", listener),
  },
}

contextBridge.exposeInMainWorld("tenuvault", bridge)
