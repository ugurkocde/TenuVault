import { readFileSync } from "node:fs"
import { join } from "node:path"
import { getCACertificates, rootCertificates } from "node:tls"
import { describe, expect, it } from "vitest"
import { buildEnvelope, type NotificationEnvelope } from "../src/shared/notifications/envelope"
import { escapeLeefValue, leefTime, toCef, toLeef, utf8Length } from "../src/shared/notifications/formats"
import {
  buildSyslogMessage,
  checkSyslogAddresses,
  classifyAddress,
  octetFrame,
  parseIpv6,
  parseSyslogHost,
  SYSLOG_MAX_BYTES,
  syslogHeader,
  syslogPri,
} from "../src/shared/notifications/syslog"
import { describeTlsError, parseCaPem, resolveSyslogTarget, trustStore, validateSyslogSettings, type SyslogLookup } from "../src/main/features/notifications/syslog"

const CA = readFileSync(join(__dirname, "fixtures", "syslog", "ca.pem"), "utf8")

function envelope(overrides: Partial<Parameters<typeof buildEnvelope>[0]> = {}): NotificationEnvelope {
  return buildEnvelope({
    type: "backup.failed",
    severity: "critical",
    tenantId: "11111111-1111-4111-8111-111111111111",
    tenantName: "Contoso",
    occurredAt: "2026-11-30T10:15:30.250Z",
    naturalKey: "job-1",
    title: "Backup failed for Contoso",
    summary: "The scheduled backup failed: 3 of 120 objects could not be read.",
    details: [{ label: "Failed", value: "3" }],
    items: [{ title: "Compliance policy | Windows", detail: "Read denied" }],
    source: "desktop",
    ...overrides,
  })
}

describe("RFC 5424 header and RFC 5425 framing", () => {
  it("maps severities to fixed syslog severities and builds PRI from the facility", () => {
    expect(syslogPri(16, "info")).toBe(134)
    expect(syslogPri(16, "warning")).toBe(132)
    expect(syslogPri(16, "critical")).toBe(130)
    expect(syslogPri(1, "critical")).toBe(10)
  })

  it("writes VERSION, an RFC 3339 UTC timestamp, NILVALUE PROCID and STRUCTURED-DATA, and the event type as MSGID", () => {
    expect(syslogHeader({ facility: 16, severity: "critical", occurredAt: "2026-11-30T11:15:30.250+01:00", hostname: "ADMIN-PC", appName: "TenuVault", msgId: "backup.failed" }))
      .toBe("<130>1 2026-11-30T10:15:30.250Z ADMIN-PC TenuVault - backup.failed - ")
  })

  it("uses the NILVALUE for an unusable host name and drops characters header fields may not hold", () => {
    expect(syslogHeader({ facility: 16, severity: "info", occurredAt: "+010000-01-01T00:00:00Z", hostname: "Büro PC", appName: "Tenu Vault", msgId: "test" }))
      .toBe("<134>1 - BroPC TenuVault - test - ")
    expect(syslogHeader({ facility: 16, severity: "info", occurredAt: "2026-11-30T10:00:00Z", hostname: null, appName: "TenuVault", msgId: "test" })).toContain(" - TenuVault - test - ")
  })

  it("counts octets, not characters, in MSG-LEN", () => {
    expect(octetFrame("abc")).toBe("3 abc")
    expect(octetFrame("Grüße")).toBe("7 Grüße")
    expect(octetFrame("✓ 🙂")).toBe("8 ✓ 🙂")
  })

  it("builds one message per event in the channel's format, with the frame's length in octets", () => {
    for (const format of ["cef", "leef-1.0", "leef-2.0"] as const) {
      const built = buildSyslogMessage(envelope({ title: "Sauvegarde échouée ✓" }), { facility: 16, appName: "TenuVault", format }, { hostname: "ADMIN-PC", deviceVersion: "0.6.0" })
      expect(built.message.startsWith("<130>1 2026-11-30T10:15:30.250Z ADMIN-PC TenuVault - backup.failed - ")).toBe(true)
      expect(built.message).toContain(format === "cef" ? " - CEF:0|UgurLabs|TenuVault|0.6.0|backup.failed|" : ` - LEEF:${format.slice(5)}|UgurLabs|TenuVault|0.6.0|backup.failed|`)
      expect(built.bytes).toBe(Buffer.byteLength(built.message, "utf8"))
      expect(built.frame).toBe(`${built.bytes} ${built.message}`)
    }
  })

  it("keeps a large event within the 4,096 byte cap, header included, and marks it truncated", () => {
    const items = Array.from({ length: 20 }, (_, index) => ({ title: `Policy ${index} ${"Ä".repeat(140)}`, detail: "x".repeat(150) }))
    const big = envelope({ items, moreCount: 400, summary: "S".repeat(1000), details: Array.from({ length: 20 }, (_, index) => ({ label: `Label ${index}`, value: "v".repeat(400) })) })
    for (const format of ["cef", "leef-1.0", "leef-2.0"] as const) {
      const built = buildSyslogMessage(big, { facility: 16, appName: "TenuVault", format }, { hostname: "H".repeat(255), deviceVersion: "0.6.0" })
      expect(SYSLOG_MAX_BYTES).toBe(4096)
      expect(built.bytes).toBeLessThanOrEqual(SYSLOG_MAX_BYTES)
      expect(Buffer.byteLength(built.message, "utf8")).toBeLessThanOrEqual(4096)
      expect(built.message).toMatch(format === "cef" ? /cs6=truncated/ : /truncated=true/)
      // The left out lines are counted, not silently dropped.
      expect(built.message).toMatch(/\(\+\d+ more\)/)
    }
  })
})

