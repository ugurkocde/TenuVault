import type { NotificationEnvelope, NotificationSeverity } from "./envelope"
import { toCef, toLeef, utf8Length } from "./formats"

/**
 * Syslog over TLS, the parts without a network: settings, the address rules, the RFC 5424
 * message and its RFC 5425 octet counted frame. Shared by the main process, which sends, and
 * the renderer, which shows what is sent.
 *
 * RFC 5424 (The Syslog Protocol): HEADER = PRI VERSION SP TIMESTAMP SP HOSTNAME SP APP-NAME SP
 * PROCID SP MSGID, then STRUCTURED-DATA and MSG. RFC 5425 (TLS Transport Mapping for Syslog):
 * one frame is MSG-LEN SP SYSLOG-MSG, with MSG-LEN the octet count of SYSLOG-MSG, on port 6514.
 */

export const SYSLOG_DEFAULT_PORT = 6514

export const SYSLOG_FORMATS = ["cef", "leef-1.0", "leef-2.0"] as const
export type SyslogFormat = (typeof SYSLOG_FORMATS)[number]

export const SYSLOG_FORMAT_LABELS: Record<SyslogFormat, string> = {
  cef: "CEF (ArcSight and most SIEMs)",
  "leef-1.0": "LEEF 1.0 (QRadar)",
  "leef-2.0": "LEEF 2.0 (QRadar)",
}

/** Facilities an admin can pick: the eight local use facilities, plus user and log audit. */
export const SYSLOG_FACILITIES: ReadonlyArray<{ code: number; name: string }> = [
  ...Array.from({ length: 8 }, (_, index) => ({ code: 16 + index, name: `local${index}` })),
  { code: 1, name: "user" },
  { code: 13, name: "log audit" },
]
export const SYSLOG_DEFAULT_FACILITY = 16

/** The fixed map from event severity to syslog severity: info 6 (Informational), warning 4 (Warning), critical 2 (Critical). */
export const SYSLOG_SEVERITY: Record<NotificationSeverity, number> = { info: 6, warning: 4, critical: 2 }

export const SYSLOG_DEFAULT_APP_NAME = "TenuVault"

/**
 * The hard cap of one syslog message (header and MSG) in UTF-8 bytes. RFC 5425 receivers must
 * take 2048 octets and should take 8192, but QRadar's TCP syslog log sources default to a
 * maximum payload of 4,096 bytes (IBM documentation, not checked against a live QRadar), so an
 * event is shortened to fit 4,096 and the docs say how to raise the log source's limit.
 */
export const SYSLOG_MAX_BYTES = 4096

/** A syslog channel as stored. No secret: the CA certificate is public data. */
export interface SyslogSettings {
  /** A DNS name or an IP address, as the admin wrote it (IPv6 without brackets). */
  host: string
  port: number
  format: SyslogFormat
  facility: number
  appName: string
  /** The admin confirmed that the collector may be on a private network address. */
  allowPrivate: boolean
  /** Extra trusted CA certificates (PEM), on top of the system store. */
  caPem: string | null
  /** What the renderer may show of caPem: the subjects and expiry, never the PEM itself. */
  caCertificates: SyslogCaSummary[]
}

export interface SyslogCaSummary {
  subject: string
  notAfter: string
  fingerprint: string
}

/** The settings the renderer sees. */
export type PublicSyslogSettings = Omit<SyslogSettings, "caPem">

export function publicSyslogSettings(settings: SyslogSettings): PublicSyslogSettings {
  const { caPem: _caPem, ...rest } = settings
  return rest
}

export function isSyslogFormat(value: unknown): value is SyslogFormat {
  return typeof value === "string" && (SYSLOG_FORMATS as readonly string[]).includes(value)
}

export function isSyslogFacility(value: unknown): value is number {
  return typeof value === "number" && SYSLOG_FACILITIES.some((facility) => facility.code === value)
}

/** An APP-NAME is 1 to 48 printable US-ASCII characters without spaces (RFC 5424 section 6.2.5). */
export function isAppName(value: string): boolean {
  return /^[!-~]{1,48}$/.test(value)
}

// Addresses ------------------------------------------------------------------------------------

/** "ipv4" or "ipv6" for an IP literal, else null. IPv6 may come in brackets. */
export function ipVersion(value: string): 4 | 6 | null {
  if (parseIpv4(value)) return 4
  if (parseIpv6(stripBrackets(value))) return 6
  return null
}

function stripBrackets(value: string): string {
  return value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value
}

/** Four octets of a strict dotted quad, or null. Shortened, octal and hex forms are not addresses here. */
export function parseIpv4(value: string): number[] | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return null
  const parts = value.split(".")
  if (parts.some((part) => part.length > 1 && part.startsWith("0"))) return null
  const octets = parts.map(Number)
  return octets.some((octet) => octet > 255) ? null : octets
}

