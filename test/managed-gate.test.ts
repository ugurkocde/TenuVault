import { createHash, randomUUID, randomBytes } from "node:crypto"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { runInNewContext } from "node:vm"
import { lstat } from "node:fs/promises"
import { readdirSync, truncateSync, mkdirSync, mkdtempSync, rmSync, globSync, readFileSync } from "node:fs"
import { afterEach, onTestFinished, expect, expectTypeOf, it, vi } from "vitest"
import { sharedHistoryRow } from "../scripts/docs-shared-history"
import { AccessGate, serviceMode, apiRule, requestWorkloads } from "../src/main/managed-backup/gate"
import { AuditSink, setMainAuditSink } from "../src/main/api/audit-sink"
import { auditGateOperation } from "../src/main/api/operation-audit"
import { projectDetails, projectEntry } from "../src/portal/lib/audit/projection"
import { pendingEvents, setAuditOutboxStore } from "../src/portal/lib/audit/outbox"
import { rules } from "../src/main/managed-backup/rules"
import { historyBroker } from "../src/main/managed-backup/broker"
import { safeFileName } from "../src/main/backup/engine"
import { LARGE_BACKUP_CONTAINER } from "../src/shared/backup-storage"
import { HistoryReader, sharedHistory } from "../src/main/managed-backup/history"
import { ApiHost } from "../src/main/api/host"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { executionMetadata, type ExecutionMetadata } from "../src/main/api/execution-metadata"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { handleLocalBlobRequest, withRouteTenant } from "../src/main/storage/blob-emulator"
import { ACCESS_ERRORS, effectiveRights, ROLES, SERVICE_ACTIONS, WORKLOADS, type Role, type Workload } from "../src/shared/managed-access"
import { visibleCopyStatus } from "../src/main/managed-backup/desktop"
import type { CopyAction, ManagedAction, ManagedStatus } from "../src/shared/managed-backup"
import { BACKUP_CONTAINER, BACKUP_OWNER_FILE, DELEGATED_CLIENT_SECRET, INTERNAL_API_ORIGIN, localStorageAccountName } from "../src/shared/constants"
import * as list from "../src/portal/app/api/list-backups/route"
import * as changes from "../src/portal/app/api/backup-changes/route"
import * as preview from "../src/portal/app/api/restore-preview/route"
import { compareObjects } from "../src/portal/app/api/detect-drifts/route"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { serviceComparison, SERVICE_REDACTED as REDACTED } from "../src/shared/redaction"
import { allowsSecondaryCopies } from "../src/shared/plans"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { fixture, scriptedGraph } from "./helpers/backup-fixture"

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
    tenants: () => [tenant], account: () => account, selection: () => ({ services: ["intune" as const] }), jobTenant: () => undefined, changed: vi.fn() }
  return { options, gate: new AccessGate(options) }
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it("projects every registered gate rule and rejects unknown permissions", () => {
  for (const permission of new Set(rules.values())) expect(projectDetails({ permission })?.permission).toBe(permission)
  expect(projectDetails({ permission: "unregistered" })?.permission).toBeUndefined()
})

it.each(["refused", "started"])("records both watcher deployment permissions when %s", async outcome => {
  const { options } = setup("restoreOperator")
  const access = status("restoreOperator")
  if (outcome === "started") access.rights = { ...access.rights, ...status("administrator").rights }
  options.read.mockResolvedValue(access)
  setMainAuditSink(new AuditSink({
    bind: tenantId => ({ tenantId, storageAccountName: account, user: { id: "operator", email: "", name: "Operator" } }),
    transport: async () => ({ deliver: async () => {} }),
  }))
  onTestFinished(() => { setMainAuditSink(undefined); setAuditOutboxStore(undefined) })
  const gate = new AccessGate({ ...options, audit: (id, rule, _scopes, refused) => auditGateOperation(id, rule, refused) })
  const response = await gate.guard(request("notifications", { tenantId: tenant, action: "watcher-deploy-start" }))
  expect(response?.status ?? 200).toBe(outcome === "started" ? 200 : 403)
  const events = pendingEvents(account).map(projectEntry)
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ action: outcome === "started" ? "Desktop operation" : "Write refused",
    details: { outcome, permission: "restore+config.edit" } })
})

it("distinguishes revoked watcher access from an unavailable service on fresh reads", async () => {
  const { options, gate } = setup("administrator")
  expect(await gate.canEditConfig(tenant)).toBe(true)
  options.read.mockRejectedValueOnce(new Error(ACCESS_ERRORS.denied))
  expect(await gate.canEditConfig(tenant)).toBe(false)
  options.read.mockRejectedValueOnce(new Error("Service offline"))
  await expect(gate.canEditConfig(tenant)).rejects.toThrow("Cannot verify Windows service access")
})

it("refreshes both watcher grants on recheck and probes automatic updates without auditing", async () => {
  const { options } = setup("administrator")
  const audit = vi.fn()
  const gate = new AccessGate({ ...options, audit })
  const both = status("restoreOperator")
  both.rights = { ...both.rights, ...status("administrator").rights }
  for (const action of ["watcher-deploy-start", "watcher-deploy-resume", "watcher-deploy-confirm"]) {
    expect(rules.get("/api/notifications/" + action)).toBe("restore+config.edit")
    for (const role of ["administrator", "restoreOperator"] as const) {
      options.read.mockResolvedValue(both)
      const metadata: ExecutionMetadata = {}
      expect(await gate.guard(request("notifications", { tenantId: tenant, action }), undefined, metadata)).toBeNull()
      options.read.mockResolvedValue(status(role))
      await expect(metadata.recheckAccess!()).rejects.toThrow()
    }
  }
  expect(rules.get("/api/notifications/revoke-watcher-deploy")).toBe("restore")
  audit.mockClear()
  options.read.mockResolvedValue(status("administrator"))
  expect(await gate.canEditConfig(tenant)).toBe(true)
  options.read.mockResolvedValue(status("restoreOperator"))
  expect(await gate.canEditConfig(tenant)).toBe(false)
  expect(audit).not.toHaveBeenCalled()
  await expect(gate.check(tenant, "config.edit")).rejects.toThrow()
  expect(audit).toHaveBeenCalledOnce()
})

