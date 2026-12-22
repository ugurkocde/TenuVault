import { X509Certificate } from "node:crypto"
import { lookup as dnsLookup } from "node:dns/promises"
import { hostname as osHostname } from "node:os"
import * as tls from "node:tls"
import { checkSyslogAddresses, isAppName, isSyslogFacility, isSyslogFormat, parseIpv4, parseSyslogHost, SYSLOG_DEFAULT_APP_NAME, SYSLOG_DEFAULT_FACILITY, SYSLOG_DEFAULT_PORT, type SyslogCaSummary, type SyslogSettings } from "../../../shared/notifications/syslog"

/**
 * Syslog over TLS transport (RFC 5425): one TLS connection per delivery attempt, one octet
 * counted frame, then close. TLS 1.2 or later, certificate and host name verification always on
 * against the system store plus the channel's own CA certificates. No plain TCP, no UDP.
 *
 * The collector sends no application level acknowledgement, so "delivered" means the TLS write
 * completed and the connection closed cleanly, not that the collector parsed the event.
 */

export const SYSLOG_CONNECT_TIMEOUT_MS = 10_000
export const SYSLOG_WRITE_TIMEOUT_MS = 10_000
/** How long name resolution may take before the attempt counts as a network failure. */
export const SYSLOG_LOOKUP_TIMEOUT_MS = 10_000
/**
 * After the write, how long to wait for the collector to close the connection. One that refuses this
 * client says so within a round trip, or resets. One that keeps its side open without an error has it.
 */
const SYSLOG_CLOSE_WAIT_MS = 5_000

export type SyslogLookup = (host: string) => Promise<Array<{ address: string; family: number }>>

export interface SyslogTransportOptions {
  lookup?: SyslogLookup
  lookupTimeoutMs?: number
  connectTimeoutMs?: number
  writeTimeoutMs?: number
  closeWaitMs?: number
  signal?: AbortSignal
}

export type SyslogSendResult =
  | { ok: true; address: string; bytes: number }
  | { ok: false; retryable: boolean; error: string; code: string }

export type SyslogTarget = Pick<SyslogSettings, "host" | "port" | "allowPrivate" | "caPem">

/** Sends one frame. Retries live in the outbox: this is a single attempt. */
export type SyslogSend = (target: SyslogTarget, frame: string, signal?: AbortSignal) => Promise<SyslogSendResult>

const defaultLookup: SyslogLookup = (host) => dnsLookup(host, { all: true })

/** The computer name for the HOSTNAME field: the short name, or null when it has no usable form. */
export function syslogHostname(): string | null {
  try {
    const name = osHostname().split(".")[0] ?? ""
    return /^[!-~]{1,255}$/.test(name) ? name : null
  } catch {
    return null
  }
}

/**
 * Resolves the host and applies the address rule to every answer, so a name that resolves to a
 * private or metadata address is caught where it counts. The caller connects to the checked
 * address, which closes the gap between this check and a second lookup inside connect.
 */
export async function resolveSyslogTarget(target: Pick<SyslogSettings, "host" | "allowPrivate">, lookup: SyslogLookup = defaultLookup, lookupTimeoutMs = SYSLOG_LOOKUP_TIMEOUT_MS, signal?: AbortSignal): Promise<{ ok: true; address: string; addresses: string[] } | { ok: false; error: string; code: string; retryable: boolean; needsConfirmation?: boolean }> {
  const parsed = parseSyslogHost(target.host)
  if (!parsed.ok) return { ok: false, error: parsed.error, code: "EHOST", retryable: false }
  let addresses: string[]
  if (parsed.ip) {
    addresses = [parsed.host]
  } else {
    try {
      // A resolver that never answers (a dead VPN DNS server) must not hold the outbox forever.
      let timer: ReturnType<typeof setTimeout> | undefined
      let stop: () => void = () => undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("lookup timed out"), { code: "ETIMEDOUT" })), lookupTimeoutMs)
        timer.unref?.()
        stop = () => reject(Object.assign(new Error("lookup stopped"), { code: "ABORT_ERR" }))
        signal?.addEventListener("abort", stop, { once: true })
      })
      try {
        addresses = [...new Set((await Promise.race([lookup(parsed.host), timeout])).map((entry) => entry.address))]
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener("abort", stop)
      }
    } catch (error) {
      const code = errorCode(error) ?? "ENOTFOUND"
      if (code === "ABORT_ERR") return { ok: false, code, retryable: true, error: "The delivery was stopped." }
      return { ok: false, code, retryable: true, error: `${parsed.host} could not be resolved (${code}). Check the name, and that this computer is on a network that can reach the collector.` }
    }
  }
  const verdict = checkSyslogAddresses(parsed.host, addresses, target.allowPrivate)
  if (!verdict.ok) return { ok: false, error: verdict.error, code: "EADDRESS", retryable: false, needsConfirmation: verdict.needsConfirmation }
  // Prefer IPv4 when both families answered: collectors on internal networks rarely listen on IPv6.
  const address = addresses.find((entry) => parseIpv4(entry)) ?? addresses[0]!
  return { ok: true, address, addresses }
}

