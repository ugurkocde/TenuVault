import { once } from "node:events"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { executionMetadata } from "../src/main/api/execution-metadata"
import { AccessGate } from "../src/main/managed-backup/gate"
import { ACCESS_ERRORS, effectiveRights, ROLES, type Role } from "../src/shared/managed-access"
import type { ManagedStatus } from "../src/shared/managed-backup"
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { routes } from "../src/main/features/notifications"
import { runHeadless } from "../src/main/backup/headless-run"
import { graphCaller } from "../src/portal/lib/policies/graph-restore"
import { TENUVAULT_CLIENT_ID } from "../src/shared/tenant-connection"
import { DOMAINS } from "../src/main/features/domains"
import { MAX_RECORDS, TenantRecords, type Stored } from "../src/main/features/records"
import { SecureStore } from "../src/main/storage/secure-store"
import { channelsOf, checkWatcher, emitBackupMassChange, emitChangeAlerts, visibleOutbox, flushNotificationOutboxes, flushOutbox, outboxOf, pollAuditWatch, saveAuditWatch, signBody, tick } from "../src/main/features/notifications/service"
import { emitBackupOutcome, emitCredentialExpiring, emitDriftOutcome, emitLateBackup } from "../src/main/features/notifications/producers"
import type { ChannelRecord } from "../src/main/features/notifications/model"
import { call, fakeDeps, seedRecords, TENANT_A, TENANT_B } from "./feature-helpers"
import fixture from "./fixtures/notifications/audit-digest.json"
import { mapAuditEvent } from "../src/shared/notifications/audit"
import entraFixture from "./fixtures/notifications/entra-audit.json"

const PATH = "/api/notifications"
let NOW = new Date("2026-10-17T12:00:00Z")

function world(options: { webhookStatus?: number | number[]; retryAfter?: string; graph?: unknown } = {}) {
  NOW = new Date("2026-10-17T12:00:00Z")
  const posts: Array<{ url: string; init: RequestInit }> = []
  const statuses = Array.isArray(options.webhookStatus) ? [...options.webhookStatus] : null
  let status = typeof options.webhookStatus === "number" ? options.webhookStatus : 204
  const deps = fakeDeps({
    plans: { [TENANT_A]: "pro", [TENANT_B]: "community" },
    now: () => NOW,
    graph: options.graph as never,
    externalFetch: (async (url: string, init: RequestInit) => {
      posts.push({ url, init })
      return new Response(null, { status: statuses?.shift() ?? status, headers: options.retryAfter ? { "retry-after": options.retryAfter } : undefined })
    }) as unknown as typeof fetch,
  })
  return { deps, routes: routes(deps), posts, setStatus: (value: number) => void (status = value), advance: (ms: number) => void (NOW = new Date(NOW.getTime() + ms)) }
}

async function addWebhook(w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) {
  const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: "https://hooks.example.test/secret-path?token=abc", ...extra })
  expect(created.status).toBe(200)
  return created.body.channel
}

async function addRule(w: ReturnType<typeof world>, channelIds: string[], extra: Record<string, unknown> = {}) {
  const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["backup.failed", "backup.warning", "backup.succeeded", "drift.detected", "intune.change", "test"], minSeverity: "info", channelIds, ...extra })
  expect(created.status).toBe(200)
  return created.body.rule
}

function encryptedWorkspace() {
  const directory = mkdtempSync(join(tmpdir(), "tv-alert-revisions-"))
  const file = join(directory, "workspace.bin")
  const key = randomBytes(32)
  const cipher = {
    encrypt: (text: string) => {
      const nonce = randomBytes(12)
      const aes = createCipheriv("aes-256-gcm", key, nonce)
      const body = Buffer.concat([aes.update(text), aes.final()])
      return Buffer.concat([nonce, aes.getAuthTag(), body])
    },
    decrypt: (data: Buffer) => {
      const aes = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12))
      aes.setAuthTag(data.subarray(12, 28))
      return Buffer.concat([aes.update(data.subarray(28)), aes.final()]).toString()
    },
  }
  return {
    store: new SecureStore(file, cipher),
    encrypted: () => readFileSync(file),
    decrypt: (domain: string): Stored<ChannelRecord>[] =>
      JSON.parse(JSON.parse(cipher.decrypt(readFileSync(file)))[`records.v1.${domain}.${TENANT_A}`]),
    remove: () => rmSync(directory, { recursive: true, force: true }),
  }
}

describe("channel actor attribution", () => {
  it("preserves a stored tenant preference on old Teams channels and saves defaults on new channels", async () => {
    const w = world()
    const old = w.deps.records.create<ChannelRecord>(DOMAINS.notificationChannels, TENANT_A, { kind: "teams", title: "Legacy Teams", status: "enabled", enabled: true, url: "https://contoso.example/teams", summary: "", headerName: null, headerValue: null, signRequests: false, recipients: [], lastDelivery: null, deliveries: [] }, { actor: null, reason: "seed" })
    const status = () => call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })

    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "setup" })
    expect((await status()).body.channels).toEqual([expect.objectContaining({ id: old.id, includeActor: true })])
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", includeActor: false })
    expect((await status()).body.channels).toEqual([expect.objectContaining({ id: old.id, includeActor: false })])

    const teams = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "teams", url: "https://contoso.example/teams" })
    const webhook = await addWebhook(w)
    expect(teams.body.channel.includeActor).toBe(true)
    expect(webhook.includeActor).toBe(false)
    expect(channelsOf(w.deps, TENANT_A).find(({ id }) => id === teams.body.channel.id)?.includeActor).toBe(true)
    expect(channelsOf(w.deps, TENANT_A).find(({ id }) => id === webhook.id)?.includeActor).toBe(false)
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: webhook.id, includeActor: "false" })).status).toBe(400)
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local", includeActor: "true" })).status).toBe(400)
  })

  it.each(["each", "digest"])("redacts a %s event per destination and checks the current setting on view and retry", async (delivery) => {
    const w = world({ webhookStatus: 400 })
    const hidden = await addWebhook(w, { url: "https://contoso.example/hidden" })
    const visible = await addWebhook(w, { url: "https://contoso.example/visible", includeActor: true })
    await addRule(w, [hidden.id, visible.id], { eventTypes: ["intune.change"], delivery })
    const change = { ...mapAuditEvent(fixture.events[0]!)!, actorUpn: "operator@contoso.example" }
    await emitChangeAlerts(w.deps, TENANT_A, "intune", [change], {})
    const [withoutActor, withActor] = w.posts.map((post) => JSON.parse(String(post.init.body)))
    expect(withoutActor.eventId).toBe(withActor.eventId)
    expect(withoutActor.items[0]).not.toHaveProperty("actor")
    expect(withActor.items[0].actor).toBe(change.actorUpn)
    expect(withoutActor.summary).not.toContain(change.actorUpn)
    expect(withoutActor.details).not.toContainEqual({ label: "By", value: change.actorUpn })
    if (delivery === "each") {
      expect(withActor.summary).toContain(change.actorUpn)
      expect(withActor.details).toContainEqual({ label: "By", value: change.actorUpn })
    }

    const intent = outboxOf(w.deps, TENANT_A).find(({ channelId }) => channelId === visible.id)!
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: visible.id, includeActor: false })
    const detail = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-delivery", deliveryId: intent.id })
    expect(detail.status).toBe(200)
    expect(detail.body.envelope).toEqual(withoutActor)
    w.setStatus(204)
    const retried = await call(w.routes, PATH, { tenantId: TENANT_A, action: "retry-delivery", deliveryId: intent.id })
    expect(retried.body.state).toBe("sent")
    expect(JSON.parse(String(w.posts.at(-1)!.init.body))).toEqual(withoutActor)
  })
})

