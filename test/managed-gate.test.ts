import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdirSync, mkdtempSync, rmSync, globSync, readFileSync } from "node:fs"
import { afterEach, expect, it, vi } from "vitest"
import { AccessGate, serviceMode, apiRule, requestWorkloads } from "../src/main/managed-backup/gate"
import { rules } from "../src/main/managed-backup/rules"
import { historyBroker } from "../src/main/managed-backup/broker"
import { HistoryReader, sharedHistory } from "../src/main/managed-backup/history"
import { ApiHost } from "../src/main/api/host"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { executionMetadata } from "../src/main/api/execution-metadata"
import { withRouteTenant } from "../src/main/storage/blob-emulator"
import { effectiveRights, ROLES, SERVICE_ACTIONS, WORKLOADS, type Role, type Workload } from "../src/shared/managed-access"
import type { ManagedStatus } from "../src/shared/managed-backup"
import { BACKUP_CONTAINER, DELEGATED_CLIENT_SECRET, INTERNAL_API_ORIGIN, localStorageAccountName } from "../src/shared/constants"
import * as list from "../src/portal/app/api/list-backups/route"
import * as changes from "../src/portal/app/api/backup-changes/route"
import * as preview from "../src/portal/app/api/restore-preview/route"
import { compareObjects } from "../src/portal/app/api/detect-drifts/route"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { REDACTED } from "../src/main/mcp/redactor"

