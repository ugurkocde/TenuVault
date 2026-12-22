import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { routes } from "../src/main/features/notifications"
import { flushOutbox, outboxOf, watcherAlertsDocument } from "../src/main/features/notifications/service"
import type { ChannelRecord } from "../src/main/features/notifications/model"
import type { SyslogSendResult, SyslogTarget } from "../src/main/features/notifications/syslog"
import { localFindings, normalizeWatcherDeployPlan } from "../src/main/features/notifications/watcher-deploy/preflight"
import { backupEvent } from "../src/shared/notifications/envelope"
import { TenantRecords } from "../src/main/features/records"
import { emit, flushNotificationOutboxes, saveAuditWatch, tick } from "../src/main/features/notifications/service"
import { DOMAINS } from "../src/main/features/domains"
import { call, fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"

const PATH = "/api/notifications"
const CA = readFileSync(join(__dirname, "fixtures", "syslog", "ca.pem"), "utf8")

function world(options: { answers?: SyslogSendResult[]; resolves?: string } = {}) {
  let now = new Date("2026-11-30T12:00:00Z")
  const sent: Array<{ target: SyslogTarget; frame: string }> = []
  const answers = [...(options.answers ?? [])]
  const deps = fakeDeps({
    plans: { [TENANT_A]: "pro", [TENANT_B]: "community" },
    now: () => now,
    appVersion: () => "0.6.0",
    syslog: {
      hostname: () => "ADMIN-PC",
      lookup: async () => [{ address: options.resolves ?? "198.51.99.7", family: 4 }],
      send: async (target, frame) => {
        sent.push({ target, frame })
        return answers.shift() ?? { ok: true, address: "198.51.99.7", bytes: Buffer.byteLength(frame) }
      },
    },
  })
  return { deps, routes: routes(deps), sent, advance: (ms: number) => void (now = new Date(now.getTime() + ms)) }
}

async function addSyslog(w: ReturnType<typeof world>, extra: Record<string, unknown> = {}, tenantId = TENANT_A) {
  return call(w.routes, PATH, { tenantId, action: "add-channel", kind: "syslog", host: "siem.example", ...extra })
}

describe("syslog over TLS channel", () => {
  it("adds a syslog channel with defaults and never shows the CA PEM to the renderer", async () => {
    const w = world()
    const created = await addSyslog(w, { caPem: CA, format: "leef-1.0" })
    expect(created.status).toBe(200)
    const channel = created.body.channel
    expect(channel).toMatchObject({ kind: "syslog", title: "siem.example", summary: "LEEF 1.0 over TLS to siem.example:6514." })
    expect(channel.syslog).toMatchObject({ host: "siem.example", port: 6514, format: "leef-1.0", facility: 16, appName: "TenuVault", allowPrivate: false })
    expect(channel.syslog.caCertificates[0].subject).toMatch(/TenuVault Test Syslog CA/)
    expect(JSON.stringify(created.body)).not.toContain("BEGIN CERTIFICATE")
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(JSON.stringify(status.body)).not.toContain("BEGIN CERTIFICATE")
    expect(status.body.syslogNote).toMatch(/only while TenuVault runs on this computer/)
  })

  it("asks for the private address confirmation with 409 and saves once it is given", async () => {
    const w = world({ resolves: "10.20.30.40" })
    const refused = await addSyslog(w)
    expect(refused.status).toBe(409)
    expect(refused.body.error).toMatch(/Allow a private network address/)
    expect((await addSyslog(w, { allowPrivate: true })).status).toBe(200)
    // The metadata address stays refused, confirmation or not.
    expect((await addSyslog(w, { host: "169.254.169.254", allowPrivate: true })).status).toBe(400)
  })

  it("refuses plain mistakes in the form with a clear message", async () => {
    const w = world()
    expect((await addSyslog(w, { host: "siem.example:514" })).body.error).toMatch(/Port field/)
    expect((await addSyslog(w, { port: 0 })).body.error).toMatch(/1 to 65535/)
    expect((await addSyslog(w, { caPem: "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----" })).body.error).toMatch(/private key/)
  })

  it("edits the collector, keeps the CA unless replaced or cleared, and keeps the rules", async () => {
    const w = world()
    const channel = (await addSyslog(w, { caPem: CA })).body.channel
    const edited = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, port: 10514, format: "leef-2.0" })
    expect(edited.status).toBe(200)
    expect(edited.body.channel.syslog).toMatchObject({ port: 10514, format: "leef-2.0" })
    expect(edited.body.channel.syslog.caCertificates).toHaveLength(1)
    const cleared = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, clearCa: true })
    expect(cleared.body.channel.syslog.caCertificates).toEqual([])
  })

  it("sends a test as one RFC 5425 frame with a test event", async () => {
    const w = world()
    const channel = (await addSyslog(w)).body.channel
    const tested = await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: channel.id })
    expect(tested.status).toBe(200)
    expect(tested.body.delivery).toMatchObject({ ok: true, test: true })
    expect(w.sent).toHaveLength(1)
    const { frame, target } = w.sent[0]!
    expect(target).toMatchObject({ host: "siem.example", port: 6514, allowPrivate: false })
    const space = frame.indexOf(" ")
    expect(Number(frame.slice(0, space))).toBe(Buffer.byteLength(frame.slice(space + 1), "utf8"))
    expect(frame.slice(space + 1)).toMatch(/^<134>1 2026-11-30T12:00:00\.000Z ADMIN-PC TenuVault - test - CEF:0\|UgurLabs\|TenuVault\|0\.6\.0\|test\|/)
    expect(frame).toContain("cs6=test")
  })

  it("says that the channel is gone when it is removed while a test is on its way", async () => {
    const w = world()
    const channel = (await addSyslog(w)).body.channel
    const send = w.deps.syslog!.send!
    w.deps.syslog!.send = async (...args) => {
      await call(w.routes, PATH, { tenantId: TENANT_A, action: "revoke-channel", channelId: channel.id })
      return send(...args)
    }
    const tested = await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: channel.id })
    expect(tested).toMatchObject({ status: 404, body: { error: "Channel not found" } })
  })

  it("shows the exact message in the preview and in the delivery view", async () => {
    const w = world()
    const channel = (await addSyslog(w, { format: "leef-2.0" })).body.channel
    const preview = await call(w.routes, PATH, { tenantId: TENANT_A, action: "preview-event", channelId: channel.id })
    expect(preview.body.syslogLine).toMatch(/^<134>1 .* - test - LEEF:2\.0\|UgurLabs\|TenuVault\|0\.6\.0\|test\|\^\|devTime=/)
    expect(preview.body.syslogBytes).toBe(Buffer.byteLength(preview.body.syslogLine, "utf8"))
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [channel.id] })
    await emit(w.deps, TENANT_A, backupEvent({ tenantId: TENANT_A, status: "Failed", naturalKey: "job-1", occurredAt: "2026-11-30T11:00:00Z", source: "desktop" }))
    const entry = outboxOf(w.deps, TENANT_A)[0]!
    expect(entry.state).toBe("sent")
    const detail = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-delivery", deliveryId: entry.id })
    expect(detail.body.channelKind).toBe("syslog")
    expect(w.sent.at(-1)!.frame.endsWith(detail.body.syslogLine)).toBe(true)
  })

  it("shows the message as it was sent, even after the channel was edited", async () => {
    const w = world()
    const channel = (await addSyslog(w)).body.channel
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [channel.id] })
    await emit(w.deps, TENANT_A, backupEvent({ tenantId: TENANT_A, status: "Failed", naturalKey: "job-9", occurredAt: "2026-11-30T11:00:00Z", source: "desktop" }))
    const entry = outboxOf(w.deps, TENANT_A)[0]!
    const sentFrame = w.sent.at(-1)!.frame
    expect(sentFrame).toContain("CEF:0|")
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, format: "leef-2.0" })
    const detail = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-delivery", deliveryId: entry.id })
    expect(detail.body.syslogLine).toContain("CEF:0|")
    expect(detail.body.syslogRebuilt).toBe(false)
    expect(sentFrame.endsWith(detail.body.syslogLine)).toBe(true)
    // The channel's own delivery log never carries the message.
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(JSON.stringify(status.body.channels)).not.toContain("CEF:0|")
  })

  it("retries network failures with backoff and fails certificate problems at once", async () => {
    const w = world({ answers: [
      { ok: false, retryable: true, code: "ECONNREFUSED", error: "siem.example on port 6514 refused the connection." },
      { ok: true, address: "198.51.99.7", bytes: 10 },
      { ok: false, retryable: false, code: "ERR_TLS_CERT_ALTNAME_INVALID", error: "The collector's certificate does not name siem.example." },
    ] })
    const channel = (await addSyslog(w)).body.channel
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [channel.id] })
    await emit(w.deps, TENANT_A, backupEvent({ tenantId: TENANT_A, status: "Failed", naturalKey: "job-1", occurredAt: "2026-11-30T11:00:00Z", source: "desktop" }))
    let entry = outboxOf(w.deps, TENANT_A)[0]!
    expect(entry).toMatchObject({ state: "pending", attempts: 1, lastError: expect.stringMatching(/refused/) })
    expect(Date.parse(entry.nextAttemptAt) - Date.parse("2026-11-30T12:00:00Z")).toBe(30_000)
    w.advance(30_000)
    await flushOutbox(w.deps, TENANT_A)
    entry = outboxOf(w.deps, TENANT_A)[0]!
    expect(entry).toMatchObject({ state: "sent", attempts: 2 })

    await emit(w.deps, TENANT_A, backupEvent({ tenantId: TENANT_A, status: "Failed", naturalKey: "job-2", occurredAt: "2026-11-30T11:05:00Z", source: "desktop" }))
    const second = outboxOf(w.deps, TENANT_A).find((candidate) => candidate.eventId !== entry.eventId)!
    expect(second).toMatchObject({ state: "failed", attempts: 1, lastError: expect.stringMatching(/does not name/) })
    // The same event emitted again is deduped by eventId while sent; a failed one may queue again.
    await emit(w.deps, TENANT_A, backupEvent({ tenantId: TENANT_A, status: "Failed", naturalKey: "job-1", occurredAt: "2026-11-30T11:00:00Z", source: "desktop" }))
    expect(outboxOf(w.deps, TENANT_A).filter((candidate) => candidate.eventId === entry.eventId)).toHaveLength(1)
  })

  it("keeps the Pro gate: Community cannot add or test, but can turn off and remove", async () => {
    const pro = world()
    const channel = (await addSyslog(pro)).body.channel
    const community = world()
    const refused = await addSyslog(community, {}, TENANT_B)
    expect(refused.status).toBe(402)
    expect(community.sent).toHaveLength(0)
    // A channel stored while licensed: move it to the community tenant's records to check the revoke paths.
    const stored = community.deps.records.create<ChannelRecord>(
      DOMAINS.notificationChannels,
      TENANT_B,
      { kind: "syslog", title: "SIEM", status: "enabled", summary: "", enabled: true, url: null, headerName: null, headerValue: null, signRequests: false, recipients: [], syslog: { host: "siem.example", port: 6514, format: "cef", facility: 16, appName: "TenuVault", allowPrivate: false, caPem: null, caCertificates: [] }, lastDelivery: null, deliveries: [] },
      { actor: null, reason: "test" },
    )
    expect(channel.id).toBeTruthy()
    expect((await call(community.routes, PATH, { tenantId: TENANT_B, action: "test-channel", channelId: stored.id })).status).toBe(402)
    expect((await call(community.routes, PATH, { tenantId: TENANT_B, action: "update-channel", channelId: stored.id, port: 10514 })).status).toBe(402)
    expect((await call(community.routes, PATH, { tenantId: TENANT_B, action: "revoke-disable-channel", channelId: stored.id })).status).toBe(200)
    expect((await call(community.routes, PATH, { tenantId: TENANT_B, action: "revoke-channel", channelId: stored.id })).status).toBe(200)
    expect(community.sent).toHaveLength(0)
  })
})