it("covers registered desktop channels, file routes, dynamic routes, feature handlers and MCP tools", () => {
  const read = (file: string) => readFileSync(file, "utf8")
  const main = read("src/main/index.ts")
  for (const [, name] of main.matchAll(/handleTrusted\("([^"]+)"/g)) expect(rules.has(name!), name).toBe(true)
  expect(rules.get("documentation:searchSettings")).toBe("delegated")
  for (const action of Object.keys(copyRules)) expect(rules.has("copies/" + action)).toBe(true)
  expectTypeOf<typeof SERVICE_ACTIONS[number]>().toEqualTypeOf<ManagedAction["action"]>()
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

it.each(ROLES)("limits desktop Azure settings sync to config editors in roles mode (%s)", async role => {
  const { gate, options } = setup(role)
  for (const action of ["status", "review", "publish", "accept", "refresh", "disconnect"]) {
    const attempt = gate.ipc("settings:azure", [tenant, { action }])
    if (role === "administrator") await attempt
    else await expect(attempt).rejects.toThrow()
  }
  options.read.mockResolvedValue(status("viewer"))
  await expect(gate.ipc("settings:azure", [tenant, { action: "status" }])).rejects.toThrow()
  await expect(gate.check(tenant, "config.edit", undefined, true)).rejects.toThrow()
})

it.each([
  { scenario: "role refused", warning: "Secondary copy not made: an Administrator assignment is required." },
  { scenario: "no destination" },
  { scenario: "community plan" },
  { scenario: "administrator" },
  { scenario: "service offline", warning: "The secondary copy could not be queued. Check Storage and recovery." },
])("checks personal secondary copies during a backup ($scenario)", async ({ scenario, warning }) => {
  const { gate, options } = setup("backupOperator")
  if (scenario === "administrator") {
    options.read.mockResolvedValue({ ...status("backupOperator"), rights: { ...status("backupOperator").rights, ...status("administrator").rights } })
  }
  if (scenario === "service offline") options.read.mockRejectedValue(new Error("Service offline"))
  const main = readFileSync("src/main/index.ts", "utf8")
  const queued = main.match(/onQueued: (\(job, request\) => \{[\s\S]*?\n    \}),/)![1]
  const configured = main.match(/copyConfigured: ([\s\S]*?),\n    prepareCopy:/)![1]
  const hooks = runInNewContext(`({ onQueued: ${queued}, copyConfigured: ${configured} })`, {
    gate, allowsSecondaryCopies, license: { plan: () => scenario === "community plan" ? "community" : "pro" },
    destinations: new Map(), copies: { configs: () => scenario === "no destination" ? [] : [{ id: randomUUID() }] },
    headless: true, health: { runStarted: () => {} }, azureSettings: { follower: () => false },
  })
  const prepareCopy = vi.fn()
  const backup = fixture(scriptedGraph({}), { ...hooks, prepareCopy })
  const job = await backup.run({ scope: { excluded: INTUNE_TYPES.filter(t => t.folder !== "DeviceCategories").map(t => t.folder) } })
  expect(job.status).toBe("Completed")
  expect((await backup.manifest(job)).Status).toBe("Success")
  expect(prepareCopy).toHaveBeenCalledTimes(scenario === "administrator" ? 1 : 0)
  expect(job.log.filter(line => /secondary copy/i.test(line))).toEqual(warning ? [expect.stringContaining(warning)] : [])
  expect(job.results?.notices.filter(n => /secondary copy/i.test(n.message))).toEqual(warning ? [{ level: "warning", message: warning }] : [])
})

const copyRules = {
  status: "status", inspect: "config.edit", s3: "config.edit", folder: "config.edit", disable: "config.edit",
  retry: "config.edit", abandon: "config.edit", history: "raw.export", openIndex: "raw.export",
  index: "raw.export", recover: "raw.export", file: "raw.export",
} as const satisfies Record<CopyAction["action"], string>

it.each(ROLES)("checks desktop copies and recovery for %s with and without sensitive grants", async role => {
  const location = { kind: "s3" as const, bucket: "example-archive", owner: "123456789012", region: "eu-west-1",
    prefix: "daily", format: "json" as const, kmsKey: "private-kms" }
  const state = { location, lastObject: "catalog.json", problem: "diagnostics", pending: 1, failed: 1 }
  for (const workloads of [[], ["intune"], WORKLOADS] as const) {
    const { gate, options } = setup(role)
    const rights = effectiveRights([{ sid: tenant, role, workloads: WORKLOADS },
      { sid: tenant, role, workloads, sensitive: ["raw.export", "recovery.key"] }], [tenant])
    options.read.mockResolvedValue({ ...status(role), rights })
    const config = role === "administrator", raw = workloads.length === 2
    for (const [action, permission] of Object.entries(copyRules)) {
      expect(rules.get("copies/" + action)).toBe(permission)
      const result = gate.ipc("backups:copies", [tenant, { action, verifyOnly: true }])
      if (permission === "status" || (permission === "config.edit" ? config : raw)) await result
      else await expect(result).rejects.toThrow()
    }
    for (const action of ["file", "openIndex", "recover"]) {
      const result = gate.ipc("backups:copies", [target, { action, offline: true, source: location }])
      if (raw) await result
      else await expect(result).rejects.toThrow()
      expect(options.mode).toHaveBeenCalledWith(target)
    }
    const multi = visibleCopyStatus({ pending: 2, failed: 2, destinations: [state, { ...state, destinationId: target }] }, rights)
    expect(multi.destinations?.length).toBe(config || raw ? 2 : undefined)
    if (!config) expect(JSON.stringify(multi)).not.toMatch(/private-kms|diagnostics/)
    const visible = visibleCopyStatus(state, rights)
    expect(visible.location?.kind).toBe(config || raw ? "s3" : undefined)
    if (visible.location?.kind === "s3") expect(visible.location.kmsKey).toBe(config ? location.kmsKey : undefined)
    expect(visible.lastObject).toBe(config || raw ? state.lastObject : undefined)
    expect(visible.problem).toBe(config ? state.problem : undefined)
    for (const channel of ["backups:exportRecoveryKey", "backups:importRecoveryKey"]) {
      const result = gate.ipc(channel, [])
      if (config || workloads.length) await result
      else await expect(result).rejects.toThrow()
    }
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
  expect(requestWorkloads({ folder: "DeviceConfigurations", groupResolutions: [{ action: "skip" }] })).toEqual(["intune"])
  for (const action of ["remap", "recreate"]) expect(requestWorkloads({ folder: "DeviceConfigurations", groupResolutions: [{ action }] })).toEqual(expect.arrayContaining([...WORKLOADS]))
  expect(requestWorkloads({ folder: type, items: [{ folder: other }] })).toEqual(WORKLOADS)
  await expect(gate.ipc("appSources:restore", [tenant, null, null, target])).rejects.toThrow()
  await expect(gate.ipc("unknown", [tenant])).rejects.toThrow()
  expect((await gate.guard(request("sync", { tenantId: tenant, action: "unknown" })))?.status).toBe(403)
  expect(apiRule("/api/mcp/read-backup", { operation: "unknown" })).toBeUndefined()
})

it("keeps public catalogues independent of service access and protects configured settings", async () => {
  const { options, gate } = setup("administrator")
  options.mode.mockRejectedValue(new Error("offline"))
  for (const [route, actions] of [
    ["frameworks", ["cis-sample-pdf", "load-ncsc"]],
    ["oib", ["oib-versions", "oib-downloads", "settings-explorer-categories", "settings-explorer-get", "settings-explorer-search"]],
  ] as const) for (const action of actions) {
    const meta: ExecutionMetadata = {}
    const body = { action, tenantId: tenant, configured: false }
    expect(await gate.guard(request(route, body), undefined, meta)).toBeNull()
    gate.bindAccess("/api/" + route, body, meta)
    expect(meta.historyView).toBeUndefined()
    expect(meta.recheckAccess).toBeUndefined()
  }
  expect(options.mode).not.toHaveBeenCalled()
  for (const action of ["settings-explorer-search", "settings-explorer-usage"]) {
    expect((await gate.guard(request("oib", { action, configured: true, tenantId: tenant })))?.status).toBe(403)
  }
})

it("filters drift, pack and native job responses independently through IPC and internal dispatch", async () => {
  const { DriftJobs, driftScanRoutes } = await import("../src/main/drift/jobs")
  const { fakeDeps } = await import("./feature-helpers")
  const { setNativeFrameworkAuthorization } = await import("../src/main/frameworks/native")
  setNativeFrameworkAuthorization(async () => "community")
  onTestFinished(() => setNativeFrameworkAuthorization(async () => { throw new Error("Unavailable") }))
  vi.stubGlobal("fetch", async (url: string) => { throw new Error("Private failure " + new URL(url).pathname) })
  const deps = fakeDeps({ plans: { [tenant]: "pro", [target]: "pro" },
    api: async (_, id) => Response.json({ error: "Private failure " + id }, { status: 500 }) })
  const drift = new DriftJobs({ ...deps, notify: undefined })
  const { options } = setup()
  const mode = vi.fn(async (id: string) => id === target ? "none" as const : "roles" as const)
  const gate = new AccessGate({ ...options, tenants: () => [tenant.toUpperCase(), target], mode })
  const host = new ApiHost({ routes: { ...driftScanRoutes(drift), "/api/frameworks": await import("../src/portal/app/api/frameworks/route") },
    guard: (req, meta) => gate.guard(req, meta.trigger, meta),
    bindAccess: (req, body, meta) => gate.bindAccess(new URL(req.url).pathname, JSON.parse(body), meta) })
  const ipc = async (route: string, body: object) => {
    const result = await host.handleIpc({ path: "/api/" + route, method: "POST", headers: {}, body: new TextEncoder().encode(JSON.stringify(body)) })
    expect(result.status).toBe(200)
    return JSON.parse(new TextDecoder().decode(result.body))
  }
  for (const tenantId of [tenant, target]) {
    const { job } = await ipc("drift-scan", { action: "start", tenantId })
    await drift.settled(job.jobId)
    await ipc("frameworks", { action: "native-start", tenantId, appId: tenant, frameworkId: "nist-csf" })
    await ipc("frameworks", { action: "assess-start", tenantId, appId: tenant, frameworkId: "microsoft", reference: tenantId,
      policies: [{ name: "Test", platforms: "windows10", technologies: "mdm", settings: [{ settingInstance: { settingDefinitionId: "test", "@odata.type": "#test" } }] }] })
  }
  const polls = [["drift-scan", "jobs"], ["frameworks", "native-jobs"], ["frameworks", "assess-jobs"]] as const
  const verify = async (expected: string[]) => {
    for (const [route, action] of polls) {
      const result = await ipc(route, { action, tenantId: target })
      expect(result.jobs.map((job: { tenantId: string }) => job.tenantId).sort()).toEqual([...expected].sort())
      if (!expected.includes(target)) expect(JSON.stringify(result)).not.toContain(target)
    }
  }
  await verify([tenant, target])
  mode.mockResolvedValue("roles")
  await gate.effective(target, true)
  await verify([tenant])
  options.read.mockRejectedValueOnce(new Error("offline"))
  await gate.effective(target, true)
  await verify([tenant])
  await executionMetadata.run({ historyViews: new Map([[tenant, "stale"]]) }, () => verify([]))
  const meta: ExecutionMetadata = {}
  await gate.guard(request("drift-scan", { action: "jobs" }), undefined, meta)
  expect([...meta.historyViews!.keys()]).toEqual([tenant])
  await meta.recheckAccess!()
  const response = await host.dispatch(request("frameworks", { action: "native-jobs" }), { trigger: "mcp" })
  expect((await response.json()).jobs).toMatchObject([{ tenantId: tenant }])
  options.read.mockImplementation(async id => status(id === target ? "auditor" : "viewer", ["intune"]))
  await gate.effective(tenant, true)
  expect((await ipc("frameworks", { action: "native-jobs" })).jobs).toEqual([])
  expect((await ipc("frameworks", { action: "assess-jobs" })).jobs).toMatchObject([{ tenantId: tenant }])
  expect((await ipc("drift-scan", { action: "jobs" })).jobs).toEqual([]) // Saved under a different view.
  options.read.mockResolvedValue(status("backupOperator"))
  await expect(meta.recheckAccess!()).rejects.toThrow()
  await verify([])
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
    const snapshot = { id: "one", displayName: "Example", platforms: id, password: "secret-" + id }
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
      const unique = [...new Set(rows)]
      const start = Number(url.searchParams.get("marker"))
      const end = start + Number(url.searchParams.get("maxresults") ?? unique.length)
      return new Response("<EnumerationResults><Blobs>" + unique.slice(start, end).join("") +
        "</Blobs><NextMarker>" + (end < unique.length ? end : "") + "</NextMarker></EnumerationResults>")
    }
    const value = files.get(parts.join("/"))
    return value !== undefined ? new Response(value) : new Response(null, { status: 404 })
  })
  const broker = historyBroker(tenant, account, storage, async () => "")
  return { files, storage, broker }
}

it("lists and reads shared items with percent and hash in their saved filenames", async () => {
  const root = mkdtempSync(join(tmpdir(), "shared-names-"))
  onTestFinished(() => rmSync(root, { force: true, recursive: true }))
  const local = localStorageAccountName(tenant)
  const store = new LocalBlobStore(root, [randomBytes(32)])
  await store.createContainer(local, BACKUP_CONTAINER)
  const put = (name: string, text: string) => store.put(local, BACKUP_CONTAINER, folder + "/" + name, Buffer.from(text), "application/json")
  const items = ["100% compliance", "Kiosk #1", "Kiosk %231", "Owner\u0092s kiosk", "A%2FB", "A%5CB", "Policy%2Example", "%2E%2E"].map((displayName, i) => {
    const snapshot = { id: String(i), displayName }
    const file = safeFileName(displayName) + ".json"
    const text = JSON.stringify(snapshot)
    return { snapshot, file, text, sha256: createHash("sha256").update(text).digest("hex") }
  })
  for (const item of items) await put(type + "/" + item.file, item.text)
  await put("metadata.json", JSON.stringify({ TenantId: tenant, BackupFolder: folder, Status: "Success",
    Items: Object.fromEntries(items.map(({ snapshot, file, sha256 }) => [type + "/" + snapshot.id, { file, sha256 }])) }))
  const { gate, options } = setup()
  const viewer = { ...status("viewer", ["intune"]), account: local }
  options.read.mockResolvedValue(viewer)
  const broker = historyBroker(tenant, local, async (input, init) => handleLocalBlobRequest(store, new Request(input, init)), async () => "")
  const history = sharedHistory(gate, () => query => broker(query, viewer.rights!, tenant))
  const host = new ApiHost({ routes: { "/api/list-backup-contents": await import("../src/portal/app/api/list-backup-contents/route") },
    guard: req => gate.guard(req) })
  const network = async () => { throw new Error("No direct access") }
  const bridge = createBridgedFetch({ history, dispatch: req => host.dispatch(req), fetch: network, getDelegatedToken: network,
    handleLocalBlob: async () => new Response(null, { status: 404 }) })
  vi.stubGlobal("fetch", bridge)
  const contents = (itemPath?: string) => bridge(request("list-backup-contents", { tenantId: tenant, storageAccountName: local,
    subscriptionId: "local", resourceGroupName: "local", backupId: folder, itemPath }))
  const prefix = folder + "/" + type + "/"
  const listing = await broker({ operation: "list", container: BACKUP_CONTAINER, prefix }, viewer.rights!, tenant)
  const result = await contents()
  expect(result.status).toBe(200)
  const policies = (await result.json()).content.groups[0].policies
  for (const { file, snapshot } of items) {
    const name = prefix + file
    expect(listing).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ name })]) })
    expect(policies).toContainEqual(expect.objectContaining({ path: name }))
    expect(await (await contents(name)).json()).toMatchObject({ snapshot })
  }
  expect((await contents(folder + "/" + other + "/Kiosk #1.json")).status).toBe(403)
})

