import { createServer, type Server } from "node:http"
import { constants, createPrivateKey, sign, verify, X509Certificate } from "node:crypto"
import { mkdtempSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BackupReaderService, type AcquireToken } from "../src/main/auth/backup-reader"
import { createSelfSignedCertificate } from "../src/main/auth/certificate"
import { certificateAssertion, type AssertionPadding } from "../src/main/auth/client-assertion"
import { localIdentityNetwork } from "../src/main/auth/managed-identity"
import { listWindowsCertificates } from "../src/main/auth/windows-certificates"
import { SecureStore } from "../src/main/storage/secure-store"
import { readerRoles } from "../src/shared/services/manifest"
import type { WindowsCertificate } from "../src/shared/app-sign-in"

const TENANT = "11111111-1111-1111-1111-111111111111"
const APP = "44444444-4444-4444-4444-444444444444"
const PRINCIPAL = "55555555-5555-5555-5555-555555555555"
const ROLES = [...readerRoles({ intune: { access: "backup" } })]
const NOW = new Date()
const jwt = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`
const token = (scope: string, overrides: Record<string, unknown> = {}) => jwt({ aud: scope.includes("storage") ? "https://storage.azure.com" : "https://graph.microsoft.com", tid: TENANT, appid: APP, oid: PRINCIPAL, idtyp: "app", roles: ROLES, ...overrides })
const store = () => new SecureStore(join(mkdtempSync(join(tmpdir(), "tv-credentials-")), "store.enc"), { encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString("utf8") })

const generated = createSelfSignedCertificate("Contoso backup", 30, NOW)
const x509 = new X509Certificate(generated.certificatePem)
const windows: WindowsCertificate = {
  store: "LocalMachine", thumbprint: x509.fingerprint.replaceAll(":", ""), thumbprintSha256: generated.thumbprintSha256, subject: "Contoso backup", issuer: "Contoso CA",
  notBefore: generated.notBefore, notAfter: generated.notAfter, certificatePem: generated.certificatePem, provider: "Microsoft Platform Crypto Provider", hardware: true,
}
const signer = (saltLength: number = constants.RSA_PSS_SALTLEN_DIGEST) => vi.fn(async (data: Buffer, padding: AssertionPadding) => {
  const key = createPrivateKey(generated.privateKeyPem)
  return sign("sha256", data, padding === "pss" ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength } : { key, padding: constants.RSA_PKCS1_PADDING })
})
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>

describe("client assertion", () => {
  const options = { tenantId: TENANT, clientId: APP, certificatePem: generated.certificatePem }

  it("is what Microsoft documents: PS256 with the SHA-256 thumbprint, short-lived and for this tenant", async () => {
    const { assertion, padding } = await certificateAssertion({ ...options, sign: signer() })
    const [header, claims, signature] = assertion.split(".") as [string, string, string]
    expect(padding).toBe("pss")
    expect(decode(header)).toEqual({ alg: "PS256", typ: "JWT", "x5t#S256": Buffer.from(generated.thumbprintSha256, "hex").toString("base64url") })
    expect(decode(claims)).toMatchObject({ aud: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`, iss: APP, sub: APP })
    const { exp, iat } = decode(claims) as { exp: number; iat: number }
    expect(exp - iat).toBe(600)
    expect(verify("sha256", Buffer.from(`${header}.${claims}`), { key: x509.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, Buffer.from(signature, "base64url"))).toBe(true)
  })

  it("signs RS256 when the TPM uses another salt length or the key provider has no PSS", async () => {
    const wrongSalt = await certificateAssertion({ ...options, sign: signer(20) })
    expect(wrongSalt.padding).toBe("pkcs1")
    expect(decode(wrongSalt.assertion.split(".")[0]!)).toMatchObject({ alg: "RS256", x5t: Buffer.from(windows.thumbprint, "hex").toString("base64url") })
    const pkcs1 = signer()
    const noPss = await certificateAssertion({ ...options, sign: async (data, padding) => { if (padding === "pss") throw new Error("not supported"); return pkcs1(data, padding) } })
    expect(noPss.padding).toBe("pkcs1")
  })

  it("never returns an assertion signed by another key", async () => {
    const other = createSelfSignedCertificate("other", 1, NOW)
    await expect(certificateAssertion({ ...options, sign: async (data) => sign("sha256", data, createPrivateKey(other.privateKeyPem)) })).rejects.toThrow("did not produce a valid signature")
  })
})