/** Eight 16 bit groups of an IPv6 address (embedded IPv4 allowed, no zone id), or null. */
export function parseIpv6(value: string): number[] | null {
  if (!value.includes(":") || !/^[0-9A-Fa-f:.]+$/.test(value)) return null
  let text = value
  let tail: number[] = []
  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":")
    const v4 = parseIpv4(text.slice(lastColon + 1))
    if (!v4) return null
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!]
    // "::ffff:1.2.3.4" leaves "::ffff", "::1.2.3.4" leaves "::".
    text = text.slice(0, lastColon + 1)
    if (!text.endsWith("::")) text = text.slice(0, -1)
  }
  const halves = text.split("::")
  if (halves.length > 2) return null
  const groups = (part: string) => (part ? part.split(":") : [])
  const head = groups(halves[0]!)
  const rest = halves.length === 2 ? groups(halves[1]!) : []
  if ([...head, ...rest].some((entry) => !/^[0-9A-Fa-f]{1,4}$/.test(entry))) return null
  const known = head.length + rest.length + tail.length
  if (halves.length === 1 ? known !== 8 : known > 7) return null
  const zeros = halves.length === 2 ? Array.from({ length: 8 - known }, () => 0) : []
  return [...head.map((entry) => parseInt(entry, 16)), ...zeros, ...rest.map((entry) => parseInt(entry, 16)), ...tail]
}

/**
 * Where an address points, for the syslog address rule:
 * - "public": allowed.
 * - "private": loopback, RFC 1918, CGNAT, unique local IPv6. Allowed only with the channel's
 *   private address confirmation, because collectors normally sit inside the network.
 * - "refused": never allowed. Unspecified, link-local (169.254.0.0/16 holds cloud metadata
 *   services, fe80::/10 has no stable address), multicast, broadcast and reserved ranges.
 */
export type AddressClass = { kind: "public" } | { kind: "private"; label: string } | { kind: "refused"; reason: string }

export function classifyAddress(address: string): AddressClass {
  const v4 = parseIpv4(address)
  if (v4) return classifyIpv4(v4)
  const v6 = parseIpv6(stripBrackets(address))
  if (!v6) return { kind: "refused", reason: `${address} is not an IP address.` }
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible forms are judged as the IPv4 address they carry.
  if (v6.slice(0, 5).every((group) => group === 0) && (v6[5] === 0xffff || (v6[5] === 0 && (v6[6]! > 0 || v6[7]! > 1)))) {
    return classifyIpv4([v6[6]! >> 8, v6[6]! & 255, v6[7]! >> 8, v6[7]! & 255])
  }
  // The IPv4-translated form (::ffff:0:a.b.c.d) reaches the same address through a translator.
  if (v6.slice(0, 4).every((group) => group === 0) && v6[4] === 0xffff && v6[5] === 0) return classifyIpv4([v6[6]! >> 8, v6[6]! & 255, v6[7]! >> 8, v6[7]! & 255])
  if (v6.every((group) => group === 0)) return { kind: "refused", reason: "The unspecified address (::) is not a collector." }
  if (v6.slice(0, 7).every((group) => group === 0) && v6[7] === 1) return { kind: "private", label: "this computer (loopback)" }
  const first = v6[0]!
  if ((first & 0xffc0) === 0xfe80) return { kind: "refused", reason: "Link-local addresses (fe80::/10) are not allowed. Use the collector's routable address or its DNS name." }
  if ((first & 0xff00) === 0xff00) return { kind: "refused", reason: "Multicast addresses are not collectors." }
  // NAT64 (64:ff9b::/96) carries an IPv4 address too.
  if (first === 0x64 && v6[1] === 0xff9b && v6.slice(2, 6).every((group) => group === 0)) return classifyIpv4([v6[6]! >> 8, v6[6]! & 255, v6[7]! >> 8, v6[7]! & 255])
  if ((first & 0xfe00) === 0xfc00) {
    // fd00:ec2::254 is the AWS instance metadata service over IPv6.
    if (first === 0xfd00 && v6[1] === 0x0ec2 && v6.slice(2, 7).every((group) => group === 0) && v6[7] === 0x254) return { kind: "refused", reason: "Cloud metadata addresses are never allowed." }
    return { kind: "private", label: "a private network (unique local IPv6)" }
  }
  if ((first === 0x2001 && v6[1] === 0x0db8) || (first === 0x3fff && v6[1]! < 0x1000)) return { kind: "refused", reason: "Documentation addresses are not collectors." }
  // 6to4 (2002::/16) carries an IPv4 address in its second and third groups.
  if (first === 0x2002) return classifyIpv4([v6[1]! >> 8, v6[1]! & 255, v6[2]! >> 8, v6[2]! & 255])
  // Tunnels and special purpose ranges that can reach addresses this rule cannot see: Teredo
  // (2001::/32), benchmarking (2001:2::/48), ORCHID (2001:10::/28, 2001:20::/28), local use
  // NAT64 (64:ff9b:1::/48), discard (100::/64), segment routing (5f00::/16) and the deprecated
  // site-local range (fec0::/10).
  const special =
    (first === 0x2001 && (v6[1] === 0 || (v6[1] === 2 && v6[2] === 0) || (v6[1]! & 0xfff0) === 0x10 || (v6[1]! & 0xfff0) === 0x20)) ||
    (first === 0x64 && v6[1] === 0xff9b && v6[2] === 1) ||
    (first === 0x100 && v6.slice(1, 4).every((group) => group === 0)) ||
    first === 0x5f00 ||
    (first & 0xffc0) === 0xfec0
  if (special) return { kind: "refused", reason: "Tunnel and special purpose IPv6 ranges (Teredo, 6to4 relays, NAT64, ORCHID, benchmarking, discard, site-local) are not allowed. Use the collector's own address or its DNS name." }
  return { kind: "public" }
}