it.each(["100% compliance.json", "Kiosk #1.json"])("scopes shared item %s to its own workload", file => {
  expect(requestWorkloads({ path: folder + "/" + type + "/" + file })).toEqual(["intune"])
  expect(requestWorkloads({ path: folder + "/" + other + "/" + file })).toEqual(["entra"])
})

it("keeps unsafe item paths and directory prefixes out of shared history", async () => {
  const { broker, storage } = historyFixture()
  const rights = status("viewer").rights!
  const unsafeFiles = [
    "../one.json", "./one.json", "../../one.json",
    "a?.json", "a\\b.json", "a:b.json", "a\n.json", "one.json.", "one.json ",
  ]
  for (const relative of [type + "%/one.json", type + "#/one.json", ...unsafeFiles.map(file => type + "/" + file)]) {
    const name = folder + "/" + relative
    await expect(broker({ operation: "get", container: BACKUP_CONTAINER, name }, rights, tenant)).rejects.toMatchObject({ code: "denied" })
    expect(requestWorkloads({ path: name }), name).toEqual(WORKLOADS)
  }
  for (const prefix of [folder + "/" + type + "%/", folder + "/" + type + "/sub#.json/"]) {
    await expect(broker({ operation: "list", container: BACKUP_CONTAINER, prefix }, rights, tenant)).rejects.toMatchObject({ code: "denied" })
  }
  const large = folder.replace("backup-", "backup-large-")
  expect(requestWorkloads({ path: large + "/Groups/one#.json" })).toEqual(WORKLOADS)
  for (const file of ["Groups/one#.json", "_index/Groups/000000#.json", "_relations/Groups/one/members/000000%.json"]) {
    const name = "payload/" + large + "/" + file
    await expect(broker({ operation: "get", container: LARGE_BACKUP_CONTAINER, name }, rights, tenant)).rejects.toMatchObject({ code: "denied" })
  }
  await expect(broker({ operation: "get", container: "audit-logs", name: "2026/04/04/audit-log-20260404-event-#.json" },
    status("auditor").rights!, tenant)).rejects.toMatchObject({ code: "denied" })
  // An encoded separator in a URL segment is refused before it is decoded.
  const { gate, options } = setup()
  options.read.mockResolvedValue({ ...status("viewer"), account: "example" })
  const send = vi.fn()
  const history = sharedHistory(gate, () => send)
  for (const file of ["..%2Fone.json", "..%5Cone.json"]) {
    const url = "https://example.blob.core.windows.net/" + BACKUP_CONTAINER + "/" + folder + "/" + type + "/" + file
    await expect(withRouteTenant(tenant, () => history.read(new Request(url)), "example")).rejects.toMatchObject({ message: ACCESS_ERRORS.unverified })
  }
  expect(send).not.toHaveBeenCalled()
  expect(storage).not.toHaveBeenCalled()
})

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
    .toMatchObject({ files: [{ unverified: true }, { unverified: true }] })
  files.set(folder + "/metadata.json", JSON.stringify({ TenantId: target, BackupFolder: folder }))
  expect((await reader.read(BACKUP_CONTAINER, folder + "/metadata.json", false)).status).toBe(404)
  expect(compareObjects(...serviceComparison(true, { password: REDACTED }, { password: "value" }))).toEqual([])
})

