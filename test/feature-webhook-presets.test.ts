import { describe, expect, it } from "vitest"
import { routes } from "../src/main/features/notifications"
import { DOMAINS } from "../src/main/features/domains"
import { deliverToChannel, emit, outboxOf, signBody } from "../src/main/features/notifications/service"
import { emitBackupOutcome } from "../src/main/features/notifications/producers"
import type { ChannelRecord, OutboxRecord } from "../src/main/features/notifications/model"
import { backupEvent, canonicalJson } from "../src/shared/notifications/envelope"
import { datadogBody, flatJsonBody, toCef } from "../src/shared/notifications/formats"
import { call, fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"

const PATH = "/api/notifications"
const NOW = new Date("2026-10-17T12:00:00Z")
const SECRET_URL = "https://hooks.example.test/secret-path?token=url-credential"

function world() {
  const posts: Array<{ url: string; init: RequestInit }> = []
  const deps = fakeDeps({
    plans: { [TENANT_A]: "pro", [TENANT_B]: "community" },
    now: () => NOW,
    appVersion: () => "0.6.0",
    externalFetch: (async (url: string, init: RequestInit) => {
      posts.push({ url, init })
      return new Response(null, { status: 202 })
    }) as unknown as typeof fetch,
  })
  return { deps, routes: routes(deps), posts }
}

async function addChannel(w: ReturnType<typeof world>, extra: Record<string, unknown>) {
  return call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: SECRET_URL, ...extra })
}

async function sendBackupFailure(w: ReturnType<typeof world>, channelId: string) {
  const rule = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [channelId] })
  expect(rule.status).toBe(200)
  await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-2026-10-17-010000", finishedAt: NOW.toISOString(), failures: 3, trigger: "scheduled" })
  expect(w.posts).toHaveLength(1)
  const post = w.posts[0]!
  return { body: String(post.init.body), headers: post.init.headers as Record<string, string>, url: post.url }
}

const sampleEnvelope = () => backupEvent({ tenantId: TENANT_A, tenantName: "Contoso", status: "Failed", backupFolder: "backup-1", occurredAt: NOW.toISOString(), source: "desktop" })