const CLOUD_SERVICES = new Set(["168.63.129.16", "100.100.100.200", "192.0.0.192"])

function classifyIpv4([a = 0, b = 0, c = 0, d = 0]: number[]): AddressClass {
  // Services of cloud hosts outside 169.254.0.0/16: Azure, Alibaba Cloud and Oracle Cloud.
  if (CLOUD_SERVICES.has([a, b, c, d].join("."))) return { kind: "refused", reason: "Cloud metadata addresses are never allowed." }
  if (a === 0) return { kind: "refused", reason: "Addresses in 0.0.0.0/8 (\"this network\") are not collectors." }
  if (a === 169 && b === 254) return { kind: "refused", reason: "Link-local addresses (169.254.0.0/16) are never allowed: they hold cloud metadata services. Use the collector's routable address or its DNS name." }
  if (a >= 224) return { kind: "refused", reason: a === 255 && b === 255 && c === 255 && d === 255 ? "The broadcast address is not a collector." : "Multicast and reserved addresses are not collectors." }
  if (a === 127) return { kind: "private", label: "this computer (loopback)" }
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return { kind: "private", label: "a private network (RFC 1918)" }
  if (a === 100 && b >= 64 && b <= 127) return { kind: "private", label: "a shared address range (100.64.0.0/10)" }
  if (a === 198 && (b === 18 || b === 19)) return { kind: "private", label: "a private test network (198.18.0.0/15)" }
  if ((a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return { kind: "refused", reason: "Documentation and special purpose addresses are not collectors." }
  return { kind: "public" }
}

const DNS_LABEL = /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/

/**
 * Checks a host as written: a DNS name, an IPv4 address or an IPv6 address (brackets allowed).
 * Returns the host to store (IPv6 without brackets, names lower case, no trailing dot).
 */
export function parseSyslogHost(value: string): { ok: true; host: string; ip: 4 | 6 | null } | { ok: false; error: string } {
  const trimmed = value.trim()
  if (!trimmed) return { ok: false, error: "Enter the collector's host name or IP address." }
  if (trimmed.length > 253) return { ok: false, error: "The host name is too long." }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return { ok: false, error: "Enter only the host name or IP address, without tls:// or another scheme. The port has its own field." }
  const bare = stripBrackets(trimmed)
  if (parseIpv4(bare)) return { ok: true, host: bare, ip: 4 }
  if (bare.includes("%")) return { ok: false, error: "IPv6 zone ids (the part after %) are not supported. Use a routable address or a DNS name." }
  if (parseIpv6(bare)) return { ok: true, host: bare.toLowerCase(), ip: 6 }
  if (/:\d+$/.test(trimmed)) return { ok: false, error: "Put the port in the Port field, not after the host." }
  // Shortened, octal and hex IPv4 forms ("10.1", "0x7f000001") are not names; refuse them instead of resolving them.
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*\.?$/i.test(trimmed)) return { ok: false, error: "Write an IPv4 address as four decimal numbers, such as 10.1.2.3." }
  const name = trimmed.replace(/\.$/, "").toLowerCase()
  const labels = name.split(".")
  if (labels.some((label) => !DNS_LABEL.test(label)) || /^\d+$/.test(labels[labels.length - 1]!)) {
    return { ok: false, error: "That is not a valid host name or IP address." }
  }
  return { ok: true, host: name, ip: null }
}

/** Whether a host name is this computer by name. It resolves to loopback, so it needs the confirmation too. */
export function isLocalName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost")
}

/**
 * The address rule for one channel and the addresses its host stands for (the literal, or every
 * address DNS returned). Every address must pass: a name with one private answer among public
 * ones is treated as private.
 */
