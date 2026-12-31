import { describe, expect, it, vi } from "vitest"
import { routes } from "../src/main/features/notifications"
import { DOMAINS } from "../src/main/features/domains"
import { auditWatchOf, checkWatcher, outboxOf, saveAuditWatch, syncWatcherAlerts, watcherAlertsDocument } from "../src/main/features/notifications/service"
import { ConnectionCapabilities } from "../src/main/auth/connection-capabilities"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { executionMetadata } from "../src/main/api/execution-metadata"
import { RESOURCE_SCOPES } from "../src/shared/constants"
import { START_NOW_REMOVED_REASON, type TenantConnection } from "../src/shared/tenant-connection"
import { watcherAlertsHash } from "../src/shared/notifications/alerts"
import type { OutboxRecord, RuleRecord } from "../src/main/features/notifications/model"
import { call, fakeDeps, TENANT_A, TENANT_B, TENANT_C } from "./feature-helpers"
import fixture from "./fixtures/notifications/audit-digest.json"

const PATH = "/api/notifications"
const NOW = new Date("2026-10-17T12:00:00Z")

function world(options: { plans?: Record<string, "pro" | "msp" | "community">; webhookStatus?: () => number; api?: (path: string, body?: Record<string, unknown>) => Response } = {}) {
  const posts: string[] = []
  const graphPaths: string[] = []
  const deps = fakeDeps({
    plans: options.plans ?? { [TENANT_A]: "pro" },
    now: () => NOW,
    externalFetch: (async (_url: string, init: RequestInit) => {
      posts.push(String(init.body))
      return new Response(null, { status: options.webhookStatus?.() ?? 204 })
    }) as unknown as typeof fetch,
    graph: () => async (_method: string, path: string) => {
      graphPaths.push(path)
      return (path.startsWith("deviceManagement/auditEvents") ? { status: 200, body: { value: fixture.events } } : { status: 404, body: {} }) as never
    },
    ...(options.api ? { api: async (path: string, _tenant: string, body?: Record<string, unknown>) => options.api!(path, body) } : {}),
  })
  return { deps, api: routes(deps), posts, graphPaths }
}

async function webhook(w: ReturnType<typeof world>, tenantId = TENANT_A) {
  return (await call(w.api, PATH, { tenantId, action: "add-channel", kind: "webhook", url: "https://hooks.example.test/a" })).body.channel.id as string
}

describe("checking an alert against the last days", () => {
  it("reads the audit log and shows what the alert would have sent, sending and remembering nothing", async () => {
    const w = world()
    await webhook(w)
    const preview = await call(w.api, PATH, { tenantId: TENANT_A, action: "preview-rule", eventTypes: ["intune.change"], delivery: "each", conditions: { policyNames: ["wifi"] } })
    expect(preview.status).toBe(200)
    expect(preview.body).toMatchObject({ days: 7, total: 2, services: [{ service: "intune", read: 3, changes: 3, capped: false, error: null }] })
    expect(preview.body.messages.map((message: { title: string }) => message.title)).toEqual(["Intune change: WiFi Corp updated", "Intune change: WiFi Corp updated"])
    expect(decodeURIComponent(w.graphPaths[0]!)).toContain("activityDateTime gt 2026-10-10T12:00:00.000Z")
    expect(w.posts).toHaveLength(0)
    expect(outboxOf(w.deps, TENANT_A)).toHaveLength(0)
  })

  it("never shows a mass change alert that one check could not raise", async () => {
    const edits = (count: number) => Array.from({ length: count }, (_, index) => ({ ...fixture.events[0]!, id: `edit-${index}`, activityDateTime: "2026-10-16T08:00:00Z", resources: [{ ...fixture.events[0]!.resources[0]!, resourceId: `policy-${index}` }] }))
    const w = world()
    const preview = async (count: number, changed: number, events = edits(count)) => {
      w.deps.graph = async () => (async () => ({ status: 200, body: { value: events } })) as never
      return (await call(w.api, PATH, { tenantId: TENANT_A, action: "preview-rule", eventTypes: ["intune.massChange"], minSeverity: "critical", massChange: { deleted: null, changed, changeTypes: ["updated"] } })).body.total
    }
    expect(await preview(500, 500)).toBe(1)
    // A check takes 500 events, so 501 changes are two checks.
    expect(await preview(501, 501)).toBe(0)
    // What a check does not count does not fill it either: a failed operation and an event read twice.
    const failed = { ...edits(1)[0]!, id: "failed", activityResult: "Failure" }
    expect(await preview(500, 500, [failed as never, edits(1)[0]!, ...edits(500)])).toBe(1)
  })

  it("plans each check interval on its own, as watching does", async () => {
    const many = Array.from({ length: 30 }, (_, index) => ({ ...fixture.events[0]!, id: `bulk-${index}`, activityDateTime: new Date(Date.parse("2026-10-16T08:00:00Z") + index * 60 * 60_000).toISOString(), resources: [{ ...fixture.events[0]!.resources[0]!, displayName: `Policy ${index}`, resourceId: `id-${index}` }] }))
    const w = world()
    w.deps.graph = async () => (async () => ({ status: 200, body: { value: many } })) as never
    // One change per hour with a 15 minute interval: 30 checks, so each change goes on its own,
    // past the per-check limit of 20 that one big plan would apply.
    const each = await call(w.api, PATH, { tenantId: TENANT_A, action: "preview-rule", eventTypes: ["intune.change"], delivery: "each" })
    expect(each.body.total).toBe(30)
    const digest = await call(w.api, PATH, { tenantId: TENANT_A, action: "preview-rule", eventTypes: ["intune.change"], delivery: "digest" })
    expect(digest.body.total).toBe(30)
  })

  it("explains that only change alerts can be checked", async () => {
    const w = world()
    const refused = await call(w.api, PATH, { tenantId: TENANT_A, action: "preview-rule", eventTypes: ["backup.failed"] })
    expect(refused.status).toBe(400)
  })
})