describe("LEEF", () => {
  it("writes a LEEF 1.0 header and tab separated attributes", () => {
    const line = toLeef(envelope(), { version: "1.0", deviceVersion: "0.6.0" })
    const [head, attributes] = [line.slice(0, line.indexOf("|devTime") + 1), line.slice(line.indexOf("devTime="))]
    expect(head).toBe("LEEF:1.0|UgurLabs|TenuVault|0.6.0|backup.failed|")
    const pairs = attributes.split("\t")
    expect(pairs).toContain("devTime=Nov 30 2026 10:15:30.250 GMT")
    expect(pairs).toContain("devTimeFormat=MMM dd yyyy HH:mm:ss.SSS z")
    expect(pairs).toContain("sev=9")
    expect(pairs).toContain("cat=backup")
    expect(pairs).toContain("tenantId=11111111-1111-4111-8111-111111111111")
    expect(pairs).toContain("tenantName=Contoso")
    expect(pairs).toContain("source=desktop")
    expect(pairs.some((pair) => pair.startsWith("eventId="))).toBe(true)
    // No actor in the envelope, so no user name.
    expect(pairs.some((pair) => pair.startsWith("usrName="))).toBe(false)
  })

  it("writes the LEEF 2.0 delimiter field and uses it between attributes", () => {
    const line = toLeef(envelope({ severity: "warning", type: "backup.warning" }), { version: "2.0", deviceVersion: "0.6.0" })
    expect(line.startsWith("LEEF:2.0|UgurLabs|TenuVault|0.6.0|backup.warning|^|devTime=")).toBe(true)
    expect(line).toContain("^sev=6^cat=backup^")
    expect(line).not.toContain("\t")
  })

  it("never lets a value break the header, the delimiter or the line", () => {
    const hostile = envelope({ title: "A|B^C\tD\nE=F\\G", tenantName: "Ten|ant" })
    const v1 = toLeef(hostile, { version: "1.0", deviceVersion: "1|0" })
    expect(v1.split("|")).toHaveLength(6)
    expect(v1).toContain("title=A¦B^C D E=F\\G\t")
    expect(v1).not.toContain("\n")
    const v2 = toLeef(hostile, { version: "2.0", deviceVersion: "1.0" })
    expect(v2).toContain("^title=A¦B C D E=F\\G^")
    expect(escapeLeefValue("a\r\nb\u0000c", "\t")).toBe("a b c")
  })

  it("sends the user name only when every listed change has the same opted in actor", () => {
    const one = envelope({ items: [{ title: "A", actor: "admin@contoso.test" }, { title: "B", actor: "admin@contoso.test" }] })
    expect(toLeef(one, { version: "1.0", deviceVersion: "1" })).toContain("\tusrName=admin@contoso.test\t")
    const two = envelope({ items: [{ title: "A", actor: "admin@contoso.test" }, { title: "B", actor: "other@contoso.test" }] })
    expect(toLeef(two, { version: "1.0", deviceVersion: "1" })).not.toContain("usrName=")
    // A change without an actor in the audit log must not become a user in the SIEM.
    const unknown = envelope({ items: [{ title: "A", actor: "unknown app" }] })
    expect(toLeef(unknown, { version: "1.0", deviceVersion: "1" })).not.toContain("usrName=")
    expect(toLeef(two, { version: "1.0", deviceVersion: "1" })).not.toContain("identSrc=")
  })

  it("marks test events and formats devTime in GMT", () => {
    expect(toLeef(envelope({ test: true }), { version: "1.0", deviceVersion: "1" })).toContain("\ttest=true")
    expect(leefTime("2026-01-05T03:04:05.006+02:00")).toBe("Jan 05 2026 01:04:05.006 GMT")
    expect(leefTime("nope")).toBeNull()
  })

  it("shrinks to the byte cap and says so", () => {
    const big = envelope({ items: Array.from({ length: 20 }, (_, index) => ({ title: `Item ${index} ${"é".repeat(200)}` })), summary: "Ü".repeat(1000) })
    const line = toLeef(big, { version: "1.0", deviceVersion: "1", maxBytes: 1500 })
    expect(utf8Length(line)).toBeLessThanOrEqual(1500)
    expect(line).toContain("\ttruncated=true")
    expect(toLeef(envelope(), { version: "1.0", deviceVersion: "1" })).not.toContain("truncated")
  })

  it("uses the same CEF line the webhook channel sends", () => {
    const event = envelope()
    const built = buildSyslogMessage(event, { facility: 16, appName: "TenuVault", format: "cef" }, { hostname: "PC", deviceVersion: "0.6.0" })
    expect(built.message.endsWith(toCef(event, { deviceVersion: "0.6.0", maxBytes: SYSLOG_MAX_BYTES - utf8Length("<130>1 2026-11-30T10:15:30.250Z PC TenuVault - backup.failed - ") }))).toBe(true)
  })
})