describe("Azure watcher and syslog channels", () => {
  it("leaves syslog channels out of the watcher's alerts and names the alerts that use them", async () => {
    const w = world()
    const syslog = (await addSyslog(w)).body.channel
    const webhook = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: "https://hooks.example.test/x" })).body.channel
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Only syslog", eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [syslog.id] })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Both", eventTypes: ["intune.change"], minSeverity: "info", channelIds: [syslog.id, webhook.id] })
    const { document, skipped, desktopOnlySyslog } = watcherAlertsDocument(w.deps, TENANT_A)
    expect(document.alerts.map((alert) => alert.title)).toEqual(["Both"])
    // Destinations are channel ids, and only the webhook is bound to the watcher.
    expect(document.alerts[0]!.destinations).toEqual([webhook.id])
    expect(JSON.stringify(document)).not.toMatch(/syslog|siem\.example/)
    expect(skipped).toEqual(["Only syslog"])
    expect(desktopOnlySyslog).toEqual(["Only syslog", "Both"])
    const exported = await call(w.routes, PATH, { tenantId: TENANT_A, action: "export-watcher-alerts" })
    expect(exported.status).toBe(200)
    expect(exported.body.desktopOnlySyslog).toEqual(["Only syslog", "Both"])
  })

  it("does not let an unreachable collector hold up another channel", async () => {
    const w = world()
    let release: (result: SyslogSendResult) => void = () => undefined
    let attempts = 0
    w.deps.syslog!.send = () => { attempts++; return new Promise((resolve) => { release = resolve }) }
    const posts: string[] = []
    w.deps.externalFetch = (async (url: string) => { posts.push(url); return new Response(null, { status: 202 }) }) as unknown as typeof fetch
    const syslog = (await addSyslog(w)).body.channel
    const webhook = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: "https://hooks.example.test/x" })).body.channel
    for (const id of ["one", "two", "three"]) await emit(w.deps, TENANT_A, { ...backupEvent({ tenantId: TENANT_A, tenantName: "Contoso", status: "Failed", backupFolder: id, occurredAt: "2026-11-30T12:00:00Z", source: "desktop" }) }, { channelIds: [syslog.id, webhook.id], deferFlush: true })
    const flushed = flushOutbox(w.deps, TENANT_A)
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The webhook is done while the collector still does not answer.
    expect(posts).toHaveLength(3)
    release({ ok: false, retryable: true, code: "ETIMEDOUT", error: "No answer." })
    expect(await flushed).toEqual({ sent: 3, failed: 1 })
    // One attempt told enough; the other two wait without using up a try.
    expect(attempts).toBe(1)
    expect(outboxOf(w.deps, TENANT_A).filter((entry) => entry.channelId === syslog.id).map((entry) => entry.attempts).sort()).toEqual([0, 0, 1])
  })

  it("goes on with other channels and tenants while a collector is still busy", async () => {
    const w = world()
    let release: (result: SyslogSendResult) => void = () => undefined
    w.deps.syslog!.send = () => new Promise((resolve) => { release = resolve })
    const notified: string[] = []
    w.deps.notify = (title) => void notified.push(title)
    const syslog = (await addSyslog(w)).body.channel
    const local = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })).body.channel
    const event = (id: string) => backupEvent({ tenantId: TENANT_A, tenantName: "Contoso", status: "Failed", backupFolder: id, occurredAt: "2026-11-30T12:00:00Z", source: "desktop" })
    // Emitting does not wait for the collector, and neither does the background pass.
    await emit(w.deps, TENANT_A, event("one"), { channelIds: [syslog.id, local.id] })
    expect(notified).toHaveLength(1)
    await emit(w.deps, TENANT_A, event("two"), { channelIds: [syslog.id, local.id] })
    expect(notified).toHaveLength(2)
    await tick(w.deps)
    // An explicit flush waits for it, but not past its deadline.
    await flushOutbox(w.deps, TENANT_A, { signal: AbortSignal.timeout(50) })
    expect(outboxOf(w.deps, TENANT_A).filter((entry) => entry.channelId === syslog.id).map((entry) => entry.state)).toEqual(["pending", "pending"])
    const done = flushOutbox(w.deps, TENANT_A)
    release({ ok: true, address: "198.51.99.7", bytes: 1 })
    // The event queued meanwhile follows in the same run.
    w.deps.syslog!.send = async () => ({ ok: true, address: "198.51.99.7", bytes: 1 })
    await done
    expect(outboxOf(w.deps, TENANT_A).filter((entry) => entry.channelId === syslog.id && entry.state === "sent")).toHaveLength(2)
  })

  it("retries a syslog delivery without waiting for a slow webhook", async () => {
    const w = world({ answers: [{ ok: false, retryable: false, error: "Bad certificate", code: "CERT" }] })
    const syslog = (await addSyslog(w)).body.channel
    const webhook = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: "https://hooks.example.test/x" })).body.channel
    const event = (backupFolder: string) => backupEvent({ tenantId: TENANT_A, tenantName: "Contoso", status: "Failed", backupFolder, occurredAt: "2026-11-30T12:00:00Z", source: "desktop" })
    await emit(w.deps, TENANT_A, event("one"), { channelIds: [syslog.id] })
    await new Promise((resolve) => setTimeout(resolve, 5))
    w.deps.externalFetch = (() => new Promise(() => undefined)) as unknown as typeof fetch
    await emit(w.deps, TENANT_A, event("two"), { channelIds: [webhook.id], deferFlush: true })
    const failed = outboxOf(w.deps, TENANT_A).find((entry) => entry.channelId === syslog.id)!
    expect(failed.state).toBe("failed")
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "retry-delivery", deliveryId: failed.id })).body).toMatchObject({ state: "sent" })
  })

  it("retries one delivery without waiting for another channel's collector", async () => {
    const w = world()
    w.deps.syslog!.send = () => new Promise(() => undefined)
    let status = 400
    w.deps.externalFetch = (async () => new Response(null, { status })) as unknown as typeof fetch
    const syslog = (await addSyslog(w)).body.channel
    const webhook = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: "https://hooks.example.test/x" })).body.channel
    await emit(w.deps, TENANT_A, backupEvent({ tenantId: TENANT_A, tenantName: "Contoso", status: "Failed", backupFolder: "one", occurredAt: "2026-11-30T12:00:00Z", source: "desktop" }), { channelIds: [syslog.id, webhook.id] })
    const failed = outboxOf(w.deps, TENANT_A).find((entry) => entry.channelId === webhook.id)!
    expect(failed.state).toBe("failed")
    status = 202
    const retried = await call(w.routes, PATH, { tenantId: TENANT_A, action: "retry-delivery", deliveryId: failed.id })
    expect(retried.body).toMatchObject({ state: "sent" })
  })

  it("gives every tenant its turn before a headless run waits for a collector", async () => {
    const w = world()
    w.deps.plan = async () => "pro"
    w.deps.syslog!.send = () => new Promise(() => undefined)
    const posts: string[] = []
    w.deps.externalFetch = (async (url: string) => { posts.push(url); return new Response(null, { status: 202 }) }) as unknown as typeof fetch
    const syslog = (await addSyslog(w)).body.channel
    const webhook = (await call(w.routes, PATH, { tenantId: TENANT_B, action: "add-channel", kind: "webhook", url: "https://hooks.example.test/b" })).body.channel
    const event = (tenantId: string) => backupEvent({ tenantId, tenantName: "Contoso", status: "Failed", backupFolder: "one", occurredAt: "2026-11-30T12:00:00Z", source: "desktop" })
    await emit(w.deps, TENANT_A, event(TENANT_A), { channelIds: [syslog.id], deferFlush: true })
    await emit(w.deps, TENANT_B, event(TENANT_B), { channelIds: [webhook.id], deferFlush: true })
    const started = Date.now()
    await flushNotificationOutboxes(w.deps, AbortSignal.timeout(200))
    expect(posts).toEqual(["https://hooks.example.test/b"])
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it("sends events queued while the collector is busy in the same run", async () => {
    const w = world()
    const syslog = (await addSyslog(w)).body.channel
    const event = (backupFolder: string) => backupEvent({ tenantId: TENANT_A, tenantName: "Contoso", status: "Failed", backupFolder, occurredAt: "2026-11-30T12:00:00Z", source: "desktop" })
    // A closed-app run: three alerts close together, one last flush, then the app quits.
    await Promise.all(["one", "two", "three"].map((folder) => emit(w.deps, TENANT_A, event(folder), { channelIds: [syslog.id] })))
    await flushNotificationOutboxes(w.deps, AbortSignal.timeout(2_000))
    expect(outboxOf(w.deps, TENANT_A).map((entry) => entry.state)).toEqual(["sent", "sent", "sent"])
    expect(w.sent).toHaveLength(3)
  })

  it("leaves events queued meanwhile for the next pass when the collector does not answer", async () => {
    const w = world({ answers: [{ ok: false, retryable: true, error: "Connection refused", code: "ECONNREFUSED" }] })
    const syslog = (await addSyslog(w)).body.channel
    const event = (backupFolder: string) => backupEvent({ tenantId: TENANT_A, tenantName: "Contoso", status: "Failed", backupFolder, occurredAt: "2026-11-30T12:00:00Z", source: "desktop" })
    const emitted = Promise.all(["one", "two"].map((folder) => emit(w.deps, TENANT_A, event(folder), { channelIds: [syslog.id] })))
    await emitted
    while (w.sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(w.sent).toHaveLength(1)
    expect(outboxOf(w.deps, TENANT_A).map((entry) => entry.state)).toEqual(["pending", "pending"])
    w.advance(10 * 60_000)
    await flushOutbox(w.deps, TENANT_A)
    expect(outboxOf(w.deps, TENANT_A).map((entry) => entry.state)).toEqual(["sent", "sent"])
  })

  /** Waiting events of one channel, written in one step. */
  function pileUp(w: ReturnType<typeof world>, channel: { id: string }, count: number, state: "pending" | "failed" = "pending"): string[] {
    const envelope = backupEvent({ tenantId: TENANT_A, tenantName: "Contoso", status: "Failed", backupFolder: "one", occurredAt: "2026-11-30T12:00:00Z", source: "desktop" })
    w.advance(1_000)
    return w.deps.records.batch(() => Array.from({ length: count }, (_, index) => w.deps.records.create<any>(DOMAINS.notificationOutbox, TENANT_A, { channelId: channel.id, channelTitle: "SIEM", eventId: `${channel.id}-${index}`, envelope, state, attempts: 0, nextAttemptAt: w.deps.now().toISOString(), lastError: null, lastStatus: null, sentAt: null, syslog: true }, { actor: null, reason: "test" }).id))
  }
  const pendingOf = (w: ReturnType<typeof world>, ...channels: Array<{ id: string }>) => outboxOf(w.deps, TENANT_A).filter((entry) => entry.state === "pending" && channels.some((channel) => channel.id === entry.channelId)).length
  const backupFailed = (backupFolder: string) => backupEvent({ tenantId: TENANT_A, tenantName: "Contoso", status: "Failed", backupFolder, occurredAt: "2026-11-30T12:00:00Z", source: "desktop" })

  it("keeps room for other channels when events pile up for unreachable collectors", async () => {
    const w = world()
    const first = (await addSyslog(w)).body.channel
    const second = (await addSyslog(w, { host: "other.example" })).body.channel
    const webhook = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: "https://hooks.example.test/x" })).body.channel
    const waiting = pileUp(w, first, 1_000)
    w.advance(1_000)
    // A collector added later shares the same room.
    await emit(w.deps, TENANT_A, backupFailed("newest"), { channelIds: [second.id, webhook.id], deferFlush: true })
    expect(pendingOf(w, first, second)).toBe(1_000)
    expect(pendingOf(w, second)).toBe(1)
    expect(pendingOf(w, webhook)).toBe(1)
    expect(outboxOf(w.deps, TENANT_A).some((entry) => entry.id === waiting[0] && entry.state === "pending")).toBe(false)
    expect(outboxOf(w.deps, TENANT_A).some((entry) => entry.id === waiting[1] && entry.state === "pending")).toBe(true)
  })

  it("lets go of the backlog of a removed collector in one write", async () => {
    const w = world()
    const syslog = (await addSyslog(w)).body.channel
    const local = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })).body.channel
    pileUp(w, syslog, 500)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "revoke-channel", channelId: syslog.id })
    let updates = 0
    const save = (w.deps.records as any).store.set.bind((w.deps.records as any).store)
    ;(w.deps.records as any).store.set = (...args: unknown[]) => { updates++; return save(...args) }
    const notified: string[] = []
    w.deps.notify = (title) => void notified.push(title)
    await emit(w.deps, TENANT_A, backupFailed("now"), { channelIds: [local.id] })
    expect(notified).toHaveLength(1)
    expect(updates).toBeLessThan(10)
    expect(outboxOf(w.deps, TENANT_A).some((entry) => entry.state === "pending")).toBe(false)
  })

  it("lets go of the backlog in one write when the collector is removed during a delivery", async () => {
    const w = world()
    let release: (result: SyslogSendResult) => void = () => undefined
    w.deps.syslog!.send = () => new Promise((resolve) => { release = resolve })
    const syslog = (await addSyslog(w, { caPem: CA })).body.channel
    pileUp(w, syslog, 500)
    const flushed = flushOutbox(w.deps, TENANT_A)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "revoke-channel", channelId: syslog.id })
    let writes = 0
    const store = (w.deps.records as any).store
    const save = store.set.bind(store)
    store.set = (...args: unknown[]) => { writes++; return save(...args) }
    release({ ok: true, address: "198.51.99.7", bytes: 1 })
    expect(await flushed).toEqual({ sent: 1, failed: 499 })
    expect(writes).toBeLessThan(10)
  })

  it("leaves the event being sent to its sender when another flush runs after the collector was removed", async () => {
    const w = world()
    let release: (result: SyslogSendResult) => void = () => undefined
    w.deps.syslog!.send = () => new Promise((resolve) => { release = resolve })
    const syslog = (await addSyslog(w)).body.channel
    const ids = pileUp(w, syslog, 3)
    const flushed = flushOutbox(w.deps, TENANT_A)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "revoke-channel", channelId: syslog.id })
    expect(await flushOutbox(w.deps, TENANT_A, { background: true })).toEqual({ sent: 0, failed: 2 })
    expect(outboxOf(w.deps, TENANT_A).find((entry) => entry.id === ids[0])!.state).toBe("pending")
    release({ ok: true, address: "198.51.99.7", bytes: 1 })
    expect(await flushed).toEqual({ sent: 1, failed: 0 })
    expect(outboxOf(w.deps, TENANT_A).map((entry) => entry.state).sort()).toEqual(["failed", "failed", "sent"])
  })

  it("writes nothing when the app starts again with a syslog channel", async () => {
    const w = world()
    const channel = (await addSyslog(w, { caPem: CA })).body.channel
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, clearCa: true })
    const store = (w.deps.records as any).store
    new TenantRecords(store)
    let writes = 0
    const save = store.set.bind(store)
    store.set = (...args: unknown[]) => { writes++; return save(...args) }
    if (store.setMany) {
      const saveMany = store.setMany.bind(store)
      store.setMany = (values: Record<string, unknown>) => { writes += Object.keys(values).length; return saveMany(values) }
    }
    new TenantRecords(store)
    expect(writes).toBe(0)
  })

  it("keeps no CA certificate in the history of a channel", async () => {
    const w = world()
    const channel = (await addSyslog(w, { caPem: CA })).body.channel
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, clearCa: true })
    const stored = w.deps.records.list<ChannelRecord>(DOMAINS.notificationChannels, TENANT_A)[0]!
    expect(stored.syslog!.caPem).toBeNull()
    expect(JSON.stringify(stored)).not.toContain("BEGIN CERTIFICATE")
  })

  it("counts a manual retry and never sends an event that was given up", async () => {
    const w = world()
    let release: (result: SyslogSendResult) => void = () => undefined
    const frames: string[] = []
    w.deps.syslog!.send = (_target, frame) => { frames.push(frame); return frames.length === 1 ? new Promise((resolve) => { release = resolve }) : Promise.resolve({ ok: false, retryable: true, error: "Connection refused", code: "ECONNREFUSED" }) }
    const syslog = (await addSyslog(w)).body.channel
    const [failed] = pileUp(w, syslog, 1, "failed")
    const waiting = pileUp(w, syslog, 1_000)
    const flushed = flushOutbox(w.deps, TENANT_A)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(frames).toHaveLength(1)
    // The first event is on its way, so the retry takes the place of the second one.
    const retried = call(w.routes, PATH, { tenantId: TENANT_A, action: "retry-delivery", deliveryId: failed })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(pendingOf(w, syslog)).toBe(1_000)
    const stateOf = (id: string) => outboxOf(w.deps, TENANT_A).find((entry) => entry.id === id)
    expect(stateOf(waiting[0]!)?.state).toBe("pending")
    expect(stateOf(waiting[1]!)?.state).toBe("failed")
    release({ ok: true, address: "198.51.99.7", bytes: 1 })
    await flushed
    await retried
    expect(stateOf(waiting[0]!)?.state).toBe("sent")
    expect(stateOf(waiting[1]!)).toMatchObject({ state: "failed", attempts: 0 })
    // The third event was the next one tried.
    expect(stateOf(waiting[2]!)).toMatchObject({ state: "pending", attempts: 1 })
  })

  it("does not bring back collector settings that were replaced during an address lookup", async () => {
    const w = world()
    const channel = (await addSyslog(w, { caPem: CA })).body.channel
    const lookup = w.deps.syslog!.lookup!
    let finish: () => void = () => undefined
    w.deps.syslog!.lookup = async (host) => { await new Promise<void>((resolve) => { finish = resolve }); return lookup(host) }
    const slow = call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, format: "leef-1.0" })
    await new Promise((resolve) => setTimeout(resolve, 5))
    w.deps.syslog!.lookup = lookup
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, host: "new.example", clearCa: true })).status).toBe(200)
    finish()
    expect(await slow).toMatchObject({ status: 412, body: { error: expect.stringContaining("changed while") } })
    expect(w.deps.records.list<ChannelRecord>(DOMAINS.notificationChannels, TENANT_A)[0]!.syslog).toMatchObject({ host: "new.example", format: "cef", caPem: null })
  })

  it("does not bring back actor names that were turned off during an address lookup", async () => {
    const w = world()
    const channel = (await addSyslog(w, { includeActor: true })).body.channel
    const lookup = w.deps.syslog!.lookup!
    let finish: () => void = () => undefined
    w.deps.syslog!.lookup = async (host) => { await new Promise<void>((resolve) => { finish = resolve }); return lookup(host) }
    const slow = call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, host: "new.example", includeActor: true })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, includeActor: false })
    finish()
    expect((await slow).status).toBe(412)
    expect(w.deps.records.list<ChannelRecord>(DOMAINS.notificationChannels, TENANT_A)[0]).toMatchObject({ includeActor: false, syslog: { host: "siem.example" } })
  })

  it("keeps the channel limit when several are added at once", async () => {
    const w = world()
    for (let index = 0; index < 9; index++) await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: `https://hooks.example.test/${index}` })
    const added = await Promise.all([addSyslog(w), addSyslog(w, { host: "other.example" })])
    expect(added.map((result) => result.status).sort()).toEqual([200, 400])
    expect(w.deps.records.list(DOMAINS.notificationChannels, TENANT_A)).toHaveLength(10)
  })

  it("keeps the history of other channels while syslog events wait", async () => {
    const w = world()
    const syslog = (await addSyslog(w)).body.channel
    const local = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })).body.channel
    const notified: string[] = []
    w.deps.notify = (title) => void notified.push(title)
    pileUp(w, syslog, 400)
    w.deps.records.batch(() => { for (const entry of outboxOf(w.deps, TENANT_A)) w.deps.records.update<any>(DOMAINS.notificationOutbox, TENANT_A, entry.id, (value) => ({ ...value, nextAttemptAt: "2027-01-01T00:00:00.000Z" }), { actor: null, reason: "test" }) })
    for (const folder of ["a", "b", "a"]) await emit(w.deps, TENANT_A, backupFailed(folder), { channelIds: [local.id] })
    expect(notified).toHaveLength(2)
    expect(outboxOf(w.deps, TENANT_A).filter((entry) => entry.channelId === local.id)).toHaveLength(2)
  })

  it("keeps the history of other channels after the collector is removed or has caught up", async () => {
    for (const end of ["removed", "caught up"] as const) {
      const w = world()
      const syslog = (await addSyslog(w)).body.channel
      const local = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })).body.channel
      const notified: string[] = []
      w.deps.notify = (title) => void notified.push(title)
      await emit(w.deps, TENANT_A, backupFailed("a"), { channelIds: [local.id] })
      const ids = pileUp(w, syslog, 400)
      if (end === "removed") await call(w.routes, PATH, { tenantId: TENANT_A, action: "revoke-channel", channelId: syslog.id })
      else w.deps.records.batch(() => { for (const id of ids) w.deps.records.update<any>(DOMAINS.notificationOutbox, TENANT_A, id, (value) => ({ ...value, state: "sent" }), { actor: null, reason: "test" }) })
      await emit(w.deps, TENANT_A, backupFailed("b"), { channelIds: [local.id] })
      await emit(w.deps, TENANT_A, backupFailed("c"), { channelIds: [local.id] })
      // The same event again is still known, so nobody is notified twice.
      await emit(w.deps, TENANT_A, backupFailed("a"), { channelIds: [local.id] })
      expect(notified, end).toHaveLength(3)
      expect(outboxOf(w.deps, TENANT_A).filter((entry) => entry.syslog).length, end).toBeLessThanOrEqual(400)
    }
  })

  it("keeps a full history of other channels when a syslog event is added", async () => {
    const w = world()
    const syslog = (await addSyslog(w)).body.channel
    const local = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "local" })).body.channel
    const [first] = pileUp(w, local, 300, "failed")
    w.deps.records.batch(() => { for (const entry of outboxOf(w.deps, TENANT_A)) w.deps.records.update<any>(DOMAINS.notificationOutbox, TENANT_A, entry.id, (value) => { const { syslog: _syslog, ...rest } = value; return { ...rest, state: "sent" } }, { actor: null, reason: "test" }) })
    await emit(w.deps, TENANT_A, backupFailed("only syslog"), { channelIds: [syslog.id], deferFlush: true })
    const others = outboxOf(w.deps, TENANT_A).filter((entry) => !entry.syslog)
    expect(others).toHaveLength(300)
    expect(others.some((entry) => entry.id === first)).toBe(true)
  })

  it("does not fail an export with only syslog channels, it just has nothing for the watcher", async () => {
    const w = world()
    const syslog = (await addSyslog(w)).body.channel
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Only syslog", eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [syslog.id] })
    const exported = await call(w.routes, PATH, { tenantId: TENANT_A, action: "export-watcher-alerts" })
    expect(exported.status).toBe(200)
    expect(exported.body.document.alerts).toEqual([])
    expect(exported.body.skipped).toEqual(["Only syslog"])
  })

  it("tells the watcher setup about syslog after a paused watcher too", async () => {
    const w = world()
    const syslog = (await addSyslog(w)).body.channel
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", title: "SIEM", eventTypes: ["intune.change"], minSeverity: "info", channelIds: [syslog.id] })
    saveAuditWatch(w.deps, TENANT_A, { watcherAlertsSync: { auto: false, paused: true, pushedAt: null, pushedHash: null, error: null, errorAt: null } } as any, { actor: null, reason: "test" })
    expect(localFindings(w.deps, TENANT_A, normalizeWatcherDeployPlan(w.deps, TENANT_A, {}))).toContainEqual(expect.objectContaining({ code: "syslog-desktop-only" }))
  })

  it("tells the watcher setup that syslog stays on this computer", async () => {
    const w = world()
    const syslog = (await addSyslog(w)).body.channel
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", title: "SIEM", eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [syslog.id] })
    const findings = localFindings(w.deps, TENANT_A, normalizeWatcherDeployPlan(w.deps, TENANT_A, {}))
    expect(findings).toContainEqual(expect.objectContaining({ severity: "warn", code: "syslog-desktop-only", message: expect.stringMatching(/syslog channels get none of them\..*Alerts with a syslog channel: SIEM\./) }))
  })
})
