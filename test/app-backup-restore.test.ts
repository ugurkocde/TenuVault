import { simulatedAppDestination as destination } from "./helpers/app-restore-destination"
import { PKG, DMG, installers, type InstallerType } from "../src/shared/app-sources/installers"
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest"
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile, readdir, mkdir } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import JSZip from "jszip"
import { build } from "esbuild"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { AppSourceStore } from "../src/main/app-sources/store"
import { AppSourceService } from "../src/main/app-sources/service"
import { AuditSink, setMainAuditSink } from "../src/main/api/audit-sink"
import { pendingEvents, setAuditOutboxStore } from "../src/portal/lib/audit/outbox"
import { restoreDestinationPlan } from "../src/main/app-backup/restore-plan"
import { withPlanError } from "../src/shared/plan-errors"
import { LicenseService } from "../src/main/license/service"
import { memoryStore } from "./helpers"
import { PlanRequired, type Plan } from "../src/shared/plans"
import { ingestContent, type ContentEncryption } from "../src/main/app-backup/content-stream"
import { appRestoreAuditItem, restoreAppWithAudit, restoreCapturedApp, type AppRestoreAuditObservation } from "../src/main/app-backup/restore"
import { restoreGraph, putRestoreBlock, type RestoreGraph } from "../src/main/app-backup/restore-graph"
import { assertRestoredSettings, readRestoreSnapshot, restoreBody, snapshotHash, type AppRestoreSnapshot } from "../src/main/app-backup/restore-snapshot"
import { executionMetadata } from "../src/main/api/execution-metadata"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { FetchPreconditionError } from "../src/main/api/network-error"
import { fetchPrecondition } from "../src/shared/fetch-precondition"
import { RESOURCE_SCOPES } from "../src/shared/constants"
import { ConnectionCapabilities } from "../src/main/auth/connection-capabilities"
import { START_NOW_REMOVED_REASON, TENUVAULT_CLIENT_ID, type TenantConnection } from "../src/shared/tenant-connection"
import { resourcePackScopes, tenantPermissionPacks } from "../src/shared/services/permission-packs"
import { encryptRestoreContent, newRestoreSecrets } from "../src/main/app-backup/restore-encryption"

const tenant = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", target = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff", appId = "33333333-3333-3333-3333-333333333333"
const identity = { tenantId: tenant, appId, contentVersion: "1", contentFileId: `sha256:${"a".repeat(64)}`, appType: "#microsoft.graph.win32LobApp" as const }
const snapshot: AppRestoreSnapshot = { schema: 1, tenantId: tenant, appId, contentVersion: "1", observedAt: "2026-11-14T12:00:00Z", origin: "capture", relationships: [], app: {
  id: appId, "@odata.type": "#microsoft.graph.win32LobApp", committedContentVersion: "1", displayName: "Example", description: "An example", publisher: "Example Ltd", fileName: "Example.intunewin", setupFilePath: "setup.exe", installCommandLine: "setup.exe /quiet", uninstallCommandLine: "setup.exe /uninstall", rules: [{ "@odata.type": "#microsoft.graph.win32LobAppPowerShellScriptRule", ruleType: "detection", scriptContent: "ZXhpdCAw" }], installExperience: { runAsAccount: "system", deviceRestartBehavior: "suppress" }, returnCodes: [{ returnCode: 0, type: "success" }], roleScopeTagIds: ["987"], assignments: [{ target: { groupId: randomUUID() } }], categories: [{ id: randomUUID() }], size: 9,
} }
const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
async function* stream(buffer: Buffer) { for (let i = 0; i < buffer.length; i += 997) yield buffer.subarray(i, i + 997) }
async function fixture(configuration: AppRestoreSnapshot | null = snapshot, large = false) {
  const zip = new JSZip(); zip.file("setup.exe", randomBytes(large ? 5 * 1024 ** 2 : 128000)); const plain = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" })
  return captureFixture(plain, identity.appType, configuration)
}
async function captureFixture(plain: Buffer, appType: InstallerType, configuration: AppRestoreSnapshot | null) {
  const root = await mkdtemp(join(tmpdir(), "app-restore-")); roots.push(root)
  const master = randomBytes(32), store = new AppSourceStore(root, () => [master])
  const key = randomBytes(32), iv = randomBytes(16), macKey = randomBytes(32), cipher = createCipheriv("aes-256-cbc", key, iv)
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]), mac = createHmac("sha256", macKey).update(iv).update(encrypted).digest()
  const profile: ContentEncryption = { profileIdentifier: "ProfileVersion1", encryptionKey: key.toString("base64"), initializationVector: iv.toString("base64"), macKey: macKey.toString("base64"), mac: mac.toString("base64"), fileDigest: createHash("sha256").update(plain).digest("base64"), fileDigestAlgorithm: "SHA256" }
  const expected = { ...identity, appType }
  const source = await store.capture(expected, expected, stream(Buffer.concat([mac, iv, encrypted])), profile, plain.length, "Example", undefined, configuration ?? undefined)
  return { root, master, store, source, plain }
}
const options = (d: ReturnType<typeof destination>, signal = new AbortController().signal) => ({ graph: d.graph, fetch: d.fetcher as typeof fetch, signal, progress: vi.fn(), wait: async () => {} })

it.each(["before block", "before block list", "read-only switch", "Intune downgrade before block", "Intune downgrade before block list"])("checks the admitted connection %s", async boundary => {
  const f = await fixture(), d = destination()
  const packOptions = { azure: false, audit: false }
  let packs = tenantPermissionPacks({ intune: { access: "restore" }, entra: { access: "restore" } }, packOptions)
  let enabled = true
  let connection: TenantConnection = {
    version: 1, method: "tenuvaultApp", clientId: TENUVAULT_CLIENT_ID, origin: "wizard", createdAt: "", updatedAt: "",
    graphScopes: resourcePackScopes(packs, "graph"),
  }
  const caps = new ConnectionCapabilities(() => connection, () => packs, async () => enabled)
  const progress = vi.fn((value: import("../src/shared/app-sources/types").AppRestoreProgress) => {
    if (value.phase !== "uploading") return
    if (boundary === "before block" || (boundary === "before block list" && value.uploadedBytes > 0)) enabled = false
    if (boundary === "read-only switch") connection = { ...connection, method: null, clientId: "", needsSignInMethod: true }
    if (boundary === "Intune downgrade before block" || (boundary === "Intune downgrade before block list" && value.uploadedBytes > 0)) {
      packs = tenantPermissionPacks({ intune: { access: "backup" }, entra: { access: "restore" } }, packOptions)
    }
  })
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname.endsWith(".blob.core.windows.net")) return d.fetcher(input, init)
    return Response.json(await d.graph(init?.method as "GET" | "POST" | "PATCH", url.href, init?.body ? JSON.parse(String(init.body)) : undefined))
  })
  await expect(restoreAppWithAudit(f.store, f.source, snapshot, target, "Restored", {
    getGraphToken: async () => "fixture-token", fetch, signal: new AbortController().signal, progress, operationId: randomUUID(),
    authorizeUpload: () => caps.requireAppRestoreWrite(target, TENUVAULT_CLIENT_ID),
  })).rejects.toThrow(boundary === "read-only switch" ? START_NOW_REMOVED_REASON : boundary.startsWith("Intune") ? "This tenant has no restore access for this service yet. Choose Add access in the restore or deployment review, then try again." : "temporarily unavailable")
  expect(d.fetcher).toHaveBeenCalledTimes(boundary.endsWith("before block list") ? 1 : 0)
})