describe("deliveries", () => {
  it("shows a delivery with its event and sends a failed one again", async () => {
    let status = 500
    const w = world({ webhookStatus: () => status })
    const channelId = await webhook(w)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["intune.change"], channelIds: [channelId] })
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    const entry = w.deps.records.create<OutboxRecord>(DOMAINS.notificationOutbox, TENANT_A, { channelId, channelTitle: "hooks", eventId: "e1", envelope: { schema: "tenuvault.notification/v1", eventId: "e1", type: "intune.change", severity: "info", tenant: { id: TENANT_A }, occurredAt: NOW.toISOString(), title: "Intune changes", summary: "s", details: [], items: [], moreCount: 0, source: "desktop" }, state: "failed", attempts: 5, nextAttemptAt: NOW.toISOString(), lastError: "HTTP 500", lastStatus: 500, sentAt: null }, { actor: null, reason: "seed" })
    const shown = await call(w.api, PATH, { tenantId: TENANT_A, action: "get-delivery", deliveryId: entry.id })
    expect(shown.body).toMatchObject({ state: "failed", channelKind: "webhook", envelope: { eventId: "e1" } })
    status = 204
    const retried = await call(w.api, PATH, { tenantId: TENANT_A, action: "retry-delivery", deliveryId: entry.id })
    expect(retried.body).toMatchObject({ state: "sent", lastError: null })
    expect(w.posts).toHaveLength(1)
    const again = await call(w.api, PATH, { tenantId: TENANT_A, action: "retry-delivery", deliveryId: entry.id })
    expect(again.status).toBe(409)
  })
})

describe("suggestions for the alert dialog", () => {
  it("lists policy names of the newest usable backup and setting names seen in alerts", async () => {
    const w = world({
      api: (path, body) => {
        if (path === "/api/list-backups") return Response.json({ backups: [{ id: "b-running", status: "Running" }, { id: "b-gone", status: "Unavailable" }, { id: "b-failed", status: "Failed" }, { id: "b-ok", status: "Success", timestamp: "2026-10-16T02:00:00Z" }] })
        if (path === "/api/list-backup-contents" && body?.backupId === "b-ok") return Response.json({ content: { groups: [
          { folder: "DeviceCompliancePolicies", label: "Compliance policies", policies: [{ displayName: "Windows 11 - Compliance" }, { displayName: "Windows 11 - Compliance" }] },
          { folder: "ConditionalAccessPolicies", label: "Conditional Access policies", policies: [{ displayName: "Block legacy authentication" }] },
          // Devices are not policies, so serial numbers never show up as suggestions.
          { folder: "AutopilotDevices", label: "Windows Autopilot devices", policies: [{ displayName: "SN-0001" }] },
        ] } })
        return Response.json({}, { status: 404 })
      },
    })
    const channelId = await webhook(w)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["intune.change"], channelIds: [channelId], conditions: { settingNames: ["Firewall"] } })
    const suggestions = await call(w.api, PATH, { tenantId: TENANT_A, action: "list-alert-suggestions" })
    expect(suggestions.body).toEqual({
      policies: [
        { name: "Block legacy authentication", type: "Conditional Access policies", service: "conditionalAccess" },
        { name: "Windows 11 - Compliance", type: "Compliance policies", service: "intune" },
      ],
      settings: ["Firewall"],
      backup: { id: "b-ok", at: "2026-10-16T02:00:00Z" },
      error: null,
    })
  })
})