describe("notification channels and rules", () => {
  it.each([
    ["own registration", "99999999-9999-4999-8999-999999999999"],
    ["TenuVault app", TENUVAULT_CLIENT_ID],
  ])("keeps destination credentials out of encrypted revisions for %s", async (_, clientId) => {
    const workspace = encryptedWorkspace()
    try {
      const records = new TenantRecords(workspace.store, () => NOW)
      const w = world()
      w.deps.records = records
      const profile = w.deps.tenant(TENANT_A)!
      w.deps.tenant = () => ({ ...profile, clientId })
      const channel = await addWebhook(w, { url: "https://hooks.example.test/private-path?sig=first-token", headerValue: "first-key", signRequests: true })
      const updated = await call(w.routes, PATH, {
        tenantId: TENANT_A, action: "update-channel", channelId: channel.id,
        headerValue: "second-key", url: "https://hooks.example.test/second-token",
      })
      expect(updated.status).toBe(200)
      const current = records.get<ChannelRecord>(DOMAINS.notificationChannels, TENANT_A, channel.id)!
      expect(current.headerValue).toBe("second-key")
      expect(current.url).toContain("second-token")
      const secrets = ["private-path", "first-token", "second-token", "first-key", "second-key"]
      for (const secret of secrets) {
        expect(JSON.stringify(current.history.map(revision => revision.snapshot))).not.toContain(secret)
        expect(workspace.encrypted().includes(Buffer.from(secret))).toBe(false)
      }
      const [stored] = workspace.decrypt(DOMAINS.notificationChannels)
      expect(stored!.history).toEqual(current.history)
      for (const secret of secrets) expect(JSON.stringify(stored!.history)).not.toContain(secret)
      expect(stored!.history[0]).toMatchObject({ actor: "Admin", snapshot: { hasSecret: true, hasUrl: true, signRequests: true } })
      expect(stored!.history[1]).toMatchObject({ actor: "Admin", reason: "Channel URL replaced, secret replaced" })
    } finally {
      workspace.remove()
    }
  })

  it("removes destination credentials from existing encrypted channel and endpoint history on open", () => {
    const workspace = encryptedWorkspace()
    try {
      const domains = [DOMAINS.notificationChannels, DOMAINS.notificationEndpoints]
      for (const domain of domains) {
        const original = { url: "https://hooks.example.test/old-url-token", headerValue: "old-key" }
        const current = { url: "https://hooks.example.test/current-url-token", headerValue: "current-key" }
        workspace.store.set(`records.v1.${domain}.${TENANT_A}`, JSON.stringify([{
          ...current, history: [
            { actor: "Admin", reason: "Added", snapshot: original },
            { actor: "Admin", reason: "Secret replaced", snapshot: current, partial: true },
          ],
        }]))
      }
      new TenantRecords(workspace.store)
      for (const domain of domains) {
        const [stored] = workspace.decrypt(domain)
        expect(stored).toMatchObject({ headerValue: "current-key", url: "https://hooks.example.test/current-url-token" })
        expect(stored!.history).toEqual([
          { actor: "Admin", reason: "Added", snapshot: { hasSecret: true, hasUrl: true } },
          { actor: "Admin", reason: "Secret replaced", snapshot: { hasSecret: true, hasUrl: true }, partial: true },
        ])
      }
    } finally {
      workspace.remove()
    }
  })

  it("rejects private webhook URLs and hides secrets and URL paths", async () => {
    const w = world()
    const rejected = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: "https://169.254.169.254/hook" })
    expect(rejected.status).toBe(400)
    const channel = await addWebhook(w, { headerName: "X-Key", headerValue: "s3cr3t-value" })
    expect(channel.urlHost).toBe("hooks.example.test")
    expect(channel.hasSecret).toBe(true)
    expect(JSON.stringify(channel)).not.toContain("s3cr3t-value")
    expect(JSON.stringify(channel)).not.toContain("secret-path")
    expect(JSON.stringify(channel.history)).not.toContain("s3cr3t-value")
  })

  it("plan gates creation but never revocation", async () => {
    const w = world()
    const denied = await call(w.routes, PATH, { tenantId: TENANT_B, action: "add-channel", kind: "local" })
    expect(denied.status).toBe(402)
    const seeded = w.deps.records.create<ChannelRecord>(DOMAINS.notificationChannels, TENANT_B, {
      kind: "webhook", title: "Old", status: "enabled", summary: "", enabled: true, url: "https://hooks.example.test/x", headerName: null, headerValue: null, signRequests: false, recipients: [], lastDelivery: null, deliveries: [],
    }, { actor: null, reason: "seed" })
    const revoked = await call(w.routes, PATH, { tenantId: TENANT_B, action: "revoke-channel", channelId: seeded.id })
    expect(revoked.status).toBe(200)
    expect(channelsOf(w.deps, TENANT_B)).toHaveLength(0)
  })

  it("delivers a backup failure to a signed webhook with the canonical envelope", async () => {
    const w = world()
    const channel = await addWebhook(w, { headerValue: "signing-secret", signRequests: true })
    await addRule(w, [channel.id])
    const created = await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-2026-10-17-010000", finishedAt: NOW.toISOString(), failures: 3, trigger: "scheduled" })
    expect(created).toEqual({ created: 1, localCreated: false })
    expect(w.posts).toHaveLength(1)
    const init = w.posts[0]!.init
    const body = String(init.body)
    const envelope = JSON.parse(body) as { eventId: string; type: string; severity: string }
    expect(envelope).toMatchObject({ type: "backup.failed", severity: "critical" })
    const headers = init.headers as Record<string, string>
    expect(headers["x-tenuvault-event-id"]).toBe(envelope.eventId)
    const timestamp = Number(headers["x-tenuvault-timestamp"])
    expect(headers["x-tenuvault-signature"]).toBe(signBody("signing-secret", timestamp, body))
    expect(headers["x-tenuvault-signature"]).toBe(createHmac("sha256", "signing-secret").update(`${timestamp}.${body}`).digest("hex"))
    expect(outboxOf(w.deps, TENANT_A)[0]?.state).toBe("sent")
  })

  it("does not send a legacy static header when signing is enabled", async () => {
    const w = world()
    const channel = await addWebhook(w, { headerName: "X-Key", headerValue: "signing-fixture", signRequests: true })
    await addRule(w, [channel.id])
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-x", finishedAt: NOW.toISOString(), trigger: "scheduled" })
    const headers = new Headers(w.posts[0]!.init.headers)
    expect(headers.get("x-tenuvault-signature")).toMatch(/^[a-f0-9]{64}$/)
    expect(headers.has("x-key")).toBe(false)
    expect([...headers.values()]).not.toContain("signing-fixture")
  })

  it("includes unread coverage in local, Teams, webhook and email drift alerts", async () => {
    const graph = vi.fn(async (_method: string, _path: string, _body?: unknown) => ({ status: 202, body: {} }))
    const w = world({ graph: () => graph })
    const notifyLocal = vi.fn()
    w.deps.notify = notifyLocal
    const webhook = await addWebhook(w)
    const channels = await Promise.all([
      { kind: "local" },
      { kind: "teams", url: "https://prod-00.westus.logic.azure.com/workflows/abc" },
      { kind: "email", recipients: [{ type: "address", address: "ops@contoso.test" }] },
    ].map(channel => call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", ...channel })))
    for (const channel of channels) expect(channel.status).toBe(200)
    await addRule(w, [webhook.id, ...channels.map(channel => channel.body.channel.id)])
    const layout = await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-card-layout", layout: { base: { hidden: ["summary", "details"] } } })
    expect(layout.status).toBe(200)
    const outcome = {
      jobId: "incomplete", finishedAt: NOW.toISOString(), added: 0, modified: 0, deleted: 1,
      unknownTypes: ["DeviceConfigurations", "Users"], legacyReadFailure: true,
    }
    expect(await emitDriftOutcome(w.deps, TENANT_A, outcome)).toEqual({ created: 4, localCreated: true })
    const mail = graph.mock.calls.find(([, path]) => path === "me/sendMail")
    const payloads = [JSON.stringify(notifyLocal.mock.calls), ...w.posts.map(post => String(post.init.body)), JSON.stringify(mail)]
    expect(payloads).toHaveLength(4)
    expect(JSON.parse(String(w.posts.find(post => post.url.includes("hooks.example.test"))?.init.body)).summary).toContain("1 deleted")
    for (const payload of payloads) {
      expect(payload).toContain("An older backup recorded a read failure without identifying the type")
      expect(payload).toContain("Device Configurations")
      expect(payload).toContain("Users")
    }
    expect(await emitDriftOutcome(w.deps, TENANT_A, { ...outcome, jobId: "coverage-only", deleted: 0 })).toEqual({ created: 4, localCreated: true })
  })

  it("dedupes the same event and retries failures from the outbox", async () => {
    const w = world({ webhookStatus: [500, 204] })
    const channel = await addWebhook(w)
    await addRule(w, [channel.id])
    const outcome = { status: "Failed" as const, backupFolder: "backup-2026-10-17-020000", finishedAt: NOW.toISOString(), failures: 1, trigger: "scheduled" }
    await emitBackupOutcome(w.deps, TENANT_A, outcome)
    expect(w.posts).toHaveLength(1)
    expect(outboxOf(w.deps, TENANT_A)[0]?.state).toBe("pending")
    // Same event again while pending: no new intent, no new send.
    expect((await emitBackupOutcome(w.deps, TENANT_A, outcome)).created).toBe(0)
    expect(w.posts).toHaveLength(1)
    w.advance(31_000)
    const flushed = await flushOutbox(w.deps, TENANT_A)
    expect(flushed.sent).toBe(1)
    expect(w.posts).toHaveLength(2)
    expect(outboxOf(w.deps, TENANT_A)[0]).toMatchObject({ state: "sent", attempts: 2 })
  })

  it("flushes a due notification retry before a scheduled run quits", async () => {
    const w = world({ webhookStatus: [500, 204] })
    const channel = await addWebhook(w)
    await addRule(w, [channel.id])
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-retry", finishedAt: NOW.toISOString(), trigger: "scheduled" })
    w.advance(31_000)
    const quit = vi.fn(() => {
      expect(outboxOf(w.deps, TENANT_A)[0]).toMatchObject({ state: "sent", attempts: 2 })
    })
    await runHeadless({
      tick: async () => undefined, drain: async () => undefined, retryAudit: async () => undefined,
      flushNotifications: (signal) => flushNotificationOutboxes(w.deps, signal),
      isHeadless: () => true, quit, log: vi.fn(),
    })
    expect(quit).toHaveBeenCalledOnce()
  })

  it.each(["60", "Sat, 17 Oct 2026 14:01:00 GMT"])("honours Retry-After %s without spending attempts or blocking other channels", async (retryAfter) => {
    const w = world({ webhookStatus: [500, 500, 500, 500, 429, 204, 204, 204], retryAfter })
    const channel = await addWebhook(w)
    const other = await addWebhook(w, { url: "https://other.example.test/alerts" })
    await addRule(w, [channel.id])
    const emit = (key: string) => emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: null, naturalKey: key, finishedAt: NOW.toISOString(), trigger: "scheduled" })
    await emit("initial")
    for (let attempt = 0; attempt < 3; attempt++) {
      w.advance(1_800_000)
      await flushOutbox(w.deps, TENANT_A)
    }
    w.advance(1_800_000)
    const first = outboxOf(w.deps, TENANT_A)[0]!
    await addRule(w, [other.id], { title: "Other destination" })
    await emit("second")
    expect(w.posts.slice(4).map(({ url }) => new URL(url).hostname)).toEqual(["hooks.example.test", "other.example.test"])
    const entries = outboxOf(w.deps, TENANT_A)
    expect(entries.find((entry) => entry.id === first.id)).toMatchObject({ state: "pending", attempts: 4, lastStatus: 429 })
    expect(entries.find((entry) => entry.channelId === channel.id && entry.id !== first.id)).toMatchObject({ state: "pending", attempts: 0, lastStatus: null })
    w.advance(59_999)
    expect(await flushOutbox(w.deps, TENANT_A)).toEqual({ sent: 0, failed: 0 })
    w.advance(1)
    expect(await flushOutbox(w.deps, TENANT_A)).toEqual({ sent: 2, failed: 0 })
    expect(outboxOf(w.deps, TENANT_A).find((entry) => entry.id === first.id)).toMatchObject({ state: "sent", attempts: 5 })
  })

  it("sends one alert for the retries of one failing scheduled slot", async () => {
    const w = world()
    const channel = await addWebhook(w)
    await addRule(w, [channel.id])
    const slot = "2026-10-17T02:00:00.000Z"
    // Three attempts of one slot, each with its own folder or none at all.
    for (const backupFolder of ["backup-2026-10-17-020000", null, "backup-2026-10-17-023000"]) {
      await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder, naturalKey: `slot:${slot}`, finishedAt: NOW.toISOString(), trigger: "scheduled" })
      w.advance(15 * 60_000)
    }
    expect(w.posts).toHaveLength(1)
    // The next slot is a new event.
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: null, naturalKey: "slot:2026-10-18T02:00:00.000Z", finishedAt: NOW.toISOString(), trigger: "scheduled" })
    expect(w.posts).toHaveLength(2)
  })

  it("reports a local channel as covered on a retry, so the legacy toast stays quiet", async () => {
    const w = world()
    const local = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })
    await addRule(w, [local.body.channel.id])
    const outcome = { status: "Failed" as const, backupFolder: null, naturalKey: "slot:2026-10-17T02:00:00.000Z", finishedAt: NOW.toISOString(), trigger: "scheduled" }
    expect(await emitBackupOutcome(w.deps, TENANT_A, outcome)).toEqual({ created: 1, localCreated: true })
    expect(await emitBackupOutcome(w.deps, TENANT_A, outcome)).toEqual({ created: 0, localCreated: true })
    expect(w.deps.notifications.filter((text) => text.includes("Backup failed"))).toHaveLength(1)
  })

  it("puts saved policies and failed types in the backup alert, and no folder row without a folder", async () => {
    const w = world()
    const channel = await addWebhook(w)
    await addRule(w, [channel.id])
    await emitBackupOutcome(w.deps, TENANT_A, { status: "CompletedWithWarnings", backupFolder: "backup-2026-10-17-040000", finishedAt: NOW.toISOString(), totalPolicies: 212, failures: 2, failedTypes: ["Apps", "Remediations"], trigger: "manual" })
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: null, naturalKey: "job:abc", finishedAt: NOW.toISOString(), trigger: "manual" })
    const [warning, failed] = w.posts.map((post) => JSON.parse(String(post.init.body)) as { details: Array<{ label: string; value: string }> })
    expect(warning!.details).toEqual(expect.arrayContaining([{ label: "Policies saved", value: "212" }, { label: "Failed types", value: "Apps, Remediations" }, { label: "Backup", value: "backup-2026-10-17-040000" }]))
    expect(failed!.details.map((entry) => entry.label)).not.toContain("Backup")
  })

  it.each([400, 404])("marks an intent failed immediately after HTTP %s", async (status) => {
    const w = world({ webhookStatus: status })
    const channel = await addWebhook(w)
    await addRule(w, [channel.id])
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-x", finishedAt: NOW.toISOString(), trigger: "tray" })
    expect(outboxOf(w.deps, TENANT_A)[0]).toMatchObject({ state: "failed", attempts: 1, lastStatus: status, lastError: expect.stringContaining(String(status)) })
  })

  it("severity rules filter events", async () => {
    const w = world()
    const channel = await addWebhook(w)
    await addRule(w, [channel.id], { minSeverity: "critical" })
    expect((await emitBackupOutcome(w.deps, TENANT_A, { status: "Success", backupFolder: "backup-ok", finishedAt: NOW.toISOString(), trigger: "manual" })).created).toBe(0)
    expect(w.posts).toHaveLength(0)
  })

  it.each([
    ["an own registration", "99999999-9999-4999-8999-999999999999", "Test administrator"],
    ["TenuVault app", TENUVAULT_CLIENT_ID, "Test administrator"],
    ["TenuVault app without a display name", TENUVAULT_CLIENT_ID, "tester@example.test"],
  ])("keeps test attribution in channel history with %s", async (_method, clientId, name) => {
    const w = world()
    const originalProfile = w.deps.tenant(TENANT_A)!
    w.deps.tenant = () => ({ ...originalProfile, clientId })
    w.deps.actor = () => ({ id: "tester@example.test", name })
    const channel = await addWebhook(w)
    const rule = await addRule(w, [channel.id])
    const tested = await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: channel.id })
    expect(tested.body.channel.history.at(-1)).toMatchObject({ actor: name, reason: "Test delivery succeeded" })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-rule", ruleId: rule.id })
    expect(channelsOf(w.deps, TENANT_A)[0]!.history.at(-1)).toMatchObject({ actor: name, reason: expect.stringContaining("delivered") })
    expect(w.posts).toHaveLength(2)
    for (const post of w.posts) expect(String(post.init.body)).not.toContain(name)
    const exported = await call(w.routes, PATH, { tenantId: TENANT_A, action: "export-watcher-alerts" })
    expect(exported.body.document.alerts).toHaveLength(1)
    expect(exported.body.json).not.toContain(name)
  })

  it("test send delivers once and records the result", async () => {
    const w = world()
    const channel = await addWebhook(w)
    const tested = await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: channel.id })
    expect(tested.status).toBe(200)
    expect(tested.body.delivery.ok).toBe(true)
    expect(w.posts).toHaveLength(1)
    expect(JSON.parse(String(w.posts[0]!.init.body)).type).toBe("test")
  })
})