it.each([
  ["ownApp", appId, "ownApp", tenant, true],
  ["ownApp", appId, "tenuvaultApp", TENUVAULT_CLIENT_ID, false],
  ["tenuvaultApp", TENUVAULT_CLIENT_ID, "ownApp", tenant, false],
] as const)("handles a switch from %s (%s) to %s (%s) between installer blocks", async (method, clientId, nextMethod, nextClient, completes) => {
  const f = await fixture(snapshot, true), d = destination()
  const packs = tenantPermissionPacks({ intune: { access: "restore" } }, { azure: false, audit: false })
  let connection: TenantConnection = {
    version: 1, method, clientId, origin: "wizard", createdAt: "", updatedAt: "",
    graphScopes: resourcePackScopes(packs, "graph"),
  }
  const caps = new ConnectionCapabilities(() => connection, () => packs, async () => true)
  const authorizeRestore = () => caps.requireAppRestoreWrite(target, clientId)
  const graphClients: string[] = []
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname.endsWith(".blob.core.windows.net")) {
      const response = await d.fetcher(input, init)
      if (d.fetcher.mock.calls.length === 1) connection = { ...connection, method: nextMethod, clientId: nextClient }
      return response
    }
    graphClients.push(new Headers(init?.headers).get("authorization")!.slice("Bearer ".length))
    return Response.json(await d.graph(init?.method as "GET" | "POST" | "PATCH", url.href, init?.body ? JSON.parse(String(init.body)) : undefined))
  })
  const work = restoreAppWithAudit(f.store, f.source, snapshot, target, "Restored", {
    getGraphToken: async () => {
      const currentClient = connection.clientId
      await authorizeRestore()
      return currentClient
    },
    authorizeUpload: authorizeRestore,
    fetch, signal: new AbortController().signal, progress: vi.fn(), operationId: randomUUID(),
  })
  if (completes) {
    await work
    expect(d.fetcher.mock.calls.length).toBeGreaterThan(2)
    expect(graphClients[0]).toBe(clientId)
    expect(graphClients.at(-1)).toBe(nextClient)
  } else {
    await expect(work).rejects.toThrow("sign-in method changed")
    expect(d.fetcher).toHaveBeenCalledTimes(1)
    expect(graphClients.every(client => client === clientId)).toBe(true)
  }
})

it.each(["during preflight", "during token acquisition", "during bridge availability", "before app creation dispatch", "between uploads"] as const)("stops an installer restore when its source needs a sign-in method %s", async boundary => {
  const f = await fixture(snapshot, boundary === "between uploads"), d = destination()
  const own: TenantConnection = { version: 1, method: "ownApp", clientId: appId, origin: "wizard", createdAt: "", updatedAt: "", graphScopes: [] }
  let sourceConnection = own
  const switchSource = () => { sourceConnection = { ...own, method: null, clientId: "", needsSignInMethod: true } }
  const beforeCreation = boundary === "before app creation dispatch"
  const throughBridge = boundary === "during bridge availability" || beforeCreation
  const packs = tenantPermissionPacks({ intune: { access: "restore" } }, { azure: false, audit: false })
  const scopes = resourcePackScopes(packs, "graph")
  const shared: TenantConnection = { ...own, method: "tenuvaultApp", clientId: TENUVAULT_CLIENT_ID, graphScopes: scopes }
  let availabilityChecks = 0
  const caps = new ConnectionCapabilities(id => id === tenant ? sourceConnection : throughBridge ? shared : own, () => packs, async () => {
    if (++availabilityChecks === (beforeCreation ? 4 : 2)) {
      await Promise.resolve()
      switchSource()
    }
    return true
  })
  if (throughBridge) caps.requireIssuedToken(target, TENUVAULT_CLIENT_ID, RESOURCE_SCOPES.graph, "fixture-token", { grantedScopes: scopes })
  const network = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname.endsWith(".blob.core.windows.net")) {
      const response = await d.fetcher(input, init)
      if (boundary === "between uploads" && d.fetcher.mock.calls.length === 1) switchSource()
      return response
    }
    return Response.json(await d.graph(init?.method as "GET" | "POST" | "PATCH", url.href, init?.body ? JSON.parse(String(init.body)) : undefined))
  })
  const fetch = throughBridge ? createBridgedFetch({
    dispatch: vi.fn(), getDelegatedToken: vi.fn(), fetch: network,
    authorizeRequest: (url, input, init, tenant) => caps.authorizeRequest(url, input, init, tenant),
  }) : network
  const service = new AppSourceService({
    restoreAuthorization: (source, destination) => caps.appRestoreAuthorization(source, destination),
    restorePlan: async () => {
      if (boundary === "during preflight") switchSource()
      return "pro"
    },
    restore: (store, source, settings, destination, name, signal, progress, operationId, authorizeRestore) =>
      restoreAppWithAudit(store, source, settings, destination, name, {
        getGraphToken: async () => {
          if (boundary === "during token acquisition") switchSource()
          return "fixture-token"
        },
        authorizeDispatch: authorizeRestore,
        authorizeUpload: authorizeRestore ?? (() => caps.requireAppRestoreWrite(destination, own.clientId)),
        fetch, signal, progress, operationId,
      }),
    knownTenant: id => [tenant, target].includes(id), folder: () => f.root, keys: () => [f.master], setFolder: vi.fn(),
    pickFolder: vi.fn(), pickExport: vi.fn(), openFolder: vi.fn(), confirmNewStore: vi.fn(), checkDevice: vi.fn(),
    signIn: vi.fn(), details: vi.fn(), apps: vi.fn(), printDetails: vi.fn(), downloadScript: vi.fn(),
  })
  await expect(service.restore(tenant, randomUUID(), f.source.id, target, "Restored", snapshotHash(snapshot))).rejects.toThrow(START_NOW_REMOVED_REASON)
  if (throughBridge) expect(availabilityChecks).toBe(beforeCreation ? 4 : 2)
  expect(d.fetcher).toHaveBeenCalledTimes(boundary === "between uploads" ? 1 : 0)
  if (beforeCreation) {
    expect(network.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"])
    sourceConnection = own
    await expect(service.restore(tenant, randomUUID(), f.source.id, target, "Restored", snapshotHash(snapshot))).resolves.toMatchObject({ sourceId: f.source.id })
  } else {
    if (boundary !== "between uploads") expect(network).not.toHaveBeenCalled()
    expect(d.calls.some(([method, path]) => method === "PATCH" || path.endsWith("/commit"))).toBe(false)
  }
})

it.each(["block", "blocklist"])("checks both installer participants before the bridge dispatches the %s upload", async upload => {
  for (const reason of ["switch", "availability"] as const) {
    const f = await fixture(), d = destination()
    const own: TenantConnection = { version: 1, method: "ownApp", clientId: appId, origin: "wizard", createdAt: "", updatedAt: "" }
    let source: TenantConnection = { ...own, method: "tenuvaultApp", clientId: TENUVAULT_CLIENT_ID }
    let enabled = true
    let attempted = false
    const caps = new ConnectionCapabilities(id => id === tenant ? source : own, undefined, async () => true, () => enabled)
    caps.requireIssuedToken(target, own.clientId, RESOURCE_SCOPES.graph, "fixture-token")
    const fetch = createBridgedFetch({
      dispatch: vi.fn(), getDelegatedToken: vi.fn(),
      fetch: async (input, init) => {
        const url = new URL(String(input))
        if (url.hostname.endsWith(".blob.core.windows.net")) return d.fetcher(input, init)
        return Response.json(await d.graph(init?.method as "GET" | "POST" | "PATCH", url.href, init?.body ? JSON.parse(String(init.body)) : undefined))
      },
      authorizeRequest: (url, input, init, tenant) => {
        const authorization = caps.authorizeRequest(url, input, init, tenant)
        if (url.searchParams.get("comp") === upload) {
          attempted = true
          queueMicrotask(() => {
            if (reason === "switch") source = { ...own, method: null, clientId: "", needsSignInMethod: true }
            else enabled = false
          })
        }
        return authorization
      },
    })
    const authorization = caps.appRestoreAuthorization(tenant, target)
    await expect(executionMetadata.run({ connections: authorization.connections, appRestoreDestination: target }, () =>
      restoreAppWithAudit(f.store, f.source, snapshot, target, "Restored", {
        getGraphToken: async () => "fixture-token", fetch, signal: new AbortController().signal, operationId: randomUUID(), progress: vi.fn(),
        authorizeDispatch: authorization.authorize, authorizeUpload: authorization.authorize,
      })), reason).rejects.toThrow(reason === "switch" ? START_NOW_REMOVED_REASON : "temporarily unavailable")
    expect(attempted).toBe(true)
    expect(d.fetcher.mock.calls.map(([input]) => new URL(String(input)).searchParams.get("comp"))).toEqual(upload === "blocklist" ? ["block"] : [])
    expect(d.calls.some(([method, path]) => method === "PATCH" || path.endsWith("/commit"))).toBe(false)
  }
})