it.each(["Failed", "Cancelled", "Success"])("preserves the shared ordinary %s result when a missing companion makes the run incomplete", async Status => {
  const { broker, files } = historyFixture()
  const manifest = JSON.parse(files.get(folder + "/metadata.json")!)
  files.set(folder + "/metadata.json", JSON.stringify({ ...manifest, Status, CompanionBackup: "backup-large-2026-04-04-010101" }))
  const { gate } = setup()
  const history = sharedHistory(gate, () => async query => broker(query, (await gate.status(tenant))!.rights!, tenant))
  const host = new ApiHost({ routes: { "/api/list-backups": list }, guard: input => gate.guard(input),
    beforeRoute: (_req, _body, meta) => { meta.brokerCredential = true } })
  const network = async (): Promise<never> => { throw new Error("No direct access") }
  const bridge = createBridgedFetch({ history, dispatch: req => host.dispatch(req), fetch: network, getDelegatedToken: network })
  vi.stubGlobal("fetch", bridge)
  const response = await bridge(request("list-backups", { tenantId: tenant, storageAccountName: account, appId: tenant,
    clientSecret: DELEGATED_CLIENT_SECRET, subscriptionId: "local", resourceGroupName: "local", summary: true }))
  const [row] = (await response.json()).backups
  expect(row).toMatchObject({ id: folder, shared: true, status: "incomplete", counts: { [type]: 1 } })
  expect(row.ordinaryStoppedEarly).toBe(Status === "Success" ? undefined : true)
})

