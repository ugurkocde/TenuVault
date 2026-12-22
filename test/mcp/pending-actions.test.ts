import { describe, expect, it, vi } from "vitest"
import { createMcpActionReview } from "../../src/main/mcp/action-review"
import type { McpConfig } from "../../src/main/mcp/config"
import { createMcpOwnerVerification } from "../../src/main/mcp/owner-verification"
import {
  MCP_MAX_PENDING, PendingActionQueue, mcpComputePlanHash,
  type McpActionExecResult, type McpPendingAction, type McpPreviewPlan,
} from "../../src/main/mcp/pending-actions"

const TENANT_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const TENANT_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"

function plan(overrides: Partial<McpPreviewPlan> = {}): McpPreviewPlan {
  return {
    mcpSourceTenant: TENANT_A, mcpTargetTenant: TENANT_A,
    mcpStorageAccount: "tvlocal-test", mcpBackupRef: "backup-2026-10-02-120000",
    mcpOwnerVerified: true, mcpModeName: "replace", mcpWithAssignments: false,
    mcpDependencyMappings: [], mcpDisclaimerRequired: false, mcpMissingScopes: [],
    mcpItems: [{
      mcpFolderName: "DeviceConfigurations", mcpItemRef: "policy-1",
      mcpManifestPath: "backup-2026-10-02-120000/DeviceConfigurations/Example.json",
      mcpFingerprint: "hash-1", mcpDisplayName: "Example policy",
      mcpPredicted: "update_in_place", mcpLiveHash: "a".repeat(64), mcpDiffSummary: [],
    }],
    ...overrides,
  }
}

function queueWith(now = () => 1_000_000, execute?: (a: McpPendingAction) => Promise<McpActionExecResult>) {
  const activity: Array<{ id: string; status: string }> = []
  const queue = new PendingActionQueue({
    mcpExecute: execute ?? (async () => ({ mcpStatus: "completed" })),
    mcpActivity: (a, status) => activity.push({ id: a.mcpActionRef, status }),
  }, now)
  return { queue, activity }
}

function enqueue(queue: PendingActionQueue, p = plan()) {
  const record = queue.createPreview(p)
  return queue.enqueueRestore(record.mcpPreviewRef, { mcpClientLabel: "Fixture client", mcpTenantLabel: "Lab tenant" })
}