describe("app restore snapshots", () => {
  it("retains full scripts encrypted, survives key rotation and rejects cross-tenant reads and tampering", async () => {
    const f = await fixture(), retained = new AppSourceStore(f.root, () => [randomBytes(32), f.master])
    expect(await retained.configuration(tenant, f.source.id)).toEqual(snapshot)
    const file = join(f.root, tenant, f.source.id, "configuration.tvm"), data = await readFile(file)
    expect(data.includes(Buffer.from("setup.exe"))).toBe(false)
    await expect(retained.configuration(target, f.source.id)).rejects.toThrow()
    data[data.length - 1]! ^= 1; await writeFile(file, data)
    await expect(retained.configuration(tenant, f.source.id)).rejects.toThrow()
  })
  it("enriches an installer-only backup once with matching current settings and retains large inline scripts", async () => {
    const f = await fixture(null)
    expect(await f.store.configuration(tenant, f.source.id)).toBeNull()
    const value = structuredClone(snapshot); value.origin = "current-settings"
    value.app.rules = [{ ruleType: "detection", scriptContent: Buffer.alloc(90000, 65).toString("base64") }]
    await f.store.saveConfiguration(tenant, f.source.id, value)
    expect(await f.store.configuration(tenant, f.source.id)).toEqual(value)
    await expect(f.store.saveConfiguration(tenant, f.source.id, value)).rejects.toMatchObject({ code: "EEXIST" })
    expect((await f.store.list(tenant)).sources).toEqual([f.source])
  })
  it("omits source identifiers, assignments, scope tags and readonly fields from create payloads", () => {
    const body = restoreBody(snapshot, "Restored")
    expect(body).toMatchObject({ displayName: "Restored", roleScopeTagIds: ["0"], rules: snapshot.app.rules })
    for (const field of ["id", "assignments", "categories", "size", "committedContentVersion"]) expect(body).not.toHaveProperty(field)
  })
  it.each(["relationship", "script", "missing-rules"])("refuses unsupported %s before writes", async mode => {
    const value = structuredClone(snapshot)
    if (mode === "relationship") value.relationships.push({ targetId: randomUUID() })
    if (mode === "script") value.app.activeInstallScript = { targetId: randomUUID() }
    if (mode === "missing-rules") value.app.rules = []
    const f = await fixture(value), d = destination()
    await expect(restoreCapturedApp(f.store, f.source, value, target, "Restored", options(d))).rejects.toThrow()
    expect(d.calls).toEqual([])
  })
  it("follows beta relationship paging and rejects a mismatched settings version", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(snapshot.app)).mockResolvedValueOnce(Response.json({ value: [], "@odata.nextLink": `https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/${appId}/relationships?$skiptoken=x` })).mockResolvedValueOnce(Response.json({ value: [] }))
    const value = await readRestoreSnapshot(tenant, appId, "token", fetcher, "current-settings")
    expect(value.origin).toBe("current-settings"); expect(fetcher).toHaveBeenCalledTimes(3)
    const f = await fixture()
    await expect(f.store.saveConfiguration(tenant, f.source.id, { ...value, contentVersion: "2" })).rejects.toThrow("match")
  })
})