/** The trust store for one channel: the bundled roots, this computer's store, which Node does not use by itself, and the channel's CA certificates. */
export function trustStore(caPem: string | null): string[] {
  const system = typeof tls.getCACertificates === "function" ? safeCertificates(() => tls.getCACertificates("system")) : []
  return [...tls.rootCertificates, ...system, ...(caPem ? [caPem] : [])]
}

function safeCertificates(read: () => string[]): string[] {
  try {
    return read()
  } catch {
    return []
  }
}

class SyslogError extends Error {
  constructor(message: string, readonly code: string, readonly retryable: boolean) {
    super(message)
  }
}

export async function sendSyslog(target: SyslogTarget, frame: string, options: SyslogTransportOptions = {}): Promise<SyslogSendResult> {
  const resolved = await resolveSyslogTarget(target, options.lookup, options.lookupTimeoutMs, options.signal)
  if (!resolved.ok) return { ok: false, error: resolved.error, code: resolved.code, retryable: resolved.retryable }
  const parsed = parseSyslogHost(target.host)
  const host = parsed.ok ? parsed.host : target.host
  // SNI and the certificate check use the name the admin wrote; an IP literal is checked against the certificate's IP entries.
  const servername = parsed.ok && parsed.ip === null ? host : null
  if (options.signal?.aborted) return { ok: false, error: "The delivery was stopped.", code: "ABORT_ERR", retryable: true }
  try {
    await writeFrame({ address: resolved.address, port: target.port, servername, identity: servername ?? host, ca: trustStore(target.caPem) }, frame, options)
    return { ok: true, address: resolved.address, bytes: Buffer.byteLength(frame, "utf8") }
  } catch (error) {
    const mapped = describeTlsError(error, { host, port: target.port, hasCa: Boolean(target.caPem) })
    return { ok: false, ...mapped }
  }
}

const UNSURE = "The connection to the collector failed while closing, so the event may not have arrived."

interface Connection {
  address: string
  port: number
  servername: string | null
  identity: string
  ca: string[]
}