describe("Local MCP administrator review", () => {
  const config: McpConfig = { enabled: true, mode: "guarded-actions", advancedHttpEnabled: false }

  it("keeps a denied device challenge pending, never puts client text in the prompt and cannot reuse a verification", async () => {
    const execute = vi.fn(async () => ({ mcpStatus: "completed" as const }))
    const { queue } = queueWith(undefined, execute)
    const prompt = vi.fn(async (_reason: string) => false)
    const review = createMcpActionReview(queue, () => config, async () => [], () => false, createMcpOwnerVerification(prompt))
    const action = queue.enqueueBackup({ mcpClientLabel: "Untrusted", mcpTenantLabel: "Untrusted", mcpNoteText: "Untrusted", mcpBackupTenant: TENANT_A })
    const approve = () => review.resolve(action.mcpActionRef, "approve", undefined)
    await expect(approve()).rejects.toThrow("Device verification")
    expect(action.mcpStatus).toBe("pending_approval")
    expect(execute).not.toHaveBeenCalled()
    const purpose = prompt.mock.calls[0]![0]
    expect(purpose).toContain(TENANT_A)
    expect(purpose).toContain(action.mcpActionRef.slice(0, 8))
    expect(purpose).not.toContain("Untrusted")
    prompt.mockResolvedValue(true)
    await approve()
    await queue.waitForSettle(action.mcpActionRef)
    await expect(approve()).rejects.toThrow("no longer waiting")
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledOnce()
  })

  it.each(["expire", "sign out", "deny", "disable", "change plan", "require consent", "require disclaimer"])(
    "does not execute when the request changes during the system prompt (%s)", async event => {
      let now = 1_000_000
      let guarded = true
      let consent = false
      let disclaimer = false
      const execute = vi.fn(async () => ({ mcpStatus: "completed" as const }))
      const { queue } = queueWith(() => now, execute)
      const { mcpAction } = enqueue(queue, plan({ mcpTargetTenant: TENANT_B }))
      const { mcpActionRef: id, mcpPlanHash: hash } = mcpAction
      const verify = vi.fn(async () => {
        if (event === "expire") now = mcpAction.mcpExpiresAt
        if (event === "sign out") queue.tenantSignedOut(TENANT_B)
        if (event === "deny") queue.deny(id, hash)
        if (event === "disable") guarded = false
        if (event === "change plan") mcpAction.mcpPlanData!.mcpWithAssignments = true
        if (event === "require consent") consent = true
        if (event === "require disclaimer") disclaimer = true
      })
      const review = createMcpActionReview(queue, () => ({ ...config, enabled: guarded }),
        async () => consent ? ["GroupMember.Read.All"] : [], () => disclaimer, verify)
      await expect(review.resolve(id, "approve", hash)).rejects.toThrow()
      expect(verify).toHaveBeenCalledOnce()
      expect(execute).not.toHaveBeenCalled()
      queue.cancelAllPending()
    },
  )

  it("only sends review fields and checks destination consent again before executing", async () => {
    const { queue } = queueWith()
    const { mcpAction } = enqueue(queue, plan({ mcpTargetTenant: TENANT_B }))
    const { mcpActionRef: id, mcpPlanHash: hash } = mcpAction
    const scopes = vi.fn(async () => ["GroupMember.Read.All"])
    const disclaimer = vi.fn((tenant: string) => tenant === TENANT_B)
    const verify = vi.fn(async (_purpose: string) => {})
    const review = createMcpActionReview(queue, () => config, scopes, disclaimer, verify)
    const view = review.pending()[0]!
    expect(view).toMatchObject({ actionId: id, planHash: hash, tenantId: TENANT_A, targetTenantId: TENANT_B })
    expect(JSON.stringify(view)).not.toContain("tvlocal-test")
    expect(JSON.stringify(view)).not.toContain("hash-1")
    await expect(review.resolve(id, "approve", hash)).rejects.toThrow("disclaimer")
    expect(disclaimer).toHaveBeenCalledWith(TENANT_B)
    disclaimer.mockReturnValue(false)
    await expect(review.resolve(id, "approve", hash)).rejects.toThrow("permissions")
    expect(review.pending()[0]?.missingScopes).toEqual(["GroupMember.Read.All"])
    scopes.mockResolvedValue([])
    await expect(review.resolve(id, "approve", "changed")).rejects.toThrow("no longer matches")
    expect(verify).not.toHaveBeenCalled()
    await review.resolve(id, "approve", hash)
    expect(verify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(TENANT_B))
    expect((await queue.waitForSettle(id)).mcpStatus).toBe("completed")
  })

  it("rejects malformed decisions, permits denial without a graph read and cancels approval when disabled", async () => {
    const { queue } = queueWith()
    const scopes = vi.fn(async () => [])
    const verify = vi.fn(async () => {})
    const review = createMcpActionReview(queue, () => ({ ...config, enabled: false }), scopes, () => false, verify)
    const a = enqueue(queue).mcpAction
    const b = enqueue(queue).mcpAction
    await expect(review.refresh(null)).rejects.toThrow("Invalid")
    await expect(review.refresh("unknown")).rejects.toThrow("not found")
    await expect(review.resolve(a.mcpActionRef, true, a.mcpPlanHash)).rejects.toThrow("Invalid")
    await review.resolve(a.mcpActionRef, "deny", a.mcpPlanHash)
    await expect(review.resolve(b.mcpActionRef, "approve", b.mcpPlanHash)).rejects.toThrow("off")
    expect(a.mcpStatus).toBe("denied")
    expect(b.mcpStatus).toBe("cancelled")
    expect(scopes).not.toHaveBeenCalled()
    expect(verify).not.toHaveBeenCalled()
  })
})