describe("cross-tenant restore engine", () => {
  it("keeps cancellation during creation journaling retryable before a POST", async () => {
    const f = await fixture(), d = destination(), controller = new AbortController()
    const save = f.store.writeRestoreRecord.bind(f.store)
    vi.spyOn(f.store, "writeRestoreRecord").mockImplementation(async (tenant, source, destination, record) => {
      await save(tenant, source, destination, record)
      if ((record as { creationStarted: boolean; appId?: string }).creationStarted && !(record as { appId?: string }).appId) controller.abort()
    })
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", options(d, controller.signal))).rejects.toThrow()
    expect(d.calls.every(([method]) => method === "GET")).toBe(true)
    expect(await f.store.readRestoreRecord(tenant, f.source.id, target)).toMatchObject({ creationStarted: false })
    await restoreCapturedApp(new AppSourceStore(f.root, () => [f.master]), f.source, snapshot, target, "Restored", options(d))
    expect(d.calls.filter(([m, p]) => m === "POST" && p.endsWith("/mobileApps"))).toHaveLength(1)
  })
  it("refuses changed settings on a completed retry without rewriting the app", async () => {
    const f = await fixture(), d = destination()
    await restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", options(d))
    const writes = d.calls.filter(([m]) => m !== "GET").length
    d.app!.installCommandLine = "different.exe"
    const opts = options(d)
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", opts)).rejects.toThrow("installCommandLine")
    expect(d.calls.filter(([m]) => m !== "GET")).toHaveLength(writes)
    expect(opts.progress).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "completed" }))
  })
  it("holds exclusive ownership before the journal is read and through destination writes", async () => {
    const f = await fixture(), d = destination(), second = destination()
    let release!: () => void, entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
    const opts = options(d), original = opts.graph
    opts.graph = async (method, url, body) => { if (!d.calls.length) { entered(); await gate }; return original(method, url, body) }
    const first = restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", opts)
    await ready
    try {
      const contender = new AppSourceStore(f.root, () => [f.master])
      const read = vi.spyOn(contender, "readRestoreRecord")
      await expect(restoreCapturedApp(contender, f.source, snapshot, target, "Restored", options(second))).rejects.toThrow("owns this restore")
      expect(read).not.toHaveBeenCalled(); expect(second.calls).toEqual([])
    } finally { release(); await first }
    expect((await readdir(join(f.root, tenant, f.source.id))).some(n => n.endsWith(".lock"))).toBe(false)
  })

  it("waits for a new file's upload URI instead of renewing before allocation", async () => {
    const f = await fixture(), d = destination(), opts = options(d); let initial = true
    opts.graph = async (method, url, body) => {
      const value = await d.graph(method, url, body)
      if (method === "GET" && value.uploadState === "azureStorageUriRequestSuccess" && initial) { initial = false; return { ...value, uploadState: "success", azureStorageUri: null } }
      return value
    }
    await restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", opts)
    expect(initial).toBe(false)
    expect(d.calls.some(([, path]) => path.endsWith("/renewUpload"))).toBe(false)
  })
  it("renews an expired issued URI without sending an action body", async () => {
    const f = await fixture(), d = destination(), opts = options(d)
    opts.graph = async (method, url, body) => {
      const value = await d.graph(method, url, body)
      return value.uploadState === "azureStorageUriRequestSuccess" ? { ...value, azureStorageUriExpirationDateTime: new Date(Date.now() - 1000).toISOString() } : value
    }
    await restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", opts)
    const renewals = d.calls.filter(([, path]) => path.endsWith("/renewUpload"))
    expect(renewals).toHaveLength(1); expect(renewals[0]![2]).toBeUndefined()
  })
  it.each(["azureStorageUriRequestFailed", "azureStorageUriRenewalFailed", "azureStorageUriRequestTimedOut"])("retains a %s draft without unsupported cleanup or duplicate creation", async state => {
    const f = await fixture(), d = destination(), opts = options(d)
    opts.graph = async (method, url, body) => {
      const value = await d.graph(method, url, body)
      if (method === "GET" && value.uploadState) value.uploadState = state
      return value
    }
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", opts)).rejects.toThrow("cannot resume this failed upload")
    const writes = d.calls.filter(([method]) => method !== "GET").length
    await expect(restoreCapturedApp(new AppSourceStore(f.root, () => [f.master]), f.source, snapshot, target, "Restored", opts)).rejects.toThrow("retained for review")
    expect(d.calls.filter(([method]) => method !== "GET")).toHaveLength(writes)
    expect(d.calls.filter(([m, p]) => m === "POST" && p.endsWith("/mobileApps"))).toHaveLength(1)
    expect(d.calls.some(([, p]) => p.endsWith("/renewUpload"))).toBe(false)
    expect(d.fetcher).not.toHaveBeenCalled()
  })
  it("uploads a fresh encrypted installer, verifies commit, publishes unassigned and retries without duplicating", async () => {
    const f = await fixture(), d = destination(), audit = vi.fn(), opts = { ...options(d), audit }
    const result = await restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", opts)
    expect(result).toMatchObject({ tenantId: target, sourceId: f.source.id, contentVersion: "1" })
    const commit = d.calls.find(([, p]) => p.endsWith("/commit"))![2]!.fileEncryptionInfo as ContentEncryption
    const written: Buffer[] = []
    await ingestContent(stream(d.wire), commit, f.plain.length, async b => { written.push(Buffer.from(b)) })
    expect(Buffer.concat(written)).toEqual(f.plain)
    const operationId = audit.mock.lastCall?.[0]?.operationId
    expect(operationId).toBeTruthy()
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ operationId, appId: result.appId, creationApplied: true, metadataVerified: true, publicationVerified: true }))
    expect(await restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", opts)).toEqual(result)
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ operationId, appId: result.appId, unchanged: true, publicationVerified: true }))
    expect(d.calls.filter(([m, p]) => m === "POST" && p.endsWith("/mobileApps"))).toHaveLength(1)
    expect(d.calls.some(([m, p]) => m !== "GET" && p.endsWith("/assignments"))).toBe(false)
    expect(opts.progress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "completed" }))
  })
  it("reconciles a successful create whose response was lost without a second create", async () => {
    const f = await fixture(), d = destination(); d.loseCreate()
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", options(d))).rejects.toThrow("Lost create")
    const restarted = new AppSourceStore(f.root, () => [f.master])
    await restoreCapturedApp(restarted, f.source, snapshot, target, "Restored", options(d))
    expect(d.calls.filter(([m, p]) => m === "POST" && p.endsWith("/mobileApps"))).toHaveLength(1)
  })
  it("cancels mid-upload without publishing, then resumes the same app after restart", async () => {
    const f = await fixture(snapshot, true), d = destination(), controller = new AbortController(), opts = options(d, controller.signal)
    opts.progress = vi.fn(value => { if (value.phase === "uploading" && value.uploadedBytes > 0) controller.abort() })
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", opts)).rejects.toThrow()
    expect(d.calls.some(([method]) => method === "PATCH")).toBe(false)
    await restoreCapturedApp(new AppSourceStore(f.root, () => [f.master]), f.source, snapshot, target, "Restored", options(d))
    expect(d.calls.filter(([m, p]) => m === "POST" && p.endsWith("/mobileApps"))).toHaveLength(1)
  })
  it("refuses to modify a draft that someone assigned and refuses a changed retry name", async () => {
    const f = await fixture(), d = destination(); d.loseCreate()
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", options(d))).rejects.toThrow()
    d.assign()
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", options(d))).rejects.toThrow("assigned")
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Different", options(d))).rejects.toThrow("different settings")
  })
  it.each(["missing-commit", "wrong-size", "failed-commit"])("does not publish or report success for %s", async mode => {
    const f = await fixture(), d = destination(), opts = options(d)
    opts.graph = async (method, url, body) => {
      const value = await d.graph(method, url, body)
      if (value.uploadState === "commitFileSuccess") {
        if (mode === "missing-commit") return { ...value, isCommitted: false }
        if (mode === "wrong-size") return { ...value, size: f.source.bytes + 1 }
        return { ...value, uploadState: "commitFileFailed" }
      }
      return value
    }
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", opts)).rejects.toThrow()
    expect(d.calls.some(([method]) => method === "PATCH")).toBe(false)
    expect(opts.progress).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "completed" }))
  })
  it("keeps an ambiguous create fail-closed when no matching destination can be found", async () => {
    const f = await fixture(), d = destination(); d.loseCreate()
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", options(d))).rejects.toThrow()
    const opts = options(d)
    opts.graph = async (method, url, body) => method === "GET" && new URL(url).pathname.endsWith("/mobileApps") ? { value: [] } : d.graph(method, url, body)
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", opts)).rejects.toThrow("could not be confirmed")
    expect(d.calls.filter(([m, p]) => m === "POST" && p.endsWith("/mobileApps"))).toHaveLength(1)
  })
  it("authenticates a corrupt installer before any destination writes", async () => {
    const f = await fixture(), d = destination(), file = join(f.root, tenant, f.source.id, "artifact.tvs"), data = await readFile(file)
    data[data.length - 1]! ^= 1; await writeFile(file, data)
    await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", options(d))).rejects.toThrow()
    expect(d.calls.every(([method]) => method === "GET")).toBe(true)
  })
})

it.each(["cancelled", "failed"] as const)("queues one %s preflight outcome without reading the restore journal", async status => {
  const f = await fixture(), controller = new AbortController(), operationId = randomUUID()
  await f.store.writeRestoreRecord(tenant, f.source.id, target, {
    schema: 1, id: randomUUID(), sourceId: f.source.id, target, name: "Restored", settingsHash: snapshotHash(snapshot),
    secrets: newRestoreSecrets(), creationStarted: false,
  })
  let release!: () => void, entered!: () => void
  const signingIn = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const read = vi.spyOn(f.store, "readRestoreRecord")
  const journal = memoryStore(), account = "apprestoretest"
  setAuditOutboxStore(journal)
  setMainAuditSink(new AuditSink({
    store: journal,
    bind: tenantId => tenantId === target ? { tenantId, storageAccountName: account, user: { id: appId, name: "Admin", email: "" } } : undefined,
    transport: async () => { throw new Error("Offline") },
  }))
  const privateError = "private Microsoft sign-in error"
  const getGraphToken = vi.fn(async () => {
    entered()
    await gate
    throw new Error(privateError)
  })
  const fetch = vi.fn()
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  try {
    const operation = restoreAppWithAudit(f.store, f.source, snapshot, target, "Restored", {
      operationId, getGraphToken, authorizeUpload: async () => {}, fetch, signal: controller.signal, progress: vi.fn(),
    })
    await signingIn
    if (status === "cancelled") controller.abort()
    release()
    await expect(operation).rejects.toThrow(status === "cancelled" ? "aborted" : "Microsoft sign-in for the destination failed before any change was sent.")
    expect(getGraphToken).toHaveBeenCalledOnce()
    expect(read).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(pendingEvents(account)).toMatchObject([{
      action: "Restore app backup",
      job: { operationId, sourceBackupId: f.source.id, status, reason: "RESTORE_PREPARATION_FAILED" },
    }])
    expect(journal.get("audit.pending-events")).not.toContain(privateError)
  } finally {
    warn.mockRestore()
    setMainAuditSink(undefined)
    setAuditOutboxStore()
  }
})

