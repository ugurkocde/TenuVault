import { simulatedAppDestination } from "./helpers/app-restore-destination"
import { restoreCapturedApp } from "../src/main/app-backup/restore"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createCipheriv, createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { realpath, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync, spawnSync } from "node:child_process"
import { build } from "esbuild"
import JSZip from "jszip"
import { ingestContent, type ContentEncryption } from "../src/main/app-backup/content-stream"
import { AppSourceStore } from "../src/main/app-sources/store"
import { AppSourceService } from "../src/main/app-sources/service"
import { macDelivery } from "../src/main/app-backup/mac-delivery"
import { restoreBody } from "../src/main/app-backup/restore-snapshot"
import { captureMacInstaller, inspectMacDevice, macEnrollment, type MacContentProvider } from "../src/main/app-backup/macos-helper"
import { DMG, PKG, installers } from "../src/shared/app-sources/installers"
import { readAppBackupDetails } from "../src/main/app-backup/app-details"
import { bindCapture } from "../src/main/app-backup/capture-identity"
import { downloadCapturedContent } from "../src/main/app-backup/capture-download"
import type { CaptureIdentity } from "../src/shared/app-sources/types"

const tenant = "11111111-1111-1111-1111-111111111111", other = "22222222-2222-2222-2222-222222222222"
const identity: CaptureIdentity = { tenantId: tenant, appId: randomUUID(), contentFileId: randomUUID(), contentVersion: "3", appType: "#microsoft.graph.win32LobApp" }
const roots: string[] = []
afterEach(async () => { for (const folder of roots.splice(0)) await rm(folder, { recursive: true, force: true }) })
async function workspace() {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "intune-capture-"))); roots.push(folder)
  const master = randomBytes(32), base = join(folder, "store"), store = new AppSourceStore(base, () => [master])
  return { folder, base, master, store }
}
function encrypt(plain: Buffer) {
  const key = randomBytes(32), iv = randomBytes(16), macKey = randomBytes(32)
  const cipher = createCipheriv("aes-256-cbc", key, iv), ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
  const mac = createHmac("sha256", macKey).update(iv).update(ciphertext).digest()
  const profile: ContentEncryption = { profileIdentifier: "ProfileVersion1", fileDigestAlgorithm: "SHA256", encryptionKey: key.toString("base64"), initializationVector: iv.toString("base64"), macKey: macKey.toString("base64"), mac: mac.toString("base64"), fileDigest: createHash("sha256").update(plain).digest("base64") }
  return { profile, wire: Buffer.concat([mac, iv, ciphertext]) }
}
async function* stream(bytes: Buffer, chunk = 997) { for (let at = 0; at < bytes.length; at += chunk) yield bytes.subarray(at, at + chunk) }
async function zipFile() { const zip = new JSZip(); zip.file("setup.exe", randomBytes(1024 * 1024 + 123)); return zip.generateAsync({ type: "nodebuffer", compression: "STORE" }) }

