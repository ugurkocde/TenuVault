import { afterEach, expect, it, vi } from "vitest"
import { ApiHost } from "../src/main/api/host"
import { AuditSink, setMainAuditSink } from "../src/main/api/audit-sink"
import { pendingEvents, setAuditOutboxStore } from "../src/portal/lib/audit/outbox"

const tenantId = "11111111-1111-1111-1111-111111111111"
afterEach(() => {
  setMainAuditSink(undefined)
  setAuditOutboxStore(undefined)
  vi.restoreAllMocks()
})

it.each([
  ["/api/audit/export", 200, "Export audit trail", "succeeded"],
  ["/api/download-backup", 200, "Export Intune audit archive", "succeeded"],
  ["/api/audit/cleanup", 500, "Clean up audit trail", "partial"],
  ["/api/audit/cleanup", 403, "Clean up audit trail", "refused"],
  ["/api/audit/cleanup", 400, "Clean up audit trail", "failed"],
  ["/api/restore-backup", 403, "Write refused", "refused"],
] as const)("queues scoped %s audit records on storage failure (%i)", async (path, status, action, outcome) => {
  vi.spyOn(console, "warn").mockImplementation(() => {})
  const sink = new AuditSink({
    bind: tenant => ({ tenantId: tenant, storageAccountName: "store", user: { id: "operator", email: "", name: "Operator" } }),
    transport: async () => { throw new Error("offline") },
  })
  setMainAuditSink(sink)
  const host = new ApiHost({
    guard: () => status >= 400 && status < 500 ? new Response(null, { status }) : null,
    routes: { [path]: { POST: () => new Response(null, { status, headers: { "x-audit-count": "5", "x-audit-partial": "1" } }) } },
  })
  const response = await host.dispatch(new Request("http://tenuvault.internal" + path, { method: "POST",
    body: JSON.stringify({ tenantId, auditArchiveFormat: "json", clientSecret: "never-stored", backupId: "backup-2026-09-24-120000" }) }))
  expect(response.status).toBe(status)
  const records = pendingEvents("store")
  expect(records.at(-1)).toMatchObject({ action, user: { tenantId, name: "Operator" }, details: { outcome, count: action === "Write refused" ? 1 : status >= 400 && status < 500 ? 0 : 5 } })
  expect(JSON.stringify(records)).not.toContain("never-stored")
  if (action !== "Write refused") {
    expect(records[0]?.details?.outcome).toBe("started")
    expect(records[0]?.context.correlationId).toBe(records[1]?.context.correlationId)
  }
})

it.each([
  ["Export tenant documentation", "docx", "manual"],
  ["Export period evidence", "zip", "manual"],
  ["Export scheduled documentation", "pdf", "scheduled"],
])("preserves the action and format for %s in the audit queue", async (action, format, trigger) => {
  const { operationAudit } = await import("../src/main/api/operation-audit")
  vi.spyOn(console, "warn").mockImplementation(() => {})
  setMainAuditSink(new AuditSink({
    bind: id => ({ tenantId: id, storageAccountName: "store", user: { id: "operator", email: "", name: "Operator" } }),
    transport: async () => { throw new Error("offline") },
  }))
  operationAudit(tenantId, action, { format })("succeeded")
  expect(pendingEvents("store")).toMatchObject([{ action, details: { format, trigger } }])
})

it("records license outcomes per tenant without recording values or blocking on delivery", async () => {
  const { auditChange } = await import("../src/main/api/operation-audit")
  vi.spyOn(console, "warn").mockImplementation(() => {})
  const second = "22222222-2222-2222-2222-222222222222"
  setMainAuditSink(new AuditSink({
    bind: id => ({ tenantId: id, storageAccountName: "store", user: { id: "operator", email: "", name: "Operator" } }),
    transport: async () => { throw new Error("offline") },
  }))
  const change = () => ({ key: "secret-value" })
  expect(await auditChange([tenantId, second], "Replace license", change, (_, id) => id === tenantId)).toEqual(change())
  await auditChange([tenantId], "Change schedule", () => ({ planError: "secret-value" }))
  await expect(auditChange([second], "Change retention", () => { throw new Error("secret-value") })).rejects.toThrow()
  const records = pendingEvents("store")
  expect(records.map(row => row.details?.outcome)).toEqual(["started", "started", "succeeded", "failed", "started", "refused", "started", "failed"])
  expect(JSON.stringify(records)).not.toContain("secret-value")
})

