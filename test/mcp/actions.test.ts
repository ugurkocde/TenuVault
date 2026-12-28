import { afterEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { localStorageAccountName } from "../../src/shared/constants"
import { liveStateHash } from "../../src/shared/intune/live-state-hash"
import type { Plan } from "../../src/shared/plans"
import { ApiHost } from "../../src/main/api/host"
import { enrollmentFailureNotices } from "../../src/main/restore/enrollment-scope"
import { McpActivity } from "../../src/main/mcp/activity"
import { sharedMcpTenants, type McpConfig } from "../../src/main/mcp/config"
import { PendingActionQueue } from "../../src/main/mcp/pending-actions"
import { McpRouteAdapter } from "../../src/main/mcp/route-adapter"
import { createMcpActionExecutor, registerMcpTools } from "../../src/main/mcp/tools"

const TENANT_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const TENANT_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
const CLIENT = "cccccccc-cccc-cccc-cccc-cccccccccccc"
const BACKUP = "backup-2026-10-02-120000"
const FOLDER = "DeviceConfigurations"
const ITEM_ID = "policy-1"
const PATH = `${BACKUP}/${FOLDER}/Example policy.json`
const LIVE = { id: ITEM_ID, displayName: "Example policy", settingMode: "live" }

const closers: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of closers.splice(0)) await close() })