describe("authenticated Intune content stream", () => {
  it.each([1, 15, 16, 17, 31, 48, 49, 997, 2 * 1024 * 1024])("handles header/cipher boundaries with %i-byte reads", async chunk => {
    const plain = randomBytes(chunk === 1 ? 128 : 129031), { wire, profile } = encrypt(plain), written: Buffer[] = []
    const result = await ingestContent(stream(wire, chunk), profile, plain.length, async part => { expect(part.length).toBeLessThanOrEqual(65536); written.push(Buffer.from(part)) })
    expect(Buffer.concat(written).equals(plain)).toBe(true)
    expect(result).toEqual({ bytes: plain.length, encryptedBytes: wire.length, sha256: createHash("sha256").update(plain).digest("hex"), encryptedSha256: createHash("sha256").update(wire).digest("hex") })
  })
  it.each(["mac", "iv", "ciphertext", "digest", "key", "short-header", "truncated", "extra", "size", "algorithm", "base64"])("rejects %s without returning a receipt", async mode => {
    const plain = randomBytes(1024), fixture = encrypt(plain), profile = { ...fixture.profile }
    let wire = Buffer.from(fixture.wire), size = plain.length
    if (mode === "mac") wire[0] = wire[0]! ^ 1
    if (mode === "iv") wire[32] = wire[32]! ^ 1
    if (mode === "ciphertext") wire[64] = wire[64]! ^ 1
    if (mode === "digest") profile.fileDigest = randomBytes(32).toString("base64")
    if (mode === "key") profile.encryptionKey = randomBytes(32).toString("base64")
    if (mode === "short-header") wire = wire.subarray(0, 40)
    if (mode === "truncated") wire = wire.subarray(0, -1)
    if (mode === "extra") wire = Buffer.concat([wire, Buffer.from([0])])
    if (mode === "size") size--
    if (mode === "algorithm") Object.assign(profile, { fileDigestAlgorithm: "SHA1" })
    if (mode === "base64") profile.encryptionKey += "!"
    await expect(ingestContent(stream(wire), profile, size, async () => {})).rejects.toThrow()
  })
  it("clears transient plaintext buffers and stops its producer when the sink fails", async () => {
    const plain = randomBytes(200000), { wire, profile } = encrypt(plain), held: Buffer[] = []
    let closed = false
    async function* input() { try { yield wire } finally { closed = true } }
    await expect(ingestContent(input(), profile, plain.length, async part => { held.push(part); throw new Error("disk full") })).rejects.toThrow("disk full")
    expect(closed).toBe(true)
    expect(held.every(bytes => bytes.every(byte => byte === 0))).toBe(true)
  })
})

it("retains only a fingerprint of opaque service identifiers, with exact response binding", () => {
  const opaque = "service-content-".repeat(15), fingerprint = `sha256:${createHash("sha256").update(opaque).digest("hex")}`
  const expected = { ...identity, contentFileId: fingerprint }
  expect(bindCapture(expected, expected).contentFileId).toBe(fingerprint)
  expect(JSON.stringify(bindCapture(expected, expected))).not.toContain(opaque)
  expect(() => bindCapture(expected, { ...expected, contentFileId: `sha256:${"0".repeat(64)}` })).toThrow("does not match")
  expect(() => bindCapture(expected, { ...expected, contentFileId: opaque })).toThrow("Invalid")
})

