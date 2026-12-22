import { describe, expect, it } from "vitest"
import { routes } from "../src/main/features/notifications"
import { buildEnvelope, canonicalJson } from "../src/shared/notifications/envelope"
import { validateHeader, validateWebhookUrl } from "../src/main/features/health-review/rules"
import { signBody } from "../src/main/features/notifications/service"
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

async function sendTest(extra: Record<string, unknown>) {
  const w = world()
  const created = await call(w.routes, PATH, { tenantId: TENANT_A, action: "add-channel", kind: "webhook", ...extra })
  expect(created.status).toBe(200)
  const tested = await call(w.routes, PATH, { tenantId: TENANT_A, action: "test-channel", channelId: created.body.channel.id })
  expect(tested.status).toBe(200)
  expect(tested.body.delivery.ok).toBe(true)
  expect(w.posts).toHaveLength(1)
  const post = w.posts[0]!
  return { post, channel: created.body.channel, headers: post.init.headers as Record<string, string>, body: String(post.init.body) }
}

describe("SIEM recipes on the existing webhook channel", () => {
  it("Splunk HEC raw endpoint: Authorization header, one-line JSON body, token and query string kept", async () => {
    const url = "https://http-inputs-example.splunkcloud.com/services/collector/raw?sourcetype=_json"
    const { post, headers, body, channel } = await sendTest({ url, headerName: "Authorization", headerValue: "Splunk 00000000-0000-4000-8000-000000000000" })
    expect(post.url).toBe(url)
    expect(post.init.method).toBe("POST")
    expect(post.init.redirect).toBe("error")
    expect(headers.Authorization).toBe("Splunk 00000000-0000-4000-8000-000000000000")
    expect(headers["content-type"]).toBe("application/json")
    // /services/collector/raw takes the body as the event; one line keeps it one event.
    expect(body).not.toMatch(/[\r\n]/)
    expect(JSON.parse(body)).toMatchObject({ schema: "tenuvault.notification/v1", type: "test", test: true, source: "desktop" })
    expect(JSON.stringify(channel)).not.toContain("00000000-0000-4000-8000-000000000000")
    expect(JSON.stringify(channel)).not.toContain("sourcetype")
    // The recipe says to leave signing off: Splunk gets the token header and no signature headers.
    expect(headers["x-tenuvault-signature"]).toBeUndefined()
    expect(headers["x-tenuvault-timestamp"]).toBeUndefined()
  })

  it("Sumo Logic HTTP source: the URL is the credential and no header is needed", async () => {
    const url = "https://collectors.us2.sumologic.com/receiver/v1/http/EXAMPLETOKENEXAMPLETOKEN"
    const { post, headers, body, channel } = await sendTest({ url })
    expect(post.url).toBe(url)
    expect(Object.keys(headers).filter((name) => !name.startsWith("x-tenuvault-") && name !== "content-type")).toEqual([])
    expect(JSON.parse(body).schema).toBe("tenuvault.notification/v1")
    // The saved channel view never shows the secret path.
    expect(JSON.stringify(channel)).not.toContain("EXAMPLETOKEN")
    expect(channel.urlHost).toBe("collectors.us2.sumologic.com")
  })

  it("Elastic Agent custom HTTP endpoint: a static secret header, signing off the wire", async () => {
    const url = "https://agent.example.test:8080/tenuvault"
    const secretHeader = await sendTest({ url, headerName: "X-Elastic-Secret", headerValue: "shared-secret" })
    expect(secretHeader.headers["X-Elastic-Secret"]).toBe("shared-secret")
    expect(secretHeader.headers["x-tenuvault-signature"]).toBeUndefined()

    // Signing with no header name keeps the shared secret off the wire (docs: "Sign requests").
    const signed = await sendTest({ url, headerValue: "shared-secret", signRequests: true })
    expect(Object.values(signed.headers)).not.toContain("shared-secret")
    const timestamp = Number(signed.headers["x-tenuvault-timestamp"])
    expect(signed.headers["x-tenuvault-signature"]).toBe(signBody("shared-secret", timestamp, signed.body))

    // Signing never puts the secret on the wire, so it wins over a header name (docs: "Do not turn on HMAC").
    const both = await sendTest({ url, headerName: "X-Elastic-Secret", headerValue: "shared-secret", signRequests: true })
    expect(Object.values(both.headers)).not.toContain("shared-secret")
    expect(both.headers["x-tenuvault-signature"]).toMatch(/^[0-9a-f]{64}$/)
  })

  it("signs the timestamp, a dot and the raw body with HMAC-SHA256 (known vector)", () => {
    expect(signBody("shared-secret", 1796000000, '{"a":1}')).toBe("592f26f069439c3b57d5d60b766aad889ddfa6d3830f19f8bc1039968c1a7cb5")
  })

  it("sends the event id header matching the body, and the id is stable for the same event", async () => {
    const one = await sendTest({ url: "https://hooks.example.test/a", headerName: "Authorization", headerValue: "Splunk x" })
    expect(one.headers["x-tenuvault-event-id"]).toBe(JSON.parse(one.body).eventId)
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

  it("keeps a worst-case event under 1 MB", () => {
    const long = (n: number) => "é".repeat(n)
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
    // Splunk Cloud publishes no limit (keep batches under 1 MB); Sumo recommends 100 KB to 1 MB per request.
    // The caps in envelope.ts count characters, so 3-byte characters could add about half again; still far below 1 MB.
    expect(bytes).toBeLessThan(1_000_000)
    expect(envelope.items).toHaveLength(20)
    expect(envelope.details).toHaveLength(20)
  })
})
