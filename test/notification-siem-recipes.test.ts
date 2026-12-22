import { describe, expect, it } from "vitest"
import { routes } from "../src/main/features/notifications"
import { buildEnvelope, canonicalJson } from "../src/shared/notifications/envelope"
import { validateHeader, validateWebhookUrl } from "../src/main/features/health-review/rules"
import { emit, signBody } from "../src/main/features/notifications/service"
import { call, fakeDeps, TENANT_A } from "./feature-helpers"

/**
 * The SIEM recipes in docs-site/src/content/docs/siem-webhooks.md rely on today's webhook
 * channel only: a public https URL, one static header and the one-line JSON envelope. These
 * tests pin the exact request each recipe produces. They run against a fake fetch, so they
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

/** One request as it leaves the app, with everything a recipe relies on. */
function request({ url, init }: { url: string; init: RequestInit }) {
  const body = String(init.body)
  return {
    url,
    method: init.method,
    redirect: init.redirect,
    headers: Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([name, value]) => [name.toLowerCase(), value])),
    lines: body.split(/\r\n|\r|\n/).length,
    event: JSON.parse(body),
  }
}

/** The channel of a recipe, its test request and a real alert delivered through the outbox. */
async function send(extra: Record<string, unknown>) {
  const w = world()
  const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", ...extra })
  expect(created.status).toBe(200)
  const tested = await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: created.body.channel.id })
  expect(tested.body.delivery.ok).toBe(true)
  const alert = buildEnvelope({ type: "backup.failed", severity: "critical", tenantId: TENANT_A, tenantName: "Contoso", occurredAt: NOW.toISOString(), naturalKey: "backup-2026-11-30", title: "Backup failed", summary: "The backup stopped.", details: [{ label: "Result", value: "Failed" }], source: "desktop" })
  expect(await emit(w.deps, TENANT_A, alert, { channelIds: [created.body.channel.id] })).toBe(1)
  expect(w.posts).toHaveLength(2)
  return { channel: created.body.channel, test: request(w.posts[0]!), alert: request(w.posts[1]!), body: String(w.posts[1]!.init.body), envelope: alert }
}

/** The whole expected request of a recipe. Anything added, dropped or renamed fails here. */
const expected = (url: string, headers: Record<string, string>, event: { eventId: string }) => ({
  url, method: "POST", redirect: "error", lines: 1, event,
  headers: { "content-type": "application/json", "x-tenuvault-event-id": event.eventId, ...headers },
})
const TEST_EVENT = { schema: "tenuvault.notification/v1", type: "test", test: true, source: "desktop", tenant: expect.objectContaining({ id: TENANT_A }) }

describe("SIEM recipes on the existing webhook channel", () => {
  it.each([
    ["Splunk HEC raw endpoint", "https://splunk.example.com:8088/services/collector/raw?channel=11111111-2222-4333-8444-555555555555&sourcetype=_json", "Authorization", "Splunk 00000000-0000-4000-8000-000000000000"],
    ["Sumo Logic presigned URL", "https://collectors.us2.sumologic.com/receiver/v1/http/EXAMPLETOKENEXAMPLETOKEN", undefined, undefined],
    ["Elastic Agent custom HTTP endpoint", "https://elastic-agent.example.com:8080/tenuvault", "X-Elastic-Secret", "shared-secret"],
  ])("%s: the exact request of a test and of an alert", async (_name, url, headerName, headerValue) => {
    const sent = await send({ url, headerName, headerValue })
    const secret: Record<string, string> = headerName ? { [headerName.toLowerCase()]: headerValue! } : {}
    expect(sent.alert).toEqual(expected(url, secret, sent.envelope))
    expect(sent.test).toEqual(expected(url, secret, { ...sent.test.event, eventId: expect.any(String) }))
    expect(sent.test.event).toMatchObject(TEST_EVENT)
    // The saved channel never shows the token, the path or the query.
    const shown = JSON.stringify(sent.channel)
    expect(shown).not.toContain(new URL(url).pathname)
    if (headerValue) expect(shown).not.toContain(headerValue)
  })

  it("signing sends the signature instead of the secret, so the recipes leave it off", async () => {
    const url = "https://elastic-agent.example.com:8080/tenuvault"
    // Signing never puts the secret on the wire, so it also wins over a header name.
    for (const headerName of [undefined, "X-Elastic-Secret"]) {
      const { alert, body, envelope } = await send({ url, headerName, headerValue: "shared-secret", signRequests: true })
      const timestamp = String(Math.floor(NOW.getTime() / 1000))
      expect(alert).toEqual(expected(url, { "x-tenuvault-timestamp": timestamp, "x-tenuvault-signature": signBody("shared-secret", Number(timestamp), body) }, envelope))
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

  it("keeps a worst-case event under the 250 KB the page names", () => {
    const long = (n: number) => "語".repeat(n)
    const envelope = buildEnvelope({
      type: "intune.change",
      severity: "warning",
      tenantId: TENANT_A,
      tenantName: long(300),
      occurredAt: NOW.toISOString(),
      naturalKey: "worst-case",
      title: long(400),
      summary: long(2000),
      details: Array.from({ length: 40 }, (_, index) => ({ label: long(200), value: long(1000) + index })),
      items: Array.from({ length: 40 }, (_, index) => ({
        title: long(500),
        detail: long(500),
        actor: long(300),
        at: NOW.toISOString(),
        change: { auditId: `audit-${index}`, changeType: "updated", category: "DeviceConfiguration", resourceId: TENANT_A, resourceName: long(300), resourceType: long(300), settings: Array.from({ length: 40 }, () => long(300)), settingsMore: 99 },
      })),
      source: "desktop",
    })
    const bytes = Buffer.byteLength(canonicalJson(envelope))
    expect(bytes).toBeLessThan(250_000)
    expect(envelope.items).toHaveLength(20)
    expect(envelope.details).toHaveLength(20)
  })
})