const tenant = randomUUID(), target = randomUUID(), account = "examplestorage"
const folder = "backup-2026-04-04-010101", previous = "backup-2026-04-03-010101"
const type = "DeviceConfigurations", other = "ConditionalAccessPolicies"
const path = folder + "/" + type + "/one.json"
const request = (route: string, body: unknown) => new Request(INTERNAL_API_ORIGIN + "/api/" + route, {
  method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
})
const status = (role: Role, workloads: readonly Workload[] = WORKLOADS) => ({
  mode: "roles", protocolVersion: 2, schemaVersion: 3, serviceVersion: "1.0.0", account, workloads,
  rights: effectiveRights([{ sid: tenant, role, workloads }], [tenant]),
} as ManagedStatus)
function setup(role: Role = "viewer", workloads: readonly Workload[] = WORKLOADS) {
  const options = { enabled: true, mode: vi.fn(async (): Promise<"roles" | "none" | "operators"> => "roles"),
    read: vi.fn(async (id: string) => status(id === target ? "auditor" : role, workloads)),
    tenants: () => [tenant], selection: () => ({ services: ["intune" as const] }), jobTenant: () => undefined, changed: vi.fn() }
  return { options, gate: new AccessGate(options) }
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it("covers registered desktop channels, file routes, dynamic routes, feature handlers and MCP tools", () => {
  const read = (file: string) => readFileSync(file, "utf8")
  const main = read("src/main/index.ts")
  for (const [, name] of main.matchAll(/handleTrusted\("([^"]+)"/g)) expect(rules.has(name!), name).toBe(true)
  for (const action of SERVICE_ACTIONS) expect(rules.has("managed/" + action), action).toBe(true)
  for (const [, name] of read("src/main/mcp/tools.ts").matchAll(/register\("([^"]+)"/g)) expect(rules.has("mcp/" + name), name).toBe(true)
  const paths = globSync("src/portal/app/api/**/route.ts").map(file => file.slice("src/portal/app".length, -"/route.ts".length))
  for (const file of ["src/main/index.ts", "src/main/api/desktop-routes.ts", "src/main/drift/jobs.ts", "src/main/drift/attribution.ts", "src/main/restore/routes.ts"]) {
    for (const [, route] of read(file).matchAll(/"(\/api\/[\w/-]+)"\s*:/g)) paths.push(route!)
  }
  for (const route of paths) expect([...rules.keys()].some(key => key === route || key.startsWith(route + "/")), route).toBe(true)
  for (const file of globSync("src/main/features/*/index.ts")) {
    const source = read(file)
    const route = /featureRoute\("([^"]+)"/.exec(source)?.[1]
    if (!route) continue
    const handlers = source.split(/(?:const handlers: Record<string, ActionHandler> = |return featureRoute\("[^"]+", deps, )\{/)[1]!.split("\n  }")[0]!
    for (const [, action] of handlers.matchAll(/^    "?([\w-]+)"?[:,]/gm)) expect(rules.has(route + "/" + action), route + "/" + action).toBe(true)
  }
})

it.each(ROLES)("checks %s on IPC, API, MCP and background starts", async role => {
  for (const workload of WORKLOADS) {
    const { gate } = setup(role, [workload])
    const selected = workload === "intune" ? type : other
    const allowed = role === "restoreOperator"
    const call = (route: string, input: object) => gate.guard(request(route, { tenantId: tenant, ...input }))
    expect(await call("list-backups", {})).toBeNull()
    expect(!!await call("restore-preview", { paths: [folder + "/" + selected + "/one.json"] })).toBe(!allowed)
    expect(!!await call("mcp/read-backup", { operation: "snapshot", folder: selected })).toBe(!["viewer", "restoreOperator"].includes(role))
    expect(!!await call("audit/logs", {})).toBe(!["administrator", "auditor"].includes(role))
    expect(!!await call("backup/start", {})).toBe(role !== "backupOperator" || workload !== "intune")
    expect(!!await call("download-backup", {})).toBe(true)
    const ipc = gate.ipc("appSources:restore", [tenant])
    if (allowed && workload === "intune") await ipc
    else await expect(ipc).rejects.toThrow()
    const run = gate.check(tenant, "backup.run", [workload], true)
    if (role === "backupOperator") await run
    else await expect(run).rejects.toThrow("Backup Operator")
    const edit = gate.ipc("backups:access", [tenant])
    if (role === "administrator") await edit
    else await expect(edit).rejects.toThrow()
  }
})

it("refuses unnamed, unmapped, mixed, malformed and extra target operations even after disconnect", async () => {
  const { gate } = setup("restoreOperator", ["intune"])
  await gate.ipc("backups:disconnectManaged", [tenant])
  for (const body of [{ paths: [path] }, { tenantId: tenant, paths: [path, folder + "/" + other + "/two.json"] },
    { tenantId: tenant, paths: [path, "../" + type + "/one.json"] }, { tenantId: tenant, paths: [path], targetTenants: [{ tenantId: target }] }]) {
    expect((await gate.guard(request("restore-preview", body)))?.status).toBe(403)
  }
  expect(requestWorkloads({ folder: type, items: [{ folder: other }] })).toEqual(WORKLOADS)
  await expect(gate.ipc("appSources:restore", [tenant, null, null, target])).rejects.toThrow()
  await expect(gate.ipc("unknown", [tenant])).rejects.toThrow()
  expect((await gate.guard(request("sync", { tenantId: tenant, action: "unknown" })))?.status).toBe(403)
  expect(apiRule("/api/mcp/read-backup", { operation: "unknown" })).toBeUndefined()
})

it("expires cached grants, refreshes high-risk requests and closes on inconclusive registration or service failure", async () => {
  const { gate, options } = setup("restoreOperator")
  const now = Date.now()
  vi.spyOn(Date, "now").mockReturnValue(now)
  await gate.check(tenant, "history.read")
  options.read.mockResolvedValue(status("auditor"))
  await gate.check(tenant, "history.read")
  expect(options.read).toHaveBeenCalledOnce()
  vi.mocked(Date.now).mockReturnValue(now + 15000)
  await expect(gate.check(tenant, "history.read")).rejects.toThrow()
  expect(options.changed).toHaveBeenCalledWith(tenant)
  options.read.mockRejectedValue(new Error("offline"))
  for (const rule of ["restore", "raw.export", "access.manage"] as const) await expect(gate.check(tenant, rule)).rejects.toThrow("Cannot verify")
  options.mode.mockRejectedValue(new Error("unknown"))
  await expect(gate.check(tenant, "restore")).rejects.toThrow("Cannot verify")
  expect((await gate.effective(tenant)).governed).toBe(true)
})

it("keeps operators, standalone, and disabled platforms independent of the worker", async () => {
  const { gate, options } = setup()
  for (const mode of ["none", "operators"] as const) {
    options.mode.mockResolvedValue(mode)
    await gate.check(tenant, "restore")
    await gate.ipc("unknown", [tenant])
  }
  expect(options.read).not.toHaveBeenCalled()
  options.mode.mockClear()
  const disabled = new AccessGate({ ...options, enabled: false })
  await disabled.check(tenant, "restore")
  expect(options.mode).not.toHaveBeenCalled()
})

function historyFixture() {
  const files = new Map<string, string>()
  for (const id of [folder, previous]) {
    const snapshot = { id: "one", displayName: "Example", setting: id, password: "secret-" + id }
    const text = JSON.stringify(snapshot)
    files.set(id + "/" + type + "/one.json", text)
    files.set(id + "/metadata.json", JSON.stringify({ TenantId: tenant, BackupFolder: id, Status: "Success",
      Scope: { Included: [type], Excluded: [] }, Items: { [type + "/one"]: { file: "one.json", hash: snapshotHash(snapshot),
        sha256: createHash("sha256").update(text).digest("hex") } } }))
  }
  const storage = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    const [container, ...parts] = url.pathname.slice(1).split("/")
    if (container !== BACKUP_CONTAINER) return new Response(null, { status: 404 })
    if (!parts.length) {
      const prefix = url.searchParams.get("prefix") ?? ""
      const rows = [...files.keys()].filter(name => name.startsWith(prefix)).map(name => url.searchParams.get("delimiter") ?
        "<BlobPrefix><Name>" + name.split("/")[0] + "/</Name></BlobPrefix>" :
        "<Blob><Name>" + name + "</Name><Properties><Content-Length>100</Content-Length></Properties></Blob>")
      return new Response("<EnumerationResults><Blobs>" + [...new Set(rows)].join("") + "</Blobs></EnumerationResults>")
    }
    const value = files.get(parts.join("/"))
    return value ? new Response(value) : new Response(null, { status: 404 })
  })
  const broker = historyBroker(tenant, account, storage, async () => "")
  return { files, storage, broker }
}

it("coalesces reads, isolates missing and invalid files, rechecks manifests and rejects redacted restore sources", async () => {
  const { files, broker, storage } = historyFixture()
  const send = vi.fn((query: Parameters<typeof broker>[0]) => broker(query, status("viewer").rights!, tenant))
  const reader = new HistoryReader(send)
  const first = await Promise.all([path, path, path].map(name => reader.read(BACKUP_CONTAINER, name, false)))
  expect(send).toHaveBeenCalledOnce()
  expect(storage).toHaveBeenCalledTimes(4)
  expect(await first[0]!.json()).toMatchObject({ password: REDACTED })
  await expect(reader.read(BACKUP_CONTAINER, path, true)).rejects.toThrow()
  files.delete(path)
  expect(await send({ operation: "batch", container: BACKUP_CONTAINER, names: [path, path + "x"] }))
    .toMatchObject({ files: [{ missing: true }, { unverified: true }] })
  files.set(folder + "/metadata.json", JSON.stringify({ TenantId: target, BackupFolder: folder }))
  expect((await reader.read(BACKUP_CONTAINER, folder + "/metadata.json", false)).status).toBe(404)
  expect(compareObjects({ password: REDACTED }, { password: "value" })).toEqual([])
})

it("serves real list, compare and restore preview routes through the bridge without Azure credentials", async () => {
  const { broker, files } = historyFixture()
  const { gate, options } = setup()
  const history = sharedHistory(gate, () => async query => broker(query, (await gate.status(tenant))!.rights!, tenant))
  const host = new ApiHost({ routes: { "/api/list-backups": list, "/api/backup-changes": changes, "/api/restore-preview": preview },
    guard: input => gate.guard(input), beforeRoute: (req, _body, meta) => {
      meta.sharedRead = true
      meta.requiresOriginal = req.url.endsWith("restore-preview")
    } })
  const network = vi.fn(async () => { throw new Error("No direct access") })
  const bridge = createBridgedFetch({ history, dispatch: req => host.dispatch(req), fetch: network, getDelegatedToken: network })
  vi.stubGlobal("fetch", bridge)
  const post = async (route: string, extra: object) => {
    const result = await bridge(request(route, { tenantId: tenant, storageAccountName: account, appId: tenant,
      clientSecret: DELEGATED_CLIENT_SECRET, subscriptionId: "local", resourceGroupName: "local", backupId: folder, ...extra }))
    expect(result.status).toBe(200)
    return result.json()
  }
  const listed = (await post("list-backups", { summary: true })).backups
  expect(listed[0].shared).toBe(true)
  expect(listed.map((row: { id: string }) => row.id)).toEqual([folder, previous])
  const diff = await post("backup-changes", {})
  expect(diff.changes).toHaveLength(1)
  expect(JSON.stringify(diff)).not.toContain("secret-")
  const hiddenOnly = JSON.stringify({ id: "one", displayName: "Example", setting: previous, password: "secret-new" })
  const manifest = JSON.parse(files.get(folder + "/metadata.json")!)
  manifest.Items[type + "/one"].sha256 = createHash("sha256").update(hiddenOnly).digest("hex")
  files.set(folder + "/metadata.json", JSON.stringify(manifest))
  files.set(path, hiddenOnly)
  expect((await post("backup-changes", {})).changes).toEqual([])
  options.read.mockResolvedValue(status("restoreOperator"))
  expect((await post("restore-preview", { paths: [path] })).items[0].snapshot.id).toBe("one")
  expect(network).not.toHaveBeenCalled()
})

it("reads personal files first, falls through to the service on 404 only and never brokers writes", async () => {
  const { broker } = historyFixture()
  const { gate, options } = setup()
  const local = localStorageAccountName(tenant)
  options.read.mockResolvedValue({ ...status("viewer"), account: local })
  const send = vi.fn((query: Parameters<typeof broker>[0]) => broker(query, status("viewer").rights!, tenant))
  const history = sharedHistory(gate, () => send)
  const url = "https://" + local + ".blob.core.windows.net/" + BACKUP_CONTAINER + "/" + path
  await withRouteTenant(tenant, () => executionMetadata.run({}, async () => {
    expect(await (await history.read(new Request(url), async () => new Response("personal")))?.text()).toBe("personal")
    expect(await history.read(new Request(url, { method: "DELETE" }))).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    expect(await (await history.read(new Request(url), async () => new Response(null, { status: 404 })))?.json()).toMatchObject({ password: REDACTED })
  }), local)
})

it("acquires a personal Azure credential only for direct writes on a shared read route", async () => {
  const { gate } = setup()
  const history = sharedHistory(gate, () => async () => ({ files: [{ missing: true }] }))
  const credential = vi.fn(async () => ({ accessToken: "personal", expiresOn: null }))
  const network = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(new Headers(init?.headers).get("authorization")))
  const bridge = createBridgedFetch({ history, dispatch: network, fetch: network, getDelegatedToken: credential })
  await withRouteTenant(tenant, () => executionMetadata.run({ sharedRead: true }, async () => {
    const form = new URLSearchParams({ client_id: tenant, client_secret: DELEGATED_CLIENT_SECRET,
      grant_type: "client_credentials", scope: "https://storage.azure.com/.default" })
    const response = await bridge("https://login.microsoftonline.com/" + tenant + "/oauth2/v2.0/token", { method: "POST", body: form })
    const headers = { authorization: "Bearer " + (await response.json()).access_token }
    const url = "https://" + account + ".blob.core.windows.net/" + BACKUP_CONTAINER + "/" + path
    expect((await bridge(url, { headers })).status).toBe(404)
    expect(credential).not.toHaveBeenCalled()
    expect(await (await bridge(url, { headers, method: "PUT" })).text()).toBe("Bearer personal")
    expect(credential).toHaveBeenCalledOnce()
  }), account)
})

