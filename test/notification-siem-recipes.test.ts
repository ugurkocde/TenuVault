import { describe, expect, it } from "vitest"
import { routes } from "../src/main/features/notifications"
import type { AuditChange } from "../src/shared/notifications/audit"
import { buildEnvelope, canonicalJson } from "../src/shared/notifications/envelope"
import { validateHeader, validateWebhookUrl } from "../src/main/features/health-review/rules"
import { emitChangeAlerts, signBody } from "../src/main/features/notifications/service"
import { call, fakeDeps, TENANT_A } from "./feature-helpers"

/**
 * The SIEM recipes in docs-site/src/content/docs/siem-webhooks.md rely on the presets of the
 * webhook channel. These tests pin the exact request each recipe produces. They run against a fake fetch, so they
 * prove the request shape, not that a vendor accepts it.
 */

const PATH = "/api/notifications"
const NOW = new Date("2026-11-30T12:00:00Z")

function world() {
  const posts: Array<{ url: string; init: RequestInit }> = []
  const deps = fakeDeps({
    plans: { [TENANT_A]: "pro" },
    now: () => NOW,
    externalFetch: (async (url: string, init: RequestInit) => {
      posts.push({ url, init })
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch,
  })
  return { deps, routes: routes(deps), posts }
}

/** One request as it leaves the app: everything a receiver sees, with the raw body. */
const request = ({ url, init }: { url: string; init: RequestInit }) => ({
  url,
  method: init.method,
  redirect: init.redirect,
  // Headers joins names that differ only in case, as the real request does.
  headers: Object.fromEntries(new Headers(init.headers)),
  body: init.body,
})

// The bytes a receiver gets, written out. A renamed, missing or added field fails here and has to be documented.
const ALERT_ID = "32cef8c542673f07479283e5c6198cecca445683a060290a8a3c0b1f99ff4bc5"
const ALERT_BODY = '{"details":[{"label":"Changes","value":"1"}],"eventId":"32cef8c542673f07479283e5c6198cecca445683a060290a8a3c0b1f99ff4bc5","items":[{"at":"2026-11-30T12:00:00.000Z","change":{"auditId":"audit-1","category":"DeviceConfiguration","changeType":"updated","resourceId":"policy-1","resourceName":"Baseline \\"A\\"","resourceType":"Windows10GeneralConfiguration","settings":["passwordRequired"]},"detail":"Windows10GeneralConfiguration","title":"Updated: Baseline \\"A\\""}],"moreCount":0,"occurredAt":"2026-11-30T12:00:00.000Z","schema":"tenuvault.notification/v1","severity":"info","source":"desktop","summary":"1 change in Intune (1 updated).","tenant":{"id":"11111111-1111-1111-1111-111111111111","name":"Tenant 1111"},"title":"Intune changes: Tenant 1111","type":"intune.change"}'
const TEST_ID = "481d324b7ddcfa58a17df29f36dd5a6a3c9f6a90b5c11157f2afff1913bf6867"
const TEST_BODY = '{"details":[{"label":"Channel","value":"SIEM"}],"eventId":"481d324b7ddcfa58a17df29f36dd5a6a3c9f6a90b5c11157f2afff1913bf6867","items":[],"moreCount":0,"occurredAt":"2026-11-30T12:00:00.000Z","schema":"tenuvault.notification/v1","severity":"info","source":"desktop","summary":"This is a test of the \\"SIEM\\" notification channel. No backup or policy needs attention.","tenant":{"id":"11111111-1111-1111-1111-111111111111","name":"Tenant 1111"},"test":true,"title":"TenuVault test notification","type":"test"}'

const FLAT_TEST = '{"detail_channel":"SIEM","eventId":"481d324b7ddcfa58a17df29f36dd5a6a3c9f6a90b5c11157f2afff1913bf6867","eventType":"test","itemCount":0,"items":"","moreCount":0,"occurredAt":"2026-11-30T12:00:00.000Z","schema":"tenuvault.notification.flat/v1","severity":"info","source":"desktop","summary":"This is a test of the \\"SIEM\\" notification channel. No backup or policy needs attention.","tenantId":"11111111-1111-1111-1111-111111111111","tenantName":"Tenant 1111","test":true,"title":"TenuVault test notification"}'
const FLAT_ALERT = '{"detail_changes":"1","eventId":"32cef8c542673f07479283e5c6198cecca445683a060290a8a3c0b1f99ff4bc5","eventType":"intune.change","itemCount":1,"items":"Updated: Baseline \\"A\\": Windows10GeneralConfiguration","moreCount":0,"occurredAt":"2026-11-30T12:00:00.000Z","schema":"tenuvault.notification.flat/v1","severity":"info","source":"desktop","summary":"1 change in Intune (1 updated).","tenantId":"11111111-1111-1111-1111-111111111111","tenantName":"Tenant 1111","test":false,"title":"Intune changes: Tenant 1111"}'
const DATADOG_TEST = '[{"ddsource":"tenuvault","ddtags":"tenant_id:11111111-1111-1111-1111-111111111111,event_type:test","detail_channel":"SIEM","eventId":"481d324b7ddcfa58a17df29f36dd5a6a3c9f6a90b5c11157f2afff1913bf6867","eventSource":"desktop","eventType":"test","itemCount":0,"items":"","message":"TenuVault test notification","moreCount":0,"occurredAt":"2026-11-30T12:00:00.000Z","schema":"tenuvault.notification.flat/v1","service":"tenuvault","severity":"info","summary":"This is a test of the \\"SIEM\\" notification channel. No backup or policy needs attention.","tenantId":"11111111-1111-1111-1111-111111111111","tenantName":"Tenant 1111","test":true,"title":"TenuVault test notification"}]'
const DATADOG_ALERT = '[{"ddsource":"tenuvault","ddtags":"tenant_id:11111111-1111-1111-1111-111111111111,event_type:intune.change","detail_changes":"1","eventId":"32cef8c542673f07479283e5c6198cecca445683a060290a8a3c0b1f99ff4bc5","eventSource":"desktop","eventType":"intune.change","itemCount":1,"items":"Updated: Baseline \\"A\\": Windows10GeneralConfiguration","message":"Intune changes: Tenant 1111","moreCount":0,"occurredAt":"2026-11-30T12:00:00.000Z","schema":"tenuvault.notification.flat/v1","service":"tenuvault","severity":"info","summary":"1 change in Intune (1 updated).","tenantId":"11111111-1111-1111-1111-111111111111","tenantName":"Tenant 1111","test":false,"title":"Intune changes: Tenant 1111"}]'

/** The channel of a recipe, its test request and a change alert as the app sends it. */
async function send(extra: Record<string, unknown>) {
  const w = world()
  const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", title: "SIEM", ...extra })
  expect(created.status).toBe(200)
  const tested = await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: created.body.channel.id })
  expect(tested.body.delivery.ok).toBe(true)
  // The whole way of a change alert: an alert in the app, a change from the audit log, the outbox.
  await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-rule", eventTypes: ["intune.change"], minSeverity: "info", channelIds: [created.body.channel.id] })
  const change: AuditChange = { auditId: "audit-1", at: NOW.toISOString(), category: "DeviceConfiguration", changeType: "updated", resourceName: "Baseline \"A\"", resourceType: "Windows10GeneralConfiguration", resourceId: "policy-1", actorUpn: "admin@contoso.example", actorAppId: null, actorAppName: null, activity: "Patch DeviceConfiguration", settings: ["passwordRequired"] }
  expect(await emitChangeAlerts(w.deps, TENANT_A, "intune", [change], {})).toBe(1)
  expect(w.posts).toHaveLength(2)
  return { channel: created.body.channel, test: request(w.posts[0]!), alert: request(w.posts[1]!) }
}