describe("editing and removing channels", () => {
  it("replaces a channel URL without touching rules, and queued deliveries go to the new address", async () => {
    const w = world({ webhookStatus: [503, 204] })
    const channel = await addWebhook(w)
    const rule = await addRule(w, [channel.id])
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-edit", finishedAt: NOW.toISOString(), trigger: "manual" })
    expect(w.posts.at(-1)!.url).toContain("hooks.example.test")
    const edited = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, url: "https://new-hooks.example.test/path" })
    expect(edited.status).toBe(200)
    expect(edited.body.channel.urlHost).toBe("new-hooks.example.test")
    expect(JSON.stringify(edited.body.channel)).not.toContain("/path")
    w.advance(31_000)
    await flushOutbox(w.deps, TENANT_A)
    expect(w.posts.at(-1)!.url).toBe("https://new-hooks.example.test/path")
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.rules[0]).toMatchObject({ id: rule.id, channelIds: [channel.id] })
    const refused = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, url: "https://10.0.0.5/hook" })
    expect(refused.status).toBe(400)
  })

  it("keeps a stored secret when the value is left empty and removes it only on request", async () => {
    const w = world()
    const channel = await addWebhook(w, { headerValue: "keep-me", signRequests: true })
    const renamed = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, title: "Ticketing", headerValue: "" })
    expect(renamed.body.channel).toMatchObject({ title: "Ticketing", hasSecret: true, signRequests: true })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: channel.id })
    const headers = w.posts.at(-1)!.init.headers as Record<string, string>
    expect(headers["x-tenuvault-signature"]).toBe(signBody("keep-me", Number(headers["x-tenuvault-timestamp"]), String(w.posts.at(-1)!.init.body)))
    const cleared = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, clearSecret: true })
    expect(cleared.body.channel).toMatchObject({ hasSecret: false, signRequests: false, headerName: null })
  })

  it("removes a named header secret together with its header name", async () => {
    const w = world()
    const channel = await addWebhook(w, { headerName: "X-Api-Key", headerValue: "header-secret" })
    const cleared = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, clearSecret: true })
    expect(cleared.status).toBe(200)
    expect(cleared.body.channel).toMatchObject({ hasSecret: false, headerName: null })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: channel.id })
    expect((w.posts.at(-1)!.init.headers as Record<string, string>)["X-Api-Key"]).toBeUndefined()
  })

  it("removing a channel can take it out of its rules, turning off rules left without one", async () => {
    const w = world()
    const first = await addWebhook(w)
    const second = await addWebhook(w, { title: "Second" })
    const shared = await addRule(w, [first.id, second.id])
    const only = await addRule(w, [first.id])
    // A rule that also points at a channel removed earlier has no live channel left either.
    const stale = await addWebhook(w, { title: "Stale" })
    const mixed = await addRule(w, [first.id, stale.id])
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "revoke-channel", channelId: stale.id })
    const removed = await call(w.routes, PATH, { tenantId: TENANT_A, action: "revoke-channel", channelId: first.id, removeFromRules: true })
    expect(removed.body).toEqual({ removed: first.id, rulesUpdated: 3 })
    const rules = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })).body.rules as Array<{ id: string; channelIds: string[]; enabled: boolean }>
    expect(rules.find((rule) => rule.id === shared.id)).toMatchObject({ channelIds: [second.id], enabled: true })
    expect(rules.find((rule) => rule.id === only.id)).toMatchObject({ channelIds: [], enabled: false })
    expect(rules.find((rule) => rule.id === mixed.id)).toMatchObject({ channelIds: [], enabled: false })
  })
})

