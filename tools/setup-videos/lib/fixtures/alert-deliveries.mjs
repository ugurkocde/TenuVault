/** @import { ApiHandler, FixtureBundle, FixtureHandlers, FixtureRequest, IpcHandler } from "../electron-host.mjs" */

const clockSeed = "2026-12-09T10:00:00.000Z"
const tenantId = "00000000-0000-0000-0000-000000000000"

// Electron serializes the installer, so all runtime dependencies are local.
/** @returns {FixtureHandlers} */
export function installAlertDeliveries() {
  const tenantId = "00000000-0000-0000-0000-000000000000"
  const clockSeed = "2026-12-09T10:00:00.000Z"
  const clientId = "app-contoso"
  const name = "Contoso"
  const storageAccountName = "tvlocal-contoso"
  const account = { tenantId, clientId, username: "admin@contoso.example", name: "Contoso Admin" }
  const tenant = {
    id: 1, name, domain: "contoso.example", status: "healthy", tags: [], configCount: 34,
    users: 0, devices: 0, policies: { compliance: 0, configuration: 34, apps: 0 },
    // Not a credential: the app's DELEGATED_CLIENT_SECRET marker for delegated sign-in (src/shared/constants.ts).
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
    "backups:settings": () => ({ localFolder: "TenuVault Backups", keyFingerprint: "XXXX-XXXX-XXXX-XXXX", recoveryExported: true, hasLocalBackups: true }),
    "backups:scope": () => ({ scope: { excluded: [] }, selection, saved: true }),
    "backups:failedAttempts": () => [],
    "backups:liveRuns": () => [],
    "diagnostics:status": () => ({ state: "declined", policy: false, reminder: { setup: false, signin: false } }),
    "diagnostics:record": () => undefined,
    "updates:status": () => ({ state: "not-available" }),
    "updates:whatsNew": () => ({ currentVersion: "0.6.5", lastSeenVersion: "0.6.5", entries: [], hasUnseen: false, announceStable: false, error: null }),
    "proxy:pending": () => [],
    "app:info": () => ({ version: "0.6.5", platform: "linux", trayIconLoaded: false }),
    // The shell mirrors its loaded tenant on mount. Acknowledge the mirror in the fixture only.
    "storage:set": (key, value) => {
      if (typeof key !== "string" || !storage.has(key) || typeof value !== "string") {
        throw new Error("Unexpected alert deliveries fixture storage write.")
      }
    },
  }

  const sharedChannel = { enabled: true, includeActor: true, headerName: null, hasSecret: false, signRequests: false }
  const failedError = "Teams Workflows endpoint returned HTTP 429; retries paused."
  const waitingError = "Temporary timeout; next retry queued."
  const caAt = "2026-12-09T09:52:00.000Z"
  const intuneAt = "2026-12-09T09:48:00.000Z"
  const backupAt = "2026-12-09T09:21:00.000Z"
  const driftAt = "2026-12-09T09:05:00.000Z"
  const teams = {
    ...sharedChannel, id: "channel-teams", kind: "teams", title: "Security Operations Teams",
    urlHost: "workflows.contoso.example", recipients: [],
    lastDelivery: { at: caAt, ok: false, attempts: 3, status: 429, error: failedError, test: false },
  }
  const webhook = {
    ...sharedChannel, id: "channel-webhook", kind: "webhook", title: "SIEM Webhook",
    urlHost: "siem.contoso.example", recipients: [],
    lastDelivery: { at: intuneAt, ok: false, attempts: 2, status: null, error: waitingError, test: false },
  }
  const email = {
    ...sharedChannel, id: "channel-email", kind: "email", title: "Intune Admins Email",
    urlHost: null, recipients: [{ type: "address", address: "alerts@contoso.example" }],
    lastDelivery: { at: backupAt, ok: true, attempts: 1, status: 202, error: null, test: false },
  }
  const envelopeBase = { schema: "tenuvault.notification/v1", tenant: { id: tenantId, name }, moreCount: 0, source: "desktop" }
  const caPolicy = "CA - Require MFA for Admins"
  const intunePolicy = "WIN - BitLocker Encryption Baseline"
  const events = [
    {
      ...envelopeBase, eventId: "evt-ca-change-01", type: "entra.change", severity: "warning", occurredAt: caAt,
      title: "Conditional Access change: " + caPolicy + " updated",
      summary: "Two settings changed on a policy covering administrator sign-ins.",
      details: [{ label: "Tenant", value: name }, { label: "Changes", value: "1 policy updated" }],
      items: [{
        title: "Updated: " + caPolicy, detail: "Conditional Access policy", actor: account.username, at: caAt,
        change: { auditId: "audit-001", changeType: "updated", category: "ConditionalAccess",
          resourceId: "policy-mfa", resourceName: caPolicy, resourceType: "Conditional Access policy",
          settings: ["state", "conditions.users.excludeGroups"] },
      }],
    },
    {
      ...envelopeBase, eventId: "evt-intune-change-01", type: "intune.change", severity: "warning", occurredAt: intuneAt,
      title: "Intune change: " + intunePolicy + " updated",
      summary: "A Windows encryption baseline was updated in Intune.",
      details: [{ label: "Tenant", value: name }, { label: "Changes", value: "1 policy updated" }],
      items: [{
        title: "Updated: " + intunePolicy, detail: "Settings catalog policy", actor: account.username, at: intuneAt,
        change: { auditId: "audit-002", changeType: "updated", category: "DeviceConfiguration",
          resourceId: "policy-bitlocker", resourceName: intunePolicy, resourceType: "Settings catalog policy",
          settings: ["Encryption method", "Recovery options"] },
      }],
    },
    {
      ...envelopeBase, eventId: "evt-backup-warning-01", type: "backup.warning", severity: "warning", occurredAt: backupAt,
      title: "Backup completed with warnings: " + name,
      summary: "The scheduled backup saved 34 policies. One type could not be read.",
      details: [{ label: "Policies saved", value: "34" }, { label: "Types not read", value: "1" }],
      items: [{ title: "Terms and conditions", detail: "Unreadable in this backup" }],
    },
    {
      ...envelopeBase, eventId: "evt-drift-01", type: "drift.detected", severity: "warning", occurredAt: driftAt,
      title: "Drift detected: " + name,
      summary: "A configuration policy changed since the previous backup.",
      details: [{ label: "Changed items", value: "1" }],
      items: [{ title: "WIN - Defender Baseline", detail: "Configuration policy changed" }],
    },
  ]
  const deliveries = [
    { id: "del-failed-teams", state: "failed", attempts: 3, lastError: failedError, sentAt: null, channelTitle: teams.title, channelKind: teams.kind, envelope: events[0] },
    { id: "del-waiting-webhook", state: "pending", attempts: 2, lastError: waitingError, sentAt: null, channelTitle: webhook.title, channelKind: webhook.kind, envelope: events[1] },
    { id: "del-sent-email", state: "sent", attempts: 1, lastError: null, sentAt: backupAt, channelTitle: email.title, channelKind: email.kind, envelope: events[2] },
    { id: "del-sent-teams", state: "sent", attempts: 1, lastError: null, sentAt: driftAt, channelTitle: teams.title, channelKind: teams.kind, envelope: events[3] },
  ]
  const status = {
    licensed: true, signedIn: true, channels: [teams, webhook, email],
    runtimeNote: "Desktop alerts run while TenuVault is open and signed in. Undelivered alerts stay queued for the next retry.",
    rules: [
      { id: "rule-policy-changes", title: "Policy changes", enabled: true, eventTypes: ["entra.change", "intune.change"],
        minSeverity: "warning", channelIds: [teams.id, webhook.id], mode: "immediate", conditions: null, delivery: "each" },
      { id: "rule-backup-health", title: "Backup warnings", enabled: true, eventTypes: ["backup.warning"],
        minSeverity: "warning", channelIds: [email.id], mode: "immediate", conditions: null, delivery: "each" },
      { id: "rule-drift", title: "Configuration drift", enabled: true, eventTypes: ["drift.detected"],
        minSeverity: "warning", channelIds: [teams.id], mode: "immediate", conditions: null, delivery: "each" },
    ],
    auditWatch: {
      enabled: true, intervalMinutes: 15, categories: ["DeviceConfiguration"], ignoreOwnChanges: true, includeActor: true,
      externalWatcher: false, lastPollAt: caAt, lastError: null, watermark: intuneAt,
      conditionalAccess: { enabled: true, lastPollAt: caAt, lastError: null, watermark: caAt },
    },
    deliveries: deliveries.map(({ id, envelope, channelTitle, state, attempts, lastError, sentAt }) => ({
      id, eventId: envelope.eventId, eventType: envelope.type, title: envelope.title, channelTitle, state, attempts, lastError,
      at: sentAt ?? envelope.occurredAt,
    })),
  }
  const layout = {
    version: 1, overrides: {},
    base: {
      order: ["summary", "details", "items", "note", "footer"], hidden: ["note"],
      severityStyle: "both", accent: "severity", titlePrefix: "", summaryText: "", hiddenDetails: [],
      maxItems: 20, itemStyle: "line", itemDetail: true, itemActor: true, itemTime: true,
      noteText: "", noteMinSeverity: "warning", buttonDestination: "auto", buttonLabel: "",
      footerSource: true, footerTime: true, footerEventId: true, density: "comfortable", timeFormat: "friendly",
    },
  }

  /** @param {FixtureRequest} request */
  function postBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected an alert deliveries fixture POST request.")
    return /** @type {Record<string, unknown>} */ (JSON.parse(new TextDecoder().decode(request.body)))
  }

  /** @type {Record<string, ApiHandler>} */
  const apiRoutes = {
    "/api/notifications": request => {
      const body = postBody(request)
      const action = String(body.action)
      if (action !== "get-status" && action !== "get-delivery" && action !== "get-card-layout") {
        throw new Error("Read-only alert deliveries fixture forbids action: " + action)
      }
      if (body.tenantId !== tenantId) throw new Error("Unknown alert deliveries fixture tenant.")
      if (action === "get-status") return status
      if (action === "get-card-layout") return { layout, updatedAt: null }
      const delivery = deliveries.find(({ id }) => id === body.deliveryId)
      if (!delivery) throw new Error("Delivery not found.")
      return delivery
    },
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
  }
  return { ipcHandlers, apiRoutes, storage }
}

/** @returns {FixtureBundle} */
export function loadAlertDeliveriesFixture() {
  return {
    clockSeed, hash: "/portal/alerts/deliveries", install: installAlertDeliveries,
    replacements: { tenantId, tenantName: "Contoso", userEmail: "admin@contoso.example", userDisplayName: "Contoso Admin", verifiedDomains: ["contoso.example"] },
  }
}