describe("syslog addresses", () => {
  it("parses host names and IP literals as written", () => {
    expect(parseSyslogHost("SIEM.Corp.Example.")).toEqual({ ok: true, host: "siem.corp.example", ip: null })
    expect(parseSyslogHost("10.1.2.3")).toEqual({ ok: true, host: "10.1.2.3", ip: 4 })
    expect(parseSyslogHost("[2001:DB8::1]")).toEqual({ ok: true, host: "2001:db8::1", ip: 6 })
    expect(parseSyslogHost("tls://siem.example")).toMatchObject({ ok: false })
    expect(parseSyslogHost("siem.example:6514")).toMatchObject({ ok: false, error: expect.stringMatching(/Port field/) })
    expect(parseSyslogHost("fe80::1%eth0")).toMatchObject({ ok: false, error: expect.stringMatching(/zone/) })
    expect(parseSyslogHost("bad_name.example")).toMatchObject({ ok: false })
    expect(parseSyslogHost("010.1.2.3")).toMatchObject({ ok: false })
    expect(parseSyslogHost("0x7f000001")).toMatchObject({ ok: false, error: expect.stringMatching(/four decimal numbers/) })
    expect(parseSyslogHost("10.1")).toMatchObject({ ok: false, error: expect.stringMatching(/four decimal numbers/) })
    expect(parseSyslogHost("2130706433")).toMatchObject({ ok: false })
    expect(parseSyslogHost("")).toMatchObject({ ok: false })
  })

  it("parses IPv6 forms, including embedded IPv4", () => {
    expect(parseIpv6("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
    expect(parseIpv6("::ffff:10.0.0.1")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x0a00, 0x0001])
    expect(parseIpv6("::10.0.0.1")).toEqual([0, 0, 0, 0, 0, 0, 0x0a00, 0x0001])
    expect(parseIpv6("1:2:3:4:5:6:7:8")).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(parseIpv6("1::2::3")).toBeNull()
    expect(parseIpv6("1:2:3:4:5:6:7:8:9")).toBeNull()
  })

  it.each([
    ["8.8.8.8", "public"], ["2606:4700::1111", "public"],
    ["10.0.0.5", "private"], ["172.16.4.4", "private"], ["192.168.1.10", "private"], ["127.0.0.1", "private"], ["100.64.0.1", "private"],
    ["::1", "private"], ["fd12:3456::1", "private"], ["::ffff:192.168.1.10", "private"], ["64:ff9b::10.0.0.1", "private"],
    ["169.254.169.254", "refused"], ["169.254.10.10", "refused"], ["::ffff:169.254.169.254", "refused"], ["fe80::1", "refused"], ["fd00:ec2::254", "refused"],
    ["0.0.0.0", "refused"], ["::", "refused"], ["224.0.0.1", "refused"], ["255.255.255.255", "refused"], ["ff02::1", "refused"],
    // Tunnels and special purpose IPv6 ranges, and 6to4 judged by the IPv4 address it carries.
    ["2001::1", "refused"], ["2001:2::1", "refused"], ["2001:10::1", "refused"], ["2001:20::1", "refused"], ["64:ff9b:1::a9fe:a9fe", "refused"], ["100::1", "refused"], ["fec0::1", "refused"],
    ["2002:a9fe:a9fe::1", "refused"], ["2002:0a00:0001::1", "private"], ["2002:0808:0808::1", "public"],
  ])("classifies %s as %s", (address, kind) => {
    expect(classifyAddress(address).kind).toBe(kind)
  })

  it("needs the confirmation for private addresses and refuses metadata and unspecified ones even with it", () => {
    expect(checkSyslogAddresses("10.0.0.5", ["10.0.0.5"], false)).toMatchObject({ ok: false, needsConfirmation: true, error: expect.stringMatching(/Allow a private network address/) })
    expect(checkSyslogAddresses("10.0.0.5", ["10.0.0.5"], true)).toEqual({ ok: true })
    expect(checkSyslogAddresses("169.254.169.254", ["169.254.169.254"], true)).toMatchObject({ ok: false, needsConfirmation: false })
    expect(checkSyslogAddresses("0.0.0.0", ["0.0.0.0"], true)).toMatchObject({ ok: false, needsConfirmation: false })
    expect(checkSyslogAddresses("siem.example", ["203.0.114.5"], false)).toEqual({ ok: true })
  })

  it("judges a host name by every address it resolves to", async () => {
    const lookup = (addresses: string[]): SyslogLookup => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))
    expect(await resolveSyslogTarget({ host: "siem.example", allowPrivate: false }, lookup(["198.51.99.7"]))).toMatchObject({ ok: true, address: "198.51.99.7" })
    expect(await resolveSyslogTarget({ host: "siem.example", allowPrivate: false }, lookup(["198.51.99.7", "10.0.0.9"]))).toMatchObject({ ok: false, code: "EADDRESS", needsConfirmation: true })
    expect(await resolveSyslogTarget({ host: "siem.corp", allowPrivate: true }, lookup(["fd00::9", "10.0.0.9"]))).toMatchObject({ ok: true, address: "10.0.0.9" })
    // A rebinding answer to the metadata address is refused even with the confirmation.
    expect(await resolveSyslogTarget({ host: "siem.corp", allowPrivate: true }, lookup(["169.254.169.254"]))).toMatchObject({ ok: false, retryable: false })
    expect(await resolveSyslogTarget({ host: "localhost", allowPrivate: false }, lookup(["127.0.0.1"]))).toMatchObject({ ok: false, needsConfirmation: true })
  })
})