function writeFrame(connection: Connection, frame: string, options: SyslogTransportOptions): Promise<void> {
  const connectTimeout = options.connectTimeoutMs ?? SYSLOG_CONNECT_TIMEOUT_MS
  const writeTimeout = options.writeTimeoutMs ?? SYSLOG_WRITE_TIMEOUT_MS
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let stage: "connect" | "write" | "close" = "connect"
    let timer: ReturnType<typeof setTimeout> | null = null
    const socket = tls.connect({
      host: connection.address,
      port: connection.port,
      ...(connection.servername ? { servername: connection.servername } : {}),
      ca: connection.ca,
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
      // The socket goes to the checked address; the certificate must still name the host.
      checkServerIdentity: (_host, certificate) => tls.checkServerIdentity(connection.identity, certificate),
    })
    const arm = (ms: number, message: string) => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => finish(new SyslogError(message, "ETIMEDOUT", true)), ms)
      timer.unref?.()
    }
    const finish = (error?: Error) => {
      if (timer) clearTimeout(timer)
      timer = null
      if (!socket.destroyed) socket.destroy()
      if (settled) return
      settled = true
      options.signal?.removeEventListener("abort", stop)
      if (error) reject(error)
      else resolve()
    }
    const stop = () => finish(new SyslogError("The delivery was stopped.", "ABORT_ERR", true))
    options.signal?.addEventListener("abort", stop, { once: true })
    arm(connectTimeout, `No TLS connection to ${connection.identity} on port ${connection.port} within ${Math.round(connectTimeout / 1000)} seconds.`)
    socket.on("error", (error) => {
      // A reset can be all that arrives when the collector refused this client, so it is not a delivery.
      if (stage === "close" && ["ECONNRESET", "EPIPE"].includes(errorCode(error) ?? "")) return finish(new SyslogError(UNSURE, "ECLOSED", true))
      finish(error)
    })
    socket.on("close", (hadError) => {
      // A clean close after the write is the delivery; a close caused by a transmission error is not.
      if (stage === "close" && !hadError) return finish()
      if (stage === "close") return finish(new SyslogError(UNSURE, "ECLOSED", true))
      finish(new SyslogError(stage === "connect" ? "The collector closed the connection before TLS was set up." : "The collector closed the connection before the event was written.", "ECLOSED", true))
    })
    // Collectors send nothing back; read and drop anything that arrives so the socket can close.
    socket.on("data", () => undefined)
    socket.once("secureConnect", () => {
      stage = "write"
      arm(writeTimeout, `Writing to ${connection.identity} did not finish within ${Math.round(writeTimeout / 1000)} seconds.`)
      socket.end(frame, "utf8", () => {
        // The frame is with the operating system. A collector that rejects this client (a missing
        // client certificate in TLS 1.3) says so only now, so errors in a short window still count.
        stage = "close"
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => finish(), options.closeWaitMs ?? SYSLOG_CLOSE_WAIT_MS)
        timer.unref?.()
      })
    })
  })
}

function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" ? code : null
}

const UNTRUSTED = new Set(["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_UNTRUSTED", "CERT_CHAIN_TOO_LONG", "INVALID_CA", "CERT_SIGNATURE_FAILURE", "CERT_REJECTED", "PATH_LENGTH_EXCEEDED"])
/**
 * Any other reason the certificate check fails, such as INVALID_PURPOSE. Those codes have neither the
 * form of a network error (ECONNRESET, EAI_AGAIN) nor of a TLS error (ERR_SSL_...), and none goes away by waiting.
 */
const isCertificateError = (code: string) => /^[A-Z][A-Z0-9_]+$/.test(code) && !/^(E[A-Z0-9]+$|EAI_|ERR_|ABORT_|UNKNOWN$)/.test(code)
const NOT_TLS = new Set(["ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_PACKET_LENGTH_TOO_LONG", "ERR_SSL_HTTP_REQUEST", "ERR_SSL_RECORD_LAYER_FAILURE"])
// Electron (BoringSSL) and Node (OpenSSL) name the first one differently.
const CLIENT_REFUSED = new Set(["ERR_SSL_TLSV1_ALERT_CERTIFICATE_REQUIRED", "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED", "ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE"])
const OLD_TLS = new Set(["ERR_SSL_UNSUPPORTED_PROTOCOL", "ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION", "ERR_SSL_NO_PROTOCOLS_AVAILABLE", "ERR_SSL_VERSION_TOO_LOW"])

/**
 * A plain message that names the cause and the fix, and whether the outbox retries it. Network
 * trouble retries; certificate and configuration problems do not, because they only change when
 * the channel or the collector does (a failed delivery can be retried by hand after that).
 */
