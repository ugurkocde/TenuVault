import { afterEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { backupRoutes } from "../../src/main/api/desktop-routes"
import { ApiHost } from "../../src/main/api/host"
import type { BackupEngine } from "../../src/main/backup/engine"
import { mcpActionToolsRoute } from "../../src/main/mcp/action-tools-route"
import { McpActivity } from "../../src/main/mcp/activity"
import { PendingActionQueue } from "../../src/main/mcp/pending-actions"
import { assignmentBlocker } from "../../src/main/mcp/restore-guards"
import { McpRouteAdapter } from "../../src/main/mcp/route-adapter"
import { createMcpActionExecutor, registerMcpTools } from "../../src/main/mcp/tools"
import { setIdentityRestoreDispatch, setIdentityRestorePreviews } from "../../src/main/restore/dispatch"
import { GuardedRunJournal } from "../../src/main/restore/guarded-run"
import { RecoveryAccounts } from "../../src/main/restore/safety-resolvers"
import { IdentityRestoreService } from "../../src/main/restore/service"
import { setRestoreApprovalStore, saveRestoreApproval } from "../../src/main/storage/restore-approvals"
import { POST as restoreConfiguration } from "../../src/portal/app/api/restore-configuration/route"
import { snapshotHash } from "../../src/portal/lib/policies/backup-manifest"
import { localStorageAccountName } from "../../src/shared/constants"
import { grantedPermissions } from "../../src/shared/services/token"
import { memoryStore } from "../helpers"

// Company branding is in the expanded lab registry. Keep the release registry unchanged.
const unfinished = vi.hoisted(() => {
  vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true)
  return vi.fn(async () => ({ pages: [] as Array<{ path: string }> }))
})
vi.mock("../../src/main/restore/directory-dispatch", () => ({ directoryRestoreUnfinished: unfinished }))

const guid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const tenantId = guid(1), clientId = guid(2), userId = guid(3)
const storageAccountName = localStorageAccountName(tenantId)
const backupId = "backup-2026-10-02-120000"
const folder = "EntraCompanyBranding"
const grant = "Organization.Read.All OrganizationalBranding.ReadWrite.All Application.Read.All"
const token = (scp = grant) => `h.${Buffer.from(JSON.stringify({ tid: tenantId, oid: userId, appid: clientId, scp })).toString("base64url")}.s`
const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  vi.unstubAllGlobals()
  unfinished.mockClear()
})