/** The whole expected request of a recipe. */
const expected = (url: string, headers: Record<string, string>, id: string, body: string) => ({
  url, method: "POST", redirect: "error", headers: { "content-type": "application/json", "x-tenuvault-event-id": id, ...headers }, body,
})

describe("SIEM recipes on the existing webhook channel", () => {
  it.each([
    ["Splunk HEC (raw)", "splunk-raw", "https://splunk.example.com:8088/services/collector/raw?sourcetype=tenuvault", "00000000-0000-4000-8000-000000000000", { authorization: "Splunk 00000000-0000-4000-8000-000000000000", "x-splunk-request-channel": TENANT_A }, FLAT_TEST, FLAT_ALERT],
    ["Datadog", "datadog", "https://http-intake.logs.datadoghq.eu/api/v2/logs", "dd-key", { "dd-api-key": "dd-key" }, DATADOG_TEST, DATADOG_ALERT],
    ["Sumo Logic presigned URL", "sumo", "https://collectors.us2.sumologic.com/receiver/v1/http/EXAMPLETOKENEXAMPLETOKEN", undefined, {}, FLAT_TEST, FLAT_ALERT],
    ["Elastic Agent", "elastic-agent", "https://elastic-agent.example.com:8080/tenuvault", "shared-secret", { "x-elastic-secret": "shared-secret" }, FLAT_TEST, FLAT_ALERT],
  ])("%s: the exact request of a test and of an alert", async (_name, preset, url, headerValue, secret, test, alert) => {
    const sent = await send({ url, preset, headerValue })
    expect(sent.alert).toEqual(expected(url, secret as Record<string, string>, ALERT_ID, alert))
    expect(sent.test).toEqual(expected(url, secret as Record<string, string>, TEST_ID, test))
    // The saved channel never shows the token, the path or the query.
    const shown = JSON.stringify(sent.channel)
    expect(shown).not.toContain(new URL(url).pathname)
    if (headerValue) expect(shown).not.toContain(headerValue)
  })

  it("Generic webhook: Standard JSON with a static header", async () => {
    const url = "https://siem.example.com/ingest?token=url-token"
    const sent = await send({ url, headerName: "X-Api-Key", headerValue: "shared-secret" })
    expect(sent.alert).toEqual(expected(url, { "x-api-key": "shared-secret" }, ALERT_ID, ALERT_BODY))
    expect(sent.test).toEqual(expected(url, { "x-api-key": "shared-secret" }, TEST_ID, TEST_BODY))
    expect(JSON.stringify(sent.channel)).not.toMatch(/ingest|shared-secret|url-token/)
  })

  it("signing sends the signature instead of the secret, for a generic webhook only", async () => {
    const url = "https://elastic-agent.example.com:8080/tenuvault"
    // Signing never puts the secret on the wire, so it also wins over a header name.
    for (const headerName of [undefined, "X-Elastic-Secret"]) {
      const { alert } = await send({ url, headerName, headerValue: "shared-secret", signRequests: true })
      const timestamp = String(Math.floor(NOW.getTime() / 1000))
      expect(alert).toEqual(expected(url, { "x-tenuvault-timestamp": timestamp, "x-tenuvault-signature": signBody("shared-secret", Number(timestamp), ALERT_BODY) }, ALERT_ID, ALERT_BODY))
    }
  })

  it("signs the timestamp, a dot and the raw body with HMAC-SHA256 (known vector)", () => {
    expect(signBody("shared-secret", 1796000000, '{"a":1}')).toBe("592f26f069439c3b57d5d60b766aad889ddfa6d3830f19f8bc1039968c1a7cb5")
  })

  it("keeps the event id for the same event", () => {
    const make = () => buildEnvelope({ type: "backup.failed", severity: "critical", tenantId: TENANT_A, occurredAt: NOW.toISOString(), naturalKey: "backup-2026-11-30", title: "t", summary: "s", source: "desktop" })
    expect(make().eventId).toBe(make().eventId)
  })

  it("accepts the header names and values the recipes need and refuses unsafe ones", () => {
    expect(validateHeader("Authorization", "Splunk 00000000-0000-4000-8000-000000000000")).toEqual({ ok: true })
    expect(validateHeader("X-Elastic-Secret", "abc")).toEqual({ ok: true })
    expect(validateHeader("Host", "evil.example")).toMatchObject({ ok: false })
    expect(validateHeader("Content-Type", "text/plain")).toMatchObject({ ok: false })
    expect(validateHeader("Authorization", "Splunk x\r\nX-Injected: 1")).toMatchObject({ ok: false })
    expect(validateHeader("Authorization", "x".repeat(2001))).toMatchObject({ ok: false })
    expect(validateHeader("Authorization", null)).toMatchObject({ ok: false })
  })

  it("accepts public vendor URLs with ports, paths and query strings, and refuses private targets", () => {
    for (const url of [
      "https://http-inputs-example.splunkcloud.com/services/collector/raw?sourcetype=_json",
      "https://splunk-hec.example.test:8088/services/collector/raw",
      "https://collectors.us2.sumologic.com/receiver/v1/http/EXAMPLETOKEN",
      "https://agent.example.test:8080/tenuvault",
    ]) expect(validateWebhookUrl(url)).toMatchObject({ ok: true })
    for (const url of ["http://splunk.example.test/raw", "https://10.0.0.5:8088/services/collector/raw", "https://192.168.1.20/hook", "https://localhost:8088/hook", "https://user:pass@splunk.example.test/raw", "https://169.254.169.254/hook"]) {
      expect(validateWebhookUrl(url)).toMatchObject({ ok: false })
    }
  })

  it("cannot build an event over the 1 MB the page names", () => {
    // Lone surrogates are the longest a character can get in JSON: six bytes each.
    const long = (n: number) => "\ud800".repeat(n)
    const envelope = buildEnvelope({
      type: "intune.change", severity: "warning", tenantId: TENANT_A, tenantName: long(5000), occurredAt: NOW.toISOString(), naturalKey: "worst-case",
      title: long(5000), summary: long(5000), source: "desktop",
      details: Array.from({ length: 40 }, () => ({ label: long(5000), value: long(5000) })),
      items: Array.from({ length: 40 }, () => ({
        title: long(5000), detail: long(5000), actor: long(5000), at: NOW.toISOString(),
        change: { auditId: long(5000), changeType: "updated", category: long(5000), resourceId: long(5000), resourceName: long(5000), resourceType: long(5000), settings: Array.from({ length: 40 }, () => long(5000)), settingsMore: 99 },
      })),
    })
    const bytes = Buffer.byteLength(canonicalJson(envelope))
    expect(bytes).toBeGreaterThan(300_000)
    expect(bytes).toBeLessThan(1_000_000)
    expect(envelope.items).toHaveLength(20)
    expect(envelope.details).toHaveLength(20)
  })
})
