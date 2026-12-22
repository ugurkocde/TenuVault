import { afterEach, describe, expect, it, vi } from "vitest"
import { captureDownloadAudit, createAuditRecorder } from "../src/main/api/audit"
import type { ExecutionMetadata } from "../src/main/api/execution-metadata"
import { memoryStore } from "./helpers"
import { setRestoreApprovalStore } from "../src/main/storage/restore-approvals"
import { ApiHost, DOWNLOAD_CANCELLED_HEADER } from "../src/main/api/host"

const TENANT = "11111111-1111-1111-1111-111111111111"
const credentials = { tenantId: TENANT, appId: "fixture-app", clientSecret: "fixture-secret", storageAccountName: "fixturestore" }

afterEach(() => vi.restoreAllMocks())

describe("audit callbacks cannot replace a completed route response", () => {
  it.each([201, 409])("preserves the IPC status, headers and body (%s) when onHandled throws", async (status) => {
    const failure = new Error("Recorder fixture failure")
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const route = vi.fn(() => Response.json({ result: "Route fixture" }, { status, headers: { "x-fixture": "preserved" } }))
    const host = new ApiHost({ routes: { "/api/fixture": { POST: route } }, onHandled: () => { throw failure } })
    const result = await host.handleIpc({ path: "/api/fixture", method: "POST", headers: {}, body: new TextEncoder().encode("{}") })
    expect(route).toHaveBeenCalledTimes(1)
    expect(result.status).toBe(status)
    expect(result.headers["x-fixture"]).toBe("preserved")
    expect(JSON.parse(new TextDecoder().decode(result.body))).toEqual({ result: "Route fixture" })
    expect(log).toHaveBeenCalledWith("[api] POST /api/fixture onHandled failed:", failure)
  })

  it.each([42, true, {}, [], null, "", undefined])("skips invalid tenant identity (%j) before account lookup", (tenantId) => {
    const dispatch = vi.fn(async () => Response.json({ success: true }))
    const accountFor = vi.fn((tenantId: string) => { tenantId.toLowerCase(); return null })
    const record = createAuditRecorder(dispatch, accountFor)
    const body = JSON.stringify({ ...credentials, tenantId })
    expect(() => record(new Request("http://tenuvault.internal/api/download-backup", { method: "POST" }), body, Response.json({ jobId: "fixture-job" }))).not.toThrow()
    expect(accountFor).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it.each([
    ["/api/frameworks", "create"], ["/api/oib", "oib-deploy"], ["/api/oib", "oib-fix"], ["/api/oib", "oib-undo"],
    ["/api/restore-backup", "restore"], ["/api/revert-policy", "revert"],
  ])("skips invalid tenant identity for %s %s", async (path, action) => {
    const dispatch = vi.fn(async () => Response.json({ success: true }))
    const accountFor = vi.fn((tenantId: string) => { tenantId.toLowerCase(); return null })
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const record = createAuditRecorder(dispatch, accountFor)
    record(new Request(`http://tenuvault.internal${path}`, { method: "POST" }), JSON.stringify({ ...credentials, tenantId: 42, action }), Response.json({ success: true }))
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(accountFor).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  describe.each(["/api/restore-configuration", "/api/restore-directory"])("restore audit for %s", (path) => {
    it.each([["GET", ""], ["POST", "not json"], ["POST", "null"], ["POST", "[]"]])("skips %s with body %j", async (method, body) => {
      const dispatch = vi.fn(async () => Response.json({ success: true }))
      const record = createAuditRecorder(dispatch, () => null)
      const request = new Request(`http://tenuvault.internal${path}`, { method })
      expect(() => record(request, body, Response.json({ success: true }))).not.toThrow()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(dispatch).not.toHaveBeenCalled()
    })
  })

  it.each(["", "not json", "null"])("skips download audit binding for body %j", (body) => {
    const metadata: ExecutionMetadata = {}
    const request = new Request("http://tenuvault.internal/api/download-backup", { method: "POST" })
    expect(() => captureDownloadAudit(request, body, metadata)).not.toThrow()
    expect(metadata.downloadAudit).toBeUndefined()
  })

  it.each([[false, 1, ""], [true, 0, ""], [true, 0, "/"], [false, 1, "/"]])("records a download only when its archive was not cancelled (cancelled: %s, path suffix %j)", async (cancelled, expected, suffix) => {
    const dispatch = vi.fn(async () => Response.json({ success: true }))
    const record = createAuditRecorder(dispatch, () => null)
    const response = Response.json({ saved: !cancelled }, cancelled ? { headers: { [DOWNLOAD_CANCELLED_HEADER]: "1" } } : undefined)
    record(new Request(`http://tenuvault.internal/api/download-backup${suffix}`, { method: "POST" }), JSON.stringify({ ...credentials, id: "backup-2026-11-21-000000" }), response)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(dispatch).toHaveBeenCalledTimes(expected)
  })

  it("records an archive download for the admin who started it, even when another admin is signed in when its save ends", async () => {
    const { setMainAuditSink } = await import("../src/main/api/audit-sink")
    let admin = "first@contoso.com"
    const record = vi.fn(async (..._args: unknown[]) => undefined)
    setMainAuditSink({ bind: () => ({ tenantId: TENANT, storageAccountName: "fixturestore", user: { id: admin, email: admin, name: admin } }), record } as never)
    try {
      // The page sends the backup as backupId; the audit names that backup.
      const body = JSON.stringify({ ...credentials, backupId: "backup-2026-11-21-000000" })
      const metadata = {}
      captureDownloadAudit(new Request("http://tenuvault.internal/api/download-backup", { method: "POST" }), body, metadata)
      // The save outlasts the sign-in: another admin is signed in when it is recorded.
      admin = "second@contoso.com"
      const dispatch = vi.fn(async () => Response.json({ success: true }))
      createAuditRecorder(dispatch, () => null)(new Request("http://tenuvault.internal/api/download-backup", { method: "POST" }), body, Response.json({ saved: true }), metadata)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(dispatch).not.toHaveBeenCalled()
      expect(record).toHaveBeenCalledTimes(1)
      expect(record.mock.calls[0]![0]).toMatchObject({ user: { id: "first@contoso.com" } })
      expect(record.mock.calls[0]![1]).toMatchObject({ resource: { id: "backup-2026-11-21-000000" } })
    } finally { setMainAuditSink(undefined) }
  })

  it("binds an archive download's audit before its route runs, so a sign-in during the route never moves it", async () => {
    const { setMainAuditSink } = await import("../src/main/api/audit-sink")
    let admin = "first@contoso.com"
    const record = vi.fn(async (..._args: unknown[]) => undefined)
    setMainAuditSink({ bind: () => ({ tenantId: TENANT, storageAccountName: "fixturestore", user: { id: admin, email: admin, name: admin } }), record } as never)
    try {
      // Another admin signs in while the route is still reading manifests, before the archive is saved.
      const route = vi.fn(async () => { admin = "second@contoso.com"; return new Response("archive", { headers: { "content-type": "application/x-tar" } }) })
      const recorder = createAuditRecorder(vi.fn(async () => Response.json({ success: true })), () => null)
      const host = new ApiHost({ routes: { "/api/download-backup": { POST: route } }, beforeRoute: captureDownloadAudit, saveDownload: async response => { await response.text(); return Response.json({ saved: true }) }, onHandled: recorder })
      await host.handleIpc({ path: "/api/download-backup", method: "POST", headers: {}, body: new TextEncoder().encode(JSON.stringify({ ...credentials, backupId: "backup-2026-11-21-000000" })) })
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(record).toHaveBeenCalledTimes(1)
      expect(record.mock.calls[0]![0]).toMatchObject({ user: { id: "first@contoso.com" } })
      // Other routes are never bound this way.
      const metadata: Record<string, unknown> = {}
      captureDownloadAudit(new Request("http://tenuvault.internal/api/backup-start", { method: "POST" }), JSON.stringify(credentials), metadata)
      expect(metadata.downloadAudit).toBeUndefined()
    } finally { setMainAuditSink(undefined) }
  })

  it("names the admin whose token authorized an archive download, whatever account was current when it started", async () => {
    const { setMainAuditSink } = await import("../src/main/api/audit-sink")
    const { captureTokenActor, executionMetadata } = await import("../src/main/api/execution-metadata")
    const record = vi.fn(async (..._args: unknown[]) => undefined)
    setMainAuditSink({ bind: () => ({ tenantId: TENANT, storageAccountName: "fixturestore", user: { id: "first@contoso.com", email: "first@contoso.com", name: "First" } }), record } as never)
    try {
      // The route starts as the first admin; its token is issued for the second, who signed in meanwhile.
      const route = vi.fn(async () => {
        captureTokenActor({ username: "second@contoso.com", name: "Second" })
        captureTokenActor({ username: "third@contoso.com", name: "Third" })
        return new Response("archive", { headers: { "content-type": "application/x-tar" } })
      })
      const recorder = createAuditRecorder(vi.fn(async () => Response.json({ success: true })), () => null)
      const host = new ApiHost({ routes: { "/api/download-backup": { POST: route } }, beforeRoute: captureDownloadAudit, saveDownload: async response => { await response.text(); return Response.json({ saved: true }) }, onHandled: recorder })
      await host.handleIpc({ path: "/api/download-backup", method: "POST", headers: {}, body: new TextEncoder().encode(JSON.stringify({ ...credentials, backupId: "backup-2026-11-21-000000" })) })
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(record.mock.calls[0]![0]).toMatchObject({ tenantId: TENANT, storageAccountName: "fixturestore", user: { id: "second@contoso.com", name: "Second" } })
      // Outside a request nothing is captured.
      expect(executionMetadata.getStore()).toBeUndefined()
    } finally { setMainAuditSink(undefined) }
  })

  it.each(["null", "[]", "42", "true", "{invalid"])("skips malformed audit bodies (%s)", (body) => {
    const dispatch = vi.fn(async () => Response.json({ success: true }))
    const record = createAuditRecorder(dispatch, () => null)
    expect(() => record(new Request("http://tenuvault.internal/api/download-backup", { method: "POST" }), body, Response.json({}))).not.toThrow()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("writes framework creation entries to the tenant's configured storage account", async () => {
    const entries: Array<{ storageAccountName?: string }> = []
    const record = createAuditRecorder(async (request) => { entries.push(await request.json()); return Response.json({ success: true }) }, () => null)
    record(
      new Request("http://tenuvault.internal/api/frameworks", { method: "POST" }),
      JSON.stringify({ tenantId: TENANT, appId: "fixture-app", action: "create", runId: "run-1", storageAccountName: "tenantazure" }),
      Response.json({ success: true, results: [{ id: "policy-1", name: "Baseline policy" }] }),
    )
    await vi.waitFor(() => expect(entries).toHaveLength(1))
    expect(entries[0]!.storageAccountName).toBe("tenantazure")
  })

  it("falls back to local storage for framework creations without a storage account", async () => {
    const entries: Array<{ storageAccountName?: string }> = []
    const record = createAuditRecorder(async (request) => { entries.push(await request.json()); return Response.json({ success: true }) }, () => null)
    record(
      new Request("http://tenuvault.internal/api/frameworks", { method: "POST" }),
      JSON.stringify({ tenantId: TENANT, appId: "fixture-app", action: "create", runId: "run-1" }),
      Response.json({ success: true, results: [{ id: "policy-1", name: "Baseline policy" }] }),
    )
    await vi.waitFor(() => expect(entries).toHaveLength(1))
    expect(entries[0]!.storageAccountName).toBe(`tvlocal-${TENANT}`)
  })

  it("logs when the audit write itself fails instead of dropping the entry silently", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const record = createAuditRecorder(async () => new Response("no", { status: 503 }), () => null)
    record(new Request("http://tenuvault.internal/api/download-backup", { method: "POST" }), JSON.stringify(credentials), Response.json({ jobId: "fixture-job" }))
    await vi.waitFor(() => expect(log).toHaveBeenCalled())
    expect(log.mock.calls.flat().join(" ")).toContain("503")
  })

  it("still attributes and records a valid handled request", async () => {
    const entries: unknown[] = []
    const accountFor = vi.fn(() => ({ tenantId: TENANT, clientId: "fixture-app", username: "admin@example.test", name: "Fixture admin", homeAccountId: "fixture-account" }))
    const record = createAuditRecorder(async (request) => { entries.push(await request.json()); return Response.json({ success: true }) }, accountFor)
    record(new Request("http://tenuvault.internal/api/download-backup", { method: "POST" }), JSON.stringify(credentials), Response.json({ jobId: "fixture-job" }))
    await vi.waitFor(() => expect(entries).toHaveLength(1))
    expect(accountFor).toHaveBeenCalledWith(TENANT)
    expect(entries[0]).toMatchObject({ tenantId: TENANT, user: { name: "Fixture admin" }, logEntry: { eventType: "BACKUP_DOWNLOADED", result: "SUCCESS" } })
  })
})

it.each(["detect", "list", "dismiss"])("does not audit approval %s", async approvalAction => {
  const dispatch = vi.fn(async () => Response.json({ success: true }))
  const notice = vi.fn()
  createAuditRecorder(dispatch, () => null, notice)(new Request("http://tenuvault.internal/api/restore-backup", { method: "POST" }), JSON.stringify({ ...credentials, approvalAction }), Response.json({ success: true }))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(dispatch).not.toHaveBeenCalled()
  expect(notice).not.toHaveBeenCalled()
})
it.each(["submit", "complete", "withdraw"])("leaves approval %s audit to the route and notifies only completion", async approvalAction => {
  const dispatch = vi.fn(async () => Response.json({ success: true }))
  const notice = vi.fn()
  const data = approvalAction === "withdraw" ? { success: true } : { outcome: { success: approvalAction === "complete", path: "backup/example.json", policyId: "item", ...(approvalAction === "submit" ? { approval: { kind: "pending" }, approvalId: "request", approvalState: "submitted" } : {}) } }
  createAuditRecorder(dispatch, () => null, notice)(new Request("http://tenuvault.internal/api/restore-backup", { method: "POST" }), JSON.stringify({ ...credentials, approvalAction }), Response.json(data))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(dispatch).not.toHaveBeenCalled()
  expect(notice).toHaveBeenCalledTimes(approvalAction === "complete" ? 1 : 0)
  if (approvalAction === "complete") expect(notice).toHaveBeenCalledWith(expect.objectContaining({ restored: 1, failed: 0, status: "Completed" }))
})

it.each([
  ["/api/restore-backup", { restoreType: "full" }, true, "fullRestore"],
  ["/api/restore-backup", { restoreType: "full", mode: "replace", assignments: true }, true, "fullRestore"],
  ["/api/restore-backup", { restoreType: "selective", selectedPolicies: [{}, {}] }, true, "fullRestore"],
  ["/api/restore-backup", { restoreType: "selective", selectedPolicies: [{}], mode: "replace" }, true, "replaceRestore"],
  ["/api/restore-backup", { restoreType: "selective", selectedPolicies: [{}], assignments: true }, true, "restoreAssignments"],
  ["/api/restore-backup", { restoreType: "selective", selectedPolicies: [{}] }, true, null],
  ["/api/restore-backup", { restoreType: "full" }, false, null],
  ["/api/restore-directory", { action: "restore" }, true, "directoryRestore"],
  ["/api/restore-directory", { action: "reconcile" }, true, null],
  ["/api/revert-policy", { action: "revert" }, true, "driftRevert"],
  ["/api/revert-policy", { action: "revert" }, false, null],
  ["/api/revert-policy", { action: "restore" }, true, null],
] as const)("tallies one successful Pro action for %s %j", async (path, mode, success, feature) => {
  const tally = vi.fn()
  const network = vi.fn(() => { throw new Error("Network forbidden") })
  vi.stubGlobal("fetch", network)
  try {
    const dispatch = vi.fn(async () => Response.json({ success: true }))
    const recorder = createAuditRecorder(dispatch, () => null, undefined, tally)
    recorder(new Request(`http://tenuvault.internal${path}`, { method: "POST" }), JSON.stringify({ ...credentials, ...mode }), Response.json({ success, status: success ? "Completed" : "Failed", details: { restoredCount: success ? 2 : 0, failedCount: success ? 0 : 2, results: [] } }))
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(tally.mock.calls).toEqual(feature ? [[TENANT, feature]] : [])
    expect(network).not.toHaveBeenCalled()
    expect(dispatch).toHaveBeenCalledTimes(path === "/api/restore-directory" ? 1 : 0)
  } finally { vi.unstubAllGlobals() }
})

it("does not tally a partially completed restore", async () => {
  const tally = vi.fn()
  const dispatch = vi.fn(async () => Response.json({ success: true }))
  createAuditRecorder(dispatch, () => null, undefined, tally)(new Request("http://tenuvault.internal/api/restore-backup", { method: "POST" }), JSON.stringify({ ...credentials, restoreType: "full" }), Response.json({ success: true, status: "PartiallyCompleted", details: { restoredCount: 1, partialCount: 1, failedCount: 0, results: [] } }))
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  expect(tally).not.toHaveBeenCalled()
  expect(dispatch).not.toHaveBeenCalled()
})

it("tallies a completed directory restore once and ignores replayed completions", async () => {
  const tally = vi.fn()
  const dispatch = vi.fn(async () => Response.json({ success: true }))
  const recorder = createAuditRecorder(dispatch, () => null, undefined, tally)
  const request = () => new Request("http://tenuvault.internal/api/restore-directory", { method: "POST" })
  const body = JSON.stringify({ ...credentials, action: "restore" })
  recorder(request(), body, Response.json({ success: true, status: "complete", details: { restoredCount: 1, failedCount: 0, partialCount: 0, results: [] } }))
  recorder(request(), body, Response.json({ success: true, status: "complete", replayed: true, details: { restoredCount: 1, failedCount: 0, partialCount: 0, results: [] } }))
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  expect(tally.mock.calls).toEqual([[TENANT, "directoryRestore"]])
})

it.each([["replace", false], ["replace", true], ["copy", false], ["copy", true]] as const)("does not tally completed approval items in %s mode (assignments %s)", async (mode, assignments) => {
  const store = memoryStore()
  store.set("restore.approvals", JSON.stringify(Array.from({ length: 10 }, (_, index) => ({ id: `approval-${index}`, tenantId: TENANT, mode, assignments, status: "completed" }))))
  setRestoreApprovalStore(store)
  const tally = vi.fn()
  const dispatch = vi.fn(async () => Response.json({ success: true }))
  const record = createAuditRecorder(dispatch, () => null, undefined, tally)
  for (let index = 0; index < 10; index++) record(new Request("http://tenuvault.internal/api/restore-backup", { method: "POST" }), JSON.stringify({ ...credentials, approvalAction: "complete", approvalId: `approval-${index}` }), Response.json({ outcome: { success: true, path: "backup/example.json", policyId: `item-${index}` } }))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(dispatch).not.toHaveBeenCalled()
  expect(tally).not.toHaveBeenCalled()
})

it.each([[], [TENANT], null])("does not credit bulk restore requests to their source (%j)", async targetTenants => {
  const tally = vi.fn()
  const dispatch = vi.fn(async () => Response.json({ success: true }))
  createAuditRecorder(dispatch, () => null, undefined, tally)(new Request("http://tenuvault.internal/api/restore-backup", { method: "POST" }), JSON.stringify({ ...credentials, targetTenants, restoreType: "full" }), Response.json({ success: true, status: "Completed", details: { restoredCount: 10, failedCount: 0, results: [] } }))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(dispatch).not.toHaveBeenCalled()
  expect(tally).not.toHaveBeenCalled()
})

it.each([
  ["oib-fix", 200, 2, 0, false, undefined, true],
  ["oib-fix", 500, 2, 0, false, undefined, false],
  ["oib-fix", 200, 2, 1, false, undefined, false],
  ["oib-fix", 200, 0, 0, false, undefined, false],
  ["oib-fix", 200, 2, 0, true, undefined, false],
  ["oib-fix", 200, 2, 0, false, "Failed", false],
  ["oib-deploy", 200, 2, 0, false, undefined, false],
  ["oib-undo", 200, 2, 0, false, undefined, false],
] as const)("tallies OIB drift fixes once only on success (%s, %s, %s, %s, %s, %s)", async (action, status, updated, failed, bulk, error, counted) => {
  const tally = vi.fn()
  const dispatch = vi.fn(async () => Response.json({ success: true }))
  const network = vi.fn(() => { throw new Error("Network forbidden") })
  vi.stubGlobal("fetch", network)
  try {
    createAuditRecorder(dispatch, () => null, undefined, tally)(new Request("http://tenuvault.internal/api/oib", { method: "POST" }), JSON.stringify({ ...credentials, action, bulk }), Response.json({ updated: Array(updated).fill({}), failed: Array(failed).fill({}), error }, { status }))
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
    expect(tally.mock.calls).toEqual(counted ? [[TENANT, "driftRevert"]] : [])
    expect(network).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals() }
})

it("keeps the OIB audit after a tally recorder throws", async () => {
  const tally = vi.fn(() => { throw new Error("Store unavailable") })
  const dispatch = vi.fn(async () => Response.json({ success: true }))
  createAuditRecorder(dispatch, () => null, undefined, tally)(new Request("http://tenuvault.internal/api/oib", { method: "POST" }), JSON.stringify({ ...credentials, action: "oib-fix" }), Response.json({ updated: [{}, {}], failed: [] }))
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
  expect(tally).toHaveBeenCalledOnce()
})

it("keeps restored directory identities out of audit, notifications and logs while attributing the admin", async () => {
  const entries: unknown[] = [], notices: unknown[] = []
  const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "debug")].map(spy => spy.mockImplementation(() => {}))
  const account = { username: "admin@example.com", name: "Restoring admin" }
  const record = createAuditRecorder(async request => { entries.push(await request.json()); return Response.json({ success: true }) }, () => account as ReturnType<Parameters<typeof createAuditRecorder>[1]>, notice => { notices.push(notice) })
  const privateValues = ["Restored User Private", "restored-upn@example.com", "restored-mail@example.com", "00000000-0000-4000-8000-000000000999", "Restored Group Private", "00000000-0000-4000-8000-000000000998"]
  for (const folder of ["Users", "Groups"]) {
    const restoredId = privateValues[folder === "Users" ? 3 : 5], restoredName = privateValues[folder === "Users" ? 0 : 4]
    record(new Request("http://tenuvault.internal/api/restore-directory", { method: "POST" }), JSON.stringify({ ...credentials, action: "restore", stage: "object", backupId: "backup", path: `backup/${folder}/${restoredId}.json`, snapshot: { id: restoredId, displayName: restoredName, userPrincipalName: privateValues[1], mail: privateValues[2] } }), Response.json({ success: true, status: "complete", outcomes: [{ key: `${folder}:${restoredId}:update`, targetId: restoredId, state: "applied" }], details: { restoredCount: 1, failedCount: 0, partialCount: 0, duration: 0, results: [] } }), { directoryActor: account })
  }
  await vi.waitFor(() => expect(entries).toHaveLength(2))
  expect(entries.every(entry => (entry as { user: unknown }).user && JSON.stringify(entry).includes(account.username))).toBe(true)
  const output = JSON.stringify([entries, notices, logs.map(log => log.mock.calls)])
  for (const value of privateValues) expect(output).not.toContain(value)
  expect(notices).toHaveLength(2)
  expect(logs.every(log => log.mock.calls.length === 0)).toBe(true)
})

it("redacts directory object details from failed audit results and notification fields", async () => {
  const secret = "Private restored identity 00000000-0000-4000-8000-000000000999 person@example.com"
  const entries: unknown[] = [], notices: unknown[] = []
  const record = createAuditRecorder(async request => { entries.push(await request.json()); return Response.json({ success: true }) }, () => null, notice => { notices.push(notice) })
  record(new Request("http://tenuvault.internal/api/restore-directory", { method: "POST" }), JSON.stringify({ ...credentials, action: "restore", backupId: "backup", originalName: secret, policyId: secret }), Response.json({ success: false, partial: true, status: secret, error: secret, policyId: secret, jobId: secret, details: { restoredCount: 1, failedCount: 1, partialCount: 0, duration: 0, results: [{ path: secret, error: secret }] } }))
  await vi.waitFor(() => expect(entries).toHaveLength(1))
  expect(JSON.stringify([entries, notices])).not.toContain(secret)
  expect((entries[0] as { logEntry: { details: unknown } }).logEntry.details).toMatchObject({ restoredCount: 1, failedCount: 1, results: [] })
})

it("never derives a directory execution actor from the current account or untrusted payloads", async () => {
  const entries: unknown[] = [], accountFor = vi.fn(() => ({ tenantId: TENANT, clientId: "fixture-app", username: "replacement@example.test", name: "Replacement admin" }))
  const record = createAuditRecorder(async request => { entries.push(await request.json()); return Response.json({ success: true }) }, accountFor)
  record(new Request("http://tenuvault.internal/api/restore-directory", { method: "POST", headers: { "x-directory-actor": "spoof@example.test" } }), JSON.stringify({ ...credentials, action: "restore", directoryActor: { username: "spoof@example.test" } }), Response.json({ success: false, directoryActor: { username: "spoof@example.test" } }))
  await vi.waitFor(() => expect(entries).toHaveLength(1))
  expect(entries[0]).toMatchObject({ user: { id: "unknown", email: "unknown", name: "Unknown user" } })
  expect(accountFor).not.toHaveBeenCalled()
})

it("records a directory restore in the main audit sink with the captured execution actor, not the bound account", async () => {
  const { setMainAuditSink } = await import("../src/main/api/audit-sink")
  const recorded: Array<{ user: unknown; entry: unknown }> = []
  const sink = { bind: () => ({ tenantId: TENANT, storageAccountName: "fixturestore", user: { id: "replacement@example.test", email: "replacement@example.test", name: "Replacement admin" } }), record: async (binding: { user: unknown }, entry: unknown) => { recorded.push({ user: binding.user, entry }) } }
  setMainAuditSink(sink as unknown as Parameters<typeof setMainAuditSink>[0])
  try {
    const dispatch = vi.fn(async () => Response.json({ success: true }))
    const record = createAuditRecorder(dispatch, () => null)
    record(new Request("http://tenuvault.internal/api/restore-directory", { method: "POST" }), JSON.stringify({ ...credentials, action: "restore", backupId: "backup" }), Response.json({ success: true, details: { restoredCount: 1, failedCount: 0 } }), { directoryActor: { username: "executor@example.test", name: "Executing admin" } })
    await vi.waitFor(() => expect(recorded).toHaveLength(1))
    expect(recorded[0]!.user).toMatchObject({ id: "executor@example.test", email: "executor@example.test", name: "Executing admin", tenantId: TENANT })
    expect(dispatch).not.toHaveBeenCalled()
  } finally { setMainAuditSink(undefined) }
})

it("records an OIB assignment run with its counts and mode", async () => {
  const entries: Array<{ logEntry: { action: string; details: Record<string, unknown> } }> = []
  const record = createAuditRecorder(async (request) => { entries.push(await request.json()); return Response.json({ success: true }) }, () => null)
  record(new Request("http://tenuvault.internal/api/oib", { method: "POST" }), JSON.stringify({ ...credentials, action: "oib-assign" }),
    Response.json({ runId: "run-1", assignMode: "replace", reassigned: [{}, {}, { pending: true }], skipped: [{}], failed: [] }))
  await vi.waitFor(() => expect(entries).toHaveLength(1))
  expect(entries[0]!.logEntry).toMatchObject({ action: "Change OpenIntuneBaseline policy assignments", result: "SUCCESS", details: { reassigned: 2, uncertain: 1, skipped: 1, failed: 0, assignMode: "replace" } })
})