describe("webhook presets and formats", () => {
  it("an unchanged channel sends byte-identical requests", async () => {
    const w = world()
    // A record as saved before formats existed: no format, no preset.
    const legacy: ChannelRecord = { kind: "webhook", title: "Old", status: "enabled", summary: "", enabled: true, url: SECRET_URL, headerName: "X-Key", headerValue: "legacy-secret", signRequests: true, recipients: [], lastDelivery: null, deliveries: [] }
    const envelope = sampleEnvelope()
    const result = await deliverToChannel(w.deps, TENANT_A, legacy, envelope)
    expect(result.ok).toBe(true)
    const timestamp = Math.floor(NOW.getTime() / 1000)
    const body = canonicalJson(envelope)
    // The request as the code before formats built it, key order included.
    const before = { "content-type": "application/json", "x-tenuvault-event-id": envelope.eventId, "x-tenuvault-timestamp": String(timestamp), "x-tenuvault-signature": signBody("legacy-secret", timestamp, body) }
    const post = w.posts[0]!
    expect(post.url).toBe(SECRET_URL)
    expect(post.init.body).toBe(body)
    expect(JSON.stringify(post.init.headers)).toBe(JSON.stringify(before))
    expect(post.init.redirect).toBe("error")
  })

  it("channels saved before presets read as generic Standard JSON", async () => {
    const w = world()
    const seeded = w.deps.records.create<ChannelRecord>(DOMAINS.notificationChannels, TENANT_A, { kind: "webhook", title: "Old", status: "enabled", summary: "", enabled: true, url: SECRET_URL, headerName: null, headerValue: null, signRequests: false, recipients: [], lastDelivery: null, deliveries: [] }, { actor: null, reason: "seed" })
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.channels.find((channel: { id: string }) => channel.id === seeded.id)).toMatchObject({ format: "envelope-v1", preset: "generic" })
    // Renaming keeps the stored record free of format fields, so nothing about the wire changes.
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: seeded.id, title: "Renamed" })
    const stored = w.deps.records.get<ChannelRecord>(DOMAINS.notificationChannels, TENANT_A, seeded.id)!
    expect(stored.format).toBeUndefined()
    expect(stored.preset).toBeUndefined()
  })

  it("Splunk HEC raw: Authorization with the Splunk scheme and flat JSON", async () => {
    const w = world()
    const missing = await addChannel(w, { preset: "splunk-raw" })
    expect(missing.status).toBe(400)
    expect(missing.body.error).toContain("HEC token")
    const created = await addChannel(w, { preset: "splunk-raw", headerName: "X-Other", headerValue: "hec-token" })
    expect(created.status).toBe(200)
    expect(created.body.channel).toMatchObject({ preset: "splunk-raw", format: "flat-json", headerName: "Authorization", hasSecret: true })
    const { body, headers } = await sendBackupFailure(w, created.body.channel.id)
    // Splunk asks for a channel on raw requests; the tenant id is a fixed GUID.
    expect(headers).toEqual({ "content-type": "application/json", Authorization: "Splunk hec-token", "x-splunk-request-channel": TENANT_A, "x-tenuvault-event-id": expect.any(String) })
    const event = outboxOf(w.deps, TENANT_A)[0]!.envelope
    expect(body).toBe(flatJsonBody(event))
    expect(headers["x-tenuvault-event-id"]).toBe(event.eventId)
  })

  it("Datadog: DD-API-KEY and the log array, flat JSON only", async () => {
    const w = world()
    const cef = await addChannel(w, { preset: "datadog", format: "cef", headerValue: "dd-key" })
    expect(cef.status).toBe(400)
    expect(cef.body.error).toContain("Flat JSON")
    const created = await addChannel(w, { preset: "datadog", headerValue: "dd-key" })
    expect(created.status).toBe(200)
    const { body, headers } = await sendBackupFailure(w, created.body.channel.id)
    expect(headers).toMatchObject({ "content-type": "application/json", "DD-API-KEY": "dd-key" })
    expect(body).toBe(datadogBody(outboxOf(w.deps, TENANT_A)[0]!.envelope))
    expect(JSON.parse(body)[0]).toMatchObject({ ddsource: "tenuvault", service: "tenuvault", eventType: "backup.failed" })
  })

  it("Sumo Logic: no secret at all, CEF as text/plain with the app version", async () => {
    const w = world()
    const created = await addChannel(w, { preset: "sumo", format: "cef", headerName: "X-Key", headerValue: "ignored", signRequests: true })
    expect(created.status).toBe(200)
    expect(created.body.channel).toMatchObject({ preset: "sumo", format: "cef", hasSecret: false, signRequests: false, headerName: null })
    const { body, headers } = await sendBackupFailure(w, created.body.channel.id)
    expect(headers["content-type"]).toBe("text/plain; charset=utf-8")
    expect(Object.keys(headers).sort()).toEqual(["content-type", "x-tenuvault-event-id"])
    expect(body).toBe(toCef(outboxOf(w.deps, TENANT_A)[0]!.envelope, { deviceVersion: "0.6.0" }))
    expect(body.startsWith("CEF:0|UgurLabs|TenuVault|0.6.0|backup.failed|")).toBe(true)
  })

  it("Elastic Agent: the suggested secret header, and no signing for a log platform", async () => {
    const w = world()
    const created = await addChannel(w, { preset: "elastic-agent", headerValue: "shared-secret", signRequests: true })
    expect(created.status).toBe(200)
    expect(created.body.channel).toMatchObject({ headerName: "X-Elastic-Secret", format: "flat-json", signRequests: false })
    const signed = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: created.body.channel.id, signRequests: true })
    expect(signed.body.channel.signRequests).toBe(false)
    const { body, headers } = await sendBackupFailure(w, created.body.channel.id)
    expect(headers["X-Elastic-Secret"]).toBe("shared-secret")
    expect(Object.keys(headers).some((name) => name.includes("signature"))).toBe(false)
    expect(JSON.parse(body).schema).toBe("tenuvault.notification.flat/v1")
  })

  it("generic webhook with CEF signs the exact CEF bytes", async () => {
    const w = world()
    const created = await addChannel(w, { format: "cef", headerValue: "sign-me", signRequests: true })
    expect(created.status).toBe(200)
    const { body, headers } = await sendBackupFailure(w, created.body.channel.id)
    expect(body.startsWith("CEF:0|")).toBe(true)
    expect(headers["x-tenuvault-signature"]).toBe(signBody("sign-me", Number(headers["x-tenuvault-timestamp"]), body))
  })

  it("rejects unknown presets and formats", async () => {
    const w = world()
    expect((await addChannel(w, { preset: "sentinel" })).status).toBe(400)
    expect((await addChannel(w, { format: "leef" })).status).toBe(400)
    expect((await addChannel(w, { preset: "elastic-agent", format: "cef", headerValue: "x" })).status).toBe(400)
  })

  it("switching presets on edit applies the preset's header rules", async () => {
    const w = world()
    const created = await addChannel(w, { headerName: "X-Key", headerValue: "generic-secret" })
    const id = created.body.channel.id
    // The stored secret was entered for another destination, so it never goes to Datadog.
    const needsKey = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: id, preset: "datadog", headerValue: "", url: "https://dd.example.test/api/v2/logs" })
    expect(needsKey.status).toBe(400)
    const generic = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(generic.body.channels[0]).toMatchObject({ preset: "generic", headerName: "X-Key", hasSecret: true })
    const datadog = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: id, preset: "datadog", headerValue: "dd-key", url: "https://dd.example.test/api/v2/logs" })
    expect(datadog.body.channel).toMatchObject({ preset: "datadog", format: "flat-json", headerName: "DD-API-KEY", hasSecret: true })
    const sumo = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: id, preset: "sumo", url: "https://sumo.example.test/receiver/abc" })
    expect(sumo.status).toBe(200)
    expect(sumo.body.channel).toMatchObject({ preset: "sumo", hasSecret: false, headerName: null })
    const splunk = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: id, preset: "splunk-raw", url: "https://splunk.example.test/services/collector/raw" })
    expect(splunk.status).toBe(400)
    // Another platform always needs its own address too.
    const noAddress = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: id, preset: "splunk-raw", headerValue: "hec" })
    expect(noAddress.status).toBe(400)
    expect(noAddress.body.error).toContain("address of Splunk HEC (raw)")
    const format = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: id, format: "cef" })
    expect(format.status).toBe(200)
    expect(format.body.channel).toMatchObject({ preset: "sumo", format: "cef" })
    expect(format.body.channel.summary).toContain("as CEF (Sumo Logic)")
  })

  it("the Deliveries view shows the body as sent, with secrets and the address path hidden", async () => {
    const w = world()
    const created = await addChannel(w, { preset: "splunk-raw", format: "cef", headerValue: "hec-token-value" })
    const { body } = await sendBackupFailure(w, created.body.channel.id)
    const entry = outboxOf(w.deps, TENANT_A)[0]!
    expect(entry.sentAs).toEqual({ format: "cef", preset: "splunk-raw", deviceVersion: "0.6.0", host: "hooks.example.test", headerName: "Authorization", signed: false, actor: false })
    // A later change of the channel does not rewrite what the view shows for this delivery.
    const changed = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: created.body.channel.id, preset: "datadog", url: "https://dd.example.test/api/v2/logs", headerValue: "dd-key" })
    expect(changed.status).toBe(200)
    const detail = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-delivery", deliveryId: entry.id })
    expect(detail.status).toBe(200)
    expect(detail.body.request.body).toBe(body)
    expect(detail.body.request).toMatchObject({ method: "POST", url: "https://hooks.example.test/[hidden]", format: "cef", contentType: "text/plain; charset=utf-8" })
    expect(detail.body.request.headers).toContainEqual({ name: "Authorization", value: "Splunk [hidden]" })
    const text = JSON.stringify(detail.body)
    expect(text).not.toContain("hec-token-value")
    expect(text).not.toContain("secret-path")
    expect(text).not.toContain("url-credential")
  })

  it("the Deliveries view keeps the port and says when a delivery predates formats", async () => {
    const w = world()
    const created = await addChannel(w, { url: "https://splunk.example.test:8088/services/collector/raw", preset: "splunk-raw", headerValue: "tok" })
    await sendBackupFailure(w, created.body.channel.id)
    const entry = outboxOf(w.deps, TENANT_A)[0]!
    const fresh = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-delivery", deliveryId: entry.id })
    expect(fresh.body.request).toMatchObject({ url: "https://splunk.example.test:8088/[hidden]", rebuilt: false })
    // An outbox entry written before formats were recorded has no sentAs.
    w.deps.records.update(DOMAINS.notificationOutbox, TENANT_A, entry.id, (value: Record<string, unknown>) => { const { sentAs: _sentAs, ...rest } = value; return rest }, { actor: null, reason: "test" })
    const older = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-delivery", deliveryId: entry.id })
    expect(older.body.request.rebuilt).toBe(true)
  })

  it("a new address needs the secret again and never gets the stored one", async () => {
    const w = world()
    const created = await addChannel(w, { headerName: "X-Key", headerValue: "stored" })
    const change = (extra: Record<string, unknown>) => call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: created.body.channel.id, ...extra })
    const refused = await change({ url: "https://other.example.test/hook" })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toContain("enter the secret again or remove it")
    const stored = () => w.deps.records.get<ChannelRecord>(DOMAINS.notificationChannels, TENANT_A, created.body.channel.id)!
    expect(stored()).toMatchObject({ url: SECRET_URL, headerValue: "stored" })
    expect((await change({ url: SECRET_URL, title: "Same address" })).status).toBe(200)
    expect((await change({ url: "https://other.example.test/hook", headerValue: "fresh" })).status).toBe(200)
    expect(stored()).toMatchObject({ url: "https://other.example.test/hook", headerValue: "fresh" })
    expect((await change({ url: "https://third.example.test/hook", clearSecret: true })).status).toBe(200)
    expect(stored()).toMatchObject({ url: "https://third.example.test/hook", headerValue: null, headerName: null })
  })

  it("does not take a header name TenuVault sends itself, but keeps a channel that has one", async () => {
    const w = world()
    for (const headerName of ["X-TenuVault-Event-Id", "x-tenuvault-signature", "X-Splunk-Request-Channel", "Range", "date"]) {
      const refused = await addChannel(w, { headerName, headerValue: "v" })
      expect(refused.status).toBe(400)
      expect(refused.body.error).toContain("Pick another header name")
    }
    const old = w.deps.records.create<ChannelRecord>(DOMAINS.notificationChannels, TENANT_A, { kind: "webhook", title: "Old", status: "enabled", summary: "", enabled: true, url: SECRET_URL, headerName: "X-TenuVault-Key", headerValue: "v", signRequests: false, recipients: [], lastDelivery: null, deliveries: [] }, { actor: null, reason: "seed" })
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: old.id, format: "cef" })).status).toBe(200)
  })

  it("takes no new header secret with characters a header cannot carry, but keeps a stored one and any signing key", async () => {
    const w = world()
    const add = (body: Record<string, unknown>) => call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: "https://hooks.example.test/x", ...body })
    expect((await add({ preset: "elastic-agent", headerValue: "t\u00e9st" })).body.error).toMatch(/sent in a header/)
    expect((await add({ headerValue: "k\u00e9y", signRequests: true })).status).toBe(200)
    // Encoding makes this short address longer than the watcher takes.
    expect((await add({ url: `https://hooks.example.test/${"\u653f".repeat(230)}` })).body.error).toMatch(/too long/)
    const channel = (await add({ headerName: "X-Key", headerValue: "plain" })).body.channel
    w.deps.records.update<any>(DOMAINS.notificationChannels, TENANT_A, channel.id, (value) => ({ ...value, headerValue: "\u00e4lter" }), { actor: null, reason: "older version" })
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, format: "cef" })).status).toBe(200)
    // The dialog keeps the header name when signing is turned on; the key itself is never sent.
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, headerName: "X-Key", headerValue: "schl\u00fcssel", signRequests: true })).status).toBe(200)
    // The same value typed again as a header secret is checked, because the header would now carry it.
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, headerValue: "schl\u00fcssel", signRequests: false })).status).toBe(400)
  })

  it("refuses a secret of only spaces and keeps the stored one", async () => {
    const w = world()
    for (const preset of ["generic", "elastic-agent"]) {
      const channel = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", url: "https://hooks.example.test/x", preset, headerName: "X-Key", headerValue: "stored" })).body.channel
      const blank = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: channel.id, headerName: "X-Key", headerValue: "   " })
      expect(blank).toMatchObject({ status: 400, body: { error: "The secret has only spaces. Enter it again." } })
      expect(w.deps.records.get<ChannelRecord>(DOMAINS.notificationChannels, TENANT_A, channel.id)).toMatchObject({ headerName: "X-Key", headerValue: "stored" })
    }
  })

  it("never turns a stored signing key into a header value", async () => {
    const w = world()
    const created = await addChannel(w, { headerName: "X-Key", headerValue: "signing-key", signRequests: true })
    const change = (extra: Record<string, unknown>) => call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: created.body.channel.id, ...extra })
    const refused = await change({ signRequests: false })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toContain("signing key")
    expect((await change({ signRequests: false, headerValue: "header-secret" })).status).toBe(200)
    // Another platform drops the key, so an Elastic channel without a secret can be saved.
    const other = await addChannel(w, { headerValue: "signing-key", signRequests: true })
    const elastic = await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId: other.body.channel.id, preset: "elastic-agent", url: "https://elastic.example.test/", headerName: "", signRequests: false })
    expect(elastic.status).toBe(200)
    expect(elastic.body.channel).toMatchObject({ preset: "elastic-agent", hasSecret: false, signRequests: false })
    // The other way is fine: a header secret that signs is no longer sent.
    expect((await change({ signRequests: true })).status).toBe(200)
    expect((await change({ clearSecret: true })).body.channel).toMatchObject({ hasSecret: false, signRequests: false })
  })

  it("a throttled attempt records its request too", async () => {
    const w = world()
    w.deps.externalFetch = (async () => new Response(null, { status: 429 })) as unknown as typeof fetch
    const created = await addChannel(w, { preset: "datadog", headerValue: "dd-key" })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", title: "Failed", eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [created.body.channel.id] })
    await emitBackupOutcome(w.deps, TENANT_A, { status: "Failed", backupFolder: "backup-2026-10-17-010000", finishedAt: NOW.toISOString(), failures: 1, trigger: "scheduled" })
    expect(outboxOf(w.deps, TENANT_A)[0]).toMatchObject({ state: "pending", lastStatus: 429, sentAs: { preset: "datadog", host: "hooks.example.test", headerName: "DD-API-KEY" } })
  })

  it("shows a queued delivery as not sent yet", async () => {
    const w = world()
    const created = await addChannel(w, { preset: "datadog", headerValue: "dd-key" })
    await emit(w.deps, TENANT_A, sampleEnvelope(), { channelIds: [created.body.channel.id], deferFlush: true })
    const detail = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-delivery", deliveryId: outboxOf(w.deps, TENANT_A)[0]!.id })
    expect(detail.body.request).toMatchObject({ queued: true, rebuilt: false, preset: "datadog" })
  })

  it("still shows the request that was sent after a failed delivery is queued again", async () => {
    const w = world()
    w.deps.externalFetch = (async () => { throw new Error("offline") }) as unknown as typeof fetch
    const created = await addChannel(w, { preset: "datadog", headerValue: "dd-key" })
    await emit(w.deps, TENANT_A, sampleEnvelope(), { channelIds: [created.body.channel.id] })
    const entry = outboxOf(w.deps, TENANT_A)[0]!
    w.deps.records.update(DOMAINS.notificationOutbox, TENANT_A, entry.id, (value: OutboxRecord) => ({ ...value, attempts: 0, lastStatus: null }), { actor: null, reason: "test" })
    const detail = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-delivery", deliveryId: entry.id })
    expect(detail.body.request).toMatchObject({ queued: false, rebuilt: false, preset: "datadog" })
  })

  it("says when the names that were sent are left out of the view", async () => {
    const w = world()
    const created = await addChannel(w, { includeActor: true })
    const channelId = created.body.channel.id
    const envelope = { ...sampleEnvelope(), type: "intune.change" as const, items: [{ title: "Policy changed", actor: "admin@contoso.com" }] }
    await emit(w.deps, TENANT_A, envelope, { channelIds: [channelId] })
    const body = String(w.posts[0]!.init.body)
    expect(body).toContain("admin@contoso.com")
    const view = async () => (await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-delivery", deliveryId: outboxOf(w.deps, TENANT_A)[0]!.id })).body.request
    expect(await view()).toMatchObject({ body, redacted: false })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "update-channel", channelId, includeActor: false })
    const later = await view()
    expect(later.redacted).toBe(true)
    expect(later.body).not.toContain("admin@contoso.com")
  })

  it("previews the test event in the channel's format", async () => {
    const w = world()
    const created = await addChannel(w, { preset: "sumo", format: "cef" })
    const preview = await call(w.routes, PATH, { tenantId: TENANT_A, action: "preview-event", channelId: created.body.channel.id })
    expect(preview.status).toBe(200)
    expect(preview.body.format).toBe("cef")
    expect(preview.body.body.startsWith("CEF:0|UgurLabs|TenuVault|0.6.0|test|")).toBe(true)
  })

  it("a test send uses the chosen format", async () => {
    const w = world()
    const created = await addChannel(w, { preset: "datadog", headerValue: "dd-key" })
    const tested = await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: created.body.channel.id })
    expect(tested.status).toBe(200)
    expect(JSON.parse(String(w.posts[0]!.init.body))[0]).toMatchObject({ eventType: "test", test: true, ddsource: "tenuvault" })
  })

  it("Community still cannot add or test a webhook, preset or not", async () => {
    const w = world()
    const denied = await call(w.routes, PATH, { tenantId: TENANT_B, action: "add-channel", kind: "webhook", url: SECRET_URL, preset: "splunk-raw", headerValue: "tok" })
    expect(denied.status).toBe(402)
    const seeded = w.deps.records.create<ChannelRecord>(DOMAINS.notificationChannels, TENANT_B, { kind: "webhook", title: "Old", status: "enabled", summary: "", enabled: true, url: SECRET_URL, headerName: "DD-API-KEY", headerValue: "k", signRequests: false, preset: "datadog", format: "flat-json", recipients: [], lastDelivery: null, deliveries: [] }, { actor: null, reason: "seed" })
    const tested = await call(w.routes, PATH, { tenantId: TENANT_B, action: "test-channel", channelId: seeded.id })
    expect(tested.status).toBe(402)
    expect(w.posts).toHaveLength(0)
  })
})