async function fixture(mode: McpConfig["mode"] = "guarded-actions") {
  const plans = new Map<string, Plan>([[TENANT_A, "pro"], [TENANT_B, "community"]])
  const activity = new McpActivity()
  const restoreBodies: Array<Record<string, unknown>> = []
  const backupBodies: Array<Record<string, unknown>> = []
  const metadataSeen: Array<{ trigger?: string; correlationId?: string }> = []
  let disclaimer = false
  let approvalStatus = { status: "needsApproval", followUpRequired: false }
  let responseStatus = 200
  let backupStart: Record<string, unknown> = { success: true, jobId: "desktop-job-1", status: "Running" }
  let liveCurrent: Record<string, unknown> = { ...LIVE }
  let previewLiveHash: string | null | undefined
  let restoreHandler: (body: Record<string, unknown>) => unknown = () => ({
    success: true, status: "Completed", jobId: "job-1",
    details: { results: [{ success: true, path: PATH, action: "updated" }] },
  })
  const host = new ApiHost({
    onHandled: (_r, _b, _response, metadata) => metadataSeen.push({ trigger: metadata?.trigger, correlationId: metadata?.correlationId }),
    routes: {
      "/api/restore-validate": { POST: async () => Response.json({ valid: true }) },
      "/api/restore-preview": { POST: async () => Response.json({ backupId: BACKUP, items: [{ path: PATH, folder: FOLDER, live: "changed" }] }) },
      "/api/mcp/action-tools": { POST: async request => {
        const body = await request.json()
        if (body.mcpOp === "approval_status") return Response.json({ approvals: body.approvalIds.map((approvalId: string) => ({ approvalId, ...approvalStatus })) })
        return Response.json({
          backupId: BACKUP, ownerVerified: true, missingScopes: [],
          items: (body.items as Array<{ folder: string; itemId: string }>).map(ref => ({
            folder: ref.folder, itemId: ref.itemId, manifestPath: PATH, fingerprint: "hash-1",
            displayName: "Example policy", predicted: body.mode === "replace" ? "update_in_place" : "create_copy",
            liveHash: previewLiveHash === undefined ? liveStateHash(liveCurrent) : previewLiveHash,
            ...(previewLiveHash === null && body.mode === "replace"
              ? { predicted: "blocked", blocker: "Live state could not be read; preview again" } : {}),
            diffSummary: ["Setting mode: live → after"], identity: false,
          })),
        })
      } },
      "/api/restore-backup": { POST: async request => {
        const body = await request.json() as Record<string, unknown>
        restoreBodies.push(body)
        if (responseStatus !== 200) return Response.json({ error: "Confidential Graph diagnostic" }, { status: responseStatus })
        const hashes = body.liveStateHashes as Record<string, string> | undefined
        if (hashes?.[PATH] === "absent" || (hashes?.[PATH] && hashes[PATH] !== liveStateHash(liveCurrent))) {
          return Response.json({ success: false, status: "PartiallyCompleted", details: { results: [{ success: false, path: PATH, error: "skipped_drifted: changed" }] } })
        }
        return Response.json(restoreHandler(body))
      } },
      "/api/backup/start": { POST: async request => {
        backupBodies.push(await request.json() as Record<string, unknown>)
        return Response.json(backupStart)
      } },
      "/api/backup/status": { POST: async () => Response.json({ success: true, jobId: "desktop-job-1", status: "Running", progress: 40 }) },
    },
  })
  const config: McpConfig = {
    enabled: true, mode, advancedHttpEnabled: false, autoAllowStartBackup: false, allowedTenantIds: [TENANT_A, TENANT_B],
  }
  const hasSavedScope = vi.fn(() => true)
  const adapter = new McpRouteAdapter({
    hasSavedScope,
    host, tenants: () => sharedMcpTenants([TENANT_A, TENANT_B], config),
    profile: id => ({ tenantId: id, name: "Lab tenant", clientId: CLIENT, storageAccountName: localStorageAccountName(id) }),
    requireEntitlement: async id => {
      const plan = plans.get(id)
      if (!plan) throw new Error("Expired license.")
      return plan
    },
  })
  const queue = new PendingActionQueue({ mcpExecute: createMcpActionExecutor(adapter) })
  const surfaced = vi.fn()
  const server = new McpServer({ name: "test", version: "1" })
  const toolsController = registerMcpTools(server, {
    adapter, activity, queue, mcpConfigValue: () => config, surfaceAction: surfaced,
    disclaimerRequired: () => disclaimer,
    tenantInfo: () => ({ isActive: true, authState: "signed_in", disclaimerAccepted: !disclaimer }),
  })
  const client = new Client({ name: "Fixture client", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  closers.push(() => client.close(), () => server.close())
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> =>
    await client.callTool({ name, arguments: args }, CallToolResultSchema) as CallToolResult
  const preview = async (extra: Record<string, unknown> = {}) => {
    const result = await call("preview_restore", { tenantId: TENANT_A, backupId: BACKUP, items: [{ folder: FOLDER, itemId: ITEM_ID }], mode: "replace", ...extra })
    return result.structuredContent as { previewId: string; planHash: string; disclaimerRequired: boolean }
  }
  return {
    call, client, queue, config, plans, restoreBodies, backupBodies, metadataSeen, activity, surfaced, preview, toolsController, hasSavedScope,
    setBackupStart: (result: Record<string, unknown>) => { backupStart = result },
    setApproval: (status: string, followUpRequired = false) => { approvalStatus = { status, followUpRequired } },
    setResponseStatus: (status: number) => { responseStatus = status },
    setDisclaimer: (v: boolean) => { disclaimer = v },
    setRestoreHandler: (fn: typeof restoreHandler) => { restoreHandler = fn },
    driftLive: () => { liveCurrent = { ...liveCurrent, settingMode: "other" } },
    setPreviewLiveHash: (v: string | null | undefined) => { previewLiveHash = v },
  }
}

async function approveWhenQueued(f: Awaited<ReturnType<typeof fixture>>) {
  for (let i = 0; i < 100; i++) {
    const pending = f.queue.listPending()
    if (pending[0]) { await f.queue.approve(pending[0].mcpActionRef, pending[0].mcpPlanHash); return pending[0] }
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error("No pending action appeared.")
}

describe("MCP guarded action tools", () => {
  it("previews, waits for in-app approval, then executes once with correlationId = actionId", async () => {
    const f = await fixture()
    const p = await f.preview()
    expect(p.previewId).toMatch(/^[0-9a-f-]{36}$/)
    expect(p.planHash).toMatch(/^[a-f0-9]{64}$/)
    const calling = f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Restore the example policy" })
    const action = await approveWhenQueued(f)
    expect(f.surfaced).toHaveBeenCalled()
    const result = await calling
    expect(result.structuredContent).toMatchObject({ status: "completed", actionId: action.mcpActionRef, correlationId: action.mcpActionRef })
    expect(f.restoreBodies).toHaveLength(1)
    expect(f.restoreBodies[0]).toMatchObject({ backupId: BACKUP, mode: "replace" })
    expect(f.metadataSeen).toContainEqual({ trigger: "mcp", correlationId: action.mcpActionRef })
    const status = await f.call("get_action_status", { actionId: action.mcpActionRef })
    expect(status.structuredContent).toMatchObject({ status: "completed" })
  })

  it.each(enrollmentFailureNotices)("relays only the fixed enrollment notice through MCP: %s", async notice => {
    const f = await fixture()
    const p = await f.preview({ items: [{ folder: "MdmEnrollmentPolicies", itemId: ITEM_ID }] })
    f.setRestoreHandler(() => ({
      success: false, status: "PartiallyCompleted",
      details: { results: [{ success: false, partial: true, path: PATH, error: `Confidential group details. ${notice}`, warnings: ["Confidential warning"] }] },
    }))
    const calling = f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Restore enrollment" })
    const action = await approveWhenQueued(f)
    for (const result of [await calling, await f.call("get_action_status", { actionId: action.mcpActionRef })]) {
      expect(result.structuredContent).toMatchObject({ status: "partial", results: [{ outcome: "failed", message: notice }] })
      expect(JSON.stringify(result)).not.toContain("Confidential")
    }
  })

  it("returns denied and never executes when the admin denies", async () => {
    const f = await fixture()
    const p = await f.preview()
    const calling = f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Please" })
    const pending = await (async () => { for (let i = 0; i < 100; i++) { const q = f.queue.listPending(); if (q[0]) return q[0]; await new Promise(r => setTimeout(r, 5)) } throw new Error("none") })()
    f.queue.deny(pending.mcpActionRef, pending.mcpPlanHash)
    expect((await calling).structuredContent).toMatchObject({ status: "denied" })
    expect(f.restoreBodies).toHaveLength(0)
  })

  it("maps drifted live state to skipped_drifted (TOCTOU)", async () => {
    const f = await fixture()
    const p = await f.preview()
    f.driftLive()
    const calling = f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Please" })
    await approveWhenQueued(f)
    const result = await calling
    expect(result.structuredContent).toMatchObject({ status: "failed", results: [{ outcome: "skipped_drifted" }] })
  })

  it("sends the absent sentinel for a confirmed-absent live object and maps a later appearance to skipped_drifted", async () => {
    const f = await fixture()
    f.setPreviewLiveHash("absent")
    const p = await f.preview()
    expect(f.queue.previewByRef(p.previewId)?.mcpPlanData.mcpItems[0]?.mcpLiveHash).toBe("absent")
    const calling = f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Please" })
    await approveWhenQueued(f)
    expect((await calling).structuredContent).toMatchObject({ status: "failed", results: [{ outcome: "skipped_drifted" }] })
    expect(f.restoreBodies[0]).toMatchObject({ liveStateHashes: { [PATH]: "absent" } })
  })

  it("does not dispatch replace items whose live state was never read", async () => {
    const f = await fixture()
    f.setPreviewLiveHash(null)
    const p = await f.preview()
    const result = await f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Please" })
    expect(result.structuredContent).toMatchObject({ status: 409, error: expect.stringContaining("blocked") })
    expect(f.surfaced).not.toHaveBeenCalled()
    expect(f.restoreBodies).toHaveLength(0)
  })

  it("cancels pending approvals and refuses approval when switched to Read-Only", async () => {
    const f = await fixture()
    const p = await f.preview()
    const calling = f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Please" })
    const pending = await (async () => { for (let i = 0; i < 100; i++) { const q = f.queue.listPending(); if (q[0]) return q[0]; await new Promise(r => setTimeout(r, 5)) } throw new Error("none") })()
    f.config.mode = "read-only"
    expect(f.toolsController.applyMode("read-only")).toBe(true)
    expect(pending.mcpStatus).toBe("cancelled")
    expect((await calling).structuredContent).toMatchObject({ status: "cancelled" })
    await expect(f.queue.approve(pending.mcpActionRef, pending.mcpPlanHash)).rejects.toThrow(/Guarded actions are off|no longer waiting/)
    expect(f.restoreBodies).toHaveLength(0)
    const { tools } = await f.client.listTools()
    expect(tools.map(t => t.name)).not.toContain("request_restore")
  })

  it("maps Intune MAA to awaiting_intune_approval with approvalId", async () => {
    const f = await fixture()
    f.setRestoreHandler(() => ({
      success: false, status: "AwaitingApproval",
      details: { results: [{ success: false, path: PATH, approvalId: "approval-9" }] },
    }))
    const p = await f.preview()
    const calling = f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Please" })
    const action = await approveWhenQueued(f)
    expect((await calling).structuredContent).toMatchObject({ status: "awaiting_intune_approval", approvalId: "approval-9" })
    for (const [status, followUp, expected] of [
      ["needsApproval", false, "awaiting_intune_approval"], ["approved", false, "awaiting_intune_approval"],
      ["unavailable", false, "awaiting_intune_approval"], ["completed", true, "partial"],
      ["rejected", false, "failed"], ["completed", false, "completed"],
    ] as const) {
      f.setApproval(status, followUp)
      const current = await f.call("get_action_status", { actionId: action.mcpActionRef })
      expect(current.structuredContent).toMatchObject({
        status: expected, results: [{ outcome: expected }], approvals: [{ status, approvalId: "approval-9" }],
      })
    }
    expect(f.restoreBodies).toHaveLength(1)
  })

  it.each([[401, "sign_in"], [428, "disclaimer_required"], [409, undefined], [402, undefined]] as const)(
    "reports safe execution diagnostics after a late HTTP %i refusal", async (code, requiresUserAction) => {
      const f = await fixture()
      const p = await f.preview()
      f.setResponseStatus(code)
      const calling = f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Please" })
      await approveWhenQueued(f)
      const result = await calling
      expect(result.structuredContent?.status).toBe("failed")
      expect(result.structuredContent?.requiresUserAction).toBe(requiresUserAction)
      expect(JSON.stringify(result)).not.toContain("Confidential")
    },
  )

  it("blocks unshared tenants on both sides of a preview, backup starts and job lookups even on MSP", async () => {
    const f = await fixture()
    f.plans.set(TENANT_A, "msp")
    f.plans.set(TENANT_B, "msp")
    f.config.allowedTenantIds = [TENANT_A]
    const preview = { backupId: BACKUP, items: [{ folder: FOLDER, itemId: ITEM_ID }] }
    for (const result of [
      await f.call("preview_restore", { ...preview, tenantId: TENANT_A, targetTenantId: TENANT_B }),
      await f.call("preview_restore", { ...preview, tenantId: TENANT_B, targetTenantId: TENANT_A }),
      await f.call("start_backup", { tenantId: TENANT_B }),
      await f.call("get_action_status", { tenantId: TENANT_B, jobId: "desktop-job-1" }),
    ]) expect(result).toMatchObject({ isError: true, structuredContent: { status: 404 } })
    expect(f.metadataSeen).toHaveLength(0)
    expect(f.surfaced).not.toHaveBeenCalled()
  })

  it("rechecks shared tenants for existing preview IDs, queued writes and later status reads", async () => {
    const f = await fixture()
    f.plans.set(TENANT_A, "msp")
    f.plans.set(TENANT_B, "msp")
    const preview = await f.preview({ targetTenantId: TENANT_B, mode: "copy" })
    const input = { tenantId: TENANT_A, previewId: preview.previewId, reason: "Test copy" }
    f.config.allowedTenantIds = [TENANT_A]
    expect(await f.call("request_restore", input)).toMatchObject({ isError: true, structuredContent: { status: 404 } })
    expect(f.surfaced).not.toHaveBeenCalled()
    f.config.allowedTenantIds = [TENANT_A, TENANT_B]
    const calling = f.call("request_restore", input)
    await vi.waitFor(() => expect(f.surfaced).toHaveBeenCalled())
    f.config.allowedTenantIds = [TENANT_A]
    const action = await approveWhenQueued(f)
    expect((await calling).structuredContent).toMatchObject({ status: "failed" })
    for (const shared of [TENANT_A, TENANT_B]) {
      f.config.allowedTenantIds = [shared]
      expect(await f.call("get_action_status", { actionId: action.mcpActionRef }))
        .toMatchObject({ isError: true, structuredContent: { status: 404 } })
    }
    expect(f.restoreBodies).toHaveLength(0)
  })

  it("binds a cross-tenant copy to the destination and checks its plan again before dispatch", async () => {
    const f = await fixture()
    f.plans.set(TENANT_B, "pro")
    const p = await f.preview({ targetTenantId: TENANT_B, mode: "copy" })
    const calling = f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Copy" })
    await vi.waitFor(() => expect(f.surfaced).toHaveBeenCalled())
    f.plans.set(TENANT_B, "community")
    await approveWhenQueued(f)
    expect((await calling).structuredContent).toMatchObject({ status: "failed" })
    expect(f.restoreBodies).toHaveLength(0)
  })

  it("rejects cross-tenant replace and cross-tenant assignments at preview", async () => {
    const f = await fixture()
    f.plans.set(TENANT_B, "msp")
    const replace = await f.call("preview_restore", { tenantId: TENANT_A, targetTenantId: TENANT_B, backupId: BACKUP, items: [{ folder: FOLDER, itemId: ITEM_ID }], mode: "replace" })
    expect(replace.structuredContent).toMatchObject({ status: 400 })
    const assigned = await f.call("preview_restore", { tenantId: TENANT_A, targetTenantId: TENANT_B, backupId: BACKUP, items: [{ folder: FOLDER, itemId: ITEM_ID }], mode: "copy", includeAssignments: true })
    expect(assigned.structuredContent).toMatchObject({ status: 400 })
  })

  it("flags the 428 disclaimer gate in preview and blocks approval until accepted", async () => {
    const f = await fixture()
    f.setDisclaimer(true)
    const p = await f.preview()
    expect(p.disclaimerRequired).toBe(true)
    const calling = f.call("request_restore", { tenantId: TENANT_A, previewId: p.previewId, reason: "Please" })
    const pending = await (async () => { for (let i = 0; i < 100; i++) { const q = f.queue.listPending(); if (q[0]) return q[0]; await new Promise(r => setTimeout(r, 5)) } throw new Error("none") })()
    await expect(f.queue.approve(pending.mcpActionRef, pending.mcpPlanHash)).rejects.toThrow(/disclaimer/)
    f.setDisclaimer(false)
    f.queue.refreshGates(pending.mcpActionRef, { mcpDisclaimerRequired: false, mcpMissingScopes: [] })
    await f.queue.approve(pending.mcpActionRef, pending.mcpPlanHash)
    expect((await calling).structuredContent).toMatchObject({ status: "completed" })
  })

  it("omits and rejects write tools in Read-Only mode but keeps preview", async () => {
    const f = await fixture("read-only")
    const { tools } = await f.client.listTools()
    expect(tools.map(t => t.name)).not.toContain("request_restore")
    expect(tools.map(t => t.name)).not.toContain("start_backup")
    expect(tools.map(t => t.name)).toContain("preview_restore")
    const rejected = await f.call("start_backup", { tenantId: TENANT_A })
    expect(rejected.isError).toBe(true)
    expect(JSON.stringify(rejected.content)).toMatch(/not found|disabled|unknown/i)
  })

  it("enforces the Pro gate on preview and action status", async () => {
    const f = await fixture()
    const denied = await f.call("preview_restore", { tenantId: TENANT_B, backupId: BACKUP, items: [{ folder: FOLDER, itemId: ITEM_ID }] })
    expect(denied.structuredContent).toMatchObject({ status: 402 })
  })

  it("starts a backup after approval, and without approval when auto-allow is on", async () => {
    const f = await fixture()
    const calling = f.call("start_backup", { tenantId: TENANT_A, reason: "Nightly" })
    await approveWhenQueued(f)
    expect((await calling).structuredContent).toMatchObject({ status: "completed", jobId: "desktop-job-1" })
    expect(f.backupBodies).toHaveLength(1)
    const job = await f.call("get_action_status", { tenantId: TENANT_A, jobId: "desktop-job-1" })
    expect(job.structuredContent).toMatchObject({ status: "Running", progress: 40 })

    f.config.autoAllowStartBackup = true
    const auto = await f.call("start_backup", { tenantId: TENANT_A })
    expect(f.backupBodies[0]).not.toHaveProperty("scope")
    expect(f.backupBodies[1]).not.toHaveProperty("scope")
    const running = await f.call("get_action_status", { actionId: auto.structuredContent?.actionId })
    expect(running.structuredContent).toMatchObject({ job: { jobId: "desktop-job-1", status: "Running", progress: 40 } })
    expect(auto.structuredContent).toMatchObject({ status: "completed", jobId: "desktop-job-1" })
    expect(f.queue.listPending()).toHaveLength(0)
    expect(f.backupBodies).toHaveLength(2)
    for (const options of [{ excludedFolders: [] }, { retryOf: "earlier-job" }, {}]) {
      if (!Object.keys(options).length) f.hasSavedScope.mockReturnValue(false)
      const request = f.call("start_backup", { tenantId: TENANT_A, ...options })
      await vi.waitFor(() => expect(f.queue.listPending()).toHaveLength(1))
      const [pending] = f.queue.listPending()
      expect(pending?.mcpAutoApproved).toBe(false)
      f.queue.deny(pending!.mcpActionRef)
      expect((await request).structuredContent).toMatchObject({ status: "denied" })
    }
    expect(f.backupBodies).toHaveLength(2)
  })

  it("normalizes legacy backup folder names before approval and when starting the job", async () => {
    const f = await fixture()
    const calling = f.call("start_backup", { tenantId: TENANT_A, excludedFolders: ["DeviceCompliancePolicies", "compliancepolicies"] })
    expect((await approveWhenQueued(f)).mcpBackupExcluded).toEqual(["CompliancePolicies"])
    expect((await calling).structuredContent).toMatchObject({ status: "completed" })
    expect(f.backupBodies[0]).toHaveProperty("scope", { excluded: ["CompliancePolicies"] })
  })

  it.each([
    { success: true, jobId: "conflict", status: "Failed" },
    { success: true, jobId: "cancelled", status: "Cancelled" },
    { success: false, jobId: "rejected", status: "Running" },
    { success: true, status: "Running" },
  ])("reports an unsuccessful start for %j", async result => {
    const f = await fixture()
    f.config.autoAllowStartBackup = true
    f.setBackupStart({ ...result, exception: "Private diagnostic" })
    const response = await f.call("start_backup", { tenantId: TENANT_A })
    expect(response.structuredContent).toMatchObject({ status: "failed", message: expect.stringContaining("could not start") })
    expect(response.structuredContent?.jobId).toBe(result.jobId)
    expect(JSON.stringify(response)).not.toContain("Private diagnostic")
  })

  it("rejects duplicate items and >10 items at preview", async () => {
    const f = await fixture()
    const dup = await f.call("preview_restore", { tenantId: TENANT_A, backupId: BACKUP, items: [{ folder: FOLDER, itemId: ITEM_ID }, { folder: FOLDER, itemId: ITEM_ID }] })
    expect(dup.structuredContent).toMatchObject({ status: 400 })
    const many = await f.call("preview_restore", { tenantId: TENANT_A, backupId: BACKUP, items: Array.from({ length: 11 }, (_, i) => ({ folder: FOLDER, itemId: `policy-${i}` })) })
    expect(many.isError).toBe(true)
  })
})