export function describeTlsError(error: unknown, context: { host: string; port: number; hasCa: boolean }): { error: string; code: string; retryable: boolean } {
  if (error instanceof SyslogError) return { error: error.message, code: error.code, retryable: error.retryable }
  const code = errorCode(error) ?? "EUNKNOWN"
  const where = `${context.host} on port ${context.port}`
  const reason = error instanceof Error ? error.message.replace(/\s+/g, " ").trim().slice(0, 160) : String(error)
  if (UNTRUSTED.has(code)) {
    return { code, retryable: false, error: `The collector's certificate is not trusted (${code}). ${context.hasCa ? "The CA certificate on this channel did not sign it: add the CA that issued the collector's certificate, including any intermediate." : "Add the CA certificate that issued it to this channel (Edit, CA certificate), or install that CA in this computer's certificate store."}` }
  }
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return { code, retryable: false, error: `The collector's certificate does not name ${context.host} (${reason}). Use a host name the certificate lists, or reissue the certificate for ${context.host}.` }
  }
  if (code === "CERT_HAS_EXPIRED" || code === "CERT_NOT_YET_VALID") {
    return { code, retryable: false, error: `The collector's certificate is ${code === "CERT_HAS_EXPIRED" ? "expired" : "not valid yet"}. Renew it on the collector, or check this computer's clock.` }
  }
  if (isCertificateError(code)) return { code, retryable: false, error: `The collector's certificate cannot be used (${code}): ${reason}. Issue a server certificate for ${context.host}.` }
  if (NOT_TLS.has(code)) {
    return { code, retryable: false, error: `${where} did not answer with TLS (${code}). Use the collector's TLS syslog port (often 6514), not a plain TCP or UDP syslog port such as 514.` }
  }
  if (OLD_TLS.has(code)) {
    return { code, retryable: false, error: `${where} does not offer TLS 1.2 or later (${code}). Turn on TLS 1.2 or 1.3 on the collector.` }
  }
  if (CLIENT_REFUSED.has(code)) {
    return { code, retryable: false, error: `${where} refused the TLS handshake (${code}). It may require a client certificate, which TenuVault does not send: allow this source without client certificate authentication, or check the collector's TLS settings.` }
  }
  if (code.startsWith("ERR_SSL_") || code.startsWith("ERR_TLS_") || code.startsWith("ERR_OSSL_")) {
    return { code, retryable: false, error: `The TLS connection to ${where} failed (${code}): ${reason}` }
  }
  if (code === "ECONNREFUSED") return { code, retryable: true, error: `${where} refused the connection. Check that the collector listens for TLS syslog on that port and that no firewall blocks it.` }
  if (code === "ETIMEDOUT") return { code, retryable: true, error: `${where} did not answer in time. Check that this computer can reach the collector (VPN, firewall).` }
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EADDRNOTAVAIL") return { code, retryable: true, error: `${where} cannot be reached from this computer (${code}). The channel works only on a network that can reach the collector.` }
  if (code === "ECONNRESET" || code === "EPIPE") return { code, retryable: true, error: `${where} closed the connection (${code}) before the event was written.` }
  return { code, retryable: true, error: `Sending to ${where} failed (${code}): ${reason}` }
}

const MAX_CA_LENGTH = 64_000
const MAX_CA_CERTIFICATES = 10

/**
 * Checks pasted CA certificates: one or more PEM CERTIFICATE blocks and nothing secret. Returns
 * the normalized PEM to store and what the renderer may show of it.
 */
export function parseCaPem(value: string, now: Date): { ok: true; pem: string; certificates: SyslogCaSummary[] } | { ok: false; error: string } {
  const text = value.replace(/\r\n/g, "\n").trim()
  if (text.length > MAX_CA_LENGTH) return { ok: false, error: "The CA certificate text is too long. Paste only the CA certificates (PEM)." }
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) return { ok: false, error: "This contains a private key. Paste only the CA certificate (BEGIN CERTIFICATE), and keep the key secret." }
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []
  if (blocks.length === 0) return { ok: false, error: "Paste the CA certificate in PEM form, starting with -----BEGIN CERTIFICATE-----. A .cer file in DER form needs converting to PEM first." }
  if (blocks.length > MAX_CA_CERTIFICATES) return { ok: false, error: `Paste at most ${MAX_CA_CERTIFICATES} certificates.` }
  const certificates: SyslogCaSummary[] = []
  for (const block of blocks) {
    let certificate: X509Certificate
    try {
      certificate = new X509Certificate(block)
    } catch {
      return { ok: false, error: "A certificate in the text could not be read. Paste it again as PEM." }
    }
    if (!certificate.ca) return { ok: false, error: `The certificate ${shortSubject(certificate.subject)} is not a CA certificate. It looks like the collector's own certificate: paste the CA that issued it instead.` }
    if (Date.parse(certificate.validFrom) > now.getTime()) return { ok: false, error: `The certificate ${shortSubject(certificate.subject)} is not valid until ${new Date(certificate.validFrom).toISOString().slice(0, 10)}. Check this computer's clock, or use the current CA certificate.` }
    if (Date.parse(certificate.validTo) < now.getTime()) return { ok: false, error: `The certificate ${shortSubject(certificate.subject)} expired on ${new Date(certificate.validTo).toISOString().slice(0, 10)}.` }
    certificates.push({ subject: shortSubject(certificate.subject), notAfter: new Date(certificate.validTo).toISOString(), fingerprint: certificate.fingerprint256 })
  }
  return { ok: true, pem: `${blocks.join("\n")}\n`, certificates }
}