describe("Windows certificates", () => {
  it("lists only valid RSA certificates and describes them from the certificate itself", async () => {
    const expired = createSelfSignedCertificate("expired", 1, new Date(NOW.getTime() - 5 * 86_400_000))
    const der = (pem: string) => new X509Certificate(pem).raw.toString("base64")
    const found = await listWindowsCertificates(async () => ({ certificates: [
      { store: "CurrentUser", certificate: der(generated.certificatePem), provider: "Microsoft Platform Crypto Provider" },
      { store: "CurrentUser", certificate: der(expired.certificatePem), provider: "x" },
      { store: "Elsewhere", certificate: der(generated.certificatePem) },
      { store: "CurrentUser", certificate: "bm90IGEgY2VydA==" },
    ] }))
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ store: "CurrentUser", subject: "Contoso backup", hardware: true, thumbprint: windows.thumbprint })
  })
})

describe("Backup Reader credentials", () => {
  const acquire = () => vi.fn<AcquireToken>(async (_app, scope) => ({ accessToken: token(scope) }))
  const request = { tenantId: TENANT, clientId: APP, storageAccountName: "contoso", trigger: "scheduled" as const }

  it("uses a Windows certificate without ever storing a private key", async () => {
    const saved = store()
    const reader = new BackupReaderService(saved, { acquire: acquire() })
    expect(reader.prepareWindowsCertificate(TENANT, windows)).toMatchObject({ state: "pending", credential: "windowsStore", store: "LocalMachine", hardware: true })
    expect(await reader.verify(TENANT, APP)).toMatchObject({ state: "verified", credential: "windowsStore", thumbprint: windows.thumbprint })
    expect(reader.tokens(request)?.readerCertificate).toBe(windows.thumbprintSha256)
    expect(saved.keys().map((key) => saved.get(key)).join()).not.toContain("PRIVATE KEY")
    // Older versions look here and must find no record they would set aside.
    expect(saved.get(`backupReader.${TENANT}`)).toBeNull()
  })

  it("asks Windows for one signature, not one per request, and for a new one when it expires or is verified again", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW })
    try {
      // Through MSAL itself, which asks for the signed assertion before it looks in its token cache.
      let issued = 0
      const fetched = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.includes("/discovery/instance")) return Response.json({ tenant_discovery_endpoint: `https://login.microsoftonline.com/${TENANT}/v2.0/.well-known/openid-configuration`, metadata: [{ preferred_network: "login.microsoftonline.com", preferred_cache: "login.windows.net", aliases: ["login.microsoftonline.com", "login.windows.net"] }] })
        if (url.includes("openid-configuration")) return Response.json({ token_endpoint: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`, authorization_endpoint: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`, issuer: `https://login.microsoftonline.com/${TENANT}/v2.0`, jwks_uri: "https://login.microsoftonline.com/keys" })
        issued++
        return Response.json({ token_type: "Bearer", expires_in: 3599, ext_expires_in: 3599, access_token: token("https://graph.microsoft.com/.default") })
      })
      const sign = vi.fn(async (_certificate: unknown, data: Buffer, padding: AssertionPadding) => signer()(data, padding))
      const reader = new BackupReaderService(store(), { fetch: fetched as unknown as typeof fetch, sources: { sign } })
      reader.prepareWindowsCertificate(TENANT, windows)
      await reader.verify(TENANT, APP)
      expect([sign.mock.calls.length, issued]).toEqual([1, 1])
      const tokens = reader.tokens(request)!
      for (let read = 0; read < 25; read++) await tokens.graph()
      expect([sign.mock.calls.length, issued]).toEqual([1, 1])
      // Shortly before the assertion expires, the requests that arrive together share a new one.
      vi.setSystemTime(NOW.getTime() + 9 * 60_000)
      await Promise.all(Array.from({ length: 5 }, () => tokens.graph()))
      expect([sign.mock.calls.length, issued]).toEqual([2, 1])
      await reader.verify(TENANT, APP)
      expect([sign.mock.calls.length, issued]).toEqual([3, 2])
    } finally { vi.useRealTimers() }
  })

  it("renews a TenuVault certificate with a Windows one on the same app registration, and back", async () => {
    const saved = store()
    const reader = new BackupReaderService(saved, { acquire: acquire() })
    reader.prepare(TENANT, "PC")
    await reader.verify(TENANT, APP)
    expect(reader.prepareWindowsCertificate(TENANT, windows)).toMatchObject({ state: "verified", renewalPending: true, clientId: APP })
    expect(await reader.verify(TENANT, APP, { renewal: true })).toMatchObject({ credential: "windowsStore", renewalPending: false })
    expect(() => reader.prepareWindowsCertificate(TENANT, windows)).toThrow("already uses this certificate")
    reader.prepare(TENANT, "PC")
    expect(await reader.verify(TENANT, APP, { renewal: true })).toMatchObject({ credential: "generated" })
    expect(saved.get(`appReader.${TENANT}`)).toBeNull()
    reader.remove(TENANT)
    expect(reader.status(TENANT)).toBeNull()
  })

  it("finds the managed identity with a storage token, never a Graph token asked for before its permissions exist", async () => {
    const managedIdentity = vi.fn(async (resource: string) => ({ accessToken: token(resource) }))
    const reader = new BackupReaderService(store(), { acquire: acquire(), sources: { managedIdentity } })
    expect(await reader.prepareManagedIdentity(TENANT)).toMatchObject({ state: "pending", credential: "managedIdentity", clientId: APP, principalId: PRINCIPAL, userAssigned: false })
    expect(managedIdentity).toHaveBeenCalledExactlyOnceWith("https://storage.azure.com", { clientId: undefined })
    expect(await reader.verify(TENANT, APP)).toMatchObject({ state: "verified", verifiedRoles: ROLES })
    expect(reader.tokens(request)).not.toBeNull()
  })

  it("refuses the managed identity of another tenant, and one with a write permission", async () => {
    const other = new BackupReaderService(store(), { sources: { managedIdentity: async (resource) => ({ accessToken: token(resource, { tid: APP }) }) } })
    await expect(other.prepareManagedIdentity(TENANT)).rejects.toThrow("belongs to a different tenant")
    const strong = new BackupReaderService(store(), { sources: { managedIdentity: async (resource) => ({ accessToken: token(resource, { roles: [...ROLES, "DeviceManagementConfiguration.ReadWrite.All"] }) }) } })
    await strong.prepareManagedIdentity(TENANT)
    await expect(strong.verify(TENANT, APP)).rejects.toThrow("beyond read-only backup")
  })

  it("never turns an app registration into a managed identity by renewing it", async () => {
    const reader = new BackupReaderService(store(), { acquire: acquire(), sources: { managedIdentity: async (resource) => ({ accessToken: token(resource) }) } })
    reader.prepare(TENANT, "PC")
    await reader.verify(TENANT, APP)
    await expect(reader.prepareManagedIdentity(TENANT)).rejects.toThrow("Remove it first")
  })
})

describe("managed identity endpoint", () => {
  let server: Server | undefined
  afterEach(() => server?.close())

  it("reads the Azure Arc challenge, which has no JSON body, and refuses any other host", async () => {
    server = createServer((_request, response) => { response.writeHead(401, { "WWW-Authenticate": "Basic realm=C:\\token.key" }); response.end() })
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/metadata/identity/oauth2/token`
    await expect(localIdentityNetwork.sendGetRequestAsync(url)).resolves.toMatchObject({ status: 401, headers: { "www-authenticate": "Basic realm=C:\\token.key" }, body: {} })
    await expect(localIdentityNetwork.sendGetRequestAsync("http://identity.example/token")).rejects.toThrow("not supported")
    await expect(localIdentityNetwork.sendGetRequestAsync("https://127.0.0.1/token")).rejects.toThrow("not supported")
  })
})