describe("the Azure watcher runs which alerts", () => {
  it("compares the alerts hash from the heartbeat with the alerts now", async () => {
    const w = world()
    let reported: string | null = "none"
    w.deps.watcherHeartbeat = async () => ({ status: "ok", runAt: NOW.toISOString(), lastError: null, alertsHash: reported })
    const channelId = await webhook(w)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Changes", eventTypes: ["intune.change"], channelIds: [channelId] })
    saveAuditWatch(w.deps, TENANT_A, { externalWatcher: true }, { actor: null, reason: "test" })
    await checkWatcher(w.deps, TENANT_A)
    let status = (await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body
    const exported = (await call(w.api, PATH, { tenantId: TENANT_A, action: "export-watcher-alerts" })).body
    expect(status.watcherAlerts).toMatchObject({ current: watcherAlertsHash(exported.document), reported: "none", readsAlertsFile: null, auto: false, pushedHash: null })
    expect(status.signedIn).toBe(true)
    reported = watcherAlertsHash(exported.document)
    await checkWatcher(w.deps, TENANT_A)
    status = (await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body
    expect(status.watcherAlerts.reported).toBe(status.watcherAlerts.current)
  })
})

describe("updating the Azure watcher's alerts from the app", () => {
  it.each(["needsMethod", "ownApp"] as const)("keeps the queued alert sync's connection after switching to %s", async method => {
    const w = world()
    const channelId = await webhook(w)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Changes", eventTypes: ["intune.change"], channelIds: [channelId] })
    saveAuditWatch(w.deps, TENANT_A, { externalWatcher: true, watcherAlertsSync: { auto: true, pushedAt: null, pushedHash: null, error: null, errorAt: null } }, { actor: null, reason: "test" })
    const own: TenantConnection = {
      version: 1, method: "ownApp", origin: "wizard", clientId: "99999999-9999-9999-9999-999999999999",
      createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
    }
    let current = own
    const caps = new ConnectionCapabilities(tenant => tenant === TENANT_A ? current : null)
    w.deps.withTenantConnection = (tenant, run) => caps.withTenantConnection(tenant, run)
    let signalFirstWrite: () => void
    const firstWrite = new Promise<void>(resolve => { signalFirstWrite = resolve })
    let finishFirstWrite!: () => void
    const firstResponse = new Promise<void>(resolve => { finishFirstWrite = resolve })
    const network = vi.fn<typeof fetch>(async () => {
      signalFirstWrite()
      await firstResponse
      return new Response(null, { status: 201 })
    })
    const authorizedWrites: Array<string | undefined> = []
    const fetch = createBridgedFetch({
      dispatch: vi.fn(), getDelegatedToken: vi.fn(), fetch: network,
      authorizeRequest: (...args) => {
        authorizedWrites.push(executionMetadata.getStore()?.connections?.get(TENANT_A))
        return caps.authorizeRequest(...args)
      },
    })
    const token = "watcher-blob-fixture"
    caps.requireIssuedToken(TENANT_A, own.clientId, RESOURCE_SCOPES.storage, token)
    const url = "https://backupfixture.blob.core.windows.net/tenuvault-notification-state/alerts.json"
    w.deps.watcherAlertsWrite = async (_tenant, text) => {
      await fetch(url, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: text })
      return { status: "ok" }
    }

    const first = syncWatcherAlerts(w.deps, TENANT_A, null, true)
    await firstWrite
    const queued = syncWatcherAlerts(w.deps, TENANT_A, null, true)
    current = method === "needsMethod"
      ? { ...own, method: null, clientId: "", needsSignInMethod: true }
      : { ...own, method: "ownApp", clientId: TENANT_B }
    finishFirstWrite()
    const [inFlight, afterSwitch] = await Promise.all([first, queued])
    expect(inFlight).toMatchObject({ ok: true })
    if (method === "needsMethod") {
      expect(afterSwitch).toMatchObject({ ok: false, error: expect.stringContaining(START_NOW_REMOVED_REASON) })
      expect(network).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ method: "PUT" }))
    } else {
      expect(afterSwitch).toMatchObject({ ok: true })
      expect(network).toHaveBeenCalledTimes(2)
    }
    expect(authorizedWrites).toEqual([own.clientId, own.clientId])
  })

  function watched(w: ReturnType<typeof world>, write: (text: string) => { status: "ok" } | { status: "error"; message: string } = () => ({ status: "ok" })) {
    const writes: string[] = []
    w.deps.watcherAlertsWrite = async (_tenant, text) => { writes.push(text); return write(text) }
    saveAuditWatch(w.deps, TENANT_A, { externalWatcher: true }, { actor: null, reason: "test" })
    return writes
  }

  it("writes the watcher document, records it, and reads as sent until the watcher reports it", async () => {
    const w = world()
    const writes = watched(w)
    let heartbeat: { alertsHash: string | null; runbookVersion: string | null } = { alertsHash: "none", runbookVersion: "1.5.0" }
    w.deps.watcherHeartbeat = async () => ({ status: "ok", runAt: NOW.toISOString(), lastError: null, ...heartbeat, alertsSource: "storage", supportsAlertsV2: true })
    const channelId = await webhook(w)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "One policy", eventTypes: ["intune.change"], channelIds: [channelId], conditions: { policyNames: ["Windows 11 - Compliance"], policyNameMatch: "exact" } })
    // Automatic updates are off: saving an alert writes nothing.
    expect(writes).toHaveLength(0)
    const pushed = await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts" })
    expect(pushed.status).toBe(200)
    expect(writes).toHaveLength(1)
    const exported = (await call(w.api, PATH, { tenantId: TENANT_A, action: "export-watcher-alerts" })).body
    // The same document the setup script takes, so both produce the same alerts hash.
    expect(JSON.parse(writes[0]!)).toEqual(exported.document)
    expect(exported.document.alerts[0].conditions).toMatchObject({ policyNames: ["Windows 11 - Compliance"], policyNameMatch: "exact" })
    expect(pushed.body).toMatchObject({ ok: true, alerts: 1, hash: watcherAlertsHash(exported.document), uncovered: expect.arrayContaining(["backup.failed"]) })
    await checkWatcher(w.deps, TENANT_A)
    let status = (await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body.watcherAlerts
    expect(status).toMatchObject({ pushedHash: status.current, reported: "none", readsAlertsFile: true, source: "storage", error: null })
    heartbeat = { alertsHash: status.current, runbookVersion: "1.5.0" }
    await checkWatcher(w.deps, TENANT_A)
    status = (await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body.watcherAlerts
    expect(status.reported).toBe(status.current)
  })

  it.each(["refused", "unavailable"])("keeps a personal channel change local when watcher access is %s", async access => {
    const w = world()
    const writes = watched(w)
    const channelId = await webhook(w)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Changes", eventTypes: ["intune.change"], channelIds: [channelId] })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts", auto: true })
    const background = vi.fn(async () => { throw new Error("Access denied") })
    w.deps.background = background
    const previous = structuredClone(auditWatchOf(w.deps, TENANT_A)?.watcherAlertsSync)
    w.deps.canEditConfig = async () => {
      if (access === "unavailable") throw new Error("Service restarting")
      return false
    }
    const off = await call(w.api, PATH, { tenantId: TENANT_A, action: "revoke-disable-channel", channelId })
    expect(off.body.channel.enabled).toBe(false)
    expect(off.body.watcherSync).toEqual(access === "refused"
      ? { ok: false, status: 403, needsAdministrator: true, error: expect.stringContaining("An Administrator must update") }
      : { ok: false, status: 503, accessUnverified: true, error: expect.stringMatching(/could not verify your access.*previous alerts.*Save again or update the watcher later/) })
    expect(auditWatchOf(w.deps, TENANT_A)?.watcherAlertsSync).toEqual(previous)
    expect(background).not.toHaveBeenCalled()
    expect(writes).toHaveLength(1)
  })

  it("updates on every alert and channel change once automatic updates are on, and only when something changed", async () => {
    const w = world()
    const writes = watched(w)
    const channelId = await webhook(w)
    const added = await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Changes", eventTypes: ["intune.change"], channelIds: [channelId] })
    const on = await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts", auto: true })
    expect(on.status).toBe(200)
    expect(writes).toHaveLength(1)
    const ruleId = added.body.rule.id
    const updated = await call(w.api, PATH, { tenantId: TENANT_A, action: "update-rule", ruleId, conditions: { policyNames: ["WiFi"] } })
    expect(writes).toHaveLength(2)
    expect(updated.body.watcherSync).toMatchObject({ ok: true })
    expect(JSON.parse(writes[1]!).alerts[0].conditions.policyNames).toEqual(["WiFi"])
    // A save that changes nothing the watcher reads writes nothing.
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-rule", ruleId, title: "Changes" })
    expect(writes).toHaveLength(2)
    // Turning the last remote channel off replaces the active configuration with a pause.
    const off = await call(w.api, PATH, { tenantId: TENANT_A, action: "revoke-disable-channel", channelId })
    expect(off.status).toBe(200)
    expect(off.body.watcherSync).toMatchObject({ ok: true, alerts: 0 })
    expect(writes).toHaveLength(3)
    expect(JSON.parse(writes[2]!)).toMatchObject({ state: "paused", alerts: [] })
    const status = (await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body.watcherAlerts
    expect(status.error).toBeNull()
    await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts", auto: false, write: false })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-channel", channelId, enabled: true })
    expect(writes).toHaveLength(3)
  })

  it("skips automatic updates while signed out, keeps writes in order, and updates tenants alerts were copied to", async () => {
    const w = world({ plans: { [TENANT_A]: "msp", [TENANT_B]: "msp" } })
    const order: string[] = []
    let delay = 30
    w.deps.watcherAlertsWrite = async (tenant, text) => {
      const wait = delay
      delay = 0
      await new Promise((resolve) => setTimeout(resolve, wait))
      order.push(`${tenant}:${JSON.parse(text).alerts.map((alert: { title: string }) => alert.title).join(",")}`)
      return { status: "ok" }
    }
    for (const tenant of [TENANT_A, TENANT_B]) saveAuditWatch(w.deps, tenant, { externalWatcher: true, watcherAlertsSync: { auto: true, pushedAt: null, pushedHash: null, error: null, errorAt: null } }, { actor: null, reason: "test" })
    const channelId = await webhook(w)
    const added = await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "First", eventTypes: ["intune.change"], channelIds: [channelId] })
    // Two pushes at once: the slow first one still lands before the second.
    const { pushWatcherAlerts } = await import("../src/main/features/notifications")
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-rule", ruleId: added.body.rule.id, title: "Renamed" })
    // The first write is slow and the second, with newer alerts, fast: the newer one still lands last.
    delay = 30
    const first = pushWatcherAlerts(w.deps, TENANT_A, null)
    await new Promise((resolve) => setTimeout(resolve, 5))
    w.deps.records.update<RuleRecord>(DOMAINS.notificationRules, TENANT_A, added.body.rule.id, (value) => ({ ...value, title: "Newer" }), { actor: null, reason: "test" })
    await Promise.all([first, pushWatcherAlerts(w.deps, TENANT_A, null)])
    expect(order.slice(-2)).toEqual([`${TENANT_A}:Renamed`, `${TENANT_A}:Newer`])
    // Copying alerts to another tenant updates that tenant's watcher.
    await webhook(w, TENANT_B)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "portfolio-copy-rules", ruleIds: [added.body.rule.id], targetTenants: [{ tenantId: TENANT_B }] })
    expect(order.at(-1)).toBe(`${TENANT_B}:Newer`)
    // Signed out: a save writes nothing (no sign-in prompt mid-save).
    const before = order.length
    w.deps.actor = () => null
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-rule", ruleId: added.body.rule.id, title: "Signed out" })
    expect(order).toHaveLength(before)
  })

  it.each([
    [false, true, undefined, true],
    [true, false, undefined, true],
    [false, false, undefined, false],
    [true, true, false, false],
    [false, false, true, true],
  ] as const)("uses desktop CA %s, Entra alert %s and override %s to produce CA %s", async (desktopEnabled, hasEntraAlert, override, expected) => {
    const w = world()
    const channelId = await webhook(w)
    const result = await call(w.api, PATH, {
      tenantId: TENANT_A, action: "add-rule", title: "Changes",
      eventTypes: [hasEntraAlert ? "entra.change" : "intune.change"], channelIds: [channelId],
    })
    expect(result.status).toBe(200)
    saveAuditWatch(w.deps, TENANT_A, { externalWatcher: true, conditionalAccess: { enabled: desktopEnabled } }, { actor: null, reason: "test" })
    const { document } = watcherAlertsDocument(w.deps, TENANT_A, { bindings: { webhook: channelId }, conditionalAccessEnabled: override })
    expect(document.alerts).toHaveLength(1)
    expect(document.watch.conditionalAccessEnabled).toBe(expected)
  })

  it("syncs watch settings, layout and actor visibility without routing an unbound second Teams channel", async () => {
    const w = world()
    const writes = watched(w)
    const addTeams = (title: string, url: string) => call(w.api, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "teams", url, title })
    const bound = (await addTeams("Operations", "https://contoso.webhook.office.com/workflows/operations")).body.channel
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Operations", eventTypes: ["intune.change"], channelIds: [bound.id] })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts", auto: true })
    const unbound = (await addTeams("Security", "https://contoso.webhook.office.com/workflows/security")).body.channel
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Security", eventTypes: ["entra.change"], channelIds: [unbound.id] })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: bound.id, includeActor: false })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-audit-watch", categories: ["Compliance"], ignoreOwnChanges: true, conditionalAccessEnabled: true })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "save-card-layout", layout: { base: { titlePrefix: "Contoso" } } })
    const latest = JSON.parse(writes.at(-1)!)
    expect(latest).toMatchObject({
      schema: "tenuvault.watcher-alerts/v2",
      state: "active",
      destinations: { [bound.id]: { kind: "teams", includeActor: false } },
      watch: { categories: ["Compliance"], ignoreOwnChanges: true, ownAppIds: [w.deps.tenant(TENANT_A)!.clientId], conditionalAccessEnabled: true },
      teamsCardLayout: { version: 1, base: { titlePrefix: "Contoso" } },
      alerts: [{ title: "Operations", destinations: [bound.id] }],
    })
    expect(latest.destinations[unbound.id]).toBeUndefined()
    expect((await call(w.api, PATH, { tenantId: TENANT_A, action: "export-watcher-alerts" })).body.skipped).toEqual(["Security"])
  })

  it.each(["revoke-rule", "update-rule"])("pauses after %s leaves no alert with automatic updates off", async (action) => {
    const w = world()
    const writes = watched(w)
    const channelId = await webhook(w)
    const added = await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["intune.change"], channelIds: [channelId] })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts" })
    await call(w.api, PATH, { tenantId: TENANT_A, action, ruleId: added.body.rule.id, enabled: false })
    expect(writes).toHaveLength(2)
    expect(JSON.parse(writes[1]!)).toMatchObject({ state: "paused", alerts: [] })
  })

  it("lets Community pause but not resume and treats a paused heartbeat as healthy", async () => {
    const plans = { [TENANT_A]: "pro" as "pro" | "community" }
    const w = world({ plans })
    w.deps.plan = async () => plans[TENANT_A]
    const writes = watched(w)
    const channelId = await webhook(w)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["intune.change", "watcher.stale"], channelIds: [channelId] })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts", auto: true })
    plans[TENANT_A] = "community"
    expect((await call(w.api, PATH, { tenantId: TENANT_A, action: "revoke-pause-watcher" })).status).toBe(200)
    expect(JSON.parse(writes[1]!)).toMatchObject({ state: "paused", alerts: [] })
    expect((await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts" })).status).toBe(402)
    w.deps.watcherHeartbeat = async () => ({ status: "ok", runAt: new Date(NOW.getTime() - 4 * 3_600_000).toISOString(), lastError: null, alertsState: "paused", runbookVersion: "1.5.0", supportsAlertsV2: true })
    plans[TENANT_A] = "pro"
    expect(await checkWatcher(w.deps, TENANT_A)).toEqual({ stale: false, enqueued: 0, error: null })
    expect(await syncWatcherAlerts(w.deps, TENANT_A, null, true)).toBeNull()
    expect((await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts" })).status).toBe(200)
    expect(JSON.parse(writes[2]!)).toMatchObject({ state: "active" })
  })

  it("reports a storage failure, needs an Azure watcher and the plan", async () => {
    const w = world({ plans: { [TENANT_A]: "pro", [TENANT_B]: "community" } })
    const writes = watched(w, () => ({ status: "error", message: "Your account cannot write to the watcher's state container." }))
    const channelId = await webhook(w)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Changes", eventTypes: ["intune.change"], channelIds: [channelId] })
    const failed = await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts" })
    expect(failed.status).toBe(502)
    expect(failed.body.error).toContain("cannot write")
    expect(writes).toHaveLength(1)
    expect((await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body.watcherAlerts).toMatchObject({ error: expect.stringContaining("cannot write"), pushedHash: null })
    saveAuditWatch(w.deps, TENANT_A, { externalWatcher: false }, { actor: null, reason: "test" })
    expect((await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts" })).status).toBe(409)
    expect((await call(w.api, PATH, { tenantId: TENANT_B, action: "push-watcher-alerts" })).status).toBe(402)
  })

  it("keeps the destination of the other alerts when a mass change alert uses a second channel", async () => {
    const w = world()
    const first = await webhook(w), second = await webhook(w)
    const add = (title: string, body: Record<string, unknown>) => call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title, ...body })
    await add("Compliance", { channelIds: [first], eventTypes: ["intune.change"] })
    await add("Mass", { channelIds: [second], eventTypes: ["intune.massChange"], minSeverity: "critical", massChange: { deleted: 5, changed: null, changeTypes: [] } })
    const check = (runbookVersion: string) => saveAuditWatch(w.deps, TENANT_A, { externalWatcher: true, watcherCheck: { checkedAt: NOW.toISOString(), lastRunAt: NOW.toISOString(), stale: false, error: null, runbookVersion } }, { actor: null, reason: "test" })
    check("1.8.0")
    expect(watcherAlertsDocument(w.deps, TENANT_A)).toMatchObject({ document: { state: "active", alerts: [{ title: "Compliance", destinations: [first] }] }, needsNewerRunbook: ["Mass"] })
    // The export for an upgrade is made for the new runbook, also when only the mass change alert uses a webhook.
    const compliance = (await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body.rules.find((entry: { title: string }) => entry.title === "Compliance")
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-rule", ruleId: compliance.id, enabled: false })
    expect(watcherAlertsDocument(w.deps, TENANT_A, { requireOwnership: false }).document.alerts).toEqual([expect.objectContaining({ title: "Mass", destinations: [second] })])
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-rule", ruleId: compliance.id, enabled: true })
    // The watcher has one webhook. After an upgrade it stays the one of the other alerts, and the app says what is left out.
    check("1.9.0")
    expect(watcherAlertsDocument(w.deps, TENANT_A)).toMatchObject({ document: { state: "active", alerts: [{ title: "Compliance", destinations: [first] }] }, skipped: ["Mass"] })
  })

  it("sends a mass change alert to its own kind of channel once the watcher was upgraded", async () => {
    const w = world()
    const hook = await webhook(w)
    const teams = (await call(w.api, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "teams", url: "https://contoso.webhook.office.com/workflows/a" })).body.channel.id as string
    const add = (title: string, body: Record<string, unknown>) => call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title, ...body })
    await add("Compliance", { channelIds: [hook], eventTypes: ["intune.change"] })
    await add("Mass", { channelIds: [teams], eventTypes: ["intune.massChange"], minSeverity: "critical", massChange: { deleted: 5, changed: null, changeTypes: [] } })
    const writes = watched(w)
    const push = async (runbookVersion: string) => {
      w.deps.watcherHeartbeat = async () => ({ status: "ok", runAt: NOW.toISOString(), lastError: null, alertsHash: "none", runbookVersion, supportsAlertsV2: true })
      expect((await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts" })).status).toBe(200)
      return JSON.parse(writes.at(-1)!).alerts.map((alert: { title: string; destinations: string[] }) => [alert.title, alert.destinations])
    }
    expect(await push("1.8.0")).toEqual([["Compliance", [hook]]])
    expect(await push("1.9.0")).toEqual([["Compliance", [hook]], ["Mass", [teams]]])
  })

  it("hands change alerts to a watcher by hand only when it knows the mass change alert", async () => {
    const w = world()
    const id = await webhook(w)
    const handOver = () => call(w.api, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: true })
    const rule = (await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Mass", channelIds: [id], eventTypes: ["intune.massChange"], minSeverity: "critical", massChange: { deleted: 5, changed: null, changeTypes: [] } })).body.rule
    const reads = (runbookVersion: string) => { w.deps.watcherHeartbeat = async () => ({ status: "ok", runAt: NOW.toISOString(), lastError: null, runbookVersion }) }
    reads("1.8.0")
    expect(await handOver()).toMatchObject({ status: 409, body: { error: expect.stringContaining("runbook 1.9.0 or later") } })
    w.deps.watcherHeartbeat = async () => { throw new Error("offline") }
    expect((await handOver()).status).toBe(409)
    expect(auditWatchOf(w.deps, TENANT_A)?.externalWatcher ?? false).toBe(false)
    // Without the alert, an older watcher can take over as before.
    reads("1.8.0")
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-rule", ruleId: rule.id, enabled: false })
    expect((await handOver()).status).toBe(200)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: false })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "update-rule", ruleId: rule.id, enabled: true })
    reads("1.9.0")
    expect((await handOver()).status).toBe(200)
  })

  it("leaves the mass change alert out for an older watcher and keeps the other alerts", async () => {
    const w = world()
    const id = await webhook(w)
    const rule = (title: string, body: Record<string, unknown>) => call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title, channelIds: [id], ...body })
    await rule("Compliance", { eventTypes: ["intune.change"] })
    await rule("Mass", { eventTypes: ["intune.massChange"], minSeverity: "critical", massChange: { deleted: 5, changed: null, changeTypes: [] } })
    const writes = watched(w)
    // Not heard from yet: the alert stays out, and an update asks the watcher which runbook runs.
    expect(watcherAlertsDocument(w.deps, TENANT_A)).toMatchObject({ skipped: [], needsNewerRunbook: ["Mass"] })
    w.deps.watcherHeartbeat = async () => ({ status: "ok", runAt: NOW.toISOString(), lastError: null, alertsHash: "none", runbookVersion: "1.8.0", supportsAlertsV2: true })
    expect((await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts" })).status).toBe(200)
    expect(JSON.parse(writes.at(-1)!).alerts.map((alert: { title: string }) => alert.title)).toEqual(["Compliance"])
    // The last check saw a newer runbook than the one that runs now.
    saveAuditWatch(w.deps, TENANT_A, { watcherCheck: { ...auditWatchOf(w.deps, TENANT_A)!.watcherCheck!, runbookVersion: "1.9.0" } }, { actor: null, reason: "test" })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "push-watcher-alerts" })
    expect(writes.at(-1)).not.toContain("intune.massChange")
    const runs = (runbookVersion: string) => { w.deps.watcherHeartbeat = async () => ({ status: "ok", runAt: NOW.toISOString(), lastError: null, alertsHash: "none", runbookVersion }); return checkWatcher(w.deps, TENANT_A) }
    await runs("1.8.0")
    expect(watcherAlertsDocument(w.deps, TENANT_A)).toMatchObject({ needsNewerRunbook: ["Mass"], document: { state: "active", alerts: [expect.objectContaining({ title: "Compliance" })] } })
    expect((await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body.watcherAlerts.supportsMassChange).toBe(false)
    // A new setup brings its own runbook, so it writes the alert.
    expect(watcherAlertsDocument(w.deps, TENANT_A, { requireOwnership: false }).document.alerts).toHaveLength(2)
    // After the upgrade the next check writes it by itself.
    saveAuditWatch(w.deps, TENANT_A, { watcherAlertsSync: { ...auditWatchOf(w.deps, TENANT_A)!.watcherAlertsSync!, auto: true } }, { actor: null, reason: "test" })
    w.deps.watcherHeartbeat = async () => ({ status: "ok", runAt: NOW.toISOString(), lastError: null, alertsHash: "none", runbookVersion: "1.9.0", supportsAlertsV2: true })
    await checkWatcher(w.deps, TENANT_A)
    expect(writes.at(-1)).toContain("intune.massChange")
    expect(watcherAlertsDocument(w.deps, TENANT_A)).toMatchObject({ skipped: [], needsNewerRunbook: [], document: { alerts: expect.arrayContaining([expect.objectContaining({ title: "Mass", massChange: { deleted: 5, changed: null, changeTypes: [] } })]) } })
  })

  it("tells an older runbook from one that reads alerts.json", async () => {
    const w = world()
    watched(w)
    w.deps.watcherHeartbeat = async () => ({ status: "ok", runAt: NOW.toISOString(), lastError: null, alertsHash: "none", runbookVersion: "1.1.0" })
    await checkWatcher(w.deps, TENANT_A)
    expect((await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body.watcherAlerts).toMatchObject({ runbookVersion: "1.1.0", readsAlertsFile: false })
  })
})