describe("email delivery and group resolution", () => {
  it("expands group recipients without guests and sends through Graph", async () => {
    const graphCalls: Array<{ method: string; path: string; body?: unknown }> = []
    const w = world({
      graph: () => async (method: string, path: string, body?: unknown) => {
        graphCalls.push({ method, path, body })
        if (path.startsWith("groups/")) {
          return { status: 200, body: { value: [
            { mail: "one@contoso.test", userType: "Member" },
            { mail: "guest@vendor.test", userType: "Guest" },
            { mail: "nested-group@contoso.test", displayName: "Nested group", "@odata.type": "#microsoft.graph.group" },
            { userPrincipalName: "two@contoso.test", userType: "Member" },
            { displayName: "No mail" },
          ] } }
        }
        return { status: 202, body: {} }
      },
    })
    const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "email", recipients: [{ type: "group", groupId: "44444444-4444-4444-4444-444444444444" }, { type: "address", address: "john.doe@contoso.test" }, { type: "address", address: "ops@alerts.contoso.test" }] })
    expect(created.status).toBe(200)
    await addRule(w, [created.body.channel.id])
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-mail", finishedAt: NOW.toISOString(), trigger: "scheduled" })
    const send = graphCalls.find((entry) => entry.path === "me/sendMail")
    expect(send).toBeTruthy()
    const recipients = (send!.body as { message: { toRecipients: Array<{ emailAddress: { address: string } }> } }).message.toRecipients.map((entry) => entry.emailAddress.address)
    expect(recipients.sort()).toEqual(["john.doe@contoso.test", "one@contoso.test", "ops@alerts.contoso.test", "two@contoso.test"])
    expect(outboxOf(w.deps, TENANT_A)[0]?.state).toBe("sent")
  })

  it("fails closed when group paging cannot finish", async () => {
    const w = world({
      graph: () => async (method: string, path: string) => {
        if (path.startsWith("groups/")) return { status: 200, body: { value: [{ mail: "a@contoso.test", userType: "Member", "@odata.type": "#microsoft.graph.user" }], "@odata.nextLink": "https://graph.microsoft.com/beta/groups/x/transitiveMembers?$skiptoken=more" } }
        return { status: 202, body: {} }
      },
    })
    const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "email", recipients: [{ type: "group", groupId: "44444444-4444-4444-4444-444444444444" }] })
    await addRule(w, [created.body.channel.id])
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-paging", finishedAt: NOW.toISOString(), trigger: "scheduled" })
    const entry = outboxOf(w.deps, TENANT_A)[0]
    expect(entry).toMatchObject({ state: "failed", attempts: 1, lastError: expect.stringContaining("too large") })
  })

  it.each([403, 404])("marks group lookup HTTP %s permanent", async (status) => {
    const graph = vi.fn(async () => ({ status, body: { error: { message: "Group lookup failed" } } }))
    const w = world({ graph: () => graph })
    const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "email", recipients: [{ type: "group", groupId: "44444444-4444-4444-4444-444444444444" }] })
    await addRule(w, [created.body.channel.id])
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-group", finishedAt: NOW.toISOString(), trigger: "scheduled" })
    expect(outboxOf(w.deps, TENANT_A)[0]).toMatchObject({ state: "failed", attempts: 1, lastStatus: status, lastError: expect.stringContaining("Group lookup failed") })
    expect(graph).toHaveBeenCalledOnce()
  })

  it("defers throttled Graph mail to the outbox", async () => {
    const fetchGraph = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "120" } }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
    const sleep = vi.fn(async () => undefined)
    const graph = graphCaller("fictional-token", fetchGraph, { sleep })
    const w = world({ graph: () => graph })
    const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "email", recipients: [{ type: "address", address: "ops@contoso.test" }] })
    await addRule(w, [created.body.channel.id])
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-mail", finishedAt: NOW.toISOString(), trigger: "scheduled" })
    expect(fetchGraph).toHaveBeenCalledOnce()
    expect(fetchGraph).toHaveBeenCalledWith("https://graph.microsoft.com/beta/me/sendMail", expect.objectContaining({ method: "POST" }))
    expect(sleep).not.toHaveBeenCalled()
    expect(outboxOf(w.deps, TENANT_A)[0]).toMatchObject({ state: "pending", attempts: 0, lastStatus: 429 })
    w.advance(119_999)
    expect(await flushOutbox(w.deps, TENANT_A)).toEqual({ sent: 0, failed: 0 })
    w.advance(1)
    expect(await flushOutbox(w.deps, TENANT_A)).toEqual({ sent: 1, failed: 0 })
  })

  it("rejects malformed recipients at setup", async () => {
    const w = world()
    const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "email", recipients: [{ type: "address", address: "not-an-address" }] })
    expect(created.status).toBe(400)
  })
})

describe("notification origins under Windows service access", () => {
  function connect(w: ReturnType<typeof world>, initial: Role | "none" | "operators") {
    let access = initial
    const read = vi.fn(async () => ({
      mode: "roles", protocolVersion: 2, schemaVersion: 3, serviceVersion: "1.0.0", account: "storage",
      rights: effectiveRights([{ sid: TENANT_A, role: access as Role, workloads: ["intune"] }], [TENANT_A]),
    } as ManagedStatus))
    const gate = new AccessGate({
      enabled: true, mode: async () => access === "none" || access === "operators" ? access : "roles",
      read, tenants: () => [TENANT_A], account: () => "storage", selection: () => ({ services: ["intune"] }), jobTenant: () => undefined,
    })
    w.deps.background = (id, rule, run) => gate.background(id, rule, run)
    return { gate, read, change: (role: Role) => { access = role } }
  }

  const mass = { eventTypes: ["intune.massChange"], massChange: { deleted: 1, changed: null, changeTypes: [] } }

  it.each([...ROLES, "none", "operators"] as const)("delivers both live alerts on a timer for %s", async access => {
    const w = world({ graph: () => async () => ({ status: 200, body: { value: fixture.events } }) })
    const { gate, read } = connect(w, access)
    const channel = await addWebhook(w)
    await addRule(w, [channel.id], mass)
    await addRule(w, [channel.id], { eventTypes: ["intune.change"] })
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    const received: string[] = []
    const server = createServer(async (request, response) => {
      let body = ""
      for await (const chunk of request) body += chunk
      received.push(JSON.parse(body).type)
      response.writeHead(204).end()
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    try {
      const address = server.address() as AddressInfo
      w.deps.externalFetch = (_url, init) => fetch(`http://127.0.0.1:${address.port}/hook`, init)
      await tick(w.deps)
      expect(received.sort()).toEqual(["intune.change", "intune.massChange"])
      expect(read).not.toHaveBeenCalled()
      // Every role can list backups. Use its real view to inspect personal deliveries.
      const metadata = {}
      const request = new Request("https://desktop.test/api/list-backups", { method: "POST", body: JSON.stringify({ tenantId: TENANT_A }) })
      expect(await gate.guard(request, undefined, metadata)).toBeNull()
      const entries = executionMetadata.run(metadata, () => visibleOutbox(w.deps, TENANT_A))
      expect(entries.map(entry => [entry.origin, entry.state, entry.attempts])).toEqual([["personal", "sent", 1], ["personal", "sent", 1]])
    } finally {
      server.close()
    }
  })

  async function comparisons(access: Role | "none" | "operators" = "viewer") {
    const w = world({ webhookStatus: 503 })
    const service = connect(w, access)
    const channel = await addWebhook(w)
    await addRule(w, [channel.id], mass)
    await addRule(w, [channel.id], { eventTypes: ["drift.detected"] })
    await service.gate.background(TENANT_A, "history.read", async () => {
      const empty = { count: 0, items: [] }
      await emitBackupMassChange(w.deps, TENANT_A, { deleted: { count: 1, items: [{ title: "Private" }] }, updated: empty, created: empty }, "backup", NOW.toISOString())
      await emitDriftOutcome(w.deps, TENANT_A, { jobId: "scan", finishedAt: NOW.toISOString(), added: 1, modified: 0, deleted: 0 })
      const entries = visibleOutbox(w.deps, TENANT_A)
      expect(entries.map(entry => entry.origin)).toEqual(["history", "history"])
      expect(entries.every(entry => entry.state === "pending")).toBe(true)
    })
    w.setStatus(204)
    w.posts.length = 0
    service.read.mockClear()
    return { ...w, ...service }
  }

  it.each(["viewer", "none", "operators"] as const)("delivers both comparisons for an unchanged %s view", async access => {
    const w = await comparisons(access)
    w.advance(600_000)
    expect(await flushOutbox(w.deps, TENANT_A)).toEqual({ sent: 2, failed: 0 })
    expect(w.read).toHaveBeenCalledTimes(access === "viewer" ? 1 : 0)
    expect(w.posts).toHaveLength(2)
  })

  it.each(["restoreOperator", "auditor"] as const)("closes both comparisons even during backoff after switching to %s", async role => {
    const w = await comparisons()
    w.change(role)
    expect(await flushOutbox(w.deps, TENANT_A)).toEqual({ sent: 0, failed: 2 })
    expect(outboxOf(w.deps, TENANT_A).map(entry => entry.lastError)).toEqual([ACCESS_ERRORS.denied, ACCESS_ERRORS.denied])
    w.advance(600_000)
    await flushOutbox(w.deps, TENANT_A)
    expect(w.read).toHaveBeenCalledTimes(1)
    expect(w.posts).toHaveLength(0)
    if (role === "restoreOperator") await w.gate.background(TENANT_A, "history.read", async () => {
      expect(visibleOutbox(w.deps, TENANT_A)).toEqual([])
    })
  })

  it("holds both comparisons through an outage and retries after a single fresh check", async () => {
    const w = await comparisons()
    w.advance(600_000)
    w.read.mockRejectedValueOnce(new Error("offline"))
    expect(await flushOutbox(w.deps, TENANT_A)).toEqual({ sent: 0, failed: 0 })
    expect(w.posts).toHaveLength(0)
    expect(await flushOutbox(w.deps, TENANT_A)).toEqual({ sent: 2, failed: 0 })
    expect(w.read).toHaveBeenCalledTimes(2)
  })

  it("counts hidden legacy comparisons until they fail and release queue capacity", async () => {
    const w = await comparisons()
    const [legacy] = outboxOf(w.deps, TENANT_A)
    const waiting = { state: "pending", nextAttemptAt: "2099-01-01", envelope: { type: "intune.change" } }
    seedRecords(w.deps, DOMAINS.notificationOutbox, TENANT_A, [
      ...Array(MAX_RECORDS - 1).fill(waiting), { ...waiting, envelope: legacy!.envelope },
    ])
    const status = () => w.gate.background(TENANT_A, "history.read", async () =>
      (await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })).body)
    const enqueue = () => emitBackupOutcome(w.deps, TENANT_A, {
      status: "Failed", backupFolder: null, finishedAt: NOW.toISOString(), naturalKey: "full", trigger: "manual", totalPolicies: null,
    })
    await addRule(w, [channelsOf(w.deps, TENANT_A)[0]!.id], { eventTypes: ["backup.failed"] })
    const full = await status()
    expect(full.deliveryQueueFull).toBe(true)
    await expect(enqueue()).rejects.toThrow("queue is full")
    expect(JSON.stringify(full.deliveries)).not.toContain("intune.massChange")
    expect(await flushOutbox(w.deps, TENANT_A)).toEqual({ sent: 0, failed: 1 })
    expect((await status()).deliveryQueueFull).toBe(false)
    expect(w.posts).toHaveLength(0)
    expect((await enqueue()).created).toBe(1)
  })
})