it.each([true, false])("binds service restore to both configured tenants and the reviewed settings hash (destination storage: %s)", async (destinationHasStorage) => {
  const f = await fixture(), restore = vi.fn(async () => ({ appId: randomUUID(), tenantId: target, name: "Restored", contentVersion: "1", sourceId: f.source.id }))
  const service = new AppSourceService({ restore, restorePlan: async () => "pro", knownTenant: t => [tenant, target].includes(t), folder: () => f.root, keys: () => [f.master], setFolder: vi.fn(), pickFolder: vi.fn(), pickExport: vi.fn(), openFolder: vi.fn(), confirmNewStore: vi.fn(), checkDevice: vi.fn(), signIn: vi.fn(), details: vi.fn(), apps: vi.fn(), printDetails: vi.fn(), downloadScript: vi.fn() })
  expect((await service.restoreReview(tenant, f.source.id)).settingsHash).toBe(snapshotHash(snapshot))
  expect(() => service.restore(tenant, randomUUID(), f.source.id, randomUUID(), "Restored", snapshotHash(snapshot))).toThrow("configured")
  const account = "apprestoretest", operationId = randomUUID(), journal = memoryStore()
  setAuditOutboxStore(journal)
  setMainAuditSink(new AuditSink({
    store: journal,
    bind: destination => destination === tenant || destinationHasStorage && destination === target
      ? { tenantId: destination, storageAccountName: account, user: { id: appId, name: "Admin", email: "" } }
      : undefined,
    transport: async () => { throw new Error("Offline") },
  }))
  try {
    await expect(service.restore(tenant, operationId, f.source.id, target, "Restored", "0".repeat(64))).rejects.toThrow("The app settings changed. Review them before restoring.")
    expect(restore).not.toHaveBeenCalled()
    expect(pendingEvents(account)).toMatchObject([{
      user: { tenantId: destinationHasStorage ? target : tenant, id: destinationHasStorage ? appId : "unknown" },
      job: { operationId, sourceBackupId: f.source.id, status: "failed", reason: "RESTORE_PREPARATION_FAILED",
        ...(!destinationHasStorage ? { destinationTenantId: target } : {}) },
    }])
    if (destinationHasStorage) expect(pendingEvents(account)[0]?.job?.destinationTenantId).toBeUndefined()
  } finally {
    setMainAuditSink(undefined)
    setAuditOutboxStore()
  }
  await service.restore(tenant, randomUUID(), f.source.id, target, "Restored", snapshotHash(snapshot))
  expect(restore).toHaveBeenCalledOnce()
})

describe("restore into another tenant needs the destination's plan", () => {
  const restored = (destination: string) => ({ appId: randomUUID(), tenantId: destination, name: "Restored", contentVersion: "1", sourceId: "" })
  async function planService(plan: Plan | null, lookup = true) {
    const f = await fixture(), restore = vi.fn(async (_s: unknown, _c: unknown, _n: unknown, destination: string) => restored(destination)), restorePlan = vi.fn(async () => plan)
    const service = new AppSourceService({ restore, ...(lookup ? { restorePlan } : {}), knownTenant: t => [tenant, target].includes(t), folder: () => f.root, keys: () => [f.master], setFolder: vi.fn(), pickFolder: vi.fn(), pickExport: vi.fn(), openFolder: vi.fn(), confirmNewStore: vi.fn(), checkDevice: vi.fn(), signIn: vi.fn(), details: vi.fn(), apps: vi.fn(), printDetails: vi.fn(), downloadScript: vi.fn() })
    return { f, service, restore, restorePlan, run: (destination: string) => service.restore(tenant, randomUUID(), f.source.id, destination, "Restored", snapshotHash(snapshot)) }
  }
  // A Pro trial is a "pro" plan from the entitlement check, like a paid Pro license.
  it.each([["Community", "community"], ["no plan", null], ["Pro trial", "pro"], ["Pro", "pro"], ["MSP", "msp"]] as const)("restores into the source tenant on %s without asking for a plan", async (_label, plan) => {
    for (const destination of [tenant, tenant.toUpperCase()]) {
      const { run, restore, restorePlan } = await planService(plan)
      await expect(run(destination)).resolves.toMatchObject({ tenantId: tenant })
      expect(restore).toHaveBeenCalledOnce()
      expect(restorePlan).not.toHaveBeenCalled()
    }
  })
  it.each([["Community", "community"], ["no plan", null]] as const)("refuses another tenant on %s before any destination write", async (_label, plan) => {
    for (const destination of [target, target.toUpperCase()]) {
      const { run, restore, restorePlan } = await planService(plan)
      const error = await run(destination).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(PlanRequired)
      expect((error as PlanRequired).feature).toBe("appRestoreOtherTenant")
      expect(restorePlan).toHaveBeenCalledExactlyOnceWith(target)
      expect(restore).not.toHaveBeenCalled()
    }
  })
  it.each([["Pro trial", "pro"], ["Pro", "pro"], ["MSP", "msp"]] as const)("restores into another tenant on %s", async (_label, plan) => {
    const { run, restore, restorePlan } = await planService(plan)
    await expect(run(target.toUpperCase())).resolves.toMatchObject({ tenantId: target })
    expect(restorePlan).toHaveBeenCalledExactlyOnceWith(target)
    expect(restore).toHaveBeenCalledOnce()
  })
  it("refuses another tenant when this build has no plan lookup", async () => {
    const { run, restore } = await planService("msp", false)
    await expect(run(target)).rejects.toBeInstanceOf(PlanRequired)
    expect(restore).not.toHaveBeenCalled()
    await expect(run(tenant)).resolves.toMatchObject({ tenantId: tenant })
  })
  it("sends the refusal as the plan error the plan dialog reads", async () => {
    const { run } = await planService("community")
    expect(await withPlanError(() => run(target))).toEqual({ planError: { code: "plan_required", message: expect.stringContaining("included in TenuVault Pro and Enterprise"), upgrade: "appRestoreOtherTenant" } })
  })
})

describe("the restore reads the destination plan on record without changing the license", () => {
  const contract = JSON.parse(readFileSync(join(__dirname, "fixtures/license-contract.json"), "utf8")) as { tenantId: string; installId: string; publicKey: string; tokens: { name: string; payload: { act: string; iat: number }; token: string }[] }
  const destination = contract.tenantId, token = (name: string) => contract.tokens.find(entry => entry.name === name)!
  const MUTATING = ["requireEntitlement", "requireRecovery", "checkNewTenant", "startTenantTrial", "tenantTrialAction", "setKey", "replaceKey", "setShared", "refreshAll", "retry", "releaseTenant", "deactivate", "chooseCommunity", "recordTrialUsage"] as const
  afterEach(() => { vi.useRealTimers() })
  async function attempt(state: Record<string, string>) {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime((contract.tokens[0]!.payload.iat + 3600) * 1000)
    const store = memoryStore(); store.set("license.installId", contract.installId)
    for (const [key, value] of Object.entries(state)) store.set(key, value)
    const fetcher = vi.fn(async () => Response.json({ reason: "unexpected" }, { status: 500 }))
    const license = new LicenseService({ store, persist: true, publicKey: contract.publicKey, apiBase: "https://www.tenuvault.com", appVersion: "0.5.3", platform: "win32", idToken: async () => "header.payload.signature", clientId: () => "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f", fetch: fetcher as typeof fetch })
    license.status([tenant, destination])
    const mutations = MUTATING.map(name => vi.spyOn(license, name))
    const before = new Map(store.values)
    const f = await fixture(), restore = vi.fn(async () => ({ appId: randomUUID(), tenantId: destination, name: "Restored", contentVersion: "1", sourceId: f.source.id }))
    const service = new AppSourceService({ restore, restorePlan: restoreDestinationPlan(license), knownTenant: t => [tenant, destination].includes(t), folder: () => f.root, keys: () => [f.master], setFolder: vi.fn(), pickFolder: vi.fn(), pickExport: vi.fn(), openFolder: vi.fn(), confirmNewStore: vi.fn(), checkDevice: vi.fn(), signIn: vi.fn(), details: vi.fn(), apps: vi.fn(), printDetails: vi.fn(), downloadScript: vi.fn() })
    const outcome = await service.restore(tenant, randomUUID(), f.source.id, destination, "Restored", snapshotHash(snapshot)).then(() => "restored", (error: unknown) => error)
    for (const spy of mutations) expect(spy, spy.getMockName()).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    expect(new Map(store.values)).toEqual(before)
    return { outcome, restore, store }
  }
  const activation = (name: string, key = "TENU-RESTORE-KEY-0001") => ({ "license.state": JSON.stringify({ key, activations: { [destination]: { activationId: token(name).payload.act, token: token(name).token, ...(name.includes("tenant trial") ? { source: "trial" } : {}) } } }) })
  it("refuses a Community install with two tenants and no Community tenant chosen, and leaves the choice unset", async () => {
    const { outcome, restore, store } = await attempt({})
    expect(outcome).toBeInstanceOf(PlanRequired)
    expect(restore).not.toHaveBeenCalled()
    expect(store.get("license.communityTenant")).toBeNull()
  })
  it("refuses a destination that is the Community tenant", async () => {
    const { outcome, restore } = await attempt({ "license.communityTenant": destination })
    expect(outcome).toBeInstanceOf(PlanRequired); expect(restore).not.toHaveBeenCalled()
  })
  it("refuses a key install whose destination is not activated, without activating it", async () => {
    const { outcome, restore, store } = await attempt({ "license.state": JSON.stringify({ key: "TENU-RESTORE-KEY-0001", activations: {} }) })
    expect(outcome).toBeInstanceOf(PlanRequired); expect(restore).not.toHaveBeenCalled()
    expect(JSON.parse(store.get("license.state")!).activations).toEqual({})
  })
  it.each([["Pro", "v1 pro"], ["MSP", "v1 msp"], ["Pro trial", "v2 tenant trial"]])("restores into a destination with %s on record", async (_label, name) => {
    const { outcome, restore } = await attempt(activation(name))
    expect(outcome).toBe("restored"); expect(restore).toHaveBeenCalledOnce()
  })
})

