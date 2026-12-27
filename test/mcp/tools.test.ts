import { afterEach, describe, expect, it, vi } from "vitest"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { INTERNAL_API_ORIGIN, DELEGATED_CLIENT_SECRET, localStorageAccountName } from "../../src/shared/constants"
import { indexPath } from "../../src/shared/large-backup"
import { planGuard } from "../../src/main/api/plan-gates"
import type { Plan } from "../../src/shared/plans"
import { ApiHost } from "../../src/main/api/host"
import { executionMetadata } from "../../src/main/api/execution-metadata"
import { McpActivity } from "../../src/main/mcp/activity"
import type { McpConfig } from "../../src/main/mcp/config"
import { PendingActionQueue } from "../../src/main/mcp/pending-actions"
import { mcpBackupRoute } from "../../src/main/mcp/read-backup-route"
import { McpRouteAdapter } from "../../src/main/mcp/route-adapter"
import { registerMcpTools } from "../../src/main/mcp/tools"
import { LocalBlobStore } from "../../src/main/storage/local-blob-store"
import { handleLocalBlobRequest } from "../../src/main/storage/blob-emulator"
import { POST as listBackups } from "../../src/portal/app/api/list-backups/route"
import { POST as listBackupContents } from "../../src/portal/app/api/list-backup-contents/route"
import { POST as backupChanges } from "../../src/portal/app/api/backup-changes/route"

const TENANT_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const TENANT_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
const CLIENT = "cccccccc-cccc-cccc-cccc-cccccccccccc"
const OLD = "backup-2026-10-01-120000"
const CURRENT = "backup-2026-10-02-120000"
const LARGE = "backup-large-2026-10-02-120000"
const FOLDER = "DeviceConfigurations"
const LARGE_FOLDER = "Groups"
const LARGE_ITEM = "dddddddd-dddd-dddd-dddd-dddddddddddd"
const ITEM_ID = "policy-1"
const SCRIPT = "test script body"
const PASSWORD = "test password value"

function snapshot(value: string) {
  return { id: ITEM_ID, displayName: "Example policy", settingMode: value, scriptContent: SCRIPT, wifiPassword: PASSWORD,
    assignments: [{ id: "assignment", target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }] }
}

function metadata(tenant: string, value: string) {
  return {
    TenantId: tenant, Status: "Success", Scope: { Included: [FOLDER] }, ItemCounts: { [FOLDER]: 1 },
    Items: { [`${FOLDER}/${ITEM_ID}`]: { file: "Example policy.json", hash: value } },
  }
}

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  vi.unstubAllGlobals()
})