describe("captured installer publication", () => {
  it("returns the exact committed backup through the service for completion links and folder access", async () => {
    const { base, master } = await workspace(), plain = await zipFile(), { wire, profile } = encrypt(plain)
    const openFolder = vi.fn(async () => {})
    const service = new AppSourceService({
      knownTenant: value => value === tenant, folder: () => base, keys: () => [master],
      capture: (_tenant, _app, _job, store, signal) => store.capture(identity, identity, stream(wire), profile, plain.length, "Finance", signal),
      openFolder, setFolder: vi.fn(), pickFolder: vi.fn(), pickExport: vi.fn(), confirmNewStore: vi.fn(),
      checkDevice: vi.fn(), signIn: vi.fn(), details: vi.fn(), apps: vi.fn(), printDetails: vi.fn(), downloadScript: vi.fn(),
    })
    const result = await service.capture(tenant, randomUUID(), identity.appId)
    expect(result).toMatchObject({ provenance: "intune-capture", appName: "Finance", receipt: { appId: identity.appId } })
    expect((await service.list(tenant)).sources).toEqual([result])
    await service.openFolder(tenant, result.id)
    expect(openFolder).toHaveBeenCalledExactlyOnceWith(join(base, tenant, result.id))
  })
  it("publishes authenticated content with its identity, survives reconnect and exports the payload exactly", async () => {
    const { folder, base, master, store } = await workspace(), plain = await zipFile(), { wire, profile } = encrypt(plain)
    const item = await store.capture(identity, identity, stream(wire), profile, plain.length, "Finance")
    expect(item).toMatchObject({ provenance: "intune-capture", format: "win32-source-zip", receipt: { schema: 1, ...identity }, bytes: plain.length })
    const reconnect = new AppSourceStore(base, () => [randomBytes(32), master])
    expect((await reconnect.list(tenant)).sources).toEqual([item])
    expect(await reconnect.capturedSource(tenant, item.id)).toEqual(item)
    await reconnect.export(tenant, item.id, join(folder, "sources.zip"))
    // Compare every byte without the object matcher's costly per-index traversal.
    expect((await readFile(join(folder, "sources.zip"))).equals(plain)).toBe(true)
    const artifact = await readFile(join(base, tenant, item.id, "artifact.tvs"))
    expect(artifact.includes(plain.subarray(0, 100))).toBe(false)
    const serialized = JSON.stringify(item)
    for (const secret of [profile.encryptionKey, profile.macKey, profile.initializationVector]) expect(serialized).not.toContain(secret)
    const wrongKey = new AppSourceStore(base, () => [randomBytes(32)])
    expect((await wrongKey.list(tenant)).unreadableSources).toBe(true)
    await expect(wrongKey.capture(identity, identity, stream(wire), profile, plain.length, "Wrong key")).rejects.toThrow("matching recovery key")
    expect(await readdir(join(base, tenant))).toEqual([item.id])
    await expect(reconnect.capturedSource(other, item.id)).rejects.toThrow()
  })
  it.each(["tamper", "digest", "truncated", "not-zip", "cancel", "disconnect"])("never lists or leaves plaintext for a %s capture", async mode => {
    const { base, store } = await workspace(), plain = mode === "not-zip" ? randomBytes(1000) : await zipFile(), { wire, profile } = encrypt(plain)
    const abort = new AbortController()
    if (mode === "tamper") wire[64] = wire[64]! ^ 1
    if (mode === "digest") profile.fileDigest = randomBytes(32).toString("base64")
    async function* input() {
      yield wire.subarray(0, 800000)
      expect((await store.list(tenant)).sources).toEqual([])
      if (mode === "cancel") abort.abort()
      if (mode === "disconnect") throw new Error("helper disconnected")
      yield wire.subarray(800000, mode === "truncated" ? -1 : undefined)
    }
    await expect(store.capture(identity, identity, input(), profile, plain.length, "Finance", abort.signal)).rejects.toThrow()
    expect((await store.list(tenant)).sources).toEqual([])
    expect(await readdir(join(base, tenant))).toEqual([])
  })
  it.each(["tenantId", "appId", "contentVersion", "contentFileId", "appType"] as const)("refuses mismatched %s before reading any content", async field => {
    const { store } = await workspace(), plain = await zipFile(), { wire, profile } = encrypt(plain)
    const returned = { ...identity, [field]: field === "contentVersion" ? "4" : field === "appType" ? "#microsoft.graph.macOSDmgApp" : other }
    const read = vi.fn(() => stream(wire))
    await expect(store.capture(identity, returned as CaptureIdentity, { [Symbol.asyncIterator]: read }, profile, plain.length, "Finance")).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
  })
  it("refuses local archives as restore inputs and cannot upgrade them using their file label", async () => {
    const { folder, store } = await workspace(), zip = new JSZip()
    zip.file("IntuneWinPackage/Metadata/Detection.xml", "<ApplicationInfo><EncryptionInfo/></ApplicationInfo>")
    zip.file("IntuneWinPackage/Contents/IntunePackage.intunewin", randomBytes(128))
    const file = join(folder, "local.intunewin"); await writeFile(file, await zip.generateAsync({ type: "nodebuffer" }))
    const item = await store.attach(tenant, file, "Intune capture")
    await expect(store.capturedSource(tenant, item.id)).rejects.toThrow("Local archives cannot be restored")
  })
  it("snapshots the expected identity rather than keeping a mutable helper object", () => {
    const input = { ...identity }, result = bindCapture(input, input)
    input.contentVersion = "4"
    expect(result.contentVersion).toBe("3")
  })
  it.each(["../escape.exe", "CON.exe", "folder./setup.exe"])("refuses an authenticated ZIP containing unsafe path %s", async name => {
    const { store } = await workspace(), zip = new JSZip(); zip.file(name, "installer")
    const plain = await zip.generateAsync({ type: "nodebuffer" }), { wire, profile } = encrypt(plain)
    await expect(store.capture(identity, identity, stream(wire), profile, plain.length, "Finance")).rejects.toThrow()
    expect((await store.list(tenant)).sources).toEqual([])
  })
  it.each([false, true])("reconciles real process death with published=%s, without retaining plaintext", async published => {
    const { folder, base, master, store } = await workspace(), plain = await zipFile(), { wire, profile } = encrypt(plain)
    const bundle = join(folder, "store.cjs"), payload = join(folder, "encrypted.bin"), runner = join(folder, "crash.cjs")
    await build({ entryPoints: ["src/main/app-sources/store.ts"], bundle: true, platform: "node", format: "cjs", outfile: bundle, logLevel: "silent" })
    await writeFile(payload, wire)
    await writeFile(runner, `const {AppSourceStore}=require(${JSON.stringify(bundle)});const wire=require('node:fs').readFileSync(${JSON.stringify(payload)});async function* input(){yield wire.subarray(0,1100000);${published ? "" : "process.exit(37);"}yield wire.subarray(1100000)}new AppSourceStore(${JSON.stringify(base)},()=>[Buffer.from(${JSON.stringify(master.toString("hex"))},'hex')]).capture(${JSON.stringify(identity)},${JSON.stringify(identity)},input(),${JSON.stringify(profile)},${plain.length},'Finance').then(()=>process.exit(37)).catch(()=>process.exit(9));`)
    expect(spawnSync(process.execPath, [runner], { timeout: 10000 }).status).toBe(37)
    for (let i = 0; i < 2; i++) expect((await store.list(tenant)).sources).toHaveLength(published ? 1 : 0)
    const entries = await readdir(join(base, tenant))
    expect(entries.some(name => name.startsWith(".staging-"))).toBe(false)
    if (published) {
      const item = (await store.list(tenant)).sources[0]!
      await store.export(tenant, item.id, join(folder, "result.zip"))
      expect((await readFile(join(folder, "result.zip"))).equals(plain)).toBe(true)
    }
  }, 20000)
})