describe("PendingActionQueue", () => {
  it("cancels only requests involving a tenant whose plan expired", () => {
    const { queue } = queueWith()
    const cross = enqueue(queue, plan({ mcpTargetTenant: TENANT_B })).mcpAction
    const local = enqueue(queue).mcpAction
    const backup = queue.enqueueBackup({ mcpBackupTenant: TENANT_B, mcpClientLabel: "Client", mcpTenantLabel: "B" })
    queue.retainTenants(id => id === TENANT_A)
    expect(cross.mcpStatus).toBe("cancelled")
    expect(backup.mcpStatus).toBe("cancelled")
    expect(queue.listPending()).toEqual([local])
  })

  it("invalidates unused previews and pending actions on either side of a sign-out", () => {
    const { queue } = queueWith()
    const preview = queue.createPreview(plan({ mcpTargetTenant: TENANT_B }))
    const cross = enqueue(queue, plan({ mcpTargetTenant: TENANT_B })).mcpAction
    const restore = enqueue(queue).mcpAction
    const backup = queue.enqueueBackup({ mcpBackupTenant: TENANT_B, mcpClientLabel: "Client", mcpTenantLabel: "B" })
    queue.tenantSignedOut(TENANT_B.toUpperCase())
    expect(queue.previewByRef(preview.mcpPreviewRef)).toBeUndefined()
    expect(cross.mcpStatus).toBe("cancelled")
    expect(backup.mcpStatus).toBe("cancelled")
    expect(queue.listPending()).toEqual([restore])
    // Reusing the consumed preview cannot request another approval.
    expect(queue.enqueueRestore(cross.mcpPreviewRef!, { mcpClientLabel: "Client", mcpTenantLabel: "A" })).toMatchObject({
      mcpDuplicate: true, mcpAction: { mcpStatus: "cancelled" },
    })
    const from = queue.createPreview(plan({ mcpTargetTenant: TENANT_B }))
    queue.tenantSignedOut(TENANT_A)
    expect(queue.previewByRef(from.mcpPreviewRef)).toBeUndefined()
    expect(queue.listPending()).toHaveLength(0)
  })

  it("binds the full plan into the hash so any tampered field changes it", () => {
    const base = mcpComputePlanHash(plan(), 42)
    expect(mcpComputePlanHash(plan(), 42)).toBe(base)
    expect(mcpComputePlanHash(plan({ mcpModeName: "copy" }), 42)).not.toBe(base)
    expect(mcpComputePlanHash(plan({ mcpTargetTenant: TENANT_B }), 42)).not.toBe(base)
    expect(mcpComputePlanHash(plan({ mcpWithAssignments: true }), 42)).not.toBe(base)
    expect(mcpComputePlanHash(plan(), 43)).not.toBe(base)
    const drifted = plan()
    drifted.mcpItems[0]!.mcpLiveHash = "b".repeat(64)
    expect(mcpComputePlanHash(drifted, 42)).not.toBe(base)
  })

  it("approves atomically and runs the executor once", async () => {
    const execute = vi.fn(async (): Promise<McpActionExecResult> => ({ mcpStatus: "partial", mcpResults: [] }))
    const { queue } = queueWith(undefined, execute)
    const { mcpAction } = enqueue(queue)
    await queue.approve(mcpAction.mcpActionRef, mcpAction.mcpPlanHash)
    const settled = await queue.waitForSettle(mcpAction.mcpActionRef, 1_000)
    expect(settled.mcpStatus).toBe("partial")
    expect(execute).toHaveBeenCalledTimes(1)
    await expect(queue.approve(mcpAction.mcpActionRef, mcpAction.mcpPlanHash)).rejects.toThrow(/no longer waiting/)
  })

  it("denies, cancels and expires into the activity feed only", async () => {
    const { queue, activity } = queueWith()
    const denied = enqueue(queue).mcpAction
    queue.deny(denied.mcpActionRef, denied.mcpPlanHash)
    expect(denied.mcpStatus).toBe("denied")
    const cancelled = enqueue(queue).mcpAction
    expect(queue.cancel(cancelled.mcpActionRef)).toBe(true)
    expect(cancelled.mcpStatus).toBe("cancelled")
    const expired = enqueue(queue).mcpAction
    expect(queue.expireNow(expired.mcpActionRef)).toBe(true)
    expect(expired.mcpStatus).toBe("expired")
    expect(activity.map(a => a.status)).toEqual(["denied", "cancelled", "expired"])
  })

  it("rejects a tampered planHash on approve and deny", () => {
    const { queue } = queueWith()
    const { mcpAction } = enqueue(queue)
    expect(() => queue.deny(mcpAction.mcpActionRef, "0".repeat(64))).toThrow(/no longer matches/)
    return expect(queue.approve(mcpAction.mcpActionRef, "0".repeat(64))).rejects.toThrow(/no longer matches/)
  })

  it("returns the existing action for a duplicate previewId", () => {
    const { queue } = queueWith()
    const record = queue.createPreview(plan())
    const first = queue.enqueueRestore(record.mcpPreviewRef, { mcpClientLabel: "A", mcpTenantLabel: "Lab" })
    const second = queue.enqueueRestore(record.mcpPreviewRef, { mcpClientLabel: "B", mcpTenantLabel: "Lab" })
    expect(first.mcpDuplicate).toBe(false)
    expect(second.mcpDuplicate).toBe(true)
    expect(second.mcpAction.mcpActionRef).toBe(first.mcpAction.mcpActionRef)
    expect(queue.listPending()).toHaveLength(1)
  })

  it("caps pending actions and items per restore", () => {
    const { queue } = queueWith()
    expect(() => queue.createPreview(plan({ mcpItems: Array.from({ length: 11 }, (_, i) => ({ ...plan().mcpItems[0]!, mcpItemRef: `p-${i}` })) }))).toThrow(/Too many items/)
    for (let i = 0; i < MCP_MAX_PENDING; i++) enqueue(queue)
    expect(() => enqueue(queue)).toThrow(/Too many MCP actions/)
  })

  it("expires previews after 10 minutes and pending approvals after 5", () => {
    let now = 1_000_000
    const { queue } = queueWith(() => now)
    const record = queue.createPreview(plan())
    now += 10 * 60_000 + 1
    expect(queue.previewByRef(record.mcpPreviewRef)).toBeUndefined()
    now = 1_000_000
    const { mcpAction } = enqueue(queue)
    now += 5 * 60_000 + 1
    expect(queue.getAction(mcpAction.mcpActionRef)?.mcpStatus).toBe("expired")
  })

  it("blocks approval while the disclaimer gate applies (428)", async () => {
    const { queue } = queueWith()
    const { mcpAction } = enqueue(queue, plan({ mcpDisclaimerRequired: true }))
    await expect(queue.approve(mcpAction.mcpActionRef, mcpAction.mcpPlanHash)).rejects.toThrow(/disclaimer/)
    queue.refreshGates(mcpAction.mcpActionRef, { mcpDisclaimerRequired: false, mcpMissingScopes: [] })
    await queue.approve(mcpAction.mcpActionRef, mcpAction.mcpPlanHash)
    expect((await queue.waitForSettle(mcpAction.mcpActionRef, 1_000)).mcpStatus).toBe("completed")
  })

  it("serializes approved writes per tenant with the write mutex", async () => {
    const order: string[] = []
    let releaseFirst!: () => void
    const gate = new Promise<void>(resolve => { releaseFirst = resolve })
    const { queue } = queueWith(undefined, async (a) => {
      order.push(`start:${a.mcpActionRef.slice(0, 4)}`)
      if (order.length === 1) await gate
      order.push(`end:${a.mcpActionRef.slice(0, 4)}`)
      return { mcpStatus: "completed" }
    })
    const first = enqueue(queue).mcpAction
    const second = enqueue(queue).mcpAction
    await queue.approve(first.mcpActionRef, first.mcpPlanHash)
    await queue.approve(second.mcpActionRef, second.mcpPlanHash)
    await new Promise(r => setTimeout(r, 20))
    expect(order).toHaveLength(1)
    expect(queue.tenantLockHeld(TENANT_A)).toBe(true)
    releaseFirst()
    await queue.waitForSettle(second.mcpActionRef, 2_000)
    expect(order.map(o => o.split(":")[0])).toEqual(["start", "end", "start", "end"])
    expect(queue.tenantLockHeld(TENANT_A)).toBe(false)
  })

  it("refuses approval after guarded actions are switched off and cancels the action", async () => {
    const execute = vi.fn(async (): Promise<McpActionExecResult> => ({ mcpStatus: "completed" }))
    const { queue } = queueWith(undefined, execute)
    let guarded = true
    queue.setMcpGuardedCheck(() => guarded)
    const { mcpAction } = enqueue(queue)
    guarded = false
    await expect(queue.approve(mcpAction.mcpActionRef, mcpAction.mcpPlanHash)).rejects.toThrow(/Guarded actions are off/)
    expect(mcpAction.mcpStatus).toBe("cancelled")
    expect(execute).not.toHaveBeenCalled()
  })

  it("cancelAllPending cancels every waiting approval", () => {
    const { queue } = queueWith()
    const first = enqueue(queue).mcpAction
    const second = enqueue(queue).mcpAction
    queue.cancelAllPending()
    expect(first.mcpStatus).toBe("cancelled")
    expect(second.mcpStatus).toBe("cancelled")
    expect(queue.listPending()).toHaveLength(0)
  })

  it("refuses approval when stored plan data no longer recomputes to the plan hash", async () => {
    const execute = vi.fn(async (): Promise<McpActionExecResult> => ({ mcpStatus: "completed" }))
    const { queue } = queueWith(undefined, execute)
    const { mcpAction } = enqueue(queue)
    mcpAction.mcpPlanData!.mcpItems[0]!.mcpLiveHash = "b".repeat(64)
    await expect(queue.approve(mcpAction.mcpActionRef, mcpAction.mcpPlanHash)).rejects.toThrow(/no longer matches/)
    expect(mcpAction.mcpStatus).toBe("pending_approval")
    expect(execute).not.toHaveBeenCalled()
  })

  it("blocks approval while Graph scopes are missing until gates are refreshed", async () => {
    const { queue } = queueWith()
    const { mcpAction } = enqueue(queue, plan({ mcpMissingScopes: ["DeviceManagementConfiguration.ReadWrite.All"] }))
    await expect(queue.approve(mcpAction.mcpActionRef, mcpAction.mcpPlanHash)).rejects.toThrow(/Graph permissions/)
    queue.refreshGates(mcpAction.mcpActionRef, { mcpDisclaimerRequired: false, mcpMissingScopes: [] })
    await queue.approve(mcpAction.mcpActionRef, mcpAction.mcpPlanHash)
    expect((await queue.waitForSettle(mcpAction.mcpActionRef, 1_000)).mcpStatus).toBe("completed")
  })

  it("stops progress ticks and ignores a late abort after the settle timeout", async () => {
    vi.useFakeTimers()
    try {
      const { queue } = queueWith()
      const { mcpAction } = enqueue(queue)
      const onTick = vi.fn()
      const controller = new AbortController()
      const waiting = queue.waitForSettle(mcpAction.mcpActionRef, 12_000, controller.signal, onTick)
      await vi.advanceTimersByTimeAsync(12_000)
      const settled = await waiting
      expect(settled.mcpStatus).toBe("pending_approval")
      const ticksAtTimeout = onTick.mock.calls.length
      expect(ticksAtTimeout).toBeGreaterThan(0)
      controller.abort()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(onTick.mock.calls.length).toBe(ticksAtTimeout)
      expect(mcpAction.mcpStatus).toBe("pending_approval")
    } finally {
      vi.useRealTimers()
    }
  })

  it("cancels a pending action when the client aborts the wait", async () => {
    const { queue, activity } = queueWith()
    const { mcpAction } = enqueue(queue)
    const controller = new AbortController()
    const waiting = queue.waitForSettle(mcpAction.mcpActionRef, 5_000, controller.signal)
    controller.abort()
    const settled = await waiting
    expect(settled.mcpStatus).toBe("cancelled")
    expect(activity.map(a => a.status)).toEqual(["cancelled"])
  })
})