describe("syslog settings on save", () => {
  const now = new Date("2026-11-30T12:00:00Z")
  const resolves = (address: string): SyslogLookup => async () => [{ address, family: 4 }]

  it("fills the defaults: port 6514, CEF, local0, TenuVault", async () => {
    const result = await validateSyslogSettings({ host: "siem.example" }, null, { now, lookup: resolves("198.51.99.7") })
    expect(result).toEqual({ ok: true, settings: { host: "siem.example", port: 6514, format: "cef", facility: 16, appName: "TenuVault", allowPrivate: false, caPem: null, caCertificates: [] } })
  })

  it("asks for the confirmation (409) when the name resolves to a private address, and saves with it", async () => {
    expect(await validateSyslogSettings({ host: "siem.corp" }, null, { now, lookup: resolves("10.2.3.4") })).toMatchObject({ ok: false, status: 409 })
    expect(await validateSyslogSettings({ host: "siem.corp", allowPrivate: true }, null, { now, lookup: resolves("10.2.3.4") })).toMatchObject({ ok: true })
    expect(await validateSyslogSettings({ host: "192.168.0.10" }, null, { now })).toMatchObject({ ok: false, status: 409 })
  })

  it("saves a name that does not resolve here, because every delivery checks again", async () => {
    const failing: SyslogLookup = async () => { throw new Error("ENOTFOUND") }
    expect(await validateSyslogSettings({ host: "siem.corp" }, null, { now, lookup: failing })).toMatchObject({ ok: true })
  })

  it("refuses bad ports, formats, facilities and app names", async () => {
    expect(await validateSyslogSettings({ host: "8.8.8.8", port: 70000 }, null, { now })).toMatchObject({ ok: false, status: 400 })
    expect(await validateSyslogSettings({ host: "8.8.8.8", format: "json" }, null, { now })).toMatchObject({ ok: false })
    expect(await validateSyslogSettings({ host: "8.8.8.8", facility: 0 }, null, { now })).toMatchObject({ ok: false })
    expect(await validateSyslogSettings({ host: "8.8.8.8", appName: "Tenu Vault" }, null, { now })).toMatchObject({ ok: false })
  })

  it("keeps stored values on edit unless they are changed, and clears the CA on request", async () => {
    const first = await validateSyslogSettings({ host: "8.8.8.8", format: "leef-2.0", caPem: CA }, null, { now })
    expect(first.ok && first.settings.caCertificates[0]?.subject).toMatch(/TenuVault Test Syslog CA/)
    const kept = await validateSyslogSettings({ port: 10514 }, first.ok ? first.settings : null, { now })
    expect(kept).toMatchObject({ ok: true, settings: { host: "8.8.8.8", port: 10514, format: "leef-2.0" } })
    expect(kept.ok && kept.settings.caPem).toContain("BEGIN CERTIFICATE")
    const cleared = await validateSyslogSettings({ clearCa: true }, kept.ok ? kept.settings : null, { now })
    expect(cleared).toMatchObject({ ok: true, settings: { caPem: null, caCertificates: [] } })
  })

  it("trusts this computer's certificate store with and without a CA certificate of the channel", () => {
    const system = getCACertificates("system")
    expect(trustStore(null)).toEqual(expect.arrayContaining([...rootCertificates.slice(0, 3), ...system]))
    expect(trustStore(CA)).toEqual([...trustStore(null), CA])
  })

  it("names no single user when some changes are not listed", () => {
    const items = [{ title: "Policy", actor: "alice@contoso.com" }]
    const line = (moreCount: number) => buildSyslogMessage({ ...envelope({ items }), moreCount }, { facility: 16, appName: "TenuVault", format: "leef-2.0" }, { hostname: "PC", deviceVersion: "1" }).message
    expect(line(0)).toContain("usrName=alice@contoso.com")
    expect(line(1)).not.toContain("usrName")
  })

  it("flags an event whose items were cut before the size limit was reached", () => {
    const event = envelope({ details: [], items: Array.from({ length: 20 }, (_, n) => ({ title: `${n} ${"p".repeat(190)}` })) })
    for (const [format, flag] of [["cef", "cs6=truncated"], ["leef-1.0", "truncated=true"], ["leef-2.0", "truncated=true"]] as const) {
      const built = buildSyslogMessage(event, { facility: 16, appName: "TenuVault", format }, { hostname: "PC", deviceVersion: "1" })
      expect(built.bytes).toBeLessThan(3_000)
      expect(built.message).toContain(flag)
    }
    expect(buildSyslogMessage(envelope(), { facility: 16, appName: "TenuVault", format: "leef-2.0" }, { hostname: "PC", deviceVersion: "1" }).message).not.toContain("truncated")
  })

  it("refuses cloud service addresses and special ranges in every form", () => {
    for (const address of ["168.63.129.16", "100.100.100.200", "::ffff:100.100.100.200", "::ffff:0:a9fe:a9fe", "::ffff:0:100.100.100.200", "192.0.0.8", "192.0.0.192", "192.88.99.1", "3fff:12::1", "5f00::1"]) expect(classifyAddress(address), address).toMatchObject({ kind: "refused" })
    expect(classifyAddress("::ffff:0:10.1.2.3")).toMatchObject({ kind: "private" })
    for (const address of ["168.63.129.17", "192.0.1.1", "3fff:1000::1"]) expect(classifyAddress(address), address).toEqual({ kind: "public" })
  })

  it("does not retry a certificate that cannot serve as a server certificate", () => {
    for (const code of ["INVALID_PURPOSE", "CERT_REVOKED", "UNABLE_TO_GET_CRL", "UNSPECIFIED", "EE_KEY_TOO_SMALL"]) expect(describeTlsError(Object.assign(new Error("bad"), { code }), { host: "siem.example", port: 6514, hasCa: true })).toMatchObject({ retryable: false, code })
    for (const code of ["ECONNRESET", "ECONNREFUSED", "ENETDOWN", "EAI_AGAIN", "UNKNOWN"]) expect(describeTlsError(Object.assign(new Error("net"), { code }), { host: "siem.example", port: 6514, hasCa: true }).retryable).toBe(true)
  })

  it("explains a missing client certificate with the error names of Electron and of Node", () => {
    for (const code of ["ERR_SSL_TLSV1_ALERT_CERTIFICATE_REQUIRED", "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED"]) {
      expect(describeTlsError(Object.assign(new Error("alert"), { code }), { host: "siem.example", port: 6514, hasCa: false })).toMatchObject({ retryable: false, error: expect.stringMatching(/client certificate/) })
    }
  })

  it("accepts CA certificates in PEM only and never a private key", () => {
    expect(parseCaPem(CA, now)).toMatchObject({ ok: true, certificates: [{ subject: expect.stringContaining("CN=TenuVault Test Syslog CA") }] })
    expect(parseCaPem(`${CA}\n${CA}`, now)).toMatchObject({ ok: true, certificates: [expect.anything(), expect.anything()] })
    expect(parseCaPem("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----", now)).toMatchObject({ ok: false, error: expect.stringMatching(/private key/) })
    expect(parseCaPem("hello", now)).toMatchObject({ ok: false, error: expect.stringMatching(/PEM/) })
    expect(parseCaPem("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", now)).toMatchObject({ ok: false })
    expect(parseCaPem(CA, new Date("2200-01-01T00:00:00Z"))).toMatchObject({ ok: false, error: expect.stringMatching(/expired/) })
    expect(parseCaPem(CA, new Date("2020-01-01T00:00:00Z"))).toMatchObject({ ok: false, error: expect.stringMatching(/not valid until/) })
    // The collector's own certificate pasted by mistake.
    expect(parseCaPem(readFileSync(join(__dirname, "fixtures", "syslog", "server.pem"), "utf8"), now)).toMatchObject({ ok: false, error: expect.stringMatching(/not a CA certificate/) })
    expect(parseCaPem(Array.from({ length: 11 }, () => CA).join("\n"), now)).toMatchObject({ ok: false, error: expect.stringMatching(/at most 10/) })
  })
})