describe("Intune audit watching", () => {
  function auditWorld(events = fixture.events) {
    return world({
      graph: () => async (method: string, path: string) => {
        if (path.startsWith("deviceManagement/auditEvents")) {
          expect(path).toContain("activityDateTime")
          expect(path).toContain("activityOperationType")
          expect(decodeURIComponent(path)).toContain("activityOperationType ne 'Get'")
          expect(decodeURIComponent(path)).toContain("activityOperationType ne 'Search'")
          return { status: 200, body: { value: events } }
        }
        return { status: 404, body: {} }
      },
    })
  }

  it("polls once per new event, digests, and never repeats after restart state", async () => {
    const w = auditWorld()
    const local = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })
    await addRule(w, [local.body.channel.id])
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    const first = await pollAuditWatch(w.deps, TENANT_A)
    expect(first).toMatchObject({ changes: 3, enqueued: 1, error: null })
    expect(w.deps.notifications.some((text) => text.includes("Intune changes"))).toBe(true)
    const second = await pollAuditWatch(w.deps, TENANT_A)
    expect(second.changes).toBe(0)
    expect(second.enqueued).toBe(0)
  })

  it("excludes changes made through TenuVault itself by default", async () => {
    const own = fixture.events.map((event) => ({ ...event, actor: { ...event.actor, applicationId: "99999999-9999-9999-9999-999999999999" } }))
    const w = auditWorld(own)
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    const result = await pollAuditWatch(w.deps, TENANT_A)
    expect(result.changes).toBe(0)
  })

  it("turning watching back on starts from now instead of replaying the time it was off", async () => {
    const paths: string[] = []
    const w = world({ graph: () => async (_method: string, path: string) => { paths.push(decodeURIComponent(path)); return { status: 200, body: { value: [] } } } })
    const on = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true })
    expect(on.status).toBe(200)
    await pollAuditWatch(w.deps, TENANT_A)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: false })
    w.advance(90 * 86_400_000)
    const again = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true })
    expect(again.body.auditWatch.watermark).toBe(NOW.toISOString())
    expect(again.body.auditWatch.lastPollAt).toBeNull()
    await pollAuditWatch(w.deps, TENANT_A)
    // The overlap window reaches 30 minutes back from the switch, never into the 90 days off.
    expect(paths.at(-1)).toContain(`activityDateTime gt ${new Date(NOW.getTime() - 30 * 60_000).toISOString()}`)
  })

  it("does not resend changes when watching is switched off and on within the overlap", async () => {
    // Ten minutes before the switch: inside the 30 minute overlap the first poll reads again.
    const recent = fixture.events.map((event) => ({ ...event, activityDateTime: "2026-10-17T11:50:00Z" }))
    const w = auditWorld(recent)
    const local = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })
    await addRule(w, [local.body.channel.id])
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true })
    expect((await pollAuditWatch(w.deps, TENANT_A)).changes).toBe(3)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: false })
    w.advance(5 * 60_000)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true })
    expect((await pollAuditWatch(w.deps, TENANT_A)).changes).toBe(0)
  })

  it("keeps catching up after a closed app when watching stayed on", async () => {
    const paths: string[] = []
    const w = world({ graph: () => async (_method: string, path: string) => { paths.push(decodeURIComponent(path)); return { status: 200, body: { value: [] } } } })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true })
    await pollAuditWatch(w.deps, TENANT_A)
    const watermark = NOW.toISOString()
    w.advance(3 * 86_400_000)
    // Saving another setting while on keeps the watermark.
    const saved = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true, intervalMinutes: 30 })
    expect(saved.body.auditWatch.watermark).toBe(watermark)
    await pollAuditWatch(w.deps, TENANT_A)
    expect(paths.at(-1)).toContain(`activityDateTime gt ${new Date(Date.parse(watermark) - 30 * 60_000).toISOString()}`)
  })

  it("says why Poll now read nothing", async () => {
    const w = auditWorld()
    const off = await call(w.routes, PATH, { tenantId: TENANT_A, action: "run-audit-watch" })
    expect(off.body).toMatchObject({ skipped: "off", changes: 0 })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true, externalWatcher: true })
    const external = await call(w.routes, PATH, { tenantId: TENANT_A, action: "run-audit-watch" })
    expect(external.body).toMatchObject({ skipped: "external", changes: 0 })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: false })
    const polled = await call(w.routes, PATH, { tenantId: TENANT_A, action: "run-audit-watch" })
    expect(polled.body.skipped).toBeNull()
  })

  it("lists the audit categories Intune reports, with a known list when Graph cannot answer", async () => {
    const live = world({ graph: () => async (_method: string, path: string) => (path === "deviceManagement/auditEvents/getAuditCategories" ? { status: 200, body: { value: ["Role", "Compliance", "DeviceConfiguration", "Compliance"] } } : { status: 404, body: {} }) })
    const fromGraph = await call(live.routes, PATH, { tenantId: TENANT_A, action: "list-audit-categories" })
    expect(fromGraph.body).toEqual({ categories: ["Compliance", "DeviceConfiguration", "Role"], source: "graph" })
    const down = world({ graph: () => async () => ({ status: 503, body: {} }) })
    const known = await call(down.routes, PATH, { tenantId: TENANT_A, action: "list-audit-categories" })
    expect(known.body.source).toBe("known")
    expect(known.body.categories).toContain("DeviceConfiguration")
    expect(known.body.categories).not.toContain("Policy")
    // Listing is a read, so it stays available without the plan.
    const community = await call(down.routes, PATH, { tenantId: TENANT_B, action: "list-audit-categories" })
    expect(community.status).toBe(200)
  })

  it("records Graph failure on the watch instead of throwing", async () => {
    const w = world({ graph: () => async () => ({ status: 403, body: { error: { message: "Forbidden" } } }) })
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    const result = await pollAuditWatch(w.deps, TENANT_A)
    expect(result.error).toContain("403")
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.auditWatch.lastError).toContain("403")
  })
})