async function guardedFixture() {
  const snapshot = { id: folder, usernameHintText: "Saved hint", backgroundColor: "#ffffff" }
  const live = { ...snapshot, usernameHintText: "Current hint", backgroundColor: "#333333" }
  const writes: unknown[] = []
  const audit: string[] = []
  let scope = grant
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: token(scope) })
    if (url.hostname.endsWith(".blob.core.windows.net")) {
      if (url.pathname.endsWith("/metadata.json")) return Response.json({
        TenantId: tenantId, Status: "Success",
        Items: { [`${folder}/${folder}`]: { file: "Branding.json", hash: snapshotHash(snapshot) } },
      })
      if (url.pathname.endsWith("/Branding.json")) return Response.json(snapshot)
      return new Response(null, { status: 404 })
    }
    if (url.hostname !== "graph.microsoft.com") throw new Error("Unexpected destination")
    if (init?.method !== "GET") {
      const body = JSON.parse(String(init?.body))
      writes.push(body)
      Object.assign(live, body)
      return new Response(null, { status: 204 })
    }
    if (url.pathname.endsWith("applications")) return Response.json({ value: [{ id: guid(4), appId: clientId }] })
    if (url.pathname.endsWith("servicePrincipals")) return Response.json({ value: [{ id: guid(5), appId: clientId }] })
    if (url.pathname.endsWith("organization")) return Response.json({ value: [{ id: tenantId }] })
    if (url.pathname.endsWith("branding")) return Response.json(live)
    return Response.json({ value: [] })
  }
  vi.stubGlobal("fetch", fetcher)
  const store = memoryStore()
  const service = new IdentityRestoreService(new GuardedRunJournal(store), new RecoveryAccounts(store),
    async () => ({ token: token(scope), tenantId, clientId, userId }), fetcher)
  setIdentityRestorePreviews(service)
  setIdentityRestoreDispatch((tenant, request) => service.restore(tenant, request))
  const host = new ApiHost({
    routes: {
      "/api/restore-validate": { POST: async () => Response.json({ ok: true }) },
      "/api/mcp/action-tools": mcpActionToolsRoute,
      "/api/restore-configuration": { POST: restoreConfiguration },
    },
    onHandled: (_r, body, _response, metadata) => {
      if (JSON.parse(body).action === "restore" && metadata?.trigger === "mcp") audit.push(metadata.correlationId!)
    },
  })
  const adapter = new McpRouteAdapter({
    host, tenants: () => [tenantId], profile: () => ({ tenantId, name: "Test", clientId, storageAccountName }),
    requireEntitlement: async () => "pro",
  })
  const queue = new PendingActionQueue({ mcpExecute: createMcpActionExecutor(adapter) })
  const server = new McpServer({ name: "test", version: "1" })
  registerMcpTools(server, {
    adapter, activity: new McpActivity(), queue, surfaceAction: () => undefined, disclaimerRequired: () => false,
    mcpConfigValue: () => ({ enabled: true, mode: "guarded-actions", advancedHttpEnabled: false }),
    tenantInfo: () => ({ isActive: true, authState: "signed_in", disclaimerAccepted: true }),
  })
  const client = new Client({ name: "Fixture", version: "1" })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  closers.push(() => client.close(), () => server.close())
  const call = async (name: string, args: Record<string, unknown>) =>
    await client.callTool({ name, arguments: args }, CallToolResultSchema) as CallToolResult
  const preview = () => call("preview_restore", { backupId, items: [{ folder, itemId: folder }], mode: "replace" })
  return { writes, live, snapshot, queue, call, preview, audit, changeGrant: (value: string) => { scope = value } }
}

describe("MCP through the desktop restore routes", () => {
  it.each(["unchanged", "new snapshot", "live drift", "access revoked", "unfinished identities", "failed identity check"])("checks an approved branding review with %s", async change => {
    const f = await guardedFixture()
    const preview = await f.preview()
    expect(preview.structuredContent, JSON.stringify(preview.content)).toMatchObject({
      items: [{ predicted: "update_in_place", diffSummary: ['usernameHintText: "Current hint" → "Saved hint"'] }],
    })
    expect(JSON.stringify(preview)).not.toContain(token())
    expect(JSON.stringify(preview)).not.toContain("backgroundColor")
    const result = f.call("request_restore", { previewId: preview.structuredContent?.previewId, reason: "Restore hint" })
    await vi.waitFor(() => expect(f.queue.listPending()).toHaveLength(1))
    const [action] = f.queue.listPending()
    expect(action?.mcpPlanData?.mcpItems[0]?.mcpGuardedRunId).toBeTruthy()
    expect(f.writes).toEqual([])
    if (change === "new snapshot") f.snapshot.backgroundColor = "#000000"
    if (change === "live drift") f.live.usernameHintText = "Updated after preview"
    if (change === "access revoked") f.changeGrant("User.Read")
    if (change === "unfinished identities") unfinished.mockResolvedValueOnce({ pages: [{ path: "backup/Users/recovery.json" }] })
    if (change === "failed identity check") unfinished.mockRejectedValueOnce(new Error("Cannot verify identity restores"))
    await f.queue.approve(action!.mcpActionRef, action!.mcpPlanHash)
    const settled = await result
    expect(f.audit).toEqual([action!.mcpActionRef])
    expect(JSON.stringify(settled)).not.toContain(token())
    expect(settled.structuredContent?.status).toBe(change === "unchanged" ? "completed" : "failed")
    expect(f.writes).toEqual(change === "unchanged" ? [{ usernameHintText: "Saved hint" }] : [])
  })

  it("blocks an incomplete or redacted configuration review", async () => {
    const f = await guardedFixture()
    f.snapshot.usernameHintText = "Bearer confidential"
    const preview = await f.preview()
    expect(preview.structuredContent).toMatchObject({ items: [{ predicted: "blocked", diffSummary: [] }] })
    expect(JSON.stringify(preview)).not.toContain("confidential")
    expect(f.writes).toEqual([])
  })
})