it("keeps destination tokens off storage and rejects foreign origins before fetching", async () => {
  const fetcher = vi.fn(async () => Response.json({ value: [] })), signal = new AbortController().signal
  const graph = restoreGraph(async () => "destination-token", fetcher, signal)
  await expect(graph("POST", "https://evil.test/beta/deviceAppManagement/mobileApps", {})).rejects.toThrow()
  await expect(putRestoreBlock("https://evil.test/file?sig=secret", { comp: "block" }, Buffer.from("test"), fetcher, signal)).rejects.toThrow()
  expect(fetcher).not.toHaveBeenCalled()
  await graph("GET", "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps?$top=1")
  expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/beta/"), expect.objectContaining({ headers: expect.objectContaining({ authorization: "Bearer destination-token" }), redirect: "error" }))
})

it("classifies sign-in and authorization failures before dispatch", async () => {
  const fetcher = vi.fn<typeof fetch>()
  const signal = new AbortController().signal
  const url = "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps"
  const authorizationFails = restoreGraph(async () => "destination-token", fetcher, signal,
    vi.fn().mockRejectedValue(new Error("connection changed")))
  const tokenFails = restoreGraph(vi.fn().mockRejectedValue(new Error("token failed")), fetcher, signal)

  const authorizationResult = authorizationFails("POST", url, {})
  await expect(authorizationResult).rejects.toBeInstanceOf(FetchPreconditionError)
  await expect(authorizationResult).rejects.toThrow("connection changed")
  await expect(tokenFails("POST", url, {})).rejects.toBeInstanceOf(FetchPreconditionError)
  expect(fetcher).not.toHaveBeenCalled()
})

it("classifies refused upload authorization before dispatch", async () => {
  const fetcher = vi.fn<typeof fetch>()
  const message = "connection changed"
  const authorizeUpload = vi.fn().mockRejectedValue(new Error(message))
  const result = putRestoreBlock("https://example.blob.core.windows.net/file?sig=test", { comp: "block" },
    Buffer.from("test"), fetcher, new AbortController().signal, authorizeUpload)

  await expect(result).rejects.toBeInstanceOf(FetchPreconditionError)
  expect(fetchPrecondition(await result.catch((error: unknown) => error))).toEqual({ message })
  expect(fetcher).not.toHaveBeenCalled()
})

it("keeps an abort during upload authorization as the abort", async () => {
  const fetcher = vi.fn<typeof fetch>()
  const controller = new AbortController()
  const authorizeUpload = vi.fn(async () => {
    controller.abort()
    throw new Error("connection changed")
  })
  const result = putRestoreBlock("https://example.blob.core.windows.net/file?sig=test", { comp: "block" },
    Buffer.from("test"), fetcher, controller.signal, authorizeUpload)

  await expect(result).rejects.toBe(controller.signal.reason)
  expect(fetcher).not.toHaveBeenCalled()
})

it("uses the precondition helper to wrap existing errors in src/main", async () => {
  const root = join(import.meta.dirname, "../src/main")
  const helper = join(root, "api/network-error.ts")
  const directWrap = /\bnew\s+FetchPreconditionError\s*\(\s*[$\w]+\s*,?\s*\)/
  const offenders: string[] = []
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue
    const path = join(entry.parentPath, entry.name)
    if (path !== helper && directWrap.test(await readFile(path, "utf8"))) offenders.push(relative(root, path))
  }
  expect(offenders.sort(), "Use asPrecondition(error) to wrap existing errors in src/main.").toEqual([])
})

it("uses fresh ProfileVersion1 keys and refuses altered content on the second encryption pass", async () => {
  const plain = Buffer.from("captured installer"), expected = { bytes: plain.length, sha256: createHash("sha256").update(plain).digest("hex") }, secrets = newRestoreSecrets(), result: { profile?: ContentEncryption } = {}
  for await (const _ of encryptRestoreContent(stream(plain), secrets, expected, result)) { /* First verification pass. */ }
  expect(newRestoreSecrets()).not.toEqual(secrets)
  const altered = Buffer.from(plain); altered[0]! ^= 1
  const consume = async () => { for await (const _ of encryptRestoreContent(stream(altered), secrets, expected, {}, result.profile)) { /* Upload remains uncommitted. */ } }
  await expect(consume()).rejects.toThrow("integrity")
})

it.each([401, 403, 429, 503])("reports destination HTTP %s without leaking response data", async status => {
  const graph = restoreGraph(async () => "private-token", async () => new Response("secret-service-error", { status }), new AbortController().signal)
  await expect(graph("GET", "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps")).rejects.toThrow(`HTTP ${status}`)
  await expect(graph("GET", "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps")).rejects.not.toThrow("secret-service-error")
})

it.each([200, 204])("accepts Intune's empty HTTP %s acknowledgments only for void actions", async status => {
  const graph = restoreGraph(async () => "token", async () => new Response(null, { status }), new AbortController().signal)
  const base = "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/11111111-1111-1111-1111-111111111111"
  const file = `${base}/microsoft.graph.win32LobApp/contentVersions/1/files/22222222-2222-2222-2222-222222222222`
  await expect(graph("POST", `${file}/renewUpload`, {})).resolves.toEqual({})
  await expect(graph("POST", `${file}/commit`, {})).resolves.toEqual({})
  await expect(graph("PATCH", base, {})).resolves.toEqual({})
  await expect(graph("GET", base)).rejects.toThrow("no metadata")
  await expect(graph("POST", `${base}/microsoft.graph.win32LobApp/contentVersions`, {})).rejects.toThrow("no metadata")
})
it("handles a streamed empty action response and sanitizes malformed metadata", async () => {
  const base = "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps"
  const graph = restoreGraph(async () => "token", async () => new Response("", { status: 200 }), new AbortController().signal)
  await expect(graph("PATCH", `${base}/11111111-1111-1111-1111-111111111111`, {})).resolves.toEqual({})
  await expect(graph("POST", base, {})).rejects.toThrow("no metadata")
  const malformed = restoreGraph(async () => "token", async () => new Response("private truncated response", { status: 200 }), new AbortController().signal)
  await expect(malformed("GET", base)).rejects.toThrow("invalid metadata")
  await expect(malformed("GET", base)).rejects.not.toThrow("private truncated")
})

it("verifies that the destination retained detection scripts and installation settings", () => {
  const body = restoreBody(snapshot, "Restored"), actual = structuredClone(body)
  expect(() => assertRestoredSettings(body, actual)).not.toThrow()
  actual.rules = [{ ruleType: "detection", scriptContent: "changed" }]
  expect(() => assertRestoredSettings(body, actual)).toThrow("rules")
})