describe("content download boundary", () => {
  const url = "https://content.manage.microsoft.com/fixture?token=do-not-log"
  it("streams into encrypted storage without forwarding authentication or following redirects", async () => {
    const { store } = await workspace(), plain = await zipFile(), { wire, profile } = encrypt(plain)
    const fetcher = vi.fn(async () => new Response(wire, { headers: { "content-length": String(wire.length) } }))
    const result = await downloadCapturedContent(store, identity, { identity, downloadUrl: url, encryption: profile, bytes: plain.length }, "Finance", { fetch: fetcher })
    expect(result.provenance).toBe("intune-capture")
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(url, { method: "GET", redirect: "error", credentials: "omit", signal: expect.any(AbortSignal) })
    expect(JSON.stringify(result)).not.toContain("do-not-log")
  })
  it.each(["http://content.manage.microsoft.com/a", "https://manage.microsoft.com.attacker.test/a", "https://user@content.manage.microsoft.com/a", "https://content.manage.microsoft.com:8443/a", "https://127.0.0.1/a", "https://content.manage.microsoft.com/a#fragment"])("rejects unsupported download URL %s before the request", async downloadUrl => {
    const { store } = await workspace(), { profile } = encrypt(randomBytes(100)), fetcher = vi.fn()
    await expect(downloadCapturedContent(store, identity, { identity, downloadUrl, encryption: profile, bytes: 100 }, "Finance", { fetch: fetcher })).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })
  it.each([302, 403, 404, 500])("rejects HTTP %s and never publishes content", async status => {
    const { store } = await workspace(), { profile } = encrypt(randomBytes(100)), cancel = vi.fn()
    const fetcher = vi.fn(async () => new Response(new ReadableStream({ cancel }), { status }))
    await expect(downloadCapturedContent(store, identity, { identity, downloadUrl: url, encryption: profile, bytes: 100 }, "Finance", { fetch: fetcher })).rejects.toThrow(`HTTP ${status}`)
    expect(cancel).toHaveBeenCalled()
    expect((await store.list(tenant)).sources).toEqual([])
  })
  it("redacts transport errors and rejects wrong lengths and pre-cancelled requests", async () => {
    const { store } = await workspace(), { profile } = encrypt(randomBytes(100))
    const content = { identity, downloadUrl: url, encryption: profile, bytes: 100 }
    await expect(downloadCapturedContent(store, identity, content, "Finance", { fetch: async () => { throw new Error(url) } })).rejects.toThrow("could not be started")
    await expect(downloadCapturedContent(store, identity, content, "Finance", { fetch: async () => new Response("bad", { headers: { "content-length": "3" } }) })).rejects.toThrow("unexpected length")
    const fetcher = vi.fn()
    await expect(downloadCapturedContent(store, identity, content, "Finance", { fetch: fetcher, signal: AbortSignal.abort() })).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })
})