export function checkSyslogAddresses(host: string, addresses: string[], allowPrivate: boolean): { ok: true } | { ok: false; error: string; needsConfirmation: boolean } {
  if (addresses.length === 0) return { ok: false, error: `${host} did not resolve to any address.`, needsConfirmation: false }
  for (const address of addresses) {
    const verdict = classifyAddress(address)
    const said = address === host ? host : `${host} (${address})`
    if (verdict.kind === "refused") return { ok: false, error: `${said}: ${verdict.reason}`, needsConfirmation: false }
    if (verdict.kind === "private" && !allowPrivate) {
      return { ok: false, error: `${said} is on ${verdict.label}. Collectors usually are: turn on "Allow a private network address" for this channel to send there.`, needsConfirmation: true }
    }
  }
  return { ok: true }
}

// Messages -------------------------------------------------------------------------------------

/** Cuts a string to at most max UTF-8 bytes without splitting a character. */
export function cutUtf8(value: string, max: number): string {
  if (utf8Length(value) <= max) return value
  let bytes = 0
  let out = ""
  for (const char of value) {
    const size = utf8Length(char)
    if (bytes + size > max) break
    bytes += size
    out += char
  }
  return out
}

/** PRI = facility * 8 + severity (RFC 5424 section 6.2.1). */
export function syslogPri(facility: number, severity: NotificationSeverity): number {
  return facility * 8 + SYSLOG_SEVERITY[severity]
}

/** A header field: printable US-ASCII without spaces, bounded, or the NILVALUE "-". */
function headerField(value: string | null | undefined, max: number): string {
  const cleaned = (value ?? "").replace(/[^!-~]/g, "").slice(0, max)
  return cleaned || "-"
}

/** RFC 3339 in UTC with milliseconds, or the NILVALUE for a time that does not parse or has no four digit year. */
function timestamp(value: string): string {
  const time = Date.parse(value)
  const text = Number.isFinite(time) ? new Date(time).toISOString() : ""
  return /^\d{4}-/.test(text) ? text : "-"
}

export interface SyslogHeaderInput {
  facility: number
  severity: NotificationSeverity
  occurredAt: string
  hostname: string | null
  appName: string
  msgId: string
}

/**
 * The RFC 5424 header with PROCID "-", STRUCTURED-DATA "-" and the space before MSG. MSG goes
 * after it as UTF-8 without the byte order mark RFC 5424 asks for in front of UTF-8 text: CEF
 * and LEEF parsers look for "CEF:" and "LEEF:" at the very start of MSG, and a BOM breaks that.
 */
export function syslogHeader(input: SyslogHeaderInput): string {
  return `<${syslogPri(input.facility, input.severity)}>1 ${timestamp(input.occurredAt)} ${headerField(input.hostname, 255)} ${headerField(input.appName, 48)} - ${headerField(input.msgId, 32)} - `
}

/** RFC 5425 octet counting: MSG-LEN SP SYSLOG-MSG, MSG-LEN in octets of the UTF-8 message. */
export function octetFrame(message: string): string {
  return `${utf8Length(message)} ${message}`
}

/** MSG in the channel's format, shortened by the formatter to fit maxBytes. */
export function syslogBody(envelope: NotificationEnvelope, format: SyslogFormat, deviceVersion: string, maxBytes: number): string {
  if (format === "cef") return toCef(envelope, { deviceVersion, maxBytes })
  return toLeef(envelope, { version: format === "leef-2.0" ? "2.0" : "1.0", deviceVersion, maxBytes })
}

export interface SyslogMessage {
  /** The RFC 5424 message: header and MSG. */
  message: string
  /** The RFC 5425 frame as written to the socket. */
  frame: string
  /** Octets of message (MSG-LEN). */
  bytes: number
}

/**
 * One event as one syslog message and frame. The formatter gets what is left of the cap after
 * the header, shortens the event to fit (items first) and flags it as truncated. The cap holds
 * whatever a formatter returns: a last resort cut on a character boundary.
 */
export function buildSyslogMessage(envelope: NotificationEnvelope, settings: Pick<SyslogSettings, "facility" | "appName" | "format">, context: { hostname: string | null; deviceVersion: string }): SyslogMessage {
  const header = syslogHeader({ facility: settings.facility, severity: envelope.severity, occurredAt: envelope.occurredAt, hostname: context.hostname, appName: settings.appName, msgId: envelope.type })
  let message = header + syslogBody(envelope, settings.format, context.deviceVersion, SYSLOG_MAX_BYTES - utf8Length(header))
  if (utf8Length(message) > SYSLOG_MAX_BYTES) message = cutUtf8(message, SYSLOG_MAX_BYTES)
  return { message, frame: octetFrame(message), bytes: utf8Length(message) }
}
