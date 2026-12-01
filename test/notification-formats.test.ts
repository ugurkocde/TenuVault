import { describe, expect, it } from "vitest"
import { buildEnvelope, canonicalJson, type NotificationEnvelope } from "../src/shared/notifications/envelope"
import {
  CEF_SEVERITY,
  cutText,
  datadogBody,
  detailSlug,
  escapeCefHeader,
  escapeCefValue,
  flatJsonBody,
  itemsText,
  toCef,
  toDatadogLog,
  toFlatJson,
  utf8Length,
  webhookBody,
} from "../src/shared/notifications/formats"
import { channelFormat, secretHeaderValue, WEBHOOK_PRESET_INFO, WEBHOOK_PRESETS } from "../src/shared/notifications/webhook-presets"
import fixture from "./fixtures/notifications/formats.json"

const TENANT = "11111111-1111-1111-1111-111111111111"

function envelope(overrides: Partial<NotificationEnvelope> = {}): NotificationEnvelope {
  return {
    ...buildEnvelope({ type: "backup.failed", severity: "critical", tenantId: TENANT, tenantName: "Contoso", occurredAt: "2026-10-17T01:00:00Z", naturalKey: "k", title: "Backup failed: Contoso", summary: "Open TenuVault.", details: [{ label: "Result", value: "Failed" }], source: "desktop" }),
    ...overrides,
  }
}

/** Splits a CEF line into its seven header fields and the extension, honouring \| escapes. */
function parseCef(line: string): { header: string[]; extension: Record<string, string> } {
  const header: string[] = []
  let current = ""
  let index = 0
  while (header.length < 7) {
    const char = line[index++]!
    if (char === "\\") { current += line[index++]!; continue }
    if (char === "|") { header.push(current); current = ""; continue }
    current += char
  }
  const rest = line.slice(index)
  const extension: Record<string, string> = {}
  // Keys are word characters before an unescaped "="; values run to the next " key=".
  const pattern = /(?:^| )([A-Za-z0-9]+)=((?:\\.|[^\\])*?)(?= [A-Za-z0-9]+=|$)/g
  for (const match of rest.matchAll(pattern)) {
    extension[match[1]!] = match[2]!.replace(/\\(.)/g, (_, escaped: string) => (escaped === "n" ? "\n" : escaped === "r" ? "\r" : escaped))
  }
  return { header, extension }
}