describe("macOS capture helper", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const policy = { keys: [publicKey.export({ type: "spki", format: "pem" }).toString()], appVersion: "1.0.0" }
  function signedPolicy(nonce: string | null, platform = "darwin") {
    const purpose = "tenuvault-app-backup-capture-v1", iat = Math.floor(Date.now() / 1000)
    const claim = { v: 1, purpose, nonce, platform, iat, exp: iat + 120, enabled: true, minimumVersion: "1.0.0" }
    const body = Buffer.from(JSON.stringify(claim)).toString("base64url")
    return Response.json({ token: body + "." + sign(null, Buffer.from(purpose + "." + body), privateKey).toString("base64url") })
  }

  async function macJob(type: typeof PKG | typeof DMG, plain: Buffer) {
    const { folder, store, master } = await workspace()
    const { wire, profile } = encrypt(plain)
    const file = {
      id: randomUUID(), name: `Example.${installers[type].extension}`, size: plain.length, sizeEncrypted: wire.length,
      isDependency: false, isFrameworkFile: false, isCommitted: true, uploadState: "commitFileSuccess",
    }
    const app = {
      "@odata.type": type, id: randomUUID(), displayName: "Example", committedContentVersion: "1",
      fileName: file.name, size: wire.length, primaryBundleId: "com.example", primaryBundleVersion: "1",
      includedApps: [{ bundleId: "com.example", bundleVersion: "1" }], ignoreVersionDetection: false,
      minimumSupportedOperatingSystem: { v11_0: true },
    }
    const controller = new AbortController()
    const delivery = { stream: stream(plain), digest: () => Buffer.from(profile.fileDigest, "base64").toString("hex") }
    const authorize = vi.fn<MacContentProvider["authorize"]>(async () => "operator/device")
    const open = vi.fn<MacContentProvider["open"]>(async () => delivery)
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.method).toBe("GET")
      expect(init?.redirect).toBe("error")
      const parsed = new URL(String(url))
      if (parsed.origin === "https://www.tenuvault.com") {
        expect(parsed.searchParams.get("platform")).toBe("darwin")
        expect(init?.headers).toBeUndefined()
        return signedPolicy(parsed.searchParams.get("nonce"))
      }
      const root = `https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/${app.id}`
      expect(init?.headers).toMatchObject({ authorization: "Bearer mock-session" })
      if (url === root) return Response.json(app)
      if (url === root + "/relationships" || url === root + "/assignments") return Response.json({ value: [] })
      expect(String(url)).toContain(`${root}/${type.slice(1)}/contentVersions/1/files?$select=`)
      expect(String(url)).not.toContain("azureStorageUri")
      return Response.json({ value: [file] })
    })
    const options = {
      tenant, appId: app.id, signal: controller.signal, provider: { authorize, open }, store, policy,
      inspect: vi.fn(async () => ({ mdm: "enrolled" as const, agentVerified: true })),
      tokenForTenant: vi.fn(async () => "mock-session"), fetch: fetcher, progress: vi.fn(),
    }
    return { options, file, app, delivery, folder, wire, controller, master }
  }

  it("recognizes only unambiguous macOS enrollment output", () => {
    expect(macEnrollment("Enrolled via DEP: No\nMDM enrollment: Yes (User Approved)\n")).toBe("enrolled")
    expect(macEnrollment("MDM enrollment: No")).toBe("not-enrolled")
    for (const output of ["", "MDM enrollment: Yes\nMDM enrollment: No", "MDM enrollment: Yes?"]) expect(macEnrollment(output)).toBe("unknown")
  })

  it("does not ask for credentials, check enrollment or create a backup without a provider", async () => {
    const { options } = await macJob(PKG, randomBytes(100))
    await expect(captureMacInstaller({ ...options, provider: null })).rejects.toThrow("authorized Intune content source")
    expect(options.inspect).not.toHaveBeenCalled()
    expect(options.tokenForTenant).not.toHaveBeenCalled()
    expect(options.fetch).not.toHaveBeenCalled()
    expect((await options.store.list(tenant)).sources).toEqual([])
  })

  it("stops a Mac nightly below the signed stable minimum before enrollment or approval", async () => {
    const { options } = await macJob(PKG, randomBytes(100))
    const nightly = { ...policy, appVersion: `${policy.appVersion}-nightly.20261228140726` }
    await expect(captureMacInstaller({ ...options, policy: nightly })).rejects.toThrow("Update TenuVault")
    expect(options.inspect).not.toHaveBeenCalled()
    expect(options.tokenForTenant).not.toHaveBeenCalled()
    expect(options.provider.open).not.toHaveBeenCalled()
    expect((await options.store.list(tenant)).sources).toEqual([])
  })

  it("refuses a signed Windows approval before the first Microsoft request or native check", async () => {
    const { options } = await macJob(PKG, randomBytes(100))
    options.fetch.mockImplementationOnce(async url => signedPolicy(new URL(String(url)).searchParams.get("nonce"), "win32"))
    await expect(captureMacInstaller(options)).rejects.toThrow("unavailable")
    expect(options.tokenForTenant).not.toHaveBeenCalled()
    expect(options.inspect).not.toHaveBeenCalled()
    expect(options.provider.authorize).not.toHaveBeenCalled()
  })

  it.each(["device", "agent", "cancel", "dependency", "framework", "pending", "wrong file", "wrong tenant", "wrong size", "changed", "corrupt"])("refuses %s without publishing", async reason => {
    const { options, file, delivery, controller } = await macJob(PKG, randomBytes(200))
    if (reason === "device") Object.assign(options, { inspect: async () => ({ mdm: "unknown", agentVerified: true }) })
    if (reason === "agent") options.inspect.mockResolvedValueOnce({ mdm: "enrolled", agentVerified: false })
    if (reason === "cancel") controller.abort()
    if (reason === "dependency") file.isDependency = true
    if (reason === "framework") file.isFrameworkFile = true
    if (reason === "pending") file.uploadState = "commitFilePending"
    if (reason === "wrong file") file.name = "Other.pkg"
    if (reason === "wrong tenant") options.provider.authorize.mockResolvedValueOnce("other/device")
    if (reason === "wrong size") delivery.stream = stream(randomBytes(199))
    if (reason === "changed") options.provider.open.mockImplementationOnce(async () => { file.id = randomUUID(); return delivery })
    if (reason === "corrupt") delivery.digest = () => "0".repeat(64)
    await expect(captureMacInstaller(options)).rejects.toThrow(reason === "corrupt" ? /digest/ : undefined)
    if (["device", "agent", "cancel", "dependency", "framework", "pending"].includes(reason)) expect(options.provider.open).not.toHaveBeenCalled()
    expect((await options.store.list(tenant)).sources).toEqual([])
  })

  it("shows the committed size and marks an incomplete read as unknown", async () => {
    const { options, file } = await macJob(DMG, randomBytes(1024))
    const details = () => readAppBackupDetails(tenant, options.appId, options.tokenForTenant, options.fetch)
    expect(await details()).toMatchObject({ packageBytes: 1024, macContentVersion: "1" })
    file.isCommitted = false
    expect(await details()).toMatchObject({ packageBytes: null, macContentVersion: null, assignments: [] })
  })

  it("keeps a DMG classified as a PKG exportable but blocks restore before writes", async () => {
    const plain = Buffer.alloc(1024)
    plain.write("koly", 512)
    plain.writeUInt32BE(4, 516)
    plain.writeUInt32BE(512, 520)
    plain.writeBigUInt64BE(128n, 728)
    plain.writeBigUInt64BE(384n, 736)
    const { options, file, app, folder } = await macJob(PKG, plain)
    file.name = app.fileName = "Example.dmg"
    const source = await captureMacInstaller(options)
    expect(source).toMatchObject({ format: "macos-dmg", receipt: { appType: PKG, schema: 2, container: "dmg" } })
    const snapshot = await options.store.configuration(tenant, source.id)
    expect(() => restoreBody(snapshot!, "Example")).toThrow("differs")
    const dest = join(folder, source.fileName)
    await options.store.export(tenant, source.id, dest)
    expect(await readFile(dest)).toEqual(plain)
  })

  function buildNativeFixture(folder: string) {
    const helper = join(folder, "stream-fixture")
    execFileSync("/usr/bin/clang", ["-mmacosx-version-min=13.0", "-fobjc-arc", "-Wall", "-Wextra", "-Werror",
      "-framework", "Security", "-framework", "ServiceManagement", "-framework", "Foundation",
      "test/native/MacStreamFixture.m", "-o", helper], { timeout: 30000 })
    return helper
  }

  it.runIf(process.platform === "darwin")("registers missing macOS services once and proceeds only when enabled", async () => {
    const { folder } = await workspace()
    execFileSync(buildNativeFixture(folder), ["--registration"], { timeout: 10000 })
  })

  it.runIf(process.platform === "darwin")("ends the waiting native broker if its desktop parent exits", async () => {
    const { folder } = await workspace()
    const helper = buildNativeFixture(folder)
    // The fixture inherits a pipe to this test. EOF requires both processes to exit.
    const output = execFileSync(process.execPath, ["-e", `
      const { spawn } = require("node:child_process")
      const child = spawn(process.argv[1], ["--watch-parent"], { stdio: ["ignore", "inherit", "pipe"] })
      child.stderr.once("data", data => process.stdout.write(data, () => process.exit(0)))
    `, helper], { encoding: "utf8", timeout: 10000 })
    expect(output).toBe("watching\n")
  })

  async function nativeStream(folder: string, plain: Buffer, options: Awaited<ReturnType<typeof macJob>>["options"]) {
    const helper = buildNativeFixture(folder)
    await writeFile(join(folder, "fixture"), plain, { mode: 0o600 })
    options.provider.open.mockImplementationOnce(async request => macDelivery(helper, request, options.signal, options.progress))
  }

  it.runIf(process.platform === "darwin" && !!process.env.TV_TEST_BRAVE_DMG)("replays the verified Brave 1.77.101 DMG through the native stream and encrypted store", async () => {
    const plain = await readFile(process.env.TV_TEST_BRAVE_DMG!)
    const sha256 = "6ee662df9a133910a68c71c36b56ec4c932575200318c615f7c3de1d561f8703"
    expect(createHash("sha256").update(plain).digest("hex")).toBe(sha256)
    const { options, file, app, folder, master } = await macJob(PKG, plain)
    file.name = app.fileName = "Brave-Browser-arm64.dmg"
    await nativeStream(folder, plain, options)
    const source = await captureMacInstaller(options)
    expect(source.sha256).toBe(sha256)
    await rm(join(folder, "fixture"))
    const reopened = new AppSourceStore(options.store.root, () => [master])
    const snapshot = await reopened.configuration(tenant, source.id)
    expect(() => restoreBody(snapshot!, "Example")).toThrow("differs")
    const exported = join(folder, source.fileName)
    await reopened.export(tenant, source.id, exported)
    expect(createHash("sha256").update(await readFile(exported)).digest("hex")).toBe(sha256)
  }, 60000)

  it.runIf(process.platform === "darwin").each([PKG, DMG] as const)("round trips a native %s through simulated delivery, encrypted storage and unassigned restore", async type => {
    const { folder } = await workspace(), input = join(folder, "input"), output = join(folder, "Example." + installers[type].extension)
    await mkdir(input)
    await writeFile(join(input, "readme.txt"), "TenuVault test fixture")
    if (type === PKG) execFileSync("/usr/bin/pkgbuild", ["--root", input, "--identifier", "com.example", "--version", "1", output], { timeout: 30_000 })
    else execFileSync("/usr/bin/hdiutil", ["create", "-quiet", "-fs", "HFS+", "-format", "UDZO", "-volname", "TVFixture", "-srcfolder", input, output], { timeout: 45_000 })
    const plain = await readFile(output)
    const { options, file, master } = await macJob(type, plain)
    await nativeStream(folder, plain, options)
    // A developer can include the real read-only Mac checks in the otherwise offline test.
    const source = await captureMacInstaller({
      ...options, inspect: process.env.TV_TEST_ENROLLED_MAC === "1" ? inspectMacDevice : options.inspect,
    })
    expect(options.provider.open).toHaveBeenCalledExactlyOnceWith({
      id: file.id, bytes: plain.length, extension: installers[type].extension,
    }, "Example")
    expect(source.receipt).toMatchObject({ schema: 2, contentFileId: file.id, delivery: "mac-agent" })
    expect(source.receipt).not.toHaveProperty("encryptedSha256")
    expect(options.tokenForTenant).toHaveBeenCalledTimes(2)
    expect(source.sha256).toBe(createHash("sha256").update(plain).digest("hex"))
    expect(source.format).toBe(installers[type].format)
    expect((await options.store.configuration(tenant, source.id))?.macFile?.id).toBe(file.id)
    const destination = join(folder, source.fileName)
    await options.store.export(tenant, source.id, destination)
    expect((await readFile(destination)).equals(plain)).toBe(true)

    // Restore from the reopened encrypted store. The original and export are no longer available.
    await rm(output)
    await rm(join(folder, "fixture"))
    await rm(destination)
    for (const target of [tenant, other]) {
      const remote = simulatedAppDestination()
      const service = new AppSourceService({
        knownTenant: id => id === tenant || id === other, folder: () => options.store.root, keys: () => [master],
        setFolder: vi.fn(), pickFolder: vi.fn(), pickExport: vi.fn(), openFolder: vi.fn(), confirmNewStore: vi.fn(),
        checkDevice: vi.fn(), signIn: vi.fn(), details: vi.fn(), apps: vi.fn(), printDetails: vi.fn(), downloadScript: vi.fn(),
        restorePlan: async () => "pro",
        restore: (store, captured, snapshot, tenantId, name, signal, progress) =>
          restoreCapturedApp(store, captured, snapshot, tenantId, name, {
            graph: remote.graph, fetch: remote.fetcher, signal, progress, wait: async () => {},
          }),
      })
      const review = await service.restoreReview(tenant, source.id)
      expect(review).toMatchObject({ blocker: null, mac: { primaryBundleId: "com.example", minimumOS: "11.0" } })
      const restore = () => service.restore(tenant, randomUUID(), source.id, target, "Restored", review.settingsHash)
      const result = await restore()
      expect(result).toMatchObject({ tenantId: target, contentVersion: "1", sourceId: source.id })
      const count = remote.calls.length
      expect(await restore()).toEqual(result)
      expect(remote.calls.slice(count).every(([method]) => method === "GET")).toBe(true)
      expect(remote.calls.filter(([method, path]) => method === "POST" && path.endsWith("/mobileApps"))).toHaveLength(1)
      expect(remote.calls.some(([method, path]) => method !== "GET" && path.endsWith("/assignments"))).toBe(false)
      expect(remote.app).toMatchObject({ "@odata.type": type, fileName: file.name, publishingState: "published", primaryBundleId: "com.example" })
      expect(remote.app).not.toHaveProperty("assignments")
      const profile = remote.calls.find(([, path]) => path.endsWith("/commit"))![2]!.fileEncryptionInfo as ContentEncryption
      const restored: Buffer[] = []
      await ingestContent(stream(remote.wire), profile, plain.length, async part => { restored.push(Buffer.from(part)) })
      expect(Buffer.concat(restored).equals(plain)).toBe(true)
    }
  }, 60_000)
})