async function fixture(history?: (request: Request) => Promise<Response>, extraItem = false, backupSnapshot: (value: string) => object = snapshot) {
  let tenants = [TENANT_A, TENANT_B]
  const plans = new Map<string, Plan>([[TENANT_A, "pro"], [TENANT_B, "community"]])
  const activity = new McpActivity()
  const metadataSeen: Array<{ trigger?: string; correlationId?: string; tenantId: string; clientId?: string }> = []
  const auditAllowed = vi.fn(() => true)
  const guard = planGuard(async id => plans.get(id) ?? null, undefined, auditAllowed)
  const auditFilter = vi.fn()
  const audit = async (request: Request) => {
    const body = await request.json()
    auditFilter(body.filter)
    return Response.json({ completeness: "Windows service queue unknown.", servicePending: null, data: [{ id: "test-audit", tenantId: body.tenantId, clientSecret: "hidden" }], filter: body.filter })
  }
  const bind = vi.fn((ids: readonly string[]) => new Map(ids.map(id => [id, CLIENT])))
  const host = new ApiHost({
    bindConnections: bind,
    guard: async request => {
      const body = await request.clone().json()
      expect(body.clientSecret).toBe(DELEGATED_CLIENT_SECRET)
      expect(body.appId).toBe(CLIENT)
      expect(body.storageAccountName).toBe(localStorageAccountName(body.tenantId))
      if (new URL(request.url).pathname === "/api/audit/logs") return guard(request)
      return null
    },
    onHandled: (_request, body, _response, metadata) => {
      const { tenantId } = JSON.parse(body)
      metadataSeen.push({ trigger: metadata?.trigger, correlationId: metadata?.correlationId, tenantId, clientId: metadata?.connections?.get(tenantId) })
    },
    routes: {
      "/api/list-backups": { POST: async request => {
        expect(executionMetadata.getStore()?.trigger).toBe("mcp")
        if (history) return history(request)
        const { tenantId } = await request.json()
        const backups = tenantId === TENANT_A ? [
          { id: CURRENT, timestamp: "2026-10-02T12:00:00Z", status: "Success", companionId: LARGE },
          { id: OLD, timestamp: "2026-10-01T12:00:00Z", status: "Success" },
        ] : []
        return Response.json({ backups })
      } },
      "/api/mcp/read-backup": mcpBackupRoute,
      "/api/audit/logs": { POST: audit },
      "/api/list-backup-contents": { POST: listBackupContents },
      "/api/backup-changes": { POST: backupChanges },
    },
  })
  const adapter = new McpRouteAdapter({
    host,
    tenants: () => tenants,
    profile: id => ({ tenantId: id, name: "Synthetic fixture", clientId: CLIENT, storageAccountName: localStorageAccountName(id) }),
    requireEntitlement: async id => {
      const plan = plans.get(id)
      if (!plan) throw new Error("Expired license.")
      return plan
    },
  })

  let scopes = "DeviceManagementConfiguration.Read.All"
  let signedIn = true
  const fetchCalls: string[] = []
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const path = decodeURIComponent(url.pathname)
    fetchCalls.push(url.href)
    if (url.hostname === "login.microsoftonline.com") {
      const scope = init?.body instanceof URLSearchParams ? init.body.get("scope") : null
      if (scope?.includes("storage.azure.com")) return Response.json({ access_token: "storage-fixture" })
      return signedIn
        ? Response.json({ access_token: `header.${Buffer.from(JSON.stringify({ scp: scopes })).toString("base64url")}.sig` })
        : Response.json({ error: "interaction_required" }, { status: 401 })
    }
    if (url.hostname === "graph.microsoft.com") {
      expect(init?.method).toBe("GET")
      if (path.endsWith("/auditEvents")) return Response.json({ value: [{
        id: "event", activityDateTime: "2026-10-02T10:00:00Z", activity: "Patch DeviceConfiguration",
        activityOperationType: "Patch", activityResult: "Success", category: "DeviceConfiguration",
        actor: { applicationDisplayName: "Test automation" }, resources: [{ displayName: "Example policy", resourceId: ITEM_ID }],
      }] })
      if (path.endsWith("/assignments")) return Response.json({ value: [] })
      if (path.endsWith(`/${ITEM_ID}`)) return Response.json({ ...snapshot("live"), assignments: [] })
      return Response.json({ value: [] })
    }
    expect(url.hostname.endsWith(".blob.core.windows.net")).toBe(true)
    if (url.searchParams.has("comp")) {
      const ids = url.searchParams.get("prefix") === "backup-large-" ? [LARGE] : [CURRENT, OLD]
      return new Response(`<EnumerationResults><Blobs>${ids.map(id => `<BlobPrefix><Name>${id}/</Name></BlobPrefix>`).join("")}</Blobs><NextMarker /></EnumerationResults>`)
    }
    if (path.endsWith(`/${LARGE}/metadata.json`)) return Response.json({
      TenantId: TENANT_A, Status: "Success", Scope: { Included: [LARGE_FOLDER] }, Items: {},
      LargeItems: { [LARGE_FOLDER]: { version: 1, count: 1, shards: 1, complete: true } },
    })
    if (path.endsWith(`/${LARGE}/${indexPath(LARGE_FOLDER, 0)}`)) return Response.json([
      { id: LARGE_ITEM, file: `${LARGE_ITEM}.json`, hash: "a".repeat(22), displayName: "Indexed group" },
    ])
    if (path.endsWith(`/${LARGE_FOLDER}/${LARGE_ITEM}.json`)) return Response.json({ id: LARGE_ITEM, displayName: "Indexed group" })
    for (const [id, value] of [[CURRENT, "after"], [OLD, "before"]] as const) {
      if (path.endsWith(`/${id}/metadata.json`)) {
        const data = metadata(TENANT_A, value)
        if (extraItem && id === CURRENT) {
          Object.assign(data.Items, { [`${FOLDER}/policy-2`]: { file: "Second.json", hash: "second" } })
          data.ItemCounts[FOLDER] = 2
        }
        return Response.json(data)
      }
      if (path.endsWith(`/${id}/${FOLDER}/Example policy.json`)) return Response.json(backupSnapshot(value))
    }
    return new Response(null, { status: 404 })
  }
  vi.stubGlobal("fetch", fakeFetch)

  const server = new McpServer({ name: "test", version: "1" })
  const mcpConfig: McpConfig = { enabled: true, mode: "read-only", advancedHttpEnabled: false }
  const settings = vi.fn((_id: string) => ({
    configuredFolders: [FOLDER, LARGE_FOLDER], retentionDays: 30, attempts: [], live: [], savedScope: true,
  }))
  const recoveryExportRecorded = vi.fn(() => false)
  registerMcpTools(server, {
    adapter, activity, queue: new PendingActionQueue(), mcpConfigValue: () => mcpConfig,
    diagnostics: { settings, recoveryExportRecorded, connection: id => ({
      tenantId: id, clientId: CLIENT, evaluatedAt: "2026-10-02T12:00:00Z", graph: { state: "notChecked", checkedAt: null },
      storage: { state: "local", checkedAt: null }, reader: { state: "notSetUp", checkedAt: null },
      services: [], changes: [], granted: null, since: null,
    }) },
    surfaceAction: () => undefined, disclaimerRequired: () => false,
    tenantInfo: () => ({ isActive: true, authState: "signed_in", disclaimerAccepted: true }),
  })
  const client = new Client({ name: "Test\u202e client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  closers.push(() => client.close(), () => server.close())
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> =>
    await client.callTool({ name, arguments: args }, CallToolResultSchema) as CallToolResult
  return {
    call, client, adapter, metadataSeen, host, bind, auditFilter, auditAllowed, plans, activity, fetchCalls, settings, recoveryExportRecorded,
    setTenants: (ids: string[]) => { tenants = ids },
    setScopes: (value: string) => { scopes = value },
    setSignedIn: (value: boolean) => { signedIn = value },
  }
}

describe("MCP read tool integration", () => {
  it("explains unreadable encrypted files and omitted types through the real history route without leaking names or reasons", async () => {
    const root = mkdtempSync(join(tmpdir(), "tv-mcp-diagnostics-"))
    closers.push(async () => rmSync(root, { force: true, recursive: true }))
    const account = localStorageAccountName(TENANT_A)
    const container = "intune-backups"
    const store = new LocalBlobStore(root, [randomBytes(32)])
    const unrelated = new LocalBlobStore(root, [randomBytes(32)])
    await store.createContainer(account, container)
    await store.put(account, container, CURRENT + "/metadata.json", Buffer.from(JSON.stringify({
      TenantId: TENANT_A, Status: "CompletedWithWarnings", Coverage: "Incomplete", Items: {},
      Scope: { Included: [FOLDER, "Groups"] }, Outcomes: [
        { Folder: FOLDER, Outcome: "saved", Saved: 0 },
        { Folder: "Groups", Outcome: "skipped", Cause: "permission", Reason: PASSWORD },
      ],
    })), "application/json")
    await unrelated.put(account, container, OLD + "/Policies/private.json", Buffer.from("{}"), "application/json")
    const f = await fixture(request => listBackups(request as Parameters<typeof listBackups>[0]))
    let properties: (() => Response) | undefined
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(input)
      if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "storage-fixture" })
      if (!url.hostname.startsWith(account + ".") || request.method !== "GET") throw new Error("Unexpected external request")
      if (properties && url.searchParams.get("restype") === "container" && !url.searchParams.has("comp")) {
        return properties()
      }
      return handleLocalBlobRequest(store, request)
    })
    const args = { tenantId: TENANT_A }
    const answer = await f.call("get_backup_health", args)
    expect(answer.structuredContent).toMatchObject({
      latestCapture: { backupId: CURRENT, status: "partial", coverage: "incomplete", selectedTypes: 2, readableTypes: 1 },
      storage: { unreadableFiles: 1, unreadableByCause: { key: 1 }, recoveryExportRecordedOnDevice: false },
      warnings: expect.arrayContaining(["unreadable_files", "recovery_export_not_recorded", "capture_has_gaps"]),
    })
    const coverage = await f.call("get_backup_coverage", { ...args, folder: "Groups", backupId: CURRENT })
    expect(coverage.structuredContent?.folders).toMatchObject([{ folder: "Groups", state: "not_read", cause: "permission" }])
    expect((await f.call("get_backup_coverage", { ...args, folder: FOLDER })).structuredContent?.folders)
      .toMatchObject([{ state: "empty", items: 0 }])
    const list = await f.call("list_backups", args)
    expect(list.structuredContent?.backups).toMatchObject([{ backupId: CURRENT, status: "partial", hasWarning: true }])
    const json = JSON.stringify([answer, coverage, list])
    for (const hidden of [PASSWORD, ".tvb", "private.json", root, TENANT_B]) expect(json).not.toContain(hidden)
    for (const response of [
      () => new Response(null, { status: 503 }), () => new Response(null),
      () => new Response(null, { headers: { "x-tenuvault-unreadable-files": "-1" } }),
    ]) {
      properties = response
      expect((await f.call("get_storage_health", args)).structuredContent)
        .toMatchObject({ unreadableFiles: null, warnings: expect.arrayContaining(["file_check_incomplete"]) })
    }
  })

  it("checks selection before any device data and handles offline storage without losing the schedule", async () => {
    const f = await fixture(async () => Response.json({ error: PASSWORD }, { status: 503 }))
    for (const name of ["get_backup_health", "get_backup_coverage", "get_backup_schedule", "get_storage_health", "get_connection_health"]) {
      expect((await f.call(name)).structuredContent).toMatchObject({ status: 400 })
      expect((await f.call(name, { tenantId: TENANT_B })).structuredContent).toMatchObject({ status: 402 })
    }
    expect(f.settings).not.toHaveBeenCalled()
    expect(f.recoveryExportRecorded).not.toHaveBeenCalled()
    expect(f.metadataSeen).toHaveLength(0)
    f.setTenants([TENANT_A])
    expect((await f.call("get_backup_coverage", { folder: "../logs" })).isError).toBe(true)
    expect((await f.call("get_backup_schedule")).structuredContent).toMatchObject({ state: "not_configured" })
    expect((await f.call("get_connection_health")).structuredContent).toMatchObject({ graph: { state: "notChecked" } })
    expect(f.metadataSeen).toHaveLength(0)
    const answer = await f.call("get_backup_health")
    expect(answer.structuredContent).toMatchObject({ visibleCaptures: null, storage: { inventoryAvailable: false }, schedule: { retentionDays: 30 } })
    expect(JSON.stringify(answer)).not.toContain(PASSWORD)
    expect((await f.call("get_backup_coverage")).structuredContent).toMatchObject({ status: 503 })
  })

  it.each(["sign-out", "downgrade"])("discards diagnostic evidence on %s during the inventory read", async event => {
    const f = await fixture(async () => {
      if (event === "sign-out") f.setTenants([])
      else f.plans.delete(TENANT_A)
      return Response.json({ backups: [], damagedFiles: 42 })
    })
    const answer = await f.call("get_backup_health", { tenantId: TENANT_A })
    expect(answer.isError).toBe(true)
    expect(answer.structuredContent).toMatchObject({ status: event === "sign-out" ? 404 : 402 })
    expect(f.settings).not.toHaveBeenCalled()
    expect(f.recoveryExportRecorded).not.toHaveBeenCalled()
  })

  it("advertises the read catalog in Read-Only mode and omits the write tools", async () => {
    const { client } = await fixture()
    const { tools } = await client.listTools()
    expect(tools.map(tool => tool.name).sort()).toEqual([
      "compare_backup_with_live", "diff_backups", "get_action_status", "get_audit_log", "get_backup_coverage", "get_backup_details",
      "get_backup_health", "get_backup_schedule", "get_connection_health", "get_policy_snapshot", "get_storage_health",
      "list_backups", "list_tenants", "preview_restore", "search_policies", "what_changed_since_previous",
    ])
    for (const tool of tools) expect(tool.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true,
      openWorldHint: ["compare_backup_with_live", "preview_restore"].includes(tool.name),
    })
  })

  it("checks entitlement on every call, requires explicit tenant selection and tags canonical dispatch", async () => {
    const { call, adapter, plans, setTenants, metadataSeen, bind } = await fixture()
    await expect(adapter.requireAnyPlan()).resolves.toBeUndefined()
    const tenants = await call("list_tenants")
    expect(tenants.structuredContent?.tenants).toEqual([expect.objectContaining({ tenantId: TENANT_A, plan: "pro", storageType: "local" })])
    expect((await call("list_backups")).structuredContent).toMatchObject({ status: 400, error: expect.stringContaining("explicit tenantId") })
    expect((await call("list_backups", { tenantId: TENANT_B })).structuredContent).toMatchObject({ status: 402, error: expect.stringContaining("Upgrade") })
    expect((await call("list_backups", { tenantId: "incorrect" })).structuredContent).toMatchObject({ status: 400 })
    const backups = await call("list_backups", { tenantId: TENANT_A.toUpperCase(), limit: 1 })
    expect(backups.structuredContent).toMatchObject({ backups: [{ backupId: CURRENT, companionBackupId: LARGE }], nextCursor: "1" })
    const correlationId = backups.structuredContent?.correlationId
    expect(metadataSeen).toContainEqual({ trigger: "mcp", correlationId, tenantId: TENANT_A, clientId: CLIENT })
    expect(bind).toHaveBeenLastCalledWith([TENANT_A])

    setTenants([TENANT_A])
    expect((await call("list_backups")).isError).toBeUndefined()
    plans.delete(TENANT_A)
    expect((await call("list_backups")).structuredContent).toMatchObject({ status: 402 })
    expect((await call("list_tenants")).structuredContent).toMatchObject({ status: 402 })
    await expect(adapter.requireAnyPlan()).rejects.toMatchObject({ feature: "mcpServer" })
    plans.set(TENANT_A, "msp")
    await expect(adapter.requireAnyPlan()).resolves.toBeUndefined()
  })

  it("reads ordinary and large inventories and only opens snapshots admitted by those indexes", async () => {
    const { call, plans, fetchCalls, host } = await fixture()
    const details = await call("get_backup_details", { tenantId: TENANT_A, backupId: CURRENT })
    expect(details.structuredContent).toMatchObject({ backupId: CURRENT, items: [{ folder: FOLDER, itemId: ITEM_ID, fingerprint: "after" }] })
    const result = await call("get_policy_snapshot", { tenantId: TENANT_A, backupId: CURRENT, itemId: ITEM_ID, folder: FOLDER, includeRawJson: true })
    expect(result.structuredContent).toMatchObject({
      displayName: "Example policy", assignments: { count: 1 },
      rawJson: { wifiPassword: "[redacted by MCP policy]", scriptContent: "[redacted by MCP policy]" },
    })
    expect(JSON.stringify(result)).not.toContain(SCRIPT)
    expect(JSON.stringify(result)).not.toContain(PASSWORD)
    const large = await call("get_backup_details", { tenantId: TENANT_A, backupId: LARGE })
    expect(large.structuredContent).toMatchObject({ layout: "large", items: [{ itemId: LARGE_ITEM, displayName: "Indexed group" }] })
    const indexed = await call("get_policy_snapshot", { tenantId: TENANT_A, backupId: LARGE, itemId: LARGE_ITEM, folder: LARGE_FOLDER })
    expect(indexed.structuredContent).toMatchObject({ displayName: "Indexed group" })
    const foreign = fetchCalls.length
    plans.set(TENANT_B, "msp")
    expect((await call("get_policy_snapshot", { tenantId: TENANT_B, backupId: CURRENT, folder: FOLDER, itemId: ITEM_ID })).structuredContent).toMatchObject({ status: 403 })
    expect(fetchCalls.slice(foreign).every(url => !url.includes("Example%20policy.json"))).toBe(true)
    expect((await call("get_policy_snapshot", { tenantId: TENANT_A, backupId: CURRENT, folder: FOLDER, itemId: "../metadata.json" })).isError).toBe(true)
    const untrusted = await host.dispatch(new Request(INTERNAL_API_ORIGIN + "/api/mcp/read-backup", {
      method: "POST", body: JSON.stringify({ tenantId: TENANT_A, appId: CLIENT, clientSecret: DELEGATED_CLIENT_SECRET,
        storageAccountName: localStorageAccountName(TENANT_A), trigger: "mcp", operation: "details", backupId: CURRENT }),
    }))
    expect(untrusted.status).toBe(403)
  })

  it("rejects a previous comparison cursor when a different backup becomes current", async () => {
    let latest = CURRENT
    const { call } = await fixture(async () => Response.json({ backups: [{ id: latest, status: "Success" }] }), true)
    const args = { tenantId: TENANT_A, folder: FOLDER, limit: 1 }
    const first = await call("what_changed_since_previous", args)
    const cursor = first.structuredContent?.nextCursor
    expect(cursor).toEqual(expect.any(String))
    const next = await call("what_changed_since_previous", { ...args, cursor })
    expect(next.structuredContent).toMatchObject({ nextCursor: null, changes: [expect.anything()] })
    latest = OLD
    const stale = await call("what_changed_since_previous", { ...args, cursor })
    expect(stale.structuredContent).toMatchObject({ status: 409, error: expect.stringContaining("Restart without a cursor") })
  })

  it.each(["description", "settings[0].description", "Redacted settings"])("reports %s in both backup comparisons", async field => {
    const { call } = await fixture(undefined, false, value => ({
      id: ITEM_ID, displayName: "Example policy",
      ...(field === "description" ? { description: value } : field === "Redacted settings"
        ? { scriptContent: value } : { settings: [{ description: value }] }),
    }))
    const args = { tenantId: TENANT_A, folder: FOLDER }
    for (const result of [
      await call("diff_backups", { ...args, baseBackupId: OLD, targetBackupId: CURRENT }),
      await call("what_changed_since_previous", args),
    ]) {
      expect(result.structuredContent).toMatchObject({ changes: [{ change: "modified", fields: [{ field }], fieldsTruncated: false }] })
      if (field === "Redacted settings") expect(JSON.stringify(result.structuredContent?.changes)).not.toMatch(/before|after/)
    }
  })

  it("searches the latest complete backup and compares past snapshots with optional attribution", async () => {
    const { call, fetchCalls, setScopes } = await fixture()
    const search = await call("search_policies", { tenantId: TENANT_A, query: "after", searchSettingValues: true })
    expect(search.structuredContent).toMatchObject({ matches: [{ backupId: CURRENT, matchSource: "settingValue", snippet: "after" }], truncated: false })
    const indexed = await call("search_policies", { tenantId: TENANT_A, query: "indexed", folder: LARGE_FOLDER })
    expect(indexed.structuredContent).toMatchObject({ matches: [{ backupId: LARGE, itemId: LARGE_ITEM, matchSource: "displayName" }] })
    const diffArgs = { tenantId: TENANT_A, baseBackupId: OLD, targetBackupId: CURRENT, folder: FOLDER }
    const diff = await call("diff_backups", diffArgs)
    expect(diff.structuredContent).toMatchObject({ summary: { modified: 1, added: 0, removed: 0, unchanged: 0 },
      changes: [{ itemId: ITEM_ID, fields: [{ field: "settingMode", oldValue: "before", newValue: "after" }] }] })
    const previous = await call("what_changed_since_previous", { tenantId: TENANT_A, folder: FOLDER })
    expect(previous.structuredContent).toMatchObject({
      comparedWith: OLD, baselineByFolder: { [FOLDER]: OLD }, summary: { modified: 1 }, changes: [{ itemId: ITEM_ID }],
    })
    const nextPage = await call("what_changed_since_previous", { tenantId: TENANT_A, folder: FOLDER, cursor: "1" })
    expect(nextPage.structuredContent).toMatchObject({ status: 409 })
    expect(fetchCalls.some(url => url.includes("auditEvents"))).toBe(false)

    const unavailable = await call("diff_backups", { ...diffArgs, includeActors: true })
    expect(unavailable.structuredContent).toHaveProperty("attributionWarning")
    expect(fetchCalls.some(url => url.includes("auditEvents"))).toBe(false)
    setScopes("DeviceManagementConfiguration.Read.All AuditLog.Read.All")
    const attributed = await call("diff_backups", { ...diffArgs, includeActors: true })
    expect(attributed.structuredContent).toMatchObject({ actors: [{ id: `${FOLDER}/${ITEM_ID}`, actor: "Test automation" }] })
  })

  it("names the refused audit feature for restricted Pro and Local MCP for Community", async () => {
    const { call, auditAllowed, auditFilter } = await fixture()
    auditAllowed.mockReturnValue(false)
    expect((await call("get_audit_log", { tenantId: TENANT_A })).structuredContent).toMatchObject({
      status: 402, error: expect.stringContaining("The audit log: included in TenuVault Enterprise"),
    })
    expect((await call("get_audit_log", { tenantId: TENANT_B })).structuredContent).toMatchObject({
      status: 402, error: expect.stringContaining("Local MCP"),
    })
    expect(auditFilter).not.toHaveBeenCalled()
  })

  it("reports missing Graph scopes or sign-in and reads tenant audit entries with isolated activity", async () => {
    const { call, setScopes, setSignedIn, plans, auditFilter } = await fixture()
    const selection = { tenantId: TENANT_A, items: [{ folder: FOLDER, itemId: ITEM_ID }] }
    const live = await call("compare_backup_with_live", selection)
    expect(live.structuredContent).toMatchObject({ items: [{ status: "modified", fields: [{ field: "settingMode" }], assignments: { available: true } }] })
    expect(JSON.stringify(live)).not.toContain(PASSWORD)
    setScopes("User.Read")
    expect((await call("compare_backup_with_live", selection)).structuredContent).toMatchObject({
      requiresUserAction: "consent_scopes", missingScopes: ["DeviceManagementConfiguration.Read.All"],
    })
    setSignedIn(false)
    expect((await call("compare_backup_with_live", selection)).structuredContent).toMatchObject({ requiresUserAction: "sign_in", missingScopes: [] })
    plans.set(TENANT_B, "msp")
    await call("list_backups", { tenantId: TENANT_B })
    const log = await call("get_audit_log", { tenantId: TENANT_A, action: "compare_backup_with_live", limit: 2 })
    expect(log.structuredContent).toMatchObject({ completeness: "Windows service queue unknown.", servicePending: null, entries: [{ tenantId: TENANT_A, clientSecret: "[redacted by MCP policy]" }],
      mcpActivity: [{ tenantId: TENANT_A, clientName: "Test client", clientNameUnverified: true }, { tenantId: TENANT_A }] })
    expect(auditFilter).toHaveBeenCalledWith({ action: "compare_backup_with_live", limit: 2 })
  })
})