describe("restore ownership across processes", () => {
  let bundle: string
  beforeAll(async () => {
    bundle = join(tmpdir(), `restore-lock-${randomUUID()}.cjs`)
    await build({ entryPoints: ["src/main/app-sources/store.ts"], bundle: true, platform: "node", format: "cjs", outfile: bundle, logLevel: "silent" })
  })
  afterAll(async () => { await rm(bundle, { force: true }) })
  it("refuses a live owner, retains a foreign owner's lock, and recovers a crashed local owner", async () => {
    const f = await fixture(), installation = randomUUID()
    const script = `const {AppSourceStore}=require(${JSON.stringify(bundle)});new AppSourceStore(${JSON.stringify(f.root)},()=>[Buffer.from(${JSON.stringify(f.master.toString("hex"))},'hex')],undefined,${JSON.stringify(installation)}).withRestoreLock(${JSON.stringify(tenant)},${JSON.stringify(f.source.id)},${JSON.stringify(target)},new AbortController().signal,async()=>{process.send('locked');await new Promise(()=>{setInterval(()=>{},1000)})}).catch(()=>process.exit(9));`
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "pipe", "ipc"] })
    const exited = once(child, "exit")
    try {
      await Promise.race([once(child, "message"), exited.then(() => { throw new Error("Lock owner exited early") })])
      const local = new AppSourceStore(f.root, () => [f.master], undefined, installation), action = vi.fn(async () => "ok")
      await expect(local.withRestoreLock(tenant, f.source.id, target, new AbortController().signal, action)).rejects.toThrow("owns this restore")
      // A different destination uses an independent lock.
      await expect(local.withRestoreLock(tenant, f.source.id, randomUUID(), new AbortController().signal, async () => "different")).resolves.toBe("different")
      child.kill("SIGKILL"); await exited
      const foreign = new AppSourceStore(f.root, () => [f.master], undefined, randomUUID())
      await expect(foreign.withRestoreLock(tenant, f.source.id, target, new AbortController().signal, action)).rejects.toThrow("owns this restore")
      expect(action).not.toHaveBeenCalled()
      await expect(local.withRestoreLock(tenant, f.source.id, target, new AbortController().signal, action)).resolves.toBe("ok")
      expect(action).toHaveBeenCalledOnce()
    } finally { child.kill("SIGKILL"); await exited }
  }, 15000)
  it.each(["empty", "malformed"])("does not reclaim an unknown %s lock", async kind => {
    const f = await fixture(), directory = join(f.root, tenant, f.source.id, `.restore-${target}.lock`)
    await mkdir(directory)
    if (kind === "malformed") await writeFile(join(directory, `${randomUUID()}.tvm`), "invalid owner")
    const action = vi.fn(async () => {})
    await expect(f.store.withRestoreLock(tenant, f.source.id, target, new AbortController().signal, action)).rejects.toThrow("owns this restore")
    expect(action).not.toHaveBeenCalled(); expect(await readdir(directory)).toHaveLength(kind === "empty" ? 0 : 1)
  })
})

it("records a resumed draft as created and a read-only refusal as failed for the same operation", async () => {
  const f = await fixture(), d = destination()
  const original = { folder: "Apps", outcome: "unattempted" as const }
  const audit = vi.fn<(event: AppRestoreAuditObservation) => void>()
  const optionsWithAudit = { ...options(d), audit }
  const interrupted: RestoreGraph = async (method, url, body) => {
    if (method === "GET" && url.endsWith("/assignments")) throw new Error("HTTP 403")
    return d.graph(method, url, body)
  }
  await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", { ...optionsWithAudit, graph: interrupted })).rejects.toThrow("HTTP 403")
  expect(appRestoreAuditItem(original, audit.mock.lastCall?.[0], true).outcome).toBe("partial")
  const operationId = audit.mock.lastCall?.[0].operationId
  const writes = d.calls.filter(([method]) => method !== "GET").length
  await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", { ...optionsWithAudit, graph: interrupted })).rejects.toThrow("HTTP 403")
  expect(d.calls.filter(([method]) => method !== "GET")).toHaveLength(writes)
  expect(audit.mock.lastCall?.[0].operationId).toBe(operationId)
  expect(appRestoreAuditItem(original, audit.mock.lastCall?.[0], true)).toMatchObject({ outcome: "failed", targetId: d.app!.id, applied: [] })
  await restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", optionsWithAudit)
  expect(appRestoreAuditItem(original, audit.mock.lastCall?.[0])).toMatchObject({
    outcome: "created", targetId: d.app!.id, applied: [{ operation: "publish", field: "content" }],
  })
})

it.each([400, 403, 429, "lost response"] as const)(
  "retries a rejected creation safely after %s",
  async (status) => {
    const f = await fixture(),
      d = destination()
    let attempts = 0
    const send: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      const method = init!.method as "GET" | "POST" | "PATCH"
      const create = method === "POST" && url.pathname.endsWith("/mobileApps")
      if (create && ++attempts === 1 && typeof status === "number") {
        return Response.json({ error: { code: "Rejected" } }, { status })
      }
      const result = await d.graph(method, url.href, init?.body ? JSON.parse(String(init.body)) : undefined)
      if (create && attempts === 1 && status === "lost response") throw new Error("lost response")
      return Response.json(result)
    }
    const run = () => {
      const opts = options(d)
      return restoreCapturedApp(
        new AppSourceStore(f.root, () => [f.master]),
        f.source,
        snapshot,
        target,
        "Restored",
        { ...opts, graph: restoreGraph(async () => "mock", send, opts.signal) },
      )
    }
    await expect(run()).rejects.toThrow(typeof status === "number" ? "HTTP " + status : "interrupted")
    expect(attempts).toBe(1)
    expect(d.app === null).toBe(typeof status === "number")
    await expect(run()).resolves.toMatchObject({ tenantId: target, contentVersion: "1" })
    expect(attempts).toBe(status === "lost response" ? 1 : 2)
    expect(d.calls.filter(([m, path]) => m === "POST" && path.endsWith("/mobileApps"))).toHaveLength(1)
  },
)

it("allows retry after cancelling during token acquisition before the creation is dispatched", async () => {
  const f = await fixture()
  const d = destination()
  const cancel = new AbortController()
  let tokens = 0
  const send: typeof fetch = async (input, init) => {
    const method = init!.method as "GET" | "POST" | "PATCH"
    const result = await d.graph(method, String(input), init?.body ? JSON.parse(String(init.body)) : undefined)
    return Response.json(result)
  }
  const graph = restoreGraph(async () => {
    // The first token is for the initial destination read. No create was sent yet.
    if (++tokens === 2) cancel.abort()
    return "mock"
  }, send, cancel.signal)
  await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", {
    ...options(d, cancel.signal), graph,
  })).rejects.toMatchObject({name:"AbortError"})
  expect(d.calls.map(([method]) => method)).toEqual(["GET"])
  expect(d.app).toBeNull()
  const reopened = new AppSourceStore(f.root, () => [f.master])
  await expect(restoreCapturedApp(reopened, f.source, snapshot, target, "Restored", options(d))).resolves.toMatchObject({ tenantId: target, contentVersion: "1" })
})