describe("webhook body formats", () => {
  it("envelope-v1 is the canonical envelope, byte for byte", () => {
    const event = envelope()
    expect(webhookBody(event, { format: "envelope-v1", deviceVersion: "0.6.0" })).toEqual({ body: canonicalJson(event), contentType: "application/json" })
  })

  it("flat JSON has the documented keys and no nested values", () => {
    const event = envelope({ items: [{ title: "One", detail: "d", actor: "a@contoso.example" }, { title: "Two" }], moreCount: 3 })
    const flat = toFlatJson(event)
    expect(Object.keys(flat).sort()).toEqual(["detail_result", "eventId", "eventType", "itemCount", "items", "moreCount", "occurredAt", "schema", "severity", "source", "summary", "tenantId", "tenantName", "test", "title"])
    expect(flat).toMatchObject({ schema: "tenuvault.notification.flat/v1", eventType: "backup.failed", occurredAt: "2026-10-17T01:00:00.000Z", tenantName: "Contoso", test: false, itemCount: 2, moreCount: 3, items: "One: d (by a@contoso.example); Two (+3 more)", detail_result: "Failed" })
    for (const value of Object.values(flat)) expect(typeof value === "object" && value !== null).toBe(false)
    expect(flatJsonBody(event)).toBe(canonicalJson(flat))
  })

  it("flat JSON never adds fields outside the envelope", () => {
    const event = envelope()
    const text = flatJsonBody(event)
    const envelopeStrings = new Set(JSON.stringify(event).match(/"[^"]*"/g))
    // Every string is an envelope string, except the schema id and the time in ISO form.
    for (const [key, value] of Object.entries(toFlatJson(event))) if (typeof value === "string" && key !== "schema" && key !== "occurredAt" && value !== "") expect(envelopeStrings.has(JSON.stringify(value))).toBe(true)
    expect(text).not.toContain("change")
  })

  it("detail keys are slugs, unique and bounded", () => {
    expect(detailSlug("Policies saved")).toBe("policies_saved")
    expect(detailSlug("Threshold (hours)")).toBe("threshold_hours")
    expect(detailSlug("!!!")).toBe("value")
    expect(detailSlug("x".repeat(80))).toHaveLength(40)
    const flat = toFlatJson(envelope({ details: [{ label: "Result", value: "a" }, { label: "result", value: "b" }, { label: "RESULT!", value: "c" }] }))
    expect(flat).toMatchObject({ detail_result: "a", detail_result_2: "b", detail_result_3: "c" })
  })

  it("items text keeps whole lines and counts the rest", () => {
    const items = Array.from({ length: 5 }, (_, i) => ({ title: `Item ${i} ${"x".repeat(20)}` }))
    const text = itemsText(items, 10, 80)
    expect(text.length).toBeLessThanOrEqual(80)
    expect(text).toMatch(/\(\+\d+ more\)$/)
    expect(itemsText([], 4, 80)).toBe("(+4 more)")
    expect(itemsText([], 0, 80)).toBe("")
    expect(itemsText([{ title: "y".repeat(200) }], 0, 50)).toHaveLength(50)
  })

  it("cutText never splits a surrogate pair", () => {
    expect(cutText("ab😀cd", 3)).toBe("ab")
    expect(cutText("ab😀cd", 4)).toBe("ab😀")
  })

  it("Datadog wraps the flat log with reserved attributes in an array of one", () => {
    const event = envelope()
    const log = toDatadogLog(event)
    expect(log).toMatchObject({ ddsource: "tenuvault", service: "tenuvault", ddtags: `tenant_id:${TENANT},event_type:backup.failed`, message: "Backup failed: Contoso", severity: "critical" })
    const parsed = JSON.parse(datadogBody(event)) as unknown[]
    expect(parsed).toHaveLength(1)
    expect(parsed[0]).toEqual(log)
  })
})

describe("CEF", () => {
  it("builds the header and maps severity info 3, warning 6, critical 9", () => {
    expect(CEF_SEVERITY).toEqual({ info: 3, warning: 6, critical: 9 })
    const { header, extension } = parseCef(toCef(envelope(), { deviceVersion: "0.6.0" }))
    expect(header).toEqual(["CEF:0", "UgurLabs", "TenuVault", "0.6.0", "backup.failed", "Backup failed: Contoso", "9"])
    expect(extension).toMatchObject({ rt: String(Date.parse("2026-10-17T01:00:00Z")), cat: "backup", msg: "Open TenuVault.", cs1Label: "Tenant ID", cs1: TENANT, cs2: "Contoso", cs3: "desktop", cs4: "Result: Failed" })
    expect(extension.externalId).toMatch(/^[0-9a-f]{64}$/)
  })

  it.each([
    ["pipe", "a|b", "a\\|b", "a|b"],
    ["backslash", "a\\b", "a\\\\b", "a\\\\b"],
    ["equals", "a=b", "a=b", "a\\=b"],
    ["newline", "a\nb", "a b", "a\\nb"],
    ["crlf", "a\r\nb", "a b", "a\\nb"],
    ["carriage return", "a\rb", "a b", "a\\rb"],
    ["tab and controls", "a\tb\u0001c", "a b c", "a b c"],
    ["unicode", "Ünïcödé 日本 😀", "Ünïcödé 日本 😀", "Ünïcödé 日本 😀"],
    ["empty", "", "", ""],
    ["escape lookalike", "\\|\\=", "\\\\\\|\\\\=", "\\\\|\\\\\\="],
  ])("escapes %s in header and extension", (_name, raw, header, value) => {
    expect(escapeCefHeader(raw)).toBe(header)
    expect(escapeCefValue(raw)).toBe(value)
  })

  it("round trips hostile text through a CEF parser", () => {
    const hostile = "x | y = z \\ w\nnext cs1=evil"
    const line = toCef(envelope({ title: hostile, summary: hostile, tenant: { id: TENANT, name: hostile } }), { deviceVersion: "1|2" })
    expect(line.split("\n")).toHaveLength(1)
    const { header, extension } = parseCef(line)
    expect(header[3]).toBe("1|2")
    expect(header[5]).toBe(hostile.replace("\n", " "))
    expect(extension.msg).toBe(hostile)
    expect(extension.cs2).toBe(hostile)
    expect(extension.cs1).toBe(TENANT)
  })

  it("leaves rt out when the time does not parse, and flags tests", () => {
    const { extension } = parseCef(toCef(envelope({ occurredAt: "never", test: true }), { deviceVersion: "0.6.0" }))
    expect(extension.rt).toBeUndefined()
    expect(extension.cs6).toBe("test")
  })

  it("caps the line in UTF-8 bytes, shrinking items, details, summary, then title", () => {
    const big = envelope({
      title: `T ${"Ö".repeat(190)}`,
      summary: "€".repeat(1000),
      details: Array.from({ length: 20 }, (_, i) => ({ label: `L${i}`, value: "v=".repeat(240) })),
      items: Array.from({ length: 20 }, (_, i) => ({ title: `Item ${i} ${"ä".repeat(280)}` })),
      moreCount: 5,
    })
    for (const max of [undefined, 1024, 2000, 8000, 50, 100_000]) {
      const line = toCef(big, { deviceVersion: "0.6.0", maxBytes: max })
      const cap = Math.min(8000, Math.max(1024, max ?? 4096))
      expect(utf8Length(line)).toBeLessThanOrEqual(cap)
      const { extension } = parseCef(line)
      expect(extension.cs6).toBe("truncated")
      expect(extension.cnt).toBe("25")
      // Never a dangling escape: the line parses and no value ends in a lone backslash.
      expect(line).not.toMatch(/(^|[^\\])(\\\\)*\\ /)
    }
    const small = toCef(big, { deviceVersion: "0.6.0", maxBytes: 1024 })
    expect(parseCef(small).extension.cs4).toBeUndefined()
    expect(parseCef(small).extension.msg).toMatch(/€\.\.\.$/)
  })

  it("does not flag a line that fits", () => {
    expect(parseCef(toCef(envelope(), { deviceVersion: "0.6.0" })).extension.cs6).toBeUndefined()
  })

  it("is sent as text/plain", () => {
    expect(webhookBody(envelope(), { format: "cef", deviceVersion: "0.6.0" }).contentType).toBe("text/plain; charset=utf-8")
  })
})

describe("shared format fixture", () => {
  it.each(fixture.cases.map((entry) => [entry.name, entry] as const))("TypeScript builds the golden bodies for %s", (_name, entry) => {
    const event = entry.envelope as unknown as NotificationEnvelope
    expect(flatJsonBody(event)).toBe(entry.expected.flat)
    expect(datadogBody(event)).toBe(entry.expected.datadog)
    expect(toCef(event, { deviceVersion: fixture.deviceVersion, maxBytes: (entry as { maxBytes?: number }).maxBytes })).toBe(entry.expected.cef)
  })
})

describe("webhook presets", () => {
  it("never hold a secret and list a default format", () => {
    for (const id of WEBHOOK_PRESETS) {
      const info = WEBHOOK_PRESET_INFO[id]
      expect(info.formats.length).toBeGreaterThan(0)
      expect(JSON.stringify(info)).not.toMatch(/(token|key)=|Bearer /i)
    }
  })

  it("channels saved before presets read as a generic standard JSON webhook", () => {
    expect(channelFormat({})).toEqual({ format: "envelope-v1", preset: "generic" })
    expect(channelFormat({ format: "nonsense", preset: "nonsense" })).toEqual({ format: "envelope-v1", preset: "generic" })
    expect(channelFormat({ preset: "datadog" })).toEqual({ format: "flat-json", preset: "datadog" })
    expect(channelFormat({ preset: "datadog", format: "cef" })).toEqual({ format: "flat-json", preset: "datadog" })
    expect(channelFormat({ preset: "splunk-raw", format: "cef" })).toEqual({ format: "cef", preset: "splunk-raw" })
  })

  it("Splunk gets its scheme in front of the bare token, once", () => {
    expect(secretHeaderValue("splunk-raw", "abc")).toBe("Splunk abc")
    expect(secretHeaderValue("splunk-raw", "Splunk abc")).toBe("Splunk abc")
    expect(secretHeaderValue("datadog", "abc")).toBe("abc")
  })
})