describe("queued approval boundaries", () => {
  it.each(["expiry", "disable", "stop auto-allow"])("rechecks %s after waiting behind an in-flight write", async reason => {
    let now = 0, enabled = true, autoAllow = true
    let finish!: () => void
    const inFlight = new Promise<void>(resolve => { finish = resolve })
    const execute = vi.fn(async (): Promise<McpActionExecResult> => {
      await inFlight
      return { mcpStatus: "completed" }
    })
    const { queue } = queueWith(() => now, execute)
    queue.setMcpGuardedCheck(auto => enabled && (!auto || autoAllow))
    const first = enqueue(queue).mcpAction
    await queue.approve(first.mcpActionRef, first.mcpPlanHash)
    const second = queue.enqueueBackup({ mcpAutoApproved: true, mcpBackupTenant: TENANT_A, mcpClientLabel: "Client", mcpTenantLabel: "A" })
    const waiting = queue.executeImmediately(second)
    if (reason === "expiry") now = second.mcpExpiresAt
    if (reason === "disable") enabled = false
    if (reason === "stop auto-allow") autoAllow = false
    finish()
    await waiting
    expect(second.mcpStatus).toBe(reason === "expiry" ? "expired" : "cancelled")
    expect(execute).toHaveBeenCalledTimes(1)
    expect(first.mcpStatus).toBe("completed")
    expect(queue.tenantLockHeld(TENANT_A)).toBe(false)
  })

  it("limits the approval window to the remaining preview lifetime", async () => {
    let now = 0
    const { queue } = queueWith(() => now)
    const preview = queue.createPreview(plan())
    now = preview.mcpExpiresAt - 100
    const { mcpAction } = queue.enqueueRestore(preview.mcpPreviewRef, { mcpClientLabel: "Client", mcpTenantLabel: "A" })
    expect(mcpAction.mcpExpiresAt).toBe(preview.mcpExpiresAt)
    now += 101
    await expect(queue.approve(mcpAction.mcpActionRef, mcpAction.mcpPlanHash)).rejects.toThrow("expired")
    expect(mcpAction.mcpStatus).toBe("expired")
  })
})
