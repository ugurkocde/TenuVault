/** @import { ApiHandler, FixtureBundle, FixtureHandlers, FixtureRequest, IpcHandler } from "../electron-host.mjs" */

export const tenantId = "11111111-2222-4333-8444-555555555551"
export const clientId = "11111111-2222-4333-8444-555555555552"
export const storageAccountName = "tvlocal-contoso-demo"
export const clockSeed = "2026-12-09T10:00:00.000Z"

// Serialized into Electron. The arguments bind only the synthetic IDs and seed.
/** @param {{tenantId: string, clientId: string, storageAccountName: string, tenantName: string, domain: string, username: string}} [identity] @returns {FixtureHandlers} */
export function installManualBackup(identity) {
  const tenantId = identity?.tenantId ?? "11111111-2222-4333-8444-555555555551"
  const clientId = identity?.clientId ?? "11111111-2222-4333-8444-555555555552"
  const storageAccountName = identity?.storageAccountName ?? "tvlocal-contoso-demo"
  const tenantName = identity?.tenantName ?? "Contoso Demo"
  const domain = identity?.domain ?? "contoso.example"
  const clockSeed = "2026-12-09T10:00:00.000Z"
  const account = { tenantId, clientId, username: identity?.username ?? "admin@contoso.example", name: "Demo Admin" }
  const tenant = {
    id: 1, name: tenantName, domain, status: "healthy", tags: [], configCount: 34,
    users: 0, devices: 0, policies: { compliance: 0, configuration: 34, apps: 0 },
    credentials: { tenantId, appId: clientId, clientSecret: "tenuvault-desktop-delegated-auth" },
    resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName, automationAccountName: "" },
  }
  const storage = new Map([
    ["tenuvault_tenants", JSON.stringify([tenant])],
    ["tenuvault_selected_tenant", "1"],
  ])
  const license = {
    tenantTrialsEnabled: false, hasKey: true, keyState: "active", persisted: true, offline: false, message: null,
    plan: "pro", tenantLimit: 2, communityTenantId: null,
    tenants: [{ tenantId, signedIn: true, activated: true, entitled: true, source: "key", plan: "pro",
      expiresAt: "2027-01-09T10:00:00.000Z" }],
  }
  const selection = { services: ["intune", "conditionalAccess", "entra"] }
  const modules = selection.services.map(id => ({ id, enabled: true, access: "backup", areas: [] }))
  const health = {
    tenantId, clientId, evaluatedAt: clockSeed, services: [], changes: [], since: null, granted: [],
    graph: { state: "healthy", checkedAt: clockSeed }, storage: { state: "local", checkedAt: null },
    reader: { state: "notSetUp", checkedAt: null },
  }
  let scope = { excluded: /** @type {string[]} */ ([]) }
  /** @type {Record<string, IpcHandler>} */
  const ipcHandlers = {
    "auth:accounts": () => [account],
    "auth:connection": () => ({ ...account, graphScopes: [] }),
    "auth:tenuvaultAppAvailable": () => true,
    "license:status": () => license,
    "mcp:pendingAction": () => [],
    "mcp:status": () => ({ enabled: false, serverRunning: false, pendingCount: 0, mode: "read-only" }),
    "services:status": () => ({ tenantId, modules, needsAccess: [], checkedAt: clockSeed }),
    "health:check": () => health,
    "health:report": () => health,
    "preferences:get": () => ({
      closedAppBackups: false, startAtLogin: false, keepRunningInTray: false, retentionDays: 30,
      firstBackupNoteSeen: true, autoUpdate: false, nightlyUpdates: false, autoUpdateManaged: false,
    }),
    "schedules:list": () => [],
    "schedules:refusals": () => [],
    "backgroundLaunch:status": () => ({ supported: false, installed: false, active: false }),
    "backups:inventoryProblem": () => null,
    "backups:settings": () => ({ localFolder: "TenuVault Backups", keyFingerprint: "DEMO-BACKUP-KEY", recoveryExported: true, hasLocalBackups: true }),
    "backups:scope": () => ({ scope, selection, saved: true }),
    "backups:setScope": (_tenantId, value) => {
      if (_tenantId !== tenantId || !value || typeof value !== "object" || !("excluded" in value)
        || !Array.isArray(value.excluded) || !value.excluded.every(item => typeof item === "string")) {
        throw new Error("Invalid demo backup scope.")
      }
      scope = { excluded: [...value.excluded] }
      return { scope, saved: true }
    },
    "backups:failedAttempts": () => [],
    "backups:liveRuns": () => [],
    "diagnostics:status": () => ({ state: "declined", policy: false, reminder: { setup: false, signin: false } }),
    "diagnostics:record": () => undefined,
    "updates:status": () => ({ state: "not-available" }),
    "updates:whatsNew": () => ({ currentVersion: "0.6.5", lastSeenVersion: "0.6.5", entries: [], hasUnseen: false, announceStable: false, error: null }),
    "proxy:pending": () => [],
    "app:info": () => ({ version: "0.6.5", platform: "linux", trayIconLoaded: false }),
    "storage:set": (key, value) => {
      if (typeof key !== "string" || typeof value !== "string") throw new Error("Invalid demo storage write.")
      storage.set(key, value)
    },
    "storage:remove": key => {
      if (typeof key !== "string") throw new Error("Invalid demo storage key.")
      storage.delete(key)
    },
  }

  const jobId = "fv04-backup-20261209"
  const settings = "ConfigurationPolicies"
  const conditional = "ConditionalAccessPolicies"
  const profiles = "DeviceConfigurations"
  const unread = "TermsAndConditions"
  const unreadReason = "Terms and conditions could not be read during this run."
  const included = [settings, conditional, profiles, unread]
  const counts = { [settings]: 21, [conditional]: 9, [profiles]: 4 }
  const previous = [
    { id: "fv04-backup-20261208", timestamp: "2026-12-08T09:00:00.000Z", changes: { added: 2, modified: 1, removed: 0 }, comparedWith: "fv04-backup-20261207" },
    { id: "fv04-backup-20261207", timestamp: "2026-12-07T09:00:00.000Z", changes: { added: 0, modified: 1, removed: 0 }, comparedWith: "fv04-backup-20261206" },
    { id: "fv04-backup-20261206", timestamp: "2026-12-06T09:00:00.000Z", changes: null, comparedWith: null },
  ].map((entry, index) => ({
    ...entry, type: "scheduled", status: "Completed", size: 214_000 - index * 12_000, duration: 7 + index,
    totalPolicies: 34 - index * 2, coverage: "complete", readableTypes: included,
    counts: { ...counts, [settings]: 21 - index * 2 },
    scope: { included, excluded: [], description: "All enabled services" },
  }))
  const completedBackup = {
    id: jobId, timestamp: clockSeed, type: "manual", status: "Completed", totalPolicies: 34,
    size: 219_000, duration: 6, counts, coverage: "incomplete", readableTypes: [settings, conditional, profiles],
    failedTypes: [unread], notRead: [unread], notReadReasons: { [unread]: unreadReason }, unknownTypes: [unread],
    scope: { included, excluded: [], description: "Everything except apps" },
    changes: { added: 1, modified: 2, removed: 1 }, comparedWith: previous[0].id,
  }
  const changes = [
    { folder: settings, id: "demo-bitlocker", change: "added", name: "WIN - BitLocker Encryption Baseline", typeLabel: "Settings catalog" },
    { folder: conditional, id: "demo-admin-mfa", change: "modified", name: "CA - Require MFA for Admins", typeLabel: "Conditional Access policy",
      fields: [{ field: "state", oldValue: "Report-only", newValue: "On" }] },
    { folder: settings, id: "demo-defender", change: "modified", name: "WIN - Defender Baseline", typeLabel: "Settings catalog",
      fields: [{ field: "Cloud protection", oldValue: "Not configured", newValue: "Enabled" }] },
    { folder: profiles, id: "demo-legacy-wifi", change: "removed", name: "Legacy Wi-Fi Profile (Deprecated)", typeLabel: "Device configuration" },
  ]
  const results = {
    totalPolicies: 34, warnings: 1, coverage: "incomplete",
    types: [
      { folder: settings, label: "Settings catalog", area: "Devices", state: "saved", found: 21, saved: 21, failed: 0 },
      { folder: conditional, label: "Conditional Access policies", area: "Policies", state: "saved", found: 9, saved: 9, failed: 0 },
      { folder: profiles, label: "Device configurations", area: "Devices", state: "saved", found: 4, saved: 4, failed: 0 },
      { folder: unread, label: "Terms and conditions", area: "Tenant administration", state: "unreadable", saved: 0, failed: 0, reason: unreadReason },
    ],
    notices: [],
  }
  let running = false
  let polls = 0

  /** @param {FixtureRequest} request */
  function postBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a demo POST request.")
    return /** @type {Record<string, unknown>} */ (JSON.parse(new TextDecoder().decode(request.body)))
  }

  /** @type {Record<string, ApiHandler>} */
  const apiRoutes = {
    "/api/drift-scan": request => {
      if (postBody(request).action !== "jobs") throw new Error("Unexpected drift scan fixture action.")
      return { jobs: [] }
    },
    "/api/frameworks": request => {
      const { action } = postBody(request)
      if (action !== "native-jobs" && action !== "assess-jobs") throw new Error("Unexpected framework fixture action.")
      return { jobs: [] }
    },
    "/api/restore-backup": request => {
      if (postBody(request).approvalAction !== "detect") throw new Error("Unexpected restore fixture action.")
      return { enabled: false }
    },
    "/api/tenant-metadata/save": request => {
      const body = postBody(request)
      if (body.tenantId !== tenantId || body.storageAccountName !== storageAccountName) throw new Error("Invalid demo metadata target.")
      return { success: true }
    },
    "/api/list-backups": request => {
      postBody(request)
      return { backups: polls >= 3 ? [completedBackup, ...previous] : previous }
    },
    "/api/backup/start": request => {
      const body = postBody(request)
      if (body.tenantId !== tenantId || body.appId !== clientId || body.storageAccountName !== storageAccountName) {
        throw new Error("Invalid demo backup target.")
      }
      if (running) throw new Error("The demo backup already started.")
      running = true
      return { jobId, status: "Running" }
    },
    "/api/backup/status": request => {
      if (!running || postBody(request).jobId !== jobId) throw new Error("Unknown demo backup job.")
      polls++
      const base = { status: "Running", startTime: clockSeed, isComplete: false, isSuccessful: false }
      if (polls === 1) return { ...base, progress: 35, progressMessage: "Reading Intune policies..." }
      if (polls === 2) return { ...base, progress: 75, progressMessage: "Reading Conditional Access and Entra ID settings..." }
      return {
        ...base, status: "Completed", progress: 100, progressMessage: "Backup completed with warnings.",
        isComplete: true, isSuccessful: true, endTime: "2026-12-09T10:00:06.000Z", results,
      }
    },
    "/api/backup-changes": request => {
      if (postBody(request).backupId !== jobId || polls < 3) throw new Error("Unknown completed demo backup.")
      return { changes, unknownTypes: [unread] }
    },
    "/api/fetch-tenant-details": () => ({ organization: { id: tenantId, displayName: tenantName } }),
  }
  return { ipcHandlers, apiRoutes, storage }
}

/** @returns {FixtureBundle} */
export function loadManualBackupFixture() {
  return {
    clockSeed, hash: "/portal/backup?tab=backup", install: installManualBackup,
    replacements: { tenantId, tenantName: "Contoso Demo", userEmail: "admin@contoso.example", userDisplayName: "Demo Admin", verifiedDomains: ["contoso.example"] },
  }
}