describe("review round regressions", () => {
  it("a busy overlap window cannot stall the audit poller", async () => {
    const many = Array.from({ length: 2501 }, (_, i) => ({
      id: `bulk-${i}`,
      displayName: "Update policy",
      componentName: "Policy",
      activity: "Update",
      activityOperationType: "Update",
      activityResult: "Success",
      activityDateTime: new Date(Date.parse("2026-10-17T11:00:00Z") + i * 600).toISOString(),
      category: "Policy",
      actor: { applicationId: "app-portal", userPrincipalName: "admin@contoso.test" },
      resources: [{ displayName: `Policy ${i}`, type: "Policy" }],
    }))
    const w = world({ graph: () => async (_method: string, path: string) => {
      // Honor the $filter and page like Graph: 200 per page with a nextLink skiptoken.
      const decoded = decodeURIComponent(path)
      const since = decoded.match(/activityDateTime gt ([^&]+)/)?.[1]
      const offset = Number(decoded.match(/\$skiptoken=(\d+)/)?.[1] ?? 0)
      const filtered = since ? many.filter((event) => event.activityDateTime > since) : many
      const value = filtered.slice(offset, offset + 200)
      const next = offset + 200 < filtered.length ? { "@odata.nextLink": `https://graph.microsoft.com/beta/deviceManagement/auditEvents?$skiptoken=${offset + 200}` } : {}
      return { status: 200, body: { value, ...next } }
    } })
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    const counts: number[] = []
    for (let poll = 0; poll < 7; poll++) counts.push((await pollAuditWatch(w.deps, TENANT_A)).changes)
    expect(counts).toEqual([500, 500, 500, 500, 500, 1, 0])
  })

  it("reads Intune audit pages without ordering and loses no older event when a continuation expires", async () => {
    // Graph without $orderby: pages are not in time order. Here the newest events come first.
    const many = Array.from({ length: 600 }, (_, i) => ({
      id: `unordered-${i}`,
      displayName: "Update policy",
      componentName: "Policy",
      activity: "Update",
      activityOperationType: "Update",
      activityResult: "Success",
      activityDateTime: new Date(Date.parse("2026-10-17T06:00:00Z") + i * 60_000).toISOString(),
      category: "Policy",
      actor: { applicationId: "app-portal", userPrincipalName: "admin@contoso.test" },
      resources: [{ displayName: `Policy ${i}`, type: "Policy" }],
    })).reverse()
    const paths: string[] = []
    let expireContinuations = false
    const w = world({ graph: () => async (_method: string, path: string) => {
      paths.push(path)
      const decoded = decodeURIComponent(path)
      const offset = Number(decoded.match(/\$skiptoken=(\d+)/)?.[1] ?? 0)
      // Only the continuation saved by the first poll has expired; fresh paging works.
      if (offset && expireContinuations) {
        expireContinuations = false
        return { status: 400, body: { error: { message: "Invalid skip token" } } }
      }
      const since = decoded.match(/activityDateTime gt ([^&]+)/)?.[1]
      const filtered = since ? many.filter((event) => event.activityDateTime > since) : many
      const value = filtered.slice(offset, offset + 200)
      const next = offset + 200 < filtered.length ? { "@odata.nextLink": `https://graph.microsoft.com/beta/deviceManagement/auditEvents?$skiptoken=${offset + 200}` } : {}
      return { status: 200, body: { value, ...next } }
    } })
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    const first = await pollAuditWatch(w.deps, TENANT_A)
    expect(decodeURIComponent(paths[0]!)).not.toContain("$orderby")
    expect(first.changes).toBe(500)
    // The 100 oldest events are on pages not read yet, so the watermark must not jump past them.
    expireContinuations = true
    const second = await pollAuditWatch(w.deps, TENANT_A)
    expect(second.changes).toBe(100)
    expect((await pollAuditWatch(w.deps, TENANT_A)).changes).toBe(0)
  })

  it("does not resend events already processed on a continuation page after a capped poll", async () => {
    // 600 events two minutes apart: the cap is hit inside page 3, whose earlier events are
    // more than the overlap older than the last one processed.
    const many = Array.from({ length: 600 }, (_, i) => ({
      id: `spread-${i}`,
      displayName: "Update policy",
      componentName: "Policy",
      activity: "Update",
      activityOperationType: "Update",
      activityResult: "Success",
      activityDateTime: new Date(Date.parse("2026-10-16T13:00:00Z") + i * 120_000).toISOString(),
      category: "Policy",
      actor: { applicationId: "app-portal", userPrincipalName: "admin@contoso.test" },
      resources: [{ displayName: `Policy ${i}`, type: "Policy" }],
    }))
    const w = world({ graph: () => async (_method: string, path: string) => {
      const decoded = decodeURIComponent(path)
      const since = decoded.match(/activityDateTime gt ([^&]+)/)?.[1]
      const offset = Number(decoded.match(/\$skiptoken=(\d+)/)?.[1] ?? 0)
      const filtered = since ? many.filter((event) => event.activityDateTime > since) : many
      const value = filtered.slice(offset, offset + 200)
      const next = offset + 200 < filtered.length ? { "@odata.nextLink": `https://graph.microsoft.com/beta/deviceManagement/auditEvents?$skiptoken=${offset + 200}` } : {}
      return { status: 200, body: { value, ...next } }
    } })
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    const counts: number[] = []
    for (let poll = 0; poll < 3; poll++) counts.push((await pollAuditWatch(w.deps, TENANT_A)).changes)
    expect(counts).toEqual([500, 100, 0])
  })

  it("signed out sessions pause email deliveries without burning attempts", async () => {
    const graphCalls: string[] = []
    const deps = fakeDeps({
      plans: { [TENANT_A]: "pro" },
      now: () => NOW,
      actor: () => null,
      graph: () => async (method: string, path: string) => { graphCalls.push(path); return { status: 202, body: {} } },
    })
    const r = routes(deps)
    const created = await call(r, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "email", recipients: [{ type: "address", address: "ops@contoso.test" }] })
    expect(created.status).toBe(200)
    const rule = await call(r, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [created.body.channel.id] })
    expect(rule.status).toBe(200)
    await emitBackupOutcome(deps, TENANT_A, { status: "Failed", backupFolder: "backup-signedout", finishedAt: NOW.toISOString(), trigger: "scheduled" })
    const entry = outboxOf(deps, TENANT_A)[0]
    expect(entry).toMatchObject({ state: "pending", attempts: 0 })
    expect(graphCalls).toHaveLength(0)
  })
})

describe("turning things off after downgrade", () => {
  it("disables a channel and audit watching without the notifications feature", async () => {
    const w = world()
    const seeded = w.deps.records.create<ChannelRecord>(DOMAINS.notificationChannels, TENANT_B, {
      kind: "webhook", title: "Old", status: "enabled", summary: "", enabled: true, url: "https://hooks.example.test/x", headerName: null, headerValue: null, signRequests: false, recipients: [], lastDelivery: null, deliveries: [],
    }, { actor: null, reason: "seed" })
    const disabled = await call(w.routes, PATH, { tenantId: TENANT_B, action: "revoke-disable-channel", channelId: seeded.id })
    expect(disabled.status).toBe(200)
    expect(disabled.body.channel.enabled).toBe(false)
    const watchOff = await call(w.routes, PATH, { tenantId: TENANT_B, action: "revoke-audit-watch" })
    expect(watchOff.status).toBe(200)
    expect(watchOff.body.auditWatch.enabled).toBe(false)
    const enable = await call(w.routes, PATH, { tenantId: TENANT_B, action: "update-channel", channelId: seeded.id, enabled: true })
    expect(enable.status).toBe(402)
  })
})

describe("concurrent audit polls", () => {
  it("a second poll for the same tenant is a no-op while one is running", async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let calls = 0
    const w = world({
      graph: () => async (_method: string, _path: string) => {
        calls++
        await gate
        return { status: 200, body: { value: fixture.events } }
      },
    })
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    const first = pollAuditWatch(w.deps, TENANT_A)
    const second = await pollAuditWatch(w.deps, TENANT_A)
    expect(second).toEqual({ enqueued: 0, changes: 0, error: null, skipped: "busy" })
    release()
    const result = await first
    expect(result.changes).toBe(3)
    expect(calls).toBe(1)
  })
})

describe("Conditional Access change watching", () => {
  function caWorld(options: { entraStatus?: number; entraEvents?: unknown[] } = {}) {
    const paths: string[] = []
    const w = world({
      graph: () => async (_method: string, path: string) => {
        paths.push(decodeURIComponent(path))
        if (path.startsWith("auditLogs/directoryAudits")) {
          if (options.entraStatus) return { status: options.entraStatus, body: { error: { message: "Forbidden" } } }
          // Like Graph, only events after the requested time come back.
          const since = /activityDateTime gt ([^&\s]+)/.exec(decodeURIComponent(path))?.[1] ?? ""
          const events = (options.entraEvents ?? entraFixture.events) as Array<{ activityDateTime: string }>
          return { status: 200, body: { value: events.filter((event) => Date.parse(event.activityDateTime) > Date.parse(since)) } }
        }
        if (path.startsWith("deviceManagement/auditEvents")) return { status: 200, body: { value: [] } }
        return { status: 404, body: {} }
      },
    })
    return { ...w, paths }
  }

  it("polls the Entra audit log with its own filter and sends an entra.change digest", async () => {
    const w = caWorld()
    const channel = await addWebhook(w)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["entra.change"], minSeverity: "info", channelIds: [channel.id] })
    const saved = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", conditionalAccessEnabled: true })
    expect(saved.body.auditWatch.conditionalAccess).toMatchObject({ enabled: true, watermark: NOW.toISOString() })
    expect(saved.body.auditWatch.conditionalAccess.recent).toBeUndefined()
    const result = await call(w.routes, PATH, { tenantId: TENANT_A, action: "run-audit-watch" })
    expect(result.body).toMatchObject({ changes: 5, enqueued: 1, error: null, skipped: null })
    expect(w.paths[0]).toContain(`activityDateTime gt ${new Date(NOW.getTime() - 30 * 60_000).toISOString()}`)
    // Intune is off, so only the Entra log was read.
    expect(w.paths.every((path) => path.startsWith("auditLogs/directoryAudits"))).toBe(true)
    expect(w.paths[0]).toContain("loggedByService eq 'Conditional Access' or startswith(activityDisplayName,'Authentication Strength')")
    expect(w.paths[0]).toContain("$orderby=activityDateTime asc")
    const body = JSON.parse(String(w.posts.at(-1)!.init.body))
    expect(body).toMatchObject({ type: "entra.change", severity: "warning" })
    expect(String(w.posts.at(-1)!.init.body)).not.toContain("SECRET_MARKER")
    // A second poll reads the same events and sends nothing new.
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "run-audit-watch" })).body.changes).toBe(0)
  })

  it("ignores Conditional Access changes made by TenuVault itself", async () => {
    const own = entraFixture.events.map((event) => ({ ...event, initiatedBy: { user: null, app: { appId: "99999999-9999-9999-9999-999999999999", displayName: "TenuVault Desktop" } } }))
    const w = caWorld({ entraEvents: own })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", conditionalAccessEnabled: true })
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "run-audit-watch" })).body.changes).toBe(0)
  })

  it("explains a missing audit log permission without stopping Intune watching", async () => {
    const w = caWorld({ entraStatus: 403 })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true, conditionalAccessEnabled: true })
    const result = await call(w.routes, PATH, { tenantId: TENANT_A, action: "run-audit-watch" })
    expect(result.body.error).toContain("AuditLog.Read.All")
    const status = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })).body.auditWatch
    expect(status.lastError).toBeNull()
    expect(status.lastPollAt).not.toBeNull()
    expect(status.conditionalAccess.lastError).toContain("AuditLog.Read.All")
  })

  it("a poll that finishes after the admin turned watching off never turns it back on", async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const w = world({ graph: () => async (_method: string, path: string) => {
      if (path.startsWith("auditLogs/directoryAudits")) { await gate; return { status: 200, body: { value: [] } } }
      return { status: 200, body: { value: [] } }
    } })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", conditionalAccessEnabled: true })
    const polling = pollAuditWatch(w.deps, TENANT_A)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "revoke-audit-watch" })
    release()
    await polling
    const status = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })).body.auditWatch
    expect(status.conditionalAccess.enabled).toBe(false)
    // The late result is discarded, not saved.
    expect(status.conditionalAccess.lastPollAt).toBeNull()
  })

  it("a poll that started before watching was turned off and on again sends and keeps nothing", async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const old = fixture.events.map((event) => ({ ...event, activityDateTime: "2026-10-17T11:50:00Z" }))
    const w = world({ graph: () => async (_method: string, path: string) => {
      if (path.startsWith("deviceManagement/auditEvents")) { await gate; return { status: 200, body: { value: old } } }
      return { status: 200, body: { value: [] } }
    } })
    const local = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })
    await addRule(w, [local.body.channel.id])
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true })
    const polling = pollAuditWatch(w.deps, TENANT_A)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: false })
    w.advance(60_000)
    const again = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true })
    release()
    expect((await polling).changes).toBe(0)
    expect(w.deps.notifications).toHaveLength(0)
    const status = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })).body.auditWatch
    expect(status.watermark).toBe(again.body.auditWatch.watermark)
    expect(status.lastPollAt).toBeNull()
  })

  it("a poll that finishes after the tenant was handed to the Azure watcher sends nothing", async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const recentEvents = fixture.events.map((event) => ({ ...event, activityDateTime: "2026-10-17T11:50:00Z" }))
    const w = world({ graph: () => async (_method: string, path: string) => {
      if (path.startsWith("deviceManagement/auditEvents")) { await gate; return { status: 200, body: { value: recentEvents } } }
      return { status: 200, body: { value: [] } }
    } })
    const local = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })
    await addRule(w, [local.body.channel.id])
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true })
    const polling = pollAuditWatch(w.deps, TENANT_A)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: true })
    release()
    expect((await polling).changes).toBe(0)
    expect(w.deps.notifications).toHaveLength(0)
  })

  it("handing over to the Azure watcher and back during a poll still discards that poll", async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const recentEvents = fixture.events.map((event) => ({ ...event, activityDateTime: "2026-10-17T11:50:00Z" }))
    const w = world({ graph: () => async (_method: string, path: string) => {
      if (path.startsWith("deviceManagement/auditEvents")) { await gate; return { status: 200, body: { value: recentEvents } } }
      return { status: 200, body: { value: [] } }
    } })
    const local = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })
    await addRule(w, [local.body.channel.id])
    const on = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true })
    const watermark = on.body.auditWatch.watermark
    const polling = pollAuditWatch(w.deps, TENANT_A)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: true })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: false })
    release()
    expect((await polling).changes).toBe(0)
    expect(w.deps.notifications).toHaveLength(0)
    // The position is kept: the next poll picks the same changes up and sends them once.
    const status = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })).body.auditWatch
    expect(status.watermark).toBe(watermark)
    expect((await pollAuditWatch(w.deps, TENANT_A)).changes).toBe(3)
  })

  it("a Conditional Access poll overtaken by a handoff and back is discarded, and its changes come once later", async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let gated = true
    const w = world({ graph: () => async (_method: string, path: string) => {
      if (path.startsWith("auditLogs/directoryAudits")) {
        if (gated) await gate
        const since = /activityDateTime gt ([^&\s]+)/.exec(decodeURIComponent(path))?.[1] ?? ""
        return { status: 200, body: { value: (entraFixture.events as Array<{ activityDateTime: string }>).filter((event) => Date.parse(event.activityDateTime) > Date.parse(since)) } }
      }
      return { status: 200, body: { value: [] } }
    } })
    const channel = await addWebhook(w)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["entra.change"], minSeverity: "info", channelIds: [channel.id] })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", conditionalAccessEnabled: true })
    const polling = pollAuditWatch(w.deps, TENANT_A)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: true })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: false })
    release()
    expect((await polling).changes).toBe(0)
    expect(w.posts).toHaveLength(0)
    gated = false
    // The failed strength create and the Core Directory event are filtered: 5 changes, sent once.
    expect((await pollAuditWatch(w.deps, TENANT_A)).changes).toBe(5)
    expect(w.posts).toHaveLength(1)
  })

  it("a failed poll overtaken by a restart leaves no old error or poll time behind", async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const w = world({ graph: () => async (_method: string, path: string) => {
      if (path.startsWith("auditLogs/directoryAudits")) { await gate; return { status: 403, body: { error: { message: "Forbidden" } } } }
      return { status: 200, body: { value: [] } }
    } })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", conditionalAccessEnabled: true })
    const polling = pollAuditWatch(w.deps, TENANT_A)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", conditionalAccessEnabled: false })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", conditionalAccessEnabled: true })
    release()
    await polling
    const ca = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })).body.auditWatch.conditionalAccess
    expect(ca).toMatchObject({ enabled: true, lastPollAt: null, lastError: null })
  })

  it("turning everything off also stops Conditional Access watching, free on every plan", async () => {
    const w = caWorld()
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", enabled: true, conditionalAccessEnabled: true })
    const off = await call(w.routes, PATH, { tenantId: TENANT_A, action: "revoke-audit-watch" })
    expect(off.body.auditWatch).toMatchObject({ enabled: false, conditionalAccess: { enabled: false } })
  })
})