it("accepts a folder only when the trusted route really restricts its inventory to that folder", async () => {
  const { gate } = setup("viewer", ["intune"])
  const input = request("list-backup-contents", { tenantId: tenant, backupId: folder, folder: type, largeFolder: type })
  expect((await gate.guard(input))?.status).toBe(403)
  expect(await gate.guard(input, "mcp")).toBeNull()
})

it("applies global recovery checks to disconnected local backup owners", async () => {
  const { options } = setup()
  const gate = new AccessGate({ ...options, tenants: () => [], localTenants: async () => [target] })
  await expect(gate.ipc("backups:exportRecoveryKey", [])).rejects.toThrow()
  expect(options.read).toHaveBeenCalledWith(target)
})

it.each(["Managed ", ""])("skips a missing helper only when both service directories are absent (%s)", async prefix => {
  const root = mkdtempSync(join(tmpdir(), "tv-program-files-"))
  vi.stubEnv("ProgramW6432", root)
  try {
    const { options } = setup()
    const mode = vi.fn((id: string) => serviceMode(join(root, "missing.exe"), id))
    const gate = new AccessGate({ ...options, mode })
    const now = Date.now()
    vi.spyOn(Date, "now").mockReturnValue(now)
    for (const rule of ["backup.run", "restore", "raw.export"] as const) await gate.check(tenant, rule)
    expect(mode).toHaveBeenCalledOnce()
    mkdirSync(join(root, prefix + "TenuVaultBackup-" + tenant))
    vi.mocked(Date.now).mockReturnValue(now + 10001)
    await expect(gate.check(tenant, "restore")).rejects.toThrow("Cannot verify")
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) }
})

it("expires operator mode even on repeated exports and applies newly enabled roles", async () => {
  const { options, gate } = setup()
  const now = Date.now()
  vi.spyOn(Date, "now").mockReturnValue(now)
  options.mode.mockResolvedValueOnce("operators")
  await gate.check(tenant, "raw.export")
  await gate.check(tenant, "raw.export")
  expect(options.mode).toHaveBeenCalledOnce()
  vi.mocked(Date.now).mockReturnValue(now + 10001)
  await expect(gate.check(tenant, "raw.export")).rejects.toThrow("Access denied")
  expect(options.changed).toHaveBeenCalledWith(tenant)
})