it("lists only positively owned Azure backups for MCP calls", async () => {
  const unknown = "backup-2026-10-03-120000"
  const blobs: Record<string, unknown> = {
    [`${OLD}/metadata.json`]: { TenantId: TENANT_A, Status: "Success" },
    [`${CURRENT}/metadata.json`]: { TenantId: TENANT_B, Status: "Success" },
    [`${unknown}/metadata.json`]: { Status: "Success" },
  }
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input)
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "storage-fixture" })
    if (url.searchParams.get("comp") === "list") {
      const prefix = url.searchParams.get("prefix") ?? ""
      const names = Object.keys(blobs).filter(name => name.startsWith(prefix))
      const list = url.searchParams.has("delimiter")
        ? names.map(name => `<BlobPrefix><Name>${name.split("/")[0]}/</Name></BlobPrefix>`)
        : names.map(name => `<Blob><Name>${name}</Name><Properties><Content-Length>2</Content-Length></Properties></Blob>`)
      return new Response(`<EnumerationResults><Blobs>${list.join("")}</Blobs><NextMarker /></EnumerationResults>`)
    }
    const name = url.pathname.split("/").slice(2).join("/")
    return Object.hasOwn(blobs, name) ? Response.json(blobs[name]) : new Response(null, { status: 404 })
  })
  const host = new ApiHost({ routes: { "/api/list-backups": { POST: request => listBackups(request) } } })
  const request = () => new Request(INTERNAL_API_ORIGIN + "/api/list-backups", {
    method: "POST",
    body: JSON.stringify({ tenantId: TENANT_A, appId: CLIENT, clientSecret: DELEGATED_CLIENT_SECRET,
      storageAccountName: "fixturestorage", subscriptionId: "local", resourceGroupName: "local", summary: true }),
  })
  const mcp = await host.dispatch(request(), { trigger: "mcp" })
  const portal = await host.dispatch(request())
  expect((await mcp.json()).backups.map((item: { id: string }) => item.id)).toEqual([OLD])
  expect((await portal.json()).backups.map((item: { id: string }) => item.id)).toEqual([unknown, OLD])
})