describe("Backup Reader certificate expiry", () => {
  it("alerts once per band: 30 days as a warning, 7 days and expired as critical", async () => {
    const w = world()
    const channel = await addWebhook(w)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["credential.expiring"], minSeverity: "info", channelIds: [channel.id] })
    const notAfter = "2026-11-20T00:00:00.000Z"
    const at = (iso: string) => emitCredentialExpiring(w.deps, TENANT_A, { notAfter, renewalPending: false, checkedAt: iso })
    expect((await at("2026-10-01T00:00:00.000Z")).created).toBe(0)
    expect((await at("2026-10-25T00:00:00.000Z")).created).toBe(1)
    // A daily check inside the same band sends nothing new.
    expect((await at("2026-10-26T00:00:00.000Z")).created).toBe(0)
    expect((await at("2026-11-15T00:00:00.000Z")).created).toBe(1)
    expect((await at("2026-11-21T00:00:00.000Z")).created).toBe(1)
    const sent = w.posts.map((post) => JSON.parse(String(post.init.body)) as { severity: string; title: string })
    expect(sent.map((event) => event.severity)).toEqual(["warning", "critical", "critical"])
    expect(sent[2]!.title).toContain("has expired")
    // A renewed certificate starts its own bands.
    expect((await emitCredentialExpiring(w.deps, TENANT_A, { notAfter: "2027-11-20T00:00:00.000Z", renewalPending: false, checkedAt: "2027-10-25T00:00:00.000Z" })).created).toBe(1)
  })

  it("sends nothing for a tenant without the plan", async () => {
    const w = world()
    expect(await emitCredentialExpiring(w.deps, TENANT_B, { notAfter: "2026-11-20T00:00:00.000Z", renewalPending: true, checkedAt: "2026-11-18T00:00:00.000Z" })).toEqual({ created: 0, localCreated: false })
  })
})

describe("Azure watcher heartbeat", () => {
  it("refuses to hand over an enabled mass change alert without a heartbeat reader", async () => {
    const w = world()
    const channel = await addWebhook(w)
    await addRule(w, [channel.id], { eventTypes: ["intune.massChange"], massChange: { deleted: 1, changed: null, changeTypes: [] } })

    const response = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: true })
    expect(response.status).toBe(409)
    expect(response.body.error).toContain("The mass change alert needs a watcher with runbook 1.9.0 or later, and that could not be confirmed.")
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.auditWatch.externalWatcher).toBe(false)
  })

  async function watcherWorld(heartbeat: () => ReturnType<NonNullable<ReturnType<typeof world>["deps"]["watcherHeartbeat"]>>) {
    const w = world()
    w.deps.watcherHeartbeat = heartbeat
    const channel = await addWebhook(w)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["watcher.stale"], minSeverity: "info", channelIds: [channel.id] })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: true })
    return w
  }

  it("alerts once per stale period and records fresh runs", async () => {
    let runAt = "2026-10-17T11:30:00.000Z"
    const w = await watcherWorld(async () => ({ status: "ok", runAt, lastError: "Mail delivery is skipped until mail verification passes." }))
    expect(await checkWatcher(w.deps, TENANT_A)).toEqual({ stale: false, enqueued: 0, error: null })
    w.advance(4 * 3_600_000)
    expect((await checkWatcher(w.deps, TENANT_A)).enqueued).toBe(1)
    // Still stale with the same last run: no second alert.
    w.advance(3_600_000)
    expect((await checkWatcher(w.deps, TENANT_A)).enqueued).toBe(0)
    // It ran again, then stopped again: a new stale period alerts again.
    runAt = NOW.toISOString()
    expect((await checkWatcher(w.deps, TENANT_A)).stale).toBe(false)
    w.advance(4 * 3_600_000)
    expect((await checkWatcher(w.deps, TENANT_A)).enqueued).toBe(1)
    const sent = JSON.parse(String(w.posts.at(-1)!.init.body)) as { type: string; severity: string; details: Array<{ label: string }> }
    expect(sent).toMatchObject({ type: "watcher.stale", severity: "critical" })
    expect(sent.details.map((entry) => entry.label)).toContain("Last reported error")
    const status = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })).body.auditWatch
    expect(status.watcherCheck).toMatchObject({ stale: true, error: null })
  })

  it("alerts when no heartbeat exists, and only records a read failure", async () => {
    const missing = await watcherWorld(async () => ({ status: "missing" }))
    expect((await checkWatcher(missing.deps, TENANT_A)).enqueued).toBe(1)
    const failing = await watcherWorld(async () => ({ status: "error", message: "The storage account answered HTTP 403 for the watcher heartbeat." }))
    expect(await checkWatcher(failing.deps, TENANT_A)).toEqual({ stale: false, enqueued: 0, error: "The storage account answered HTTP 403 for the watcher heartbeat." })
    expect(failing.posts).toHaveLength(0)
  })

  it("the background tick checks the heartbeat only while the Azure watcher owns the tenant", async () => {
    let reads = 0
    const w = await watcherWorld(async () => { reads++; return { status: "ok", runAt: NOW.toISOString(), lastError: null } })
    await tick(w.deps)
    await tick(w.deps)
    expect(reads).toBe(1)
    w.advance(31 * 60_000)
    await tick(w.deps)
    expect(reads).toBe(2)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-audit-watch", externalWatcher: false })
    w.advance(31 * 60_000)
    await tick(w.deps)
    expect(reads).toBe(2)
  })
})