describe("MCP delegated operations", () => {
  it("discards a read that completes after its tenant signs out", async () => {
    let active = true
    const adapter = new McpRouteAdapter({
      host: { dispatch: async () => {
        active = false
        return Response.json({ backups: [{ id: "private-backup" }] })
      } },
      tenants: () => active ? [tenantId] : [],
      profile: () => ({ tenantId, name: "Test", clientId, storageAccountName }),
      requireEntitlement: async () => "pro",
    })
    await expect(adapter.dispatch(tenantId, guid(7), "/api/list-backups")).rejects.toMatchObject({ status: 404 })
  })

  it("only refreshes the selected Intune approval, without returning approver notes or step data", async () => {
    setRestoreApprovalStore(memoryStore())
    const id = guid(8)
    saveRestoreApproval({
      id, tenantId, origin: "restore", requesterId: userId, backupPath: "policy.json", label: "Policy",
      folder: "DeviceConfigurations", operation: "update", action: "updated", stepNumber: 1, totalSteps: 2,
      step: { method: "PATCH", path: "policy", body: "private step", kind: "content" }, remaining: [],
      status: "needsApproval", source: {}, assignments: false, mode: "replace", justification: "private reason",
      submittedAt: new Date().toISOString(),
    })
    const requests: string[] = []
    let status = "needsApproval"
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: token("DeviceManagementConfiguration.ReadWrite.All") })
      requests.push(`${init?.method} ${url.pathname}`)
      return Response.json({ status, approvalJustification: "private approval", approver: { user: { displayName: "private name" } } })
    })
    const adapter = new McpRouteAdapter({
      host: new ApiHost({ routes: { "/api/mcp/action-tools": mcpActionToolsRoute } }),
      tenants: () => [tenantId], profile: () => ({ tenantId, name: "Test", clientId, storageAccountName }),
      requireEntitlement: async () => "pro",
    })
    const read = () => adapter.dispatch(tenantId, guid(7), "/api/mcp/action-tools", { mcpOp: "approval_status", approvalIds: [id, guid(9)] })
    expect(await read()).toEqual({ approvals: [
      { approvalId: id, status: "needsApproval", step: 1, totalSteps: 2, followUpRequired: false },
      { approvalId: guid(9), status: "unavailable" },
    ] })
    status = "completed"
    expect(await read()).toMatchObject({ approvals: [
      { approvalId: id, status: "completed", followUpRequired: true }, { status: "unavailable" },
    ] })
    expect(requests).toEqual(Array(2).fill(`GET /beta/deviceManagement/operationApprovalRequests/${id}`))
  })

  it("checks assignment groups with delegated reads and refuses missing or unreadable groups", async () => {
    const groupId = guid(12)
    const assignments = [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId } }]
    const snapshots = [{ assignments }, { assignments }]
    const grant = grantedPermissions(token("GroupMember.Read.All"))
    const read = vi.fn(async () => ({ status: 200, body: { id: groupId } }))
    expect(await assignmentBlocker(read, snapshots, grantedPermissions(token("User.Read")))).toMatch(/GroupMember.Read.All/)
    expect(read).not.toHaveBeenCalled()
    expect(await assignmentBlocker(read, snapshots, grant)).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith("GET", expect.stringContaining(`groups/${groupId}`), undefined, expect.anything())
    read.mockResolvedValueOnce({ status: 404, body: { id: groupId } })
    expect(await assignmentBlocker(read, snapshots, grant)).toMatch(/missing/)
    read.mockRejectedValueOnce(new Error("network"))
    expect(await assignmentBlocker(read, snapshots, grant)).toMatch(/verify/)
    expect(await assignmentBlocker(read, [{ assignments: [{ target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }] }], undefined)).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(3)
  })

  it("does not return another tenant's backup job or raw diagnostic fields", async () => {
    const job = {
      tenantId, storageAccountName, id: "job", status: "Running", progress: 35, log: ["private diagnostics"],
      exception: "private exception", results: ["private result"], progressMessage: "private message",
    }
    const engine = { get: () => job } as unknown as BackupEngine
    const adapter = new McpRouteAdapter({
      host: new ApiHost({ routes: backupRoutes(engine) }), tenants: () => [tenantId, guid(7)],
      profile: id => ({ tenantId: id, name: "Test", clientId, storageAccountName }),
      requireEntitlement: async () => "pro",
    })
    const read = (tenant: string) => adapter.dispatch(tenant, guid(6), "/api/backup/status", { jobId: job.id })
    await expect(read(guid(7))).rejects.toMatchObject({ status: 404 })
    expect(await read(tenantId)).toEqual({ status: "Running", progress: 35, jobId: job.id, isComplete: false, isSuccessful: false, canRetryFailed: false })
    job.storageAccountName = "anotherstore"
    await expect(read(tenantId)).rejects.toMatchObject({ status: 404 })
  })

  it("does not initialize unconfigured local storage while serving read requests", async () => {
    const dispatch = vi.fn()
    const adapter = new McpRouteAdapter({
      host: { dispatch }, tenants: () => [tenantId], localStorageReady: () => false,
      profile: () => ({ tenantId, name: "Test", clientId, storageAccountName }),
      requireEntitlement: async () => "pro",
    })
    await expect(adapter.dispatch(tenantId, guid(6), "/api/list-backups")).rejects.toMatchObject({ status: 503 })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it.each(["entitlement", "guard", "scope"])("honors revocation of auto-allow while waiting for the %s", async phase => {
    const profile = { tenantId, name: "Test", clientId, storageAccountName }
    const start = vi.fn(() => ({ id: "job", status: "Running" }))
    let autoAllow = true, saved = true
    const host = new ApiHost({
      routes: backupRoutes({ start } as unknown as BackupEngine),
      guard: async () => {
        if (phase === "guard") autoAllow = false
        if (phase === "scope") saved = false
        return null
      },
    })
    const adapter = new McpRouteAdapter({
      host, tenants: () => [tenantId], profile: () => profile,
      guardedActionsEnabled: autoApproved => !autoApproved || autoAllow,
      hasSavedScope: () => saved,
      requireEntitlement: async () => { if (phase === "entitlement") autoAllow = false; return "pro" },
    })
    const begin = (autoApproved: boolean) => adapter.dispatchAction(tenantId, guid(6), "/api/backup/start", {}, { ...profile, autoApproved })
    await expect(begin(true)).rejects.toMatchObject({ status: 403 })
    expect(start).not.toHaveBeenCalled()
    await expect(begin(false)).resolves.toMatchObject({ jobId: "job" })
    expect(start).toHaveBeenCalledTimes(1)
  })

  it("fails closed if the connection changes while entitlement is being checked", async () => {
    const profile = { tenantId, name: "Test", clientId, storageAccountName }
    const dispatch = vi.fn()
    const adapter = new McpRouteAdapter({
      host: { dispatch }, tenants: () => [tenantId], profile: () => profile,
      requireEntitlement: async () => { profile.clientId = guid(11); return "pro" },
    })
    await expect(adapter.dispatchAction(tenantId, guid(6), "/api/backup/start", {}, { ...profile })).rejects.toMatchObject({ status: 409 })
    expect(dispatch).not.toHaveBeenCalled()
  })
})