it("requires a recording decision for security setters shared with imports and other callers", async () => {
  const { readFileSync } = await import("node:fs")
  const source = readFileSync("src/main/index.ts", "utf8")
  const setters = [...source.matchAll(/\b(license|preferences|scheduler|appSignIn|backupReader|moduleSettings|mcpSetupService)!?\.((?:set|apply|remove|release|deactivate|replace|enable|disable|startTenantTrial)\w*)\(/g)]
  expect(setters.length).toBeGreaterThan(10)
  for (const [, owner, method] of setters) {
    if (owner === "backupReader" && method === "remove") continue // prepareReaderRemoval binds before sign-out
    if (method === "enabled") continue // read-only
    expect(source.includes(`${owner}.${method} = auditedSetter(`), method).toBe(true)
  }
})

it.each([403, 500])("groups repeated write attempts by actor and route and exposes queue failures (%i)", async status => {
  vi.spyOn(console, "warn").mockImplementation(() => {})
  let actor = "first"
  const sink = new AuditSink({
    bind: tenant => ({ tenantId: tenant, storageAccountName: "store", user: { id: actor, email: "", name: actor } }),
    transport: async () => { throw new Error("offline") },
  })
  setMainAuditSink(sink)
  const path = "/api/restore-backup"
  const host = new ApiHost({ guard: () => new Response(null, { status }), routes: { [path]: { POST: () => new Response() } } })
  const attempt = () => host.dispatch(new Request("http://tenuvault.internal" + path, { method: "POST", body: JSON.stringify({ tenantId }) }))
  await attempt()
  await attempt()
  actor = "second"
  await attempt()
  expect(pendingEvents("store").map(entry => entry.details?.count)).toEqual([2, 1])
  setAuditOutboxStore({ get: () => null, set: () => { throw new Error("full") }, delete: () => {} })
  expect((await attempt()).status).toBe(status)
  expect(sink.failure(tenantId)).toBeDefined()
})

it.each([400, 401, 428, 500])("does not classify a prompt or technical error as denial (%i)", async status => {
  setMainAuditSink(new AuditSink({
    bind: tenant => ({ tenantId: tenant, storageAccountName: "store", user: { id: "operator", email: "", name: "Operator" } }),
    transport: async () => { throw new Error("offline") },
  }))
  const path = "/api/restore-backup"
  const host = new ApiHost({ guard: () => new Response(null, { status }), routes: { [path]: { POST: () => new Response() } } })
  await host.dispatch(new Request("http://tenuvault.internal" + path, { method: "POST", body: JSON.stringify({ tenantId }) }))
  expect(pendingEvents("store").some(entry => entry.details?.outcome === "refused")).toBe(false)
})

it.each(["guard", "recheck"])("ends cleanup after a thrown %s and records the confirmed cutoff", async stage => {
  vi.spyOn(console, "warn").mockImplementation(() => {})
  setMainAuditSink(new AuditSink({
    bind: tenant => ({ tenantId: tenant, storageAccountName: "store", user: { id: "operator", email: "", name: "Operator" } }),
    transport: async () => { throw new Error("offline") },
  }))
  const cutoff = "2026-01-01T00:00:00.000Z"
  const path = "/api/audit/cleanup"
  const error = new Error("approval withdrawn")
  const fail = () => { throw error }
  const host = new ApiHost({ guard: stage === "guard" ? fail : undefined, routes: { [path]: { POST: () => new Response() } } })
  await expect(host.dispatch(new Request("http://tenuvault.internal" + path, { method: "POST",
    body: JSON.stringify({ tenantId, cutoff }) }), undefined, fail)).rejects.toBe(error)
  expect(pendingEvents("store").map(row => [row.details?.outcome, row.details?.cutoff])).toEqual([["started", cutoff], ["failed", cutoff]])
})

it("retains known denial routes without persisting unexpected paths or query strings", async () => {
  const { projectDetails } = await import("../src/portal/lib/audit/projection")
  expect(projectDetails({ route: "/api/restore-backup" })?.route).toBe("/api/restore-backup")
  expect(projectDetails({ route: "/api/restore-backup?key=private" })?.route).toBeUndefined()
})

it("retains scoped recording failures across restart and acknowledgement without hiding export gaps", async () => {
  const values = new Map<string, string>()
  const store = { get: (key: string) => values.get(key) ?? null, set: (key: string, value: string) => { values.set(key, value) }, delete: (key: string) => { values.delete(key) } }
  const restart = () => new AuditSink({ store, bind: () => undefined, transport: async () => { throw new Error() } })
  const { operationAudit } = await import("../src/main/api/operation-audit")
  const { auditExportCSV, auditExportJSON } = await import("../src/portal/lib/audit/export")
  setMainAuditSink(restart())
  operationAudit(tenantId, "Change schedule")("succeeded")
  const sink = restart()
  const { knownGaps } = await sink.coverage(tenantId, "shared")
  expect(knownGaps).toMatchObject([{ count: 1, source: "desktop" }])
  expect((await sink.coverage("22222222-2222-2222-2222-222222222222", "shared")).knownGaps).toEqual([])
  const meta = { tenantId, exportedAt: new Date().toISOString(), filter: { endDate: new Date(0) }, pendingCount: 0, knownGaps }
  expect(auditExportCSV([], meta)).toContain("Known gap: Desktop")
  expect(auditExportJSON([], meta)).toContain(knownGaps[0]!.noticed)
  for (const text of [auditExportCSV([], meta), auditExportJSON([], meta)]) {
    expect(text).toContain("does not certify")
  }
})

it.each(["Start tenant trial", "Activate license", "Replace license", "Change retention", "Change schedule"] as const)("holds %s until the first storage binding across restart", async action => {
  const { memoryStore } = await import("./helpers")
  const { auditChange } = await import("../src/main/api/operation-audit")
  const store = memoryStore()
  setAuditOutboxStore(store)
  let ready = false
  const user = { id: "operator", email: "", name: "Operator" }
  const restart = () => new AuditSink({ store, actor: () => user,
    bind: tenant => ready ? { tenantId: tenant, storageAccountName: "store", user } : undefined,
    transport: async () => { throw new Error("offline") } })
  setMainAuditSink(restart())
  await auditChange([tenantId], action, () => true)
  const next = restart()
  expect(next.failure(tenantId)).toBeUndefined()
  expect(next.pendingForTenant(tenantId)).toBe(2)
  ready = true
  await next.retry()
  expect(pendingEvents("store").map(item => item.details?.outcome)).toEqual(["started", "succeeded"])
  expect(pendingEvents("store")[0]?.user.id).toBe("operator")
})

it("counts an unbound operation once and retries an unsaved marker on subsequent reads", async () => {
  const { memoryStore } = await import("./helpers")
  const { auditChange } = await import("../src/main/api/operation-audit")
  const store = memoryStore()
  const restart = () => new AuditSink({ store, bind: () => undefined, transport: async () => { throw new Error() } })
  const sink = restart()
  setMainAuditSink(sink)
  const fail = vi.spyOn(store, "set").mockImplementation(() => { throw new Error("busy") })
  await auditChange([tenantId], "Change schedule", () => true)
  fail.mockRestore()
  expect(sink.failure(tenantId)?.count).toBe(1)
  expect(restart().failure(tenantId)?.count).toBe(1)
})

it("counts a setup operation once when both attempts to queue it fail", async () => {
  const { auditChange } = await import("../src/main/api/operation-audit")
  const sink = new AuditSink({ actor: () => ({ id: "operator", email: "", name: "Operator" }),
    bind: () => undefined, transport: async () => { throw new Error() } })
  setMainAuditSink(sink)
  setAuditOutboxStore({ get: () => null, set: () => { throw new Error("full") }, delete: () => {} })
  await auditChange([tenantId], "Activate license", () => true)
  expect(sink.failure(tenantId)?.count).toBe(1)
})

it("skips an unsaved tenant release without marking failure", async () => {
  const { auditChange } = await import("../src/main/api/operation-audit")
  const sink = new AuditSink({ bind: () => undefined, transport: async () => { throw new Error() } })
  setMainAuditSink(sink)
  await auditChange([tenantId], "Release license", () => true)
  expect(sink.failure(tenantId)).toBeUndefined()
  expect(sink.pendingForTenant(tenantId)).toBe(0)
})

it("quarantines desktop damage by account and tenant and moves malformed queues aside", async () => {
  const { memoryStore } = await import("./helpers")
  const store = memoryStore()
  setAuditOutboxStore(store)
  const sink = new AuditSink({ store, bind: () => undefined, transport: async () => { throw new Error() } })
  const other = "22222222-2222-2222-2222-222222222222"
  store.set("audit.pending-events", JSON.stringify({ shared: [{ user: { tenantId } }], other: [null] }))
  await sink.retry()
  expect((await sink.coverage(tenantId, "shared")).knownGaps.map(gap => gap.source)).toEqual(["queue", "device"])
  expect((await sink.coverage(other, "shared")).knownGaps.map(gap => gap.source)).toEqual(["device"])
  expect(pendingEvents("shared")).toEqual([])
  store.set("audit.pending-events", "{bad")
  await sink.retry()
  store.set("audit.pending-events", "{bad2")
  await sink.retry()
  const gaps = (await sink.coverage(other, "shared")).knownGaps
  expect(gaps.map(row => row.count)).toEqual([1, null, null])
  expect(JSON.stringify(gaps)).not.toContain(tenantId)
  expect(sink.failure(other)).toBeUndefined()
  expect(pendingEvents("other")).toEqual([])
})

it("merges recording gaps within one hour and retains all separate ranges", async () => {
  const { memoryStore } = await import("./helpers")
  const store = memoryStore()
  const restart = () => new AuditSink({ store, bind: () => undefined, transport: async () => { throw new Error() } })
  vi.useFakeTimers()
  try {
    const sink = restart()
    for (let i = 0; i < 53; i++) {
      vi.setSystemTime(new Date(1_800_000_000_000 + i * 7200000))
      sink.markFailure(tenantId)
      sink.markFailure(tenantId)
    }
    const rows = restart().failureRanges(tenantId)
    expect(rows).toHaveLength(53)
    expect(rows.every(row => row.count === 2)).toBe(true)
  } finally { vi.useRealTimers() }
})

it("reads only linked tenant cloud queues and retains the confirmation on failure", async () => {
  const { memoryStore } = await import("./helpers")
  const store = memoryStore()
  const read = vi.fn(async () => ({ auditPending: 0 }))
  const sink = new AuditSink({ store, bind: () => undefined, transport: async () => { throw new Error() } })
  expect((await sink.coverage(tenantId, "shared", read)).cloud).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
  store.set("renderer.tenuvault_cloud_backup_" + tenantId, JSON.stringify({ tenantId, linked: true, storageAccount: "store" }))
  expect((await sink.coverage(tenantId, "shared", read)).cloud).toMatchObject({ waiting: 0, readable: true })
  read.mockRejectedValueOnce(new Error("offline"))
  expect(await sink.coverage(tenantId, "shared", read)).toMatchObject({ cloud: { readable: false, waiting: 0, confirmed: expect.any(String) } })
})

it("records acceptance with the bound actor and refuses it through MCP", async () => {
  const { POST } = await import("../src/portal/app/api/audit/logs/route")
  const { executionMetadata } = await import("../src/main/api/execution-metadata")
  const { NextRequest } = await import("../src/main/api/next-server-shim")

  vi.stubGlobal("fetch", async () => Response.json({ access_token: "mock" }))
  const sink = new AuditSink({ bind: tenant => ({ tenantId: tenant, storageAccountName: "store",
    user: { id: "operator", name: "Operator", email: "" } }), transport: async () => { throw new Error("offline") } })
  setMainAuditSink(sink)
  sink.markFailure(tenantId)
  const gap = (await sink.coverage(tenantId, "shared")).knownGaps[0]!
  const run = (id = gap.id) => POST(new NextRequest("http://tenuvault.internal/api/audit/logs", { method: "POST",
    body: JSON.stringify({ tenantId, storageAccountName: "store", appId: "app", clientSecret: "test", acceptGaps: [{ id, count: gap.count }], by: "forged" }) }))
  expect((await executionMetadata.run({ trigger: "mcp" }, run)).status).toBe(403)
  expect((await sink.coverage(tenantId, "shared")).knownGaps[0]?.accepted).toBeUndefined()
  expect((await run()).status).toBe(200)
  expect((await sink.coverage(tenantId, "shared")).knownGaps).toEqual([{ ...gap, accepted: { by: "Operator", at: expect.any(String) } }])
  const before = pendingEvents("store").length
  expect((await run()).status).toBe(200)
  expect(pendingEvents("store")).toHaveLength(before)
  expect(pendingEvents("store").at(-1)).toMatchObject({ action: "Accept audit gap", user: { id: "operator" } })
  expect((await run("missing")).status).toBe(409)
  expect(pendingEvents("store")).toHaveLength(before)
})

it.each([403, 409])("groups repeated gap acceptance failures once per attempt (%i)", async status => {
  const { POST } = await import("../src/portal/app/api/audit/logs/route")
  setMainAuditSink(new AuditSink({
    bind: tenant => ({ tenantId: tenant, storageAccountName: "store", user: { id: "operator", email: "", name: "Operator" } }),
    transport: async () => { throw new Error("offline") },
  }))
  const path = "/api/audit/logs"
  const host = new ApiHost({ guard: () => status === 403 ? new Response(null, { status }) : null, routes: { [path]: { POST } } })
  for (let i = 0; i < 2; i++) {
    const response = await host.dispatch(new Request("http://tenuvault.internal" + path, { method: "POST",
      body: JSON.stringify({ tenantId, storageAccountName: "store", appId: "app", clientSecret: "test", acceptGaps: [{ id: "missing", count: 1 }] }) }))
    expect(response.status).toBe(status)
  }
  expect(pendingEvents("store")).toMatchObject([{ action: status === 403 ? "Write refused" : "Write failed", details: { route: path, count: 2 } }])
})

it.each([403, 500])("does not record a failed cleanup preview as a write (%i)", async status => {
  setMainAuditSink(new AuditSink({
    bind: tenant => ({ tenantId: tenant, storageAccountName: "store", user: { id: "operator", email: "", name: "Operator" } }),
    transport: async () => { throw new Error("offline") },
  }))
  const path = "/api/audit/cleanup"
  const host = new ApiHost({ routes: { [path]: { POST: () => new Response(null, { status }) } } })
  const response = await host.dispatch(new Request("http://tenuvault.internal" + path, { method: "POST",
    body: JSON.stringify({ tenantId, preview: true }) }))
  expect(response.status).toBe(status)
  expect(pendingEvents("store")).toEqual([])
})