it("serves real list, compare and restore preview routes through the bridge without Azure credentials", async () => {
  const { broker, files } = historyFixture()
  const { gate, options } = setup()
  const history = sharedHistory(gate, () => async query => broker(query, (await gate.status(tenant))!.rights!, tenant))
  const host = new ApiHost({ routes: { "/api/list-backups": list, "/api/backup-changes": changes, "/api/restore-preview": preview },
    guard: input => gate.guard(input), beforeRoute: (req, _body, meta) => {
      meta.brokerCredential = true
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
  expect(listed[0]).toMatchObject(sharedHistoryRow({ totalPolicies: 1, changes: { modified: 1 }, comparedWith: previous }))
  expect(listed.map((row: { id: string }) => row.id)).toEqual([folder, previous])
  const diff = await post("backup-changes", {})
  expect(diff.changes).toHaveLength(1)
  expect(JSON.stringify(diff)).not.toContain("secret-")
  const hiddenOnly = JSON.stringify({ id: "one", displayName: "Example", platforms: previous, password: "secret-new" })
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
  await withRouteTenant(tenant, () => executionMetadata.run({ brokerCredential: true }, async () => {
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
  const input = request("list-backup-contents", { tenantId: tenant, storageAccountName: account, backupId: folder, folder: type, largeFolder: type })
  expect(await gate.guard(input)).toBeNull()
  expect((await gate.guard(request("list-backup-contents", { tenantId: tenant, storageAccountName: "otherstorage", folder: type })))?.status).toBe(403)
  expect(await gate.guard(input, "mcp")).toBeNull()
})

it("scopes a saved item read to the workload of its folder", async () => {
  const read = (gate: AccessGate, itemPath: unknown) => gate.guard(request("list-backup-contents", { tenantId: tenant, storageAccountName: account, backupId: folder, itemPath }))
  const { gate } = setup("viewer", ["intune"])
  expect(await read(gate, `${folder}/${type}/item.json`)).toBeNull()
  for (const path of [`${folder}/${other}/item.json`, `${folder}/unknown/item.json`, `${folder}/${type}/../item.json`, 1]) expect((await read(gate, path))?.status).toBe(403)
  expect((await read(setup("backupOperator").gate, `${folder}/${type}/item.json`))?.status).toBe(403)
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
    const inspect = (path: string) => {
      expect(path).not.toContain(root)
      return lstat(join(root, basename(path)))
    }
    const mode = vi.fn((id: string) => serviceMode(join(root, "missing.exe"), id, inspect))
    const gate = new AccessGate({ ...options, mode })
    const now = Date.now()
    vi.spyOn(Date, "now").mockReturnValue(now)
    for (const rule of ["backup.run", "restore", "raw.export"] as const) await gate.check(tenant, rule)
    expect(mode).toHaveBeenCalledTimes(3)
    mkdirSync(join(root, prefix + "TenuVaultBackup-" + tenant))
    vi.mocked(Date.now).mockReturnValue(now + 10001)
    await expect(gate.check(tenant, "restore")).rejects.toThrow("Cannot verify")
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) }
})

it.each(["none", "operators"] as const)("refreshes %s before an export when roles are enabled", async mode => {
  const { options, gate } = setup()
  const now = Date.now()
  vi.spyOn(Date, "now").mockReturnValue(now)
  options.mode.mockResolvedValueOnce(mode)
  await gate.check(tenant, "raw.export")
  expect(options.mode).toHaveBeenCalledOnce()
  await expect(gate.check(tenant, "raw.export")).rejects.toThrow("Access denied")
  expect(options.changed).toHaveBeenCalledWith(tenant)
})

it("runs list, contents, preview and selective restore for Intune only through the service", async () => {
  const { broker, files } = historyFixture()
  const { gate, options } = setup("restoreOperator", ["intune"])
  const hidden = folder + "/" + other + "/two.json"
  files.set(hidden, JSON.stringify({ id: "two", displayName: "Hidden" }))
  const metadata = JSON.parse(files.get(folder + "/metadata.json")!)
  metadata.Scope.Included.push(other)
  metadata.Items[other + "/two"] = { file: "two.json", hash: "private", sha256: "private" }
  files.set(folder + "/metadata.json", JSON.stringify(metadata))
  const history = sharedHistory(gate, () => async query => broker(query, (await gate.status(tenant))!.rights!, tenant))
  const host = new ApiHost({ routes: {
    "/api/list-backups": list, "/api/list-backup-contents": await import("../src/portal/app/api/list-backup-contents/route"),
    "/api/restore-preview": preview, "/api/restore-backup": await import("../src/portal/app/api/restore-backup/route"),
    "/api/restore-backup/progress": await import("../src/portal/app/api/restore-backup/progress/route"),
  }, guard: (req, meta) => gate.guard(req, meta.trigger, meta), beforeRoute: (req, _body, meta) => {
    meta.brokerCredential = true
    meta.requiresOriginal = req.url.includes("restore")
  } })
  const writes: string[] = []
  const bridge = createBridgedFetch({ history, dispatch: req => host.dispatch(req),
    getDelegatedToken: async () => ({ accessToken: "fixture", expiresOn: null }),
    fetch: async (input, init) => {
      const req = new Request(input, init)
      expect(new URL(req.url).hostname).toBe("graph.microsoft.com")
      if (req.method === "POST") writes.push(await req.text())
      return Response.json({ id: randomUUID(), value: [] })
    } })
  vi.stubGlobal("fetch", bridge)
  const post = (route: string, extra: object = {}) => bridge(request(route, { tenantId: tenant, storageAccountName: account,
    appId: tenant, clientSecret: DELEGATED_CLIENT_SECRET, subscriptionId: "local", resourceGroupName: "local", backupId: folder, ...extra }))
  expect((await (await post("list-backups", { summary: true })).json()).backups[0].id).toBe(folder)
  const content = (await (await post("list-backup-contents")).json()).content
  expect(JSON.stringify(content)).not.toContain(other)
  expect(content.groups[0].policies[0].path).toBe(path)
  expect((await (await post("restore-preview", { paths: [path] })).json()).items[0].snapshot.password).toBe("secret-" + folder)
  const progressId = randomUUID()
  const restore = (path: string) => post("restore-backup", { progressId, restoreType: "selective", selectedPolicies: [{ path }] })
  expect((await post("restore-preview", { paths: [hidden] })).status).toBe(403)
  expect((await restore(hidden)).status).toBe(403)
  const reply = await (await restore(path)).json()
  expect(reply.success, JSON.stringify(reply)).toBe(true)
  expect(writes).toHaveLength(1)
  const poll = () => host.dispatch(request("restore-backup/progress", { progressId }))
  options.tenants = () => [tenant, target]
  expect((await (await poll()).json()).results).toMatchObject([{ path }])
  options.read.mockResolvedValue(status("viewer"))
  expect((await poll()).status).toBe(404)
})

it("keeps early copy IDs visible to a drill using the legacy compliance folder", async () => {
  const { startProgress, readProgress } = await import("../src/portal/lib/policies/restore-progress")
  const { gate, options } = setup("restoreOperator")
  const progressId = randomUUID()
  const legacy = folder + "/DeviceCompliancePolicies/legacy.json"
  const drill: ExecutionMetadata = {}, restore: ExecutionMetadata = {}
  const body = { tenantId: tenant, backupId: folder, progressId }
  expect(await gate.guard(request("recovery-drill", { ...body, action: "run", paths: [legacy] }), undefined, drill)).toBeNull()
  const inner = request("restore-backup", { ...body, restoreType: "selective", selectedPolicies: [{ path: legacy }] })
  expect(await executionMetadata.run(drill, () => gate.guard(inner, undefined, restore))).toBeNull()
  const created = { path: legacy, policyId: randomUUID() }
  executionMetadata.run(restore, () => startProgress(progressId, 1)).created.push(created)
  expect(executionMetadata.run(drill, () => readProgress(progressId))?.created).toEqual([created])
  options.read.mockResolvedValue(status("restoreOperator", ["intune"]))
  const poll: ExecutionMetadata = {}
  await gate.guard(request("restore-backup/progress", { progressId }), undefined, poll)
  expect(executionMetadata.run(poll, () => readProgress(progressId))).toBeUndefined()
})

it("hides unowned, reused and cross-tenant progress unless every participant is authorized", async () => {
  const { startProgress, readProgress } = await import("../src/portal/lib/policies/restore-progress")
  const { gate, options } = setup("restoreOperator", ["intune"])
  const progressId = randomUUID()
  const host = new ApiHost({ routes: { "/api/restore-backup/progress": await import("../src/portal/app/api/restore-backup/progress/route") },
    guard: (req, meta) => gate.guard(req, meta.trigger, meta) })
  const poll = () => host.dispatch(request("restore-backup/progress", { progressId, tenantId: tenant, paths: [path] }))
  startProgress(progressId, 1)
  expect((await poll()).status).toBe(404)
  const body = { tenantId: tenant, restoreType: "selective", selectedPolicies: [{ path }], targetTenants: [{ tenantId: target }] }
  const meta: ExecutionMetadata = {}
  options.read.mockResolvedValue(status("restoreOperator", ["intune"]))
  expect(await gate.guard(request("restore-backup", body), undefined, meta)).toBeNull()
  executionMetadata.run(meta, () => startProgress(progressId, 1)).current = "Private file"
  expect((await (await poll()).json()).current).toBe("Private file")
  const drill: ExecutionMetadata = {}
  await gate.guard(request("recovery-drill", { tenantId: tenant, targetTenants: body.targetTenants, paths: [path], action: "run" }), undefined, drill)
  expect(executionMetadata.run(drill, () => readProgress(progressId))?.current).toBe("Private file")
  options.read.mockImplementation(async id => status("restoreOperator", [id === target ? "entra" : "intune"]))
  expect((await poll()).status).toBe(404)
  options.read.mockRejectedValue(new Error("offline"))
  expect((await poll()).status).toBe(404)
  startProgress(progressId, 1)
  expect(executionMetadata.run(drill, () => readProgress(progressId))).toBeUndefined()
})

it("admits brokered readers, scoped documentation, Intune workflows and the internal safety backup only", async () => {
  const { options } = setup("restoreOperator", ["intune"])
  const audit = vi.fn()
  const gate = new AccessGate({ ...options, audit })
  const call = (path: string, body: object) => gate.guard(request(path, { tenantId: tenant, storageAccountName: account, ...body }))
  for (const [route, action] of [["promotion", "apply"], ["sync", "plan"], ["baseline-upgrades", "change-apply"],
    ["custom-baselines", "deploy"], ["cis-remediation", "fix"], ["reports", "generate"], ["drift-scan", "start"]]) {
    expect(await call(route!, { action })).toBeNull()
  }
  for (const route of ["backup-changes", "detect-drifts"]) expect(await call(route, {})).toBeNull()
  expect(await call("mcp/read-backup", { operation: "search" })).toBeNull()
  expect((await call("mcp/read-backup", { operation: "snapshot", folder: other }))?.status).toBe(403)
  await gate.ipc("documentation:preview", [{ tenantId: tenant, folders: [type] }])
  await expect(gate.ipc("documentation:preview", [{ tenantId: tenant, folders: [other] }])).rejects.toThrow()
  const forged = request("backup/start", { tenantId: tenant, safetyBackup: true, folders: [type] })
  forged.headers.set("x-safety-backup", "true")
  expect((await gate.guard(forged))?.status).toBe(403)
  const { withSafetyBackup } = await import("../src/main/managed-backup/safety")
  audit.mockClear()
  expect(await call("promotion", { action: "apply" })).toBeNull()
  await withSafetyBackup(tenant, [type], async () => {
    expect(await call("backup/start", {})).toBeNull()
    expect(await gate.authorizeRun(tenant, { services: ["intune", "entra"] })).toEqual({ services: ["intune"] })
  })
  expect(audit).toHaveBeenCalledOnce()
  expect((await withSafetyBackup(target, [type], () => call("backup/start", {})))?.status).toBe(403)
  expect((await withSafetyBackup(tenant, [other], () => call("backup/start", {})))?.status).toBe(403)
  await expect(gate.authorizeRun(tenant, { services: ["intune"] })).rejects.toThrow("Backup Operator")
})

it("consults the helper before looking at directories and strips redirected environment settings", async () => {
  if (process.platform === "win32") return
  const root = mkdtempSync(join(tmpdir(), "tv-mode-"))
  try {
    vi.stubEnv("ProgramW6432", root)
    const { writeFileSync } = await import("node:fs")
    const helper = join(root, "mode")
    writeFileSync(helper, '#!/bin/sh\n[ -z "$ProgramW6432" ] && echo roles || echo none\n', { mode: 0o700 })
    expect(await serviceMode(helper, tenant)).toBe("roles")
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) }
})

it("keeps malformed JSON and audit capture failures nonfatal but never skips access binding", async () => {
  const { parseObject } = await import("../src/main/api/audit")
  const handler = vi.fn(() => Response.json({ ok: true }))
  const routes = { "/api/list-backups": { POST: handler } }
  const input = new Request(INTERNAL_API_ORIGIN + "/api/list-backups", { method: "POST", body: "{" })
  const host = new ApiHost({ routes, beforeRoute: () => { throw new Error("audit unavailable") } })
  expect(parseObject("{")).toBeNull()
  expect((await host.dispatch(input.clone())).status).toBe(200)
  const blocked = new ApiHost({ routes, guard: req => setup().gate.guard(req) })
  expect((await blocked.dispatch(input.clone())).status).toBe(403)
  await expect(new ApiHost({ routes, bindAccess: () => { throw new Error("denied") } }).dispatch(input)).rejects.toThrow("denied")
  expect(handler).toHaveBeenCalledOnce()
})

it("requires a complete pre-change backup under the restore grant and stops on storage failure", async () => {
  const { requirePreChangeBackup } = await import("../src/main/features/change-sets/backup")
  const { gate } = setup("restoreOperator", ["intune"])
  let writable = true
  const routes: string[] = []
  const deps = {
    now: () => new Date(),
    api: async (path: string, tenantId: string, body: object) => {
      routes.push(path)
      const denied = await gate.guard(request(path.slice(5), { ...body, tenantId, storageAccountName: account }))
      if (denied) return denied
      if (path === "/api/backup/start") {
        expect(await gate.authorizeRun(tenantId, { services: ["intune", "entra"] })).toEqual({ services: ["intune"] })
        return Response.json({ jobId: "job" })
      }
      if (path === "/api/backup/status") return Response.json({ isComplete: true, isSuccessful: writable, backupFolder: folder })
      return Response.json({ content: { metadata: { Status: "Success", Failures: 0, Scope: { Included: [type] } } } })
    },
  } as unknown as import("../src/main/features/deps").FeatureDeps
  const backup = () => executionMetadata.run({ governed: true }, () => requirePreChangeBackup(deps, tenant, [type]))
  await expect(backup()).resolves.toBe(folder)
  expect(routes).toEqual(["/api/backup/start", "/api/backup/status", "/api/list-backup-contents"])
  writable = false
  await expect(backup()).rejects.toThrow("Check write access to backup storage.")
  expect(routes.at(-1)).toBe("/api/backup/status")
  await expect(gate.authorizeRun(tenant, { services: ["intune"] })).rejects.toThrow("Backup Operator")
})

it("validates only restorable inventory through the service even with broader Viewer rights", async () => {
  const { broker, files } = historyFixture()
  const metadata = JSON.parse(files.get(folder + "/metadata.json")!)
  metadata.Scope.Included.push(other)
  metadata.Items[other + "/two"] = { file: "two.json", hash: "private", sha256: "private" }
  files.set(folder + "/metadata.json", JSON.stringify(metadata))
  files.set(folder + "/" + other + "/two.json", "{}")
  const { options } = setup()
  const service = status("restoreOperator", ["intune"])
  service.rights!["history.read"] = [...WORKLOADS]
  options.read.mockResolvedValue(service)
  const gate = new AccessGate(options)
  const history = sharedHistory(gate, () => query => broker(query, service.rights!, tenant))
  const host = new ApiHost({ routes: { "/api/restore-validate": await import("../src/portal/app/api/restore-validate/route") },
    guard: (request, meta) => gate.guard(request, undefined, meta),
    bindAccess: (_request, _body, meta) => { meta.brokerCredential = true; meta.requiresOriginal = true } })
  const network = vi.fn(async () => { throw new Error("No direct access") })
  const bridge = createBridgedFetch({ history, dispatch: req => host.dispatch(req), fetch: network, getDelegatedToken: network })
  vi.stubGlobal("fetch", bridge)
  const response = await bridge(request("restore-validate", { tenantId: tenant, storageAccountName: account,
    appId: tenant, clientSecret: DELEGATED_CLIENT_SECRET, backupId: folder }))
  const report = await response.json()
  expect(response.status, JSON.stringify(report)).toBe(200)
  expect(report.items.map((row: { path: string }) => row.path)).toEqual([path])
  expect(JSON.stringify(report)).not.toContain(other)
  expect(network).not.toHaveBeenCalled()
})

it("records a refusal when a stored restore scope cannot be resolved", async () => {
  const audit = vi.fn()
  const gate = new AccessGate({ ...setup("restoreOperator").options, audit })
  const response = await gate.guard(request("restore-safety", { action: "reconcile", tenantId: tenant }))
  expect(response?.status).toBe(403)
  expect(audit).toHaveBeenCalledExactlyOnceWith(tenant, "restore", WORKLOADS, true)
})

const roles = ["restoreOperator", "viewer", "auditor"] as const
it.each(roles.flatMap(role => [false, true].map(local => ({ role, local }))))(
  "isolates damaged history across routes for $role (encrypted local store: $local)", async ({ role, local }) => {
    const fixture = historyFixture()
    const { files } = fixture
    const destination = local ? localStorageAccountName(tenant) : account
    const { gate, options } = setup(role, ["intune"])
    options.read.mockResolvedValue({ ...status(role, ["intune"]), account: destination })
    const broken = "backup-2026-04-04-010100", wrongDigest = "backup-2026-04-04-010059"
    const foreign = "backup-2026-04-04-010058"
    const original = JSON.parse(files.get(previous + "/metadata.json")!)
    files.set(broken + "/metadata.json", "{")
    files.set(broken + "/" + other + "/private.json", "{}")
    files.set(wrongDigest + "/metadata.json", JSON.stringify({ ...original, BackupFolder: wrongDigest }))
    files.set(wrongDigest + "/" + type + "/one.json", "{}")
    files.set(foreign + "/metadata.json", JSON.stringify({ ...original, TenantId: target, BackupFolder: foreign }))
    files.set(foreign + "/" + type + "/one.json", files.get(path)!)
    const marked = ["backup-2026-03-01-010101", "backup-2026-03-02-010101", "backup-2026-03-03-010101"]
    const missing = "backup-2026-03-04-010101"
    for (const id of [...marked, missing, foreign]) {
      files.set(id + "/" + BACKUP_OWNER_FILE, JSON.stringify({ TenantId: tenant, BackupFolder: id, secret: "hidden" }))
      files.set(id + "/" + type + "/one.json", files.get(path)!)
    }
    for (const [i, text] of ["not JSON", '{"TenantId":', ""].entries()) files.set(marked[i] + "/metadata.json", text)
    let broker = fixture.broker
    if (local) {
      const root = mkdtempSync(join(tmpdir(), "shared-routes-"))
      onTestFinished(() => rmSync(root, { force: true, recursive: true }))
      const store = new LocalBlobStore(root, [randomBytes(32)])
      await store.createContainer(destination, BACKUP_CONTAINER)
      const directory = join(root, destination, BACKUP_CONTAINER)
      const damaged = []
      for (const [name, content] of files) {
        const before = readdirSync(directory)
        const text = name === broken + "/metadata.json" ? JSON.stringify({ ...original, BackupFolder: broken }) : content
        await store.put(destination, BACKUP_CONTAINER, name, Buffer.from(text), "application/json")
        if (name === broken + "/metadata.json" || name === wrongDigest + "/" + type + "/one.json") {
          damaged.push(readdirSync(directory).find(file => !before.includes(file) && file.endsWith(".tvb"))!)
        }
      }
      for (const file of damaged) truncateSync(join(directory, file), 3)
      broker = historyBroker(tenant, destination, async (input, init) => handleLocalBlobRequest(store, new Request(input, init)), async () => "")
    }
    const history = sharedHistory(gate, () => async query => broker(query, (await gate.status(tenant))!.rights!, tenant))
    const host = new ApiHost({ routes: {
      "/api/list-backups": list, "/api/list-backup-contents": await import("../src/portal/app/api/list-backup-contents/route"),
      "/api/backup-changes": changes, "/api/detect-drifts": await import("../src/portal/app/api/detect-drifts/route"),
      "/api/restore-preview": preview, "/api/restore-backup": await import("../src/portal/app/api/restore-backup/route"),
    }, guard: req => gate.guard(req), beforeRoute: (req, _body, meta) => {
      meta.brokerCredential = true
      meta.requiresOriginal = req.url.includes("restore")
    } })
    const writes: string[] = []
    const bridge = createBridgedFetch({ history, handleLocalBlob: local ? async () => new Response(null, { status: 404 }) : undefined, dispatch: req => host.dispatch(req),
      getDelegatedToken: async () => ({ accessToken: "fixture", expiresOn: null }),
      fetch: async (input, init) => {
        const req = new Request(input, init)
        if (req.method === "POST") writes.push(await req.text())
        return Response.json({ id: randomUUID(), value: [] })
      } })
    vi.stubGlobal("fetch", bridge)
    const post = (route: string, extra: object = {}) => bridge(request(route, { tenantId: tenant, storageAccountName: destination,
      appId: tenant, clientSecret: DELEGATED_CLIENT_SECRET, subscriptionId: "local", resourceGroupName: "local", backupId: folder, ...extra }))
    const listed = await (await post("list-backups", { summary: true })).json()
    if (local) expect(listed.damagedFiles, JSON.stringify(listed)).toBe(2 + marked.length)
    expect(JSON.stringify(listed)).not.toContain("private.json")
    expect(JSON.stringify(listed)).not.toContain(foreign)
    expect(JSON.stringify(listed)).not.toContain(broken)
    expect(listed.unresolved).toBe(local ? 2 : 1)
    const reader = new HistoryReader(query => broker(query, status(role, ["intune"]).rights!, tenant))
    expect((await reader.read(BACKUP_CONTAINER, foreign + "/" + BACKUP_OWNER_FILE, false)).status).toBe(404)
    for (const id of [...marked, missing]) {
      const row = listed.backups.find((entry: { id: string }) => entry.id === id)
      expect(row?.status, id).toBe(id === missing ? "incomplete" : "unavailable")
      expect(await (await reader.read(BACKUP_CONTAINER, id + "/" + BACKUP_OWNER_FILE, false)).json())
        .toEqual({ TenantId: tenant, BackupFolder: id })
      if (role === "auditor") continue
      const payload = reader.read(BACKUP_CONTAINER, id + "/" + type + "/one.json", false)
      if (id === missing) expect((await payload).status).toBe(404)
      else {
        await expect(payload).rejects.toThrow("could not verify")
        const response = await post("list-backup-contents", { backupId: id })
        expect(response.status).toBe(409)
        expect((await response.json()).error).toContain("could not verify")
      }
    }
    if (role !== "auditor") {
      if (local) expect(JSON.stringify(listed)).not.toContain(wrongDigest)
      const diff = await (await post("backup-changes")).json()
      expect(diff.comparedWith).toBe(local ? previous : wrongDigest)
      if (!local) {
        expect(diff.changes).toEqual([])
        expect(JSON.stringify(diff.warnings)).toContain("could not verify")
      }
      const drift = await (await post("detect-drifts")).json()
      expect(JSON.stringify(drift.baseline), JSON.stringify(drift)).toContain(local ? previous : wrongDigest)
      if (!local) {
        expect(drift.drifts).toEqual([])
        expect(JSON.stringify(drift)).toContain("could not verify")
      }
      expect(drift.drifts.every((row: { changeType: string }) => row.changeType !== "deleted")).toBe(true)
      expect((await post("list-backup-contents")).ok).toBe(true)
    } else {
      for (const route of ["backup-changes", "detect-drifts", "list-backup-contents"]) expect((await post(route)).status).toBe(403)
    }
    for (const backupId of [broken, wrongDigest]) {
      const badPath = backupId + "/" + type + "/one.json"
      const itemOnly = !local && backupId === wrongDigest
      expect((await post("list-backup-contents", { backupId })).ok).toBe(itemOnly && role !== "auditor")
      const result = await post("restore-preview", { backupId, paths: [badPath] })
      if (itemOnly && role === "restoreOperator") expect((await result.json()).items[0].blocker).toContain("could not verify")
      else expect(result.ok).toBe(false)
      const restore = await post("restore-backup", { backupId, restoreType: "selective", selectedPolicies: [{ path: badPath }] })
      expect((await restore.json()).success).not.toBe(true)
    }
    expect(writes).toEqual([])
  })

it("lists 100 shared Azure backups, opens 1,000 items and compares only changed payloads", async () => {
  const { files, storage, broker } = historyFixture()
  const { gate } = setup("restoreOperator", ["intune"])
  const base = JSON.parse(files.get(previous + "/metadata.json")!)
  const current = JSON.parse(files.get(folder + "/metadata.json")!)
  const sibling = type + "/sibling.json"
  const snapshot = JSON.stringify({ id: "sibling", displayName: "Healthy" })
  const sha256 = createHash("sha256").update(snapshot).digest("hex")
  for (const metadata of [base, current]) {
    for (let i = 1; i < 1000; i++) {
      const id = i === 1 ? "sibling" : String(i)
      metadata.Items[type + "/" + id] = { file: id + ".json", hash: "a".repeat(22), sha256 }
    }
    files.set(metadata.BackupFolder + "/metadata.json", JSON.stringify(metadata))
    files.set(metadata.BackupFolder + "/" + sibling, snapshot)
  }
  for (let i = 0; i < 98; i++) {
    const id = "backup-2026-01-01-" + new Date(i * 1000).toISOString().slice(11, 19).replaceAll(":", "")
    files.set(id + "/metadata.json", JSON.stringify({ ...base, BackupFolder: id }))
  }
  const history = sharedHistory(gate, () => async query => broker(query, (await gate.status(tenant))!.rights!, tenant))
  const host = new ApiHost({ routes: {
    "/api/list-backups": list, "/api/list-backup-contents": await import("../src/portal/app/api/list-backup-contents/route"),
    "/api/backup-changes": changes, "/api/restore-preview": preview,
  }, guard: req => gate.guard(req), beforeRoute: (req, _body, meta) => {
    meta.brokerCredential = true
    meta.requiresOriginal = req.url.includes("restore")
  } })
  const bridge = createBridgedFetch({ history, dispatch: req => host.dispatch(req),
    fetch: async () => { throw new Error("No direct access") }, getDelegatedToken: async () => ({ accessToken: "fixture", expiresOn: null }) })
  vi.stubGlobal("fetch", bridge)
  const post = async (route: string, extra: object = {}) => {
    const result = await bridge(request(route, { tenantId: tenant, storageAccountName: account, appId: tenant,
      clientSecret: DELEGATED_CLIENT_SECRET, subscriptionId: "local", resourceGroupName: "local", backupId: folder, ...extra }))
    expect(result.status).toBe(200)
    return result.json()
  }
  const payloads = () => storage.mock.calls.map(([url]) => new URL(String(url)).pathname).filter(name => name.includes("/" + type + "/"))
  const summary = await post("list-backups", { summary: true })
  expect(summary.backups).toHaveLength(100)
  expect(summary.backups[0].totalPolicies).toBe(1000)
  expect(payloads()).toEqual([])
  expect(storage).toHaveBeenCalledTimes(205)
  storage.mockClear()
  expect((await post("list-backup-contents")).totalPolicies).toBe(1000)
  expect(storage).toHaveBeenCalledTimes(1)
  expect(payloads()).toEqual([])
  storage.mockClear()
  expect((await post("backup-changes")).changes).toHaveLength(1)
  expect(payloads().sort()).toEqual([previous, folder].map(id => "/" + BACKUP_CONTAINER + "/" + id + "/" + type + "/one.json"))
  for (const bad of ["{}", undefined]) {
    if (bad) files.set(path, bad)
    else files.delete(path)
    const result = await post("restore-preview", { paths: [path, folder + "/" + sibling] })
    expect(result.items[0].blocker).toContain("could not verify")
    expect(result.items[1].snapshot.id).toBe("sibling")
  }
})