it.each([408, 503, "cancel after dispatch"] as const)("keeps an ambiguous create pending after %s and requires explicit review", async failure => {
  const f = await fixture(), d = destination(), controller = new AbortController()
  const send: typeof fetch = async (_url, init) => {
    if (init?.method === "GET") return Response.json({ value: [] })
    if (failure === "cancel after dispatch") {
      controller.abort()
      throw controller.signal.reason
    }
    return new Response(null, { status: failure })
  }
  const opts = options(d, controller.signal)
  const audit = vi.fn<(state: AppRestoreAuditObservation) => void>()
  await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", {
    ...opts, graph: restoreGraph(async () => "token", send, controller.signal), audit,
  })).rejects.toThrow()
  expect(appRestoreAuditItem({ folder: "Apps", outcome: "unattempted" }, audit.mock.lastCall?.[0], true).outcome).toBe("uncertain")
  const reopened = new AppSourceStore(f.root, () => [f.master])
  const record = await reopened.readRestoreRecord<{ creationStarted: boolean; id: string }>(tenant, f.source.id, target)
  expect(record?.creationStarted).toBe(true)
  const confirm = vi.fn(async () => false)
  const resume = () => restoreCapturedApp(reopened, f.source, snapshot, target, "Restored", { ...options(d), confirmMissingCreation: confirm })
  await expect(resume()).rejects.toThrow("could not be confirmed")
  expect(confirm).toHaveBeenCalledWith(`[TenuVault restore ${record!.id}]`)
  expect(d.app).toBeNull()
  confirm.mockResolvedValue(true)
  await expect(resume()).resolves.toMatchObject({ tenantId: target })
  expect(d.calls.filter(([method, path]) => method === "POST" && path.endsWith("/mobileApps"))).toHaveLength(1)
})

it("checks again for a delayed app after review and never recreates it", async () => {
  const f = await fixture(), d = destination()
  d.loseCreate()
  await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", options(d))).rejects.toThrow("Lost create")
  let visible = false
  const graph: RestoreGraph = (method, url, body) => !visible && url.includes("$select=id,notes")
    ? Promise.resolve({ value: [] }) : d.graph(method, url, body)
  const confirmMissingCreation = async () => { visible = true; return true }
  await expect(restoreCapturedApp(f.store, f.source, snapshot, target, "Restored", { ...options(d), graph, confirmMissingCreation })).resolves.toMatchObject({ tenantId: target })
  expect(d.calls.filter(([method, path]) => method === "POST" && path.endsWith("/mobileApps"))).toHaveLength(1)
})

describe("macOS installer backup and restore", () => {
  function macFixture(type: typeof PKG | typeof DMG) {
    // Minimal container headers for portable tests. No mounting or installation.
    const plain = Buffer.alloc(1024)
    if (type === PKG) {
      plain.write("xar!"); plain.writeUInt16BE(28, 4); plain.writeUInt16BE(1, 6)
      plain.writeBigUInt64BE(100n, 8); plain.writeBigUInt64BE(128n, 16)
    } else {
      const trailer = plain.subarray(-512)
      trailer.write("koly"); trailer.writeUInt32BE(4, 4); trailer.writeUInt32BE(512, 8)
      trailer.writeBigUInt64BE(128n, 216); trailer.writeBigUInt64BE(384n, 224)
    }
    const file = { id: randomUUID(), name: `Example.${installers[type].extension}`, size: plain.length, sizeEncrypted: plain.length + 64 }
    const app = {
      "@odata.type": type, id: appId, displayName: "Example", publisher: "Contoso", fileName: file.name,
      committedContentVersion: "1", size: file.sizeEncrypted, primaryBundleId: "com.example", primaryBundleVersion: "2.1",
      includedApps: [{ bundleId: "com.example", bundleVersion: "2.1" }], ignoreVersionDetection: false,
      minimumSupportedOperatingSystem: { v11_0: true }, roleScopeTagIds: ["55"], assignments: [{}],
      ...(type === PKG ? { preInstallScript: { scriptContent: Buffer.from("#!/bin/sh\necho hello").toString("base64") } } : {}),
    }
    return { plain, app, file, settings: { ...snapshot, app, macFile: file } }
  }

  it.each([PKG, DMG] as const)("captures, exports and restores %s unassigned with fresh encryption and safe retries", async type => {
    const { plain, app, file } = macFixture(type)
    const get = vi.fn().mockResolvedValueOnce(Response.json(app))
      .mockResolvedValueOnce(Response.json({ value: [{ ...file, isCommitted: true, isDependency: false, isFrameworkFile: false, uploadState: "commitFileSuccess" }] }))
      .mockResolvedValueOnce(Response.json({ value: [] }))
    const settings = await readRestoreSnapshot(tenant, appId, "token", get, "capture")
    expect(get.mock.calls[1]![0]).toContain(`/${type.slice(1)}/contentVersions/1/files?`)
    const f = await captureFixture(plain, type, settings)
    const store = new AppSourceStore(f.root, () => [f.master])
    expect((await store.list(tenant)).sources).toEqual([f.source])
    expect(f.source.format).toBe(installers[type].format)
    expect(f.source.fileName).toBe(`${f.source.id}.${installers[type].extension}`)
    const output = join(f.root, f.source.fileName)
    await store.export(tenant, f.source.id, output)
    expect(await readFile(output)).toEqual(plain)
    const saved = await store.configuration(tenant, f.source.id)
    expect(saved).toEqual(settings)
    const d = destination(), opts = options(d)
    const run = () => restoreCapturedApp(store, f.source, saved!, target, "Restored", opts)
    const result = await run()
    expect(await run()).toEqual(result)
    expect(d.calls.filter(([method, path]) => method === "POST" && path.endsWith("/mobileApps"))).toHaveLength(1)
    expect(d.app).toMatchObject({ "@odata.type": type, primaryBundleId: app.primaryBundleId, includedApps: app.includedApps, roleScopeTagIds: ["0"], publishingState: "published" })
    expect(d.app).not.toHaveProperty("assignments")
    expect(d.app).not.toHaveProperty("installCommandLine")
    expect(d.app?.preInstallScript).toEqual(app.preInstallScript)
    const upload = d.calls.find(([m,p]) => m === "POST" && p.endsWith("/files"))!
    expect(upload[1]).toContain(`/${type.slice(1)}/contentVersions/1/files`)
    expect(upload[2]).toMatchObject({ name: file.name, size: file.size, sizeEncrypted: file.sizeEncrypted })
    const profile = d.calls.find(([,p]) => p.endsWith("/commit"))![2]!.fileEncryptionInfo as ContentEncryption
    expect(profile.fileDigest).toBe(createHash("sha256").update(plain).digest("base64"))
    expect(createHash("sha256").update(d.wire).digest("hex")).not.toBe(f.source.receipt.encryptedSha256)
    d.app!.primaryBundleVersion = "changed"
    await expect(run()).rejects.toThrow("primaryBundleVersion")
  })

  it.each([PKG, DMG] as const)("rejects a wrong container, mismatched type, inconsistent size and missing settings for %s", async type => {
    const { plain, settings } = macFixture(type)
    const other = macFixture(type === PKG ? DMG : PKG)
    await expect(captureFixture(other.plain, type, settings)).rejects.toThrow("container")
    await expect(captureFixture(plain, type, other.settings)).rejects.toThrow("match")
    await expect(captureFixture(plain.subarray(1), type, settings)).rejects.toThrow("size")
    await expect(captureFixture(plain, type, null)).rejects.toThrow("settings")
    expect(() => restoreBody({ ...settings, app: { ...settings.app, includedApps: [] } }, "Example")).toThrow("bundle")
    expect(() => restoreBody({ ...settings, app: { ...settings.app, preInstallScript: {} } }, "Example")).toThrow("scripts")
  })

  it.each(["uncommitted", "ambiguous", "paged"])("refuses a %s content file read", async mode => {
    const { app, file } = macFixture(PKG)
    const committed = { ...file, isCommitted: mode !== "uncommitted", isDependency: false, isFrameworkFile: false, uploadState: "commitFileSuccess" }
    const get = vi.fn().mockResolvedValueOnce(Response.json(app)).mockResolvedValueOnce(Response.json({
      value: mode === "ambiguous" ? [committed, committed] : [committed],
      ...(mode === "paged" ? { "@odata.nextLink": "next" } : {}),
    }))
    await expect(readRestoreSnapshot(tenant, appId, "token", get, "capture")).rejects.toThrow("one committed")
    expect(get).toHaveBeenCalledTimes(2)
  })
})