describe("missed scheduled slots", () => {
  it("sends one backup.missed per slot as a warning", async () => {
    const w = world()
    const channel = await addWebhook(w)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["backup.missed"], minSeverity: "info", channelIds: [channel.id] })
    expect((await emitLateBackup(w.deps, TENANT_A, "2026-10-17T02:00:00.000Z")).created).toBe(1)
    expect((await emitLateBackup(w.deps, TENANT_A, "2026-10-17T02:00:00.000Z")).created).toBe(0)
    const sent = JSON.parse(String(w.posts[0]!.init.body)) as { type: string; severity: string; title: string }
    expect(sent).toMatchObject({ type: "backup.missed", severity: "warning" })
    expect(sent.title).toContain("missed its time")
  })
})

describe("Teams card layout", () => {
  async function teamsWorld() {
    const w = world()
    const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "teams", url: "https://contoso.webhook.office.com/workflows/abc" })
    return { ...w, channelId: created.body.channel.id as string }
  }
  const cardOf = (post: { init: RequestInit }) => (JSON.parse(String(post.init.body)) as { attachments: Array<{ content: { body: Array<{ type: string; text?: string; style?: string }>; actions?: unknown[] } }> }).attachments[0]!.content

  it("starts at the default and saves a validated layout that Teams deliveries follow", async () => {
    const w = await teamsWorld()
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-card-layout" })).body).toMatchObject({ layout: { version: 1, overrides: {} }, updatedAt: null })
    const saved = await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-card-layout", layout: { base: { titlePrefix: "[Prod] ", hidden: ["footer", "button"], bogus: 1 } } })
    expect(saved.status).toBe(200)
    expect(saved.body.layout.base).not.toHaveProperty("bogus")
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: w.channelId })
    const card = cardOf(w.posts.at(-1)!)
    expect(JSON.stringify(card)).toContain(String.raw`\\[Prod\\] TenuVault test notification`)
    expect(JSON.stringify(card)).not.toContain("TenuVault desktop ·")
    expect(card.actions).toBeUndefined()
  })

  it("refuses unknown placeholders and can test an unsaved layout", async () => {
    const w = await teamsWorld()
    const refused = await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-card-layout", layout: { base: { noteText: "Call {oncall}" } } })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toContain("{oncall}")
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: w.channelId, layout: { base: { accent: "good" } } })
    expect(cardOf(w.posts.at(-1)!).body[0]!.style).toBe("good")
    // The unsaved layout was not stored.
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-card-layout" })).body.updatedAt).toBeNull()
  })

  it("uses per type overrides and goes back to the default for free", async () => {
    const w = await teamsWorld()
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [w.channelId] })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-card-layout", layout: { base: {}, overrides: { backups: { summaryText: "Backup of {tenant} needs a look" } } } })
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-layout", finishedAt: NOW.toISOString(), trigger: "manual" })
    expect(JSON.stringify(cardOf(w.posts.at(-1)!))).toContain("Backup of Tenant")
    const seeded = w.deps.records.create(DOMAINS.notificationCardLayout, TENANT_B, { title: "Teams card layout", status: "enabled", summary: "Custom layout", layout: { version: 1, base: {}, overrides: {} } }, { actor: null, reason: "seed" })
    expect(seeded.id).toBeTruthy()
    const reset = await call(w.routes, PATH, { tenantId: TENANT_B, action: "revoke-card-layout" })
    expect(reset.status).toBe(200)
    expect(w.deps.records.list(DOMAINS.notificationCardLayout, TENANT_B)).toHaveLength(0)
    const paid = await call(w.routes, PATH, { tenantId: TENANT_B, action: "save-card-layout", layout: { base: {} } })
    expect(paid.status).toBe(402)
  })
})

describe("alerts with conditions", () => {
  function alertWorld() {
    return world({
      graph: () => async (_method: string, path: string) => (path.startsWith("deviceManagement/auditEvents") ? { status: 200, body: { value: fixture.events } } : { status: 404, body: {} }),
    })
  }

  it("stores conditions and delivery, and rejects invalid ones", async () => {
    const w = alertWorld()
    const channel = await addWebhook(w)
    const rule = await addRule(w, [channel.id], { title: "WiFi changes", eventTypes: ["intune.change"], delivery: "each", conditions: { changeTypes: ["updated", "nope"], policyNames: ["WiFi"] } })
    expect(rule).toMatchObject({ delivery: "each", conditions: { changeTypes: ["updated"], policyNames: ["WiFi"], categories: [], settingNames: [], excludeActors: [] } })
    expect(rule.summary).toContain('policy names containing "WiFi"')
    expect(rule.summary).toContain("One alert per change.")
    const badDelivery = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["intune.change"], channelIds: [channel.id], delivery: "sometimes" })
    expect(badDelivery.status).toBe(400)
    const badList = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["intune.change"], channelIds: [channel.id], conditions: { policyNames: "WiFi" } })
    expect(badList.status).toBe(400)
    const cleared = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-rule", ruleId: rule.id, conditions: null, delivery: "digest" })
    expect(cleared.body.rule).toMatchObject({ conditions: null, delivery: "digest" })
  })

  it("sends each matching change on its own to one alert's channel and the full summary to another", async () => {
    const w = alertWorld()
    const local = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })
    const webhook = await addWebhook(w)
    await addRule(w, [local.body.channel.id], { eventTypes: ["intune.change"] })
    await addRule(w, [webhook.id], { eventTypes: ["intune.change"], delivery: "each", conditions: { policyNames: ["wifi"] } })
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    const result = await pollAuditWatch(w.deps, TENANT_A)
    expect(result).toMatchObject({ changes: 3, error: null })
    expect(w.deps.notifications.filter((text) => text.includes("Intune changes"))).toHaveLength(1)
    const bodies = w.posts.map((post) => JSON.parse(String(post.init.body)) as { title: string; items: Array<{ change?: { auditId: string; settings?: string[] } }> })
    expect(bodies.map((body) => body.title)).toEqual(["Intune change: WiFi Corp updated", "Intune change: WiFi Corp updated"])
    expect(bodies.map((body) => body.items[0]!.change!.auditId)).toEqual(["audit-1", "audit-2"])
    expect(bodies[0]!.items[0]!.change!.settings).toEqual(["networkName"])
    expect(JSON.stringify(bodies)).not.toContain("new-secret")
    // A second poll sends nothing again.
    await pollAuditWatch(w.deps, TENANT_A)
    expect(w.posts).toHaveLength(2)
  })

  it("an alert whose conditions match nothing stays quiet", async () => {
    const w = alertWorld()
    const webhook = await addWebhook(w)
    await addRule(w, [webhook.id], { eventTypes: ["intune.change"], conditions: { categories: ["Role"] } })
    saveAuditWatch(w.deps, TENANT_A, { enabled: true }, { actor: null, reason: "test" })
    expect(await pollAuditWatch(w.deps, TENANT_A)).toMatchObject({ changes: 3, enqueued: 0 })
    expect(w.posts).toHaveLength(0)
  })

  it("sends a test alert built from the alert's conditions to its channels, marked as a test", async () => {
    const w = alertWorld()
    const webhook = await addWebhook(w)
    const withActors = await addWebhook(w, { includeActor: true })
    const rule = await addRule(w, [webhook.id, withActors.id], { title: "Compliance", eventTypes: ["intune.change"], conditions: { policyNames: ["Windows baseline"], settingNames: ["BitLocker"] } })
    const tested = await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-rule", ruleId: rule.id })
    expect(tested.status).toBe(200)
    expect(tested.body.results).toEqual([webhook, withActors].map((channel) => ({ channelId: channel.id, channelTitle: channel.title, ok: true, error: null })))
    const body = JSON.parse(String(w.posts[0]!.init.body)) as { test: boolean; title: string; items: Array<{ change: { settings: string[] } }> }
    expect(body.test).toBe(true)
    expect(body.title).toBe("Test: Intune change: Windows baseline (sample) updated")
    expect(body.items[0]!.change.settings).toEqual(["BitLocker"])
    expect(String(w.posts[0]!.init.body)).not.toContain("admin@contoso.example")
    expect(JSON.parse(String(w.posts[1]!.init.body)).details).toContainEqual({ label: "By", value: "admin@contoso.example" })
    expect(outboxOf(w.deps, TENANT_A)).toHaveLength(0)
  })

  it("exports the alerts for the Azure watcher with desktop channel IDs as destinations", async () => {
    const w = alertWorld()
    const local = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })
    const webhook = await addWebhook(w)
    const teams = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "teams", url: "https://contoso.webhook.office.com/workflows/abc" })
    await addRule(w, [webhook.id, teams.body.channel.id, local.body.channel.id], { title: "Changes", eventTypes: ["intune.change", "test"], delivery: "each", conditions: { changeTypes: ["deleted"] } })
    await addRule(w, [local.body.channel.id], { title: "Only here", eventTypes: ["backup.failed"] })
    const off = await addRule(w, [webhook.id], { title: "Off", eventTypes: ["backup.failed"] })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-rule", ruleId: off.id, enabled: false })
    const exported = await call(w.routes, PATH, { tenantId: TENANT_A, action: "export-watcher-alerts" })
    expect(exported.status).toBe(200)
    expect(exported.body.skipped).toEqual(["Only here"])
    expect(exported.body.uncovered).toEqual(["entra.change", "backup.failed", "backup.warning", "backup.succeeded", "backup.missed"])
    expect(exported.body.document).toMatchObject({
      schema: "tenuvault.watcher-alerts/v2",
      state: "active",
      destinations: { [webhook.id]: { kind: "webhook", includeActor: false }, [teams.body.channel.id]: { kind: "teams", includeActor: true } },
      alerts: [{ id: expect.any(String), title: "Changes", eventTypes: ["intune.change"], minSeverity: "info", destinations: expect.arrayContaining([webhook.id, teams.body.channel.id]), delivery: "each", conditions: { changeTypes: ["deleted"], categories: [], policyNames: [], settingNames: [], excludeActors: [] } }],
    })
    expect(exported.body.json).not.toContain("webhook.office.com")
    expect(exported.body.json).not.toContain("hooks.example.test")
  })
})