function shortSubject(subject: string): string {
  return subject.split("\n").filter(Boolean).join(", ").slice(0, 200)
}

const SAVE_LOOKUP_TIMEOUT_MS = 5_000

/** The fields a request may set on a syslog channel. Missing fields keep the current value. */
export interface SyslogSettingsInput {
  host?: string
  port?: unknown
  format?: unknown
  facility?: unknown
  appName?: string | null
  allowPrivate?: boolean
  /** New CA certificates (PEM); an empty string or null keeps the stored ones. */
  caPem?: string | null
  clearCa?: boolean
}

/**
 * Validates syslog settings for a save and applies the address rule as far as it can be known
 * now: an IP literal is judged as written, a name by what it resolves to from this computer. A
 * name that does not resolve here (off the corporate network, say) is saved: every delivery
 * resolves and checks again before it connects.
 */
export async function validateSyslogSettings(input: SyslogSettingsInput, current: SyslogSettings | null, context: { now: Date; lookup?: SyslogLookup }): Promise<{ ok: true; settings: SyslogSettings } | { ok: false; error: string; status: number }> {
  const hostText = input.host ?? current?.host
  if (hostText === undefined) return { ok: false, error: "Enter the collector's host name or IP address.", status: 400 }
  const host = parseSyslogHost(hostText)
  if (!host.ok) return { ok: false, error: host.error, status: 400 }
  const port = input.port === undefined || input.port === null || input.port === "" ? current?.port ?? SYSLOG_DEFAULT_PORT : Number(input.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: "The port must be a whole number from 1 to 65535. TLS syslog normally uses 6514.", status: 400 }
  const format = input.format === undefined ? current?.format ?? "cef" : input.format
  if (!isSyslogFormat(format)) return { ok: false, error: "format must be cef, leef-1.0 or leef-2.0", status: 400 }
  const facility = input.facility === undefined ? current?.facility ?? SYSLOG_DEFAULT_FACILITY : input.facility
  if (!isSyslogFacility(facility)) return { ok: false, error: "That facility is not offered. Pick local0 to local7, user or log audit.", status: 400 }
  const appName = input.appName === undefined || input.appName === null || input.appName.trim() === "" ? current?.appName ?? SYSLOG_DEFAULT_APP_NAME : input.appName.trim()
  if (!isAppName(appName)) return { ok: false, error: "The app name must be 1 to 48 characters of plain ASCII without spaces.", status: 400 }
  let caPem = input.clearCa ? null : current?.caPem ?? null
  let caCertificates = input.clearCa ? [] : current?.caCertificates ?? []
  if (typeof input.caPem === "string" && input.caPem.trim()) {
    const parsed = parseCaPem(input.caPem, context.now)
    if (!parsed.ok) return { ok: false, error: parsed.error, status: 400 }
    caPem = parsed.pem
    caCertificates = parsed.certificates
  }
  const allowPrivate = input.allowPrivate ?? current?.allowPrivate ?? false
  const settings: SyslogSettings = { host: host.host, port, format, facility, appName, allowPrivate, caPem, caCertificates }
  let addresses: string[] | null = host.ip ? [host.host] : null
  if (!addresses) {
    const lookup = context.lookup ?? defaultLookup
    addresses = await Promise.race([
      lookup(host.host).then((answers) => answers.map((entry) => entry.address)).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), SAVE_LOOKUP_TIMEOUT_MS).unref?.()),
    ])
  }
  if (addresses && addresses.length) {
    const verdict = checkSyslogAddresses(host.host, [...new Set(addresses)], allowPrivate)
    if (!verdict.ok) return { ok: false, error: verdict.error, status: verdict.needsConfirmation ? 409 : 400 }
  }
  return { ok: true, settings }
}
