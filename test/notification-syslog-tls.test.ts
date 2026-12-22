import { connect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net"
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls"
import { afterEach, describe, expect, it } from "vitest"
import { sendSyslog, type SyslogLookup } from "../src/main/features/notifications/syslog"
import { octetFrame } from "../src/shared/notifications/syslog"
import { hasOpenssl, makeSyslogCertificates } from "./syslog-certificates"

// Without openssl these tests are skipped on a developer's computer, never in CI.
const { ca: CA, server: SERVER, untrusted: UNTRUSTED } = hasOpenssl || process.env.CI ? makeSyslogCertificates() : { ca: "", server: { cert: "", key: "" }, untrusted: { cert: "", key: "" } }

/** Every name resolves to loopback, where the test server listens. */
const loopback: SyslogLookup = async () => [{ address: "127.0.0.1", family: 4 }]

const servers: Array<TlsServer | NetServer> = []
const sockets: Socket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

/** A TLS syslog collector that keeps every byte it receives, per connection. */
async function collector(identity = SERVER, options: { minVersion?: "TLSv1.2" | "TLSv1.3"; maxVersion?: "TLSv1.2" | "TLSv1.3"; requestCert?: boolean } = {}) {
  const received: string[] = []
  const done: Array<() => void> = []
  const server = createTlsServer({ ...identity, ...options, ...(options.requestCert ? { requestCert: true, rejectUnauthorized: true, ca: CA } : {}) }, (socket) => {
    sockets.push(socket)
    let text = ""
    socket.setEncoding("utf8")
    socket.on("data", (chunk) => (text += chunk))
    socket.on("end", () => { received.push(text); socket.end(); done.splice(0).forEach((resolve) => resolve()) })
    socket.on("error", () => undefined)
  })
  server.on("tlsClientError", () => undefined)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { port: (server.address() as AddressInfo).port, received, nextMessage: () => new Promise<void>((resolve) => done.push(resolve)) }
}

async function rawServer(onConnection: (socket: Socket) => void) {
  const server = createNetServer({ allowHalfOpen: true }, (socket) => { sockets.push(socket); onConnection(socket) })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return (server.address() as AddressInfo).port
}

const frame = octetFrame("<134>1 2026-11-30T10:00:00.000Z host TenuVault - test - CEF:0|UgurLabs|TenuVault|1.0|test|Grüße ✓|3|msg=ok")

describe.runIf(CA)("syslog over TLS transport", () => {
  it("writes one octet counted frame to a collector its CA certificate trusts", async () => {
    const server = await collector()
    const arrived = server.nextMessage()
    const result = await sendSyslog({ host: "collector.test", port: server.port, allowPrivate: true, caPem: CA }, frame, { lookup: loopback })
    await arrived
    expect(result).toEqual({ ok: true, address: "127.0.0.1", bytes: Buffer.byteLength(frame) })
    expect(server.received).toEqual([frame])
    // MSG-LEN counts octets: the umlaut and the check mark are more than one byte each.
    const [length, ...rest] = server.received[0]!.split(" ")
    expect(Number(length)).toBe(Buffer.byteLength(rest.join(" "), "utf8"))
    expect(Number(length)).toBeGreaterThan(rest.join(" ").length)
  })

  it("connects to an IP literal and checks the certificate's IP entry", async () => {
    const server = await collector()
    const arrived = server.nextMessage()
    const result = await sendSyslog({ host: "127.0.0.1", port: server.port, allowPrivate: true, caPem: CA }, frame)
    await arrived
    expect(result.ok).toBe(true)
  })

  it("speaks TLS 1.2 when the collector offers no more", async () => {
    const server = await collector(SERVER, { maxVersion: "TLSv1.2" })
    const arrived = server.nextMessage()
    expect((await sendSyslog({ host: "collector.test", port: server.port, allowPrivate: true, caPem: CA }, frame, { lookup: loopback })).ok).toBe(true)
    await arrived
  })

  it("refuses an untrusted certificate permanently and says to add the CA", async () => {
    const server = await collector(UNTRUSTED)
    const result = await sendSyslog({ host: "collector.test", port: server.port, allowPrivate: true, caPem: null }, frame, { lookup: loopback })
    expect(result).toMatchObject({ ok: false, retryable: false, code: "DEPTH_ZERO_SELF_SIGNED_CERT" })
    expect(!result.ok && result.error).toMatch(/not trusted.*Add the CA certificate/)
    expect(server.received).toEqual([])
  })

  it("does not trust a certificate signed by a CA other than the channel's", async () => {
    const server = await collector(UNTRUSTED)
    const result = await sendSyslog({ host: "collector.test", port: server.port, allowPrivate: true, caPem: CA }, frame, { lookup: loopback })
    expect(result).toMatchObject({ ok: false, retryable: false })
    expect(!result.ok && result.error).toMatch(/The CA certificate on this channel did not sign it/)
  })

  it("refuses a certificate for another name permanently and names the fix", async () => {
    const server = await collector()
    const result = await sendSyslog({ host: "siem.other.test", port: server.port, allowPrivate: true, caPem: CA }, frame, { lookup: loopback })
    expect(result).toMatchObject({ ok: false, retryable: false, code: "ERR_TLS_CERT_ALTNAME_INVALID" })
    expect(!result.ok && result.error).toMatch(/does not name siem\.other\.test.*reissue the certificate/)
    expect(server.received).toEqual([])
  })

  it("retries a refused connection", async () => {
    const port = await rawServer(() => undefined)
    await new Promise((resolve) => servers.pop()!.close(resolve))
    const result = await sendSyslog({ host: "127.0.0.1", port, allowPrivate: true, caPem: CA }, frame)
    expect(result).toMatchObject({ ok: false, retryable: true, code: "ECONNREFUSED" })
  })

  it("times out and retries when the collector never answers the handshake", async () => {
    const port = await rawServer(() => undefined)
    const started = Date.now()
    const result = await sendSyslog({ host: "127.0.0.1", port, allowPrivate: true, caPem: CA }, frame, { connectTimeoutMs: 300 })
    expect(result).toMatchObject({ ok: false, retryable: true, code: "ETIMEDOUT" })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it("retries when the collector closes the connection before TLS is set up", async () => {
    const port = await rawServer((socket) => socket.destroy())
    const result = await sendSyslog({ host: "127.0.0.1", port, allowPrivate: true, caPem: CA }, frame)
    expect(result).toMatchObject({ ok: false, retryable: true })
  })

  it("says plainly when the port does not speak TLS", async () => {
    const port = await rawServer((socket) => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"))
    const result = await sendSyslog({ host: "127.0.0.1", port, allowPrivate: true, caPem: CA }, frame)
    expect(result).toMatchObject({ ok: false, retryable: false })
    expect(!result.ok && result.error).toMatch(/did not answer with TLS.*6514/)
  })

  it("reports a collector that requires a client certificate instead of claiming delivery", async () => {
    const server = await collector(SERVER, { requestCert: true })
    const result = await sendSyslog({ host: "collector.test", port: server.port, allowPrivate: true, caPem: CA }, frame, { lookup: loopback })
    expect(result).toMatchObject({ ok: false, retryable: false })
    expect(!result.ok && result.error).toMatch(/client certificate/)
    expect(server.received).toEqual([])
  })

  it("does not claim a delivery when the connection is reset after the write", async () => {
    // Behind the TLS server, so the reset reaches the client without a TLS close, some time after the write.
    const server = createTlsServer({ ...SERVER, allowHalfOpen: true }, (socket) => { sockets.push(socket); socket.resume(); socket.on("error", () => undefined) })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = await rawServer((client) => {
      const upstream = connect((server.address() as AddressInfo).port, "127.0.0.1")
      sockets.push(upstream)
      for (const socket of [client, upstream]) socket.on("error", () => undefined)
      client.pipe(upstream, { end: false })
      upstream.pipe(client, { end: false })
      client.on("end", () => setTimeout(() => client.resetAndDestroy(), 700))
    })
    const result = await sendSyslog({ host: "127.0.0.1", port, allowPrivate: true, caPem: CA }, frame)
    expect(result).toMatchObject({ ok: false, retryable: true, code: "ECLOSED", error: expect.stringContaining("may not have arrived") })
  })

  it("counts an open connection without an error as delivered, and stops when TenuVault quits", async () => {
    const server = createTlsServer({ ...SERVER, allowHalfOpen: true }, (socket) => { sockets.push(socket); socket.resume(); socket.on("error", () => undefined) })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const target = { host: "127.0.0.1", port: (server.address() as AddressInfo).port, allowPrivate: true, caPem: CA }
    expect((await sendSyslog(target, frame, { closeWaitMs: 200 })).ok).toBe(true)
    const silent = await rawServer(() => undefined)
    const started = Date.now()
    expect(await sendSyslog({ ...target, port: silent }, frame, { signal: AbortSignal.timeout(100) })).toMatchObject({ ok: false, code: "ABORT_ERR" })
    expect(await sendSyslog({ ...target, host: "siem.example.test" }, frame, { lookup: () => new Promise(() => undefined), signal: AbortSignal.timeout(100) })).toMatchObject({ ok: false, retryable: true, code: "ABORT_ERR" })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it("refuses a private address without the confirmation before connecting", async () => {
    const server = await collector()
    const result = await sendSyslog({ host: "collector.test", port: server.port, allowPrivate: false, caPem: CA }, frame, { lookup: loopback })
    expect(result).toMatchObject({ ok: false, retryable: false, code: "EADDRESS" })
    expect(!result.ok && result.error).toMatch(/Allow a private network address/)
    expect(server.received).toEqual([])
  })

  it("connects to an IPv6 literal and checks the certificate's IPv6 entry", async (context) => {
    const server = createTlsServer(SERVER, (socket) => { sockets.push(socket); socket.resume(); socket.on("end", () => socket.end()); socket.on("error", () => undefined) })
    servers.push(server)
    const listening = await new Promise<boolean>((resolve) => { server.once("error", () => resolve(false)); server.listen(0, "::1", () => resolve(true)) })
    if (!listening) return context.skip()
    const result = await sendSyslog({ host: "::1", port: (server.address() as AddressInfo).port, allowPrivate: true, caPem: CA }, frame)
    expect(result).toMatchObject({ ok: true, address: "::1" })
  })

  it("gives up on a resolver that never answers instead of holding the outbox", async () => {
    const hanging: SyslogLookup = () => new Promise(() => undefined)
    const started = Date.now()
    const result = await sendSyslog({ host: "collector.corp.test", port: 6514, allowPrivate: true, caPem: CA }, frame, { lookup: hanging, lookupTimeoutMs: 200 })
    expect(result).toMatchObject({ ok: false, retryable: true, code: "ETIMEDOUT" })
    expect(Date.now() - started).toBeLessThan(3_000)
  })

  it("retries a name that does not resolve from this computer", async () => {
    const failing: SyslogLookup = async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) }
    const result = await sendSyslog({ host: "collector.corp.test", port: 6514, allowPrivate: true, caPem: CA }, frame, { lookup: failing })
    expect(result).toMatchObject({ ok: false, retryable: true, code: "ENOTFOUND" })
    expect(!result.ok && result.error).toMatch(/could not be resolved/)
  })
})