describe("copying alerts to other tenants", () => {
  it("maps channels by kind, skips names the target has, and turns off copies without a channel", async () => {
    const w = world({ plans: { [TENANT_A]: "msp", [TENANT_B]: "msp", [TENANT_C]: "msp" } })
    const source = await webhook(w)
    const teams = (await call(w.api, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "teams", url: "https://contoso.webhook.office.com/workflows/x" })).body.channel.id
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Compliance", eventTypes: ["intune.change"], channelIds: [source], delivery: "each", conditions: { categories: ["Compliance"] } })
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Teams only", eventTypes: ["backup.failed"], channelIds: [teams] })
    const targetHook = await webhook(w, TENANT_B)
    await call(w.api, PATH, { tenantId: TENANT_B, action: "add-rule", title: "teams ONLY", eventTypes: ["backup.failed"], channelIds: [targetHook] })
    const rules = (await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body.rules as Array<{ id: string }>
    const copied = await call(w.api, PATH, { tenantId: TENANT_A, action: "portfolio-copy-rules", ruleIds: rules.map((rule) => rule.id), targetTenants: [{ tenantId: TENANT_B }, { tenantId: TENANT_C }] })
    expect(copied.status).toBe(200)
    expect(copied.body.results).toEqual([
      { tenantId: TENANT_B, tenantName: expect.any(String), created: ["Compliance"], skipped: ["Teams only"], withoutChannels: [], full: [] },
      { tenantId: TENANT_C, tenantName: expect.any(String), created: ["Compliance", "Teams only"], skipped: [], withoutChannels: ["Compliance", "Teams only"], full: [] },
    ])
    const onB = w.deps.records.list<RuleRecord>(DOMAINS.notificationRules, TENANT_B).find((rule) => rule.title === "Compliance")!
    expect(onB).toMatchObject({ enabled: true, channelIds: [targetHook], delivery: "each", conditions: { categories: ["Compliance"] } })
    // The copy describes its own channels, not the original's.
    expect(w.deps.records.list<RuleRecord>(DOMAINS.notificationRules, TENANT_C)[0]!.summary).toContain("to 0 channels")
    expect(w.deps.records.list<RuleRecord>(DOMAINS.notificationRules, TENANT_C).every((rule) => !rule.enabled && rule.channelIds.length === 0)).toBe(true)
  })

  it("stops at the alert limit of the target tenant", async () => {
    const w = world({ plans: { [TENANT_A]: "msp", [TENANT_B]: "msp" } })
    const source = await webhook(w)
    await call(w.api, PATH, { tenantId: TENANT_A, action: "add-rule", title: "One more", eventTypes: ["backup.failed"], channelIds: [source] })
    const target = await webhook(w, TENANT_B)
    for (let index = 0; index < 25; index++) await call(w.api, PATH, { tenantId: TENANT_B, action: "add-rule", title: `Alert ${index}`, eventTypes: ["backup.failed"], channelIds: [target] })
    const rules = (await call(w.api, PATH, { tenantId: TENANT_A, action: "get-status" })).body.rules as Array<{ id: string }>
    const copied = await call(w.api, PATH, { tenantId: TENANT_A, action: "portfolio-copy-rules", ruleIds: rules.map((rule) => rule.id), targetTenants: [{ tenantId: TENANT_B }] })
    expect(copied.body.results[0]).toMatchObject({ created: [], full: ["One more"] })
    expect(w.deps.records.list<RuleRecord>(DOMAINS.notificationRules, TENANT_B)).toHaveLength(25)
  })

  it("needs the MSP plan", async () => {
    const w = world({ plans: { [TENANT_A]: "pro", [TENANT_B]: "pro" } })
    const denied = await call(w.api, PATH, { tenantId: TENANT_A, action: "portfolio-copy-rules", ruleIds: ["x"], targetTenants: [{ tenantId: TENANT_B }] })
    expect(denied.status).toBe(402)
  })
})
