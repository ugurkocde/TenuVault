import { createHash, randomUUID, timingSafeEqual } from "node:crypto"

export const MCP_PREVIEW_TTL_MS = 10 * 60_000
export const MCP_APPROVAL_TTL_MS = 5 * 60_000
export const MCP_MAX_PENDING = 5
export const MCP_MAX_RESTORE_ITEMS = 10
export const MCP_SYNC_WAIT_MS = 45_000

export type McpActionKind = "restore" | "backup"
export type McpActionStatus =
  | "pending_approval" | "executing" | "denied" | "expired" | "cancelled"
  | "completed" | "partial" | "awaiting_intune_approval" | "failed"
export type McpPreviewOutcome = "create_copy" | "update_in_place" | "recreate" | "skip_unchanged" | "blocked"

export interface McpPreviewPlanItem {
  mcpFolderName: string
  mcpItemRef: string
  mcpManifestPath: string
  mcpFingerprint: string
  mcpDisplayName: string
  mcpPredicted: McpPreviewOutcome
  mcpBlocker?: string
  mcpLiveHash: string | null
  mcpDiffSummary: string[]
  mcpGuardedRunId?: string
  mcpReviewFingerprint?: string
}

export interface McpPreviewPlan {
  mcpSourceTenant: string
  mcpTargetTenant: string
  mcpStorageAccount: string
  mcpBackupRef: string
  mcpOwnerVerified: boolean
  mcpModeName: "copy" | "replace"
  mcpWithAssignments: boolean
  mcpItems: McpPreviewPlanItem[]
  mcpDependencyMappings: Array<{ folder: string; sourceId: string; targetId: string }>
  mcpDisclaimerRequired: boolean
  mcpMissingScopes: string[]
  mcpPlanNote?: string
}

export interface McpPreviewRecord {
  mcpPreviewRef: string
  mcpPlanData: McpPreviewPlan
  mcpPlanHash: string
  mcpExpiresAt: number
  mcpUsedByAction?: string
}

export interface McpActionItemResult {
  mcpFolderName: string
  mcpItemRef: string
  mcpOutcome: "created" | "updated" | "unchanged" | "skipped" | "skipped_drifted" | "failed" | "awaiting_intune_approval"
  mcpApprovalRef?: string
  mcpMessage?: string
}

export interface McpActionExecResult {
  mcpStatus: "completed" | "partial" | "awaiting_intune_approval" | "failed"
  mcpResults?: McpActionItemResult[]
  mcpApprovalRef?: string
  mcpBackupJobRef?: string
  mcpMessage?: string
}

export interface McpPendingAction {
  mcpActionRef: string
  mcpKind: McpActionKind
  mcpStatus: McpActionStatus
  mcpCreatedAt: number
  mcpExpiresAt: number
  /** Preview expiry bound into the plan hash, kept so approve can recompute it. */
  mcpPreviewExpiresAt?: number
  mcpClientLabel: string
  mcpNoteText?: string
  mcpPlanHash?: string
  mcpPreviewRef?: string
  mcpPlanData?: McpPreviewPlan
  mcpBackupTenant?: string
  mcpBackupExcluded?: string[]
  mcpBackupRetryOf?: string
  mcpBackupStorage?: string
  mcpTenantLabel: string
  mcpTargetLabel?: string
  mcpDisclaimerRequired: boolean
  mcpMissingScopes: string[]
  mcpRequiresUserAction?: "disclaimer_required" | "consent_scopes" | "sign_in"
  mcpSourceTenant: string
  mcpResult?: McpActionExecResult
  mcpSettled?: Promise<McpPendingAction>
  mcpSettle?: (action: McpPendingAction) => void
  mcpTimer?: ReturnType<typeof setTimeout>
}

/** Stable JSON for hashing: sorted object keys, arrays keep order. */
export function mcpStableJson(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (Array.isArray(value)) return `[${value.map(mcpStableJson).join(",")}]`
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort()
    return `{${keys.map(k => `${JSON.stringify(k)}:${mcpStableJson((value as Record<string, unknown>)[k])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

export function mcpSha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** §4 safeguard 2: hash binds every field that must not change between preview and approve. */
export function mcpComputePlanHash(mcpPlanData: McpPreviewPlan, mcpExpiresAt: number): string {
  return mcpSha256(mcpStableJson({
    tenantId: mcpPlanData.mcpSourceTenant,
    targetTenantId: mcpPlanData.mcpTargetTenant,
    storageAccountName: mcpPlanData.mcpStorageAccount,
    backupId: mcpPlanData.mcpBackupRef,
    ownerVerified: mcpPlanData.mcpOwnerVerified,
    items: mcpPlanData.mcpItems.map(i => ({
      manifestPath: i.mcpManifestPath, itemId: i.mcpItemRef, fingerprint: i.mcpFingerprint,
      resolvedDependencyMappings: mcpPlanData.mcpDependencyMappings, guardedRunId: i.mcpGuardedRunId ?? null,
    })),
    mode: mcpPlanData.mcpModeName,
    includeAssignments: mcpPlanData.mcpWithAssignments,
    expiresAt: mcpExpiresAt,
    liveStateHashes: Object.fromEntries(mcpPlanData.mcpItems.map(i => [i.mcpManifestPath, i.mcpLiveHash])),
    guardedRunId: mcpPlanData.mcpItems.length === 1 ? mcpPlanData.mcpItems[0]!.mcpGuardedRunId ?? null : null,
  }))
}

export function mcpHashMatches(a: string, b: string): boolean {
  const ba = Buffer.from(a), bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

export interface McpQueueHooks {
  mcpExecute?: (action: McpPendingAction) => Promise<McpActionExecResult>
  mcpNotify?: (actions: McpPendingAction[]) => void
  mcpActivity?: (action: McpPendingAction, status: string) => void
  /** Guarded actions may execute only while MCP is enabled in guarded-actions mode. */
  mcpCanExecuteGuarded?: () => boolean
}

export class PendingActionQueue {
  private mcpPreviews = new Map<string, McpPreviewRecord>()
  private mcpActions = new Map<string, McpPendingAction>()
  private mcpTenantLocks = new Set<string>()
  private mcpWaiters: Array<{ mcpTenantKey: string; mcpActionRef: string; mcpResolve: () => void }> = []

  constructor(private mcpHooks: McpQueueHooks = {}, private mcpNow: () => number = Date.now) {}

  setHooks(mcpHooks: McpQueueHooks): void { this.mcpHooks = mcpHooks }

  setMcpGuardedCheck(mcpCanExecuteGuarded: () => boolean): void {
    this.mcpHooks = { ...this.mcpHooks, mcpCanExecuteGuarded }
  }

  private mcpPrunePreviews(): void {
    const now = this.mcpNow()
    for (const [k, v] of this.mcpPreviews) if (v.mcpExpiresAt <= now && !v.mcpUsedByAction) this.mcpPreviews.delete(k)
  }

  createPreview(mcpPlanData: McpPreviewPlan): McpPreviewRecord {
    this.mcpPrunePreviews()
    if (mcpPlanData.mcpItems.length > MCP_MAX_RESTORE_ITEMS) throw new Error("Too many items in one restore preview.")
    if (mcpPlanData.mcpItems.length === 0) throw new Error("No items in restore preview.")
    const mcpExpiresAt = this.mcpNow() + MCP_PREVIEW_TTL_MS
    const record: McpPreviewRecord = {
      mcpPreviewRef: randomUUID(), mcpPlanData,
      mcpPlanHash: mcpComputePlanHash(mcpPlanData, mcpExpiresAt), mcpExpiresAt,
    }
    this.mcpPreviews.set(record.mcpPreviewRef, record)
    return record
  }

  previewByRef(mcpPreviewRef: string): McpPreviewRecord | undefined {
    this.mcpPrunePreviews()
    const r = this.mcpPreviews.get(mcpPreviewRef)
    if (r && r.mcpExpiresAt <= this.mcpNow() && !r.mcpUsedByAction) { this.mcpPreviews.delete(mcpPreviewRef); return undefined }
    return r
  }

  pendingCount(): number {
    let n = 0
    for (const a of this.mcpActions.values()) if (a.mcpStatus === "pending_approval" || a.mcpStatus === "executing") n++
    return n
  }

  enqueueRestore(mcpPreviewRef: string, opts: { mcpClientLabel: string; mcpNoteText?: string; mcpTenantLabel: string; mcpTargetLabel?: string }): { mcpAction: McpPendingAction; mcpDuplicate: boolean } {
    const record = this.previewByRef(mcpPreviewRef)
    if (!record) throw new Error("This restore preview has expired or was not found. Run preview_restore again.")
    if (record.mcpUsedByAction) {
      const existing = this.mcpActions.get(record.mcpUsedByAction)
      if (existing) return { mcpAction: existing, mcpDuplicate: true }
    }
    if (this.pendingCount() >= MCP_MAX_PENDING) throw new Error("Too many MCP actions are waiting. Approve or deny one in TenuVault first.")
    const plan = record.mcpPlanData
    const action = this.mcpNewAction({
      mcpKind: "restore", mcpClientLabel: opts.mcpClientLabel, mcpNoteText: opts.mcpNoteText,
      mcpTenantLabel: opts.mcpTenantLabel, mcpTargetLabel: opts.mcpTargetLabel,
      mcpPlanHash: record.mcpPlanHash, mcpPreviewRef, mcpPlanData: plan, mcpPreviewExpiresAt: record.mcpExpiresAt,
      mcpDisclaimerRequired: plan.mcpDisclaimerRequired, mcpMissingScopes: plan.mcpMissingScopes,
      mcpSourceTenant: plan.mcpTargetTenant,
    })
    record.mcpUsedByAction = action.mcpActionRef
    return { mcpAction: action, mcpDuplicate: false }
  }

  enqueueBackup(opts: { mcpClientLabel: string; mcpNoteText?: string; mcpTenantLabel: string; mcpBackupTenant: string; mcpBackupExcluded?: string[]; mcpBackupRetryOf?: string; mcpBackupStorage?: string; mcpDisclaimerRequired?: boolean; mcpMissingScopes?: string[] }): McpPendingAction {
    if (this.pendingCount() >= MCP_MAX_PENDING) throw new Error("Too many MCP actions are waiting. Approve or deny one in TenuVault first.")
    return this.mcpNewAction({
      mcpKind: "backup", mcpClientLabel: opts.mcpClientLabel, mcpNoteText: opts.mcpNoteText,
      mcpTenantLabel: opts.mcpTenantLabel, mcpBackupTenant: opts.mcpBackupTenant,
      mcpBackupExcluded: opts.mcpBackupExcluded, mcpBackupRetryOf: opts.mcpBackupRetryOf,
      mcpBackupStorage: opts.mcpBackupStorage,
      mcpDisclaimerRequired: opts.mcpDisclaimerRequired ?? false, mcpMissingScopes: opts.mcpMissingScopes ?? [],
      mcpSourceTenant: opts.mcpBackupTenant,
    })
  }

  private mcpNewAction(partial: Omit<McpPendingAction, "mcpActionRef" | "mcpStatus" | "mcpCreatedAt" | "mcpExpiresAt">): McpPendingAction {
    const now = this.mcpNow()
    let settle!: (a: McpPendingAction) => void
    const action: McpPendingAction = {
      ...partial, mcpActionRef: randomUUID(), mcpStatus: "pending_approval",
      mcpCreatedAt: now, mcpExpiresAt: now + MCP_APPROVAL_TTL_MS,
    }
    action.mcpSettled = new Promise(res => { settle = res })
    action.mcpSettle = settle
    action.mcpTimer = setTimeout(() => { this.mcpTransition(action, "expired") }, MCP_APPROVAL_TTL_MS)
    action.mcpTimer.unref?.()
    this.mcpActions.set(action.mcpActionRef, action)
    this.mcpNotifyRenderer()
    return action
  }

  getAction(mcpActionRef: string): McpPendingAction | undefined {
    const a = this.mcpActions.get(mcpActionRef)
    if (a?.mcpStatus === "pending_approval" && a.mcpExpiresAt <= this.mcpNow()) this.mcpTransition(a, "expired")
    return a
  }

  listPending(): McpPendingAction[] {
    const now = this.mcpNow()
    const out: McpPendingAction[] = []
    for (const a of this.mcpActions.values()) {
      if (a.mcpStatus === "pending_approval" && a.mcpExpiresAt <= now) { this.mcpTransition(a, "expired"); continue }
      if (a.mcpStatus === "pending_approval" || a.mcpStatus === "executing") out.push(a)
    }
    return out.sort((x, y) => x.mcpCreatedAt - y.mcpCreatedAt)
  }

  /** Atomic terminal transition for pending actions. Returns false if already moved. */
  private mcpTransition(action: McpPendingAction, mcpNextStatus: McpActionStatus): boolean {
    if (action.mcpStatus !== "pending_approval") return false
    action.mcpStatus = mcpNextStatus
    if (action.mcpTimer) clearTimeout(action.mcpTimer)
    if (mcpNextStatus !== "executing") {
      this.mcpHooks.mcpActivity?.(action, mcpNextStatus)
      action.mcpSettle?.(action)
    }
    this.mcpNotifyRenderer()
    return true
  }

  deny(mcpActionRef: string, mcpPlanHash?: string): McpPendingAction {
    const action = this.mcpChecked(mcpActionRef, mcpPlanHash)
    if (!this.mcpTransition(action, "denied")) throw new Error("This action is no longer waiting for approval.")
    return action
  }

  cancel(mcpActionRef: string): boolean {
    const action = this.mcpActions.get(mcpActionRef)
    if (!action) return false
    return this.mcpTransition(action, "cancelled")
  }

  cancelAllPending(): void {
    for (const a of this.mcpActions.values()) if (a.mcpStatus === "pending_approval") this.mcpTransition(a, "cancelled")
  }

  expireNow(mcpActionRef: string): boolean {
    const action = this.mcpActions.get(mcpActionRef)
    return action ? this.mcpTransition(action, "expired") : false
  }

  refreshGates(mcpActionRef: string, gates: { mcpDisclaimerRequired: boolean; mcpMissingScopes: string[] }): McpPendingAction {
    const action = this.mcpActions.get(mcpActionRef)
    if (!action) throw new Error("This action was not found.")
    action.mcpDisclaimerRequired = gates.mcpDisclaimerRequired
    action.mcpMissingScopes = gates.mcpMissingScopes
    action.mcpRequiresUserAction = gates.mcpDisclaimerRequired ? "disclaimer_required"
      : gates.mcpMissingScopes.length ? "consent_scopes" : undefined
    this.mcpNotifyRenderer()
    return action
  }

  private mcpChecked(mcpActionRef: string, mcpPlanHash?: string): McpPendingAction {
    const action = this.mcpActions.get(mcpActionRef)
    if (!action) throw new Error("This action was not found.")
    if (action.mcpPlanHash) {
      if (!mcpPlanHash || !mcpHashMatches(action.mcpPlanHash, mcpPlanHash)) throw new Error("This approval no longer matches the preview. Run preview_restore again.")
    }
    return action
  }

  private mcpGuardedOff(): boolean {
    return this.mcpHooks.mcpCanExecuteGuarded !== undefined && !this.mcpHooks.mcpCanExecuteGuarded()
  }

  async approve(mcpActionRef: string, mcpPlanHash?: string): Promise<McpPendingAction> {
    const action = this.mcpChecked(mcpActionRef, mcpPlanHash)
    if (this.mcpGuardedOff()) {
      this.mcpTransition(action, "cancelled")
      throw new Error("Guarded actions are off. Enable them on the MCP screen in TenuVault first.")
    }
    if (action.mcpPlanData) {
      const mcpPreviewExpiry = action.mcpPreviewExpiresAt
        ?? (action.mcpPreviewRef ? this.mcpPreviews.get(action.mcpPreviewRef)?.mcpExpiresAt : undefined)
      if (mcpPreviewExpiry !== undefined) {
        const mcpRecomputedHash = mcpComputePlanHash(action.mcpPlanData, mcpPreviewExpiry)
        if (!action.mcpPlanHash || !mcpHashMatches(mcpRecomputedHash, action.mcpPlanHash)
          || !mcpPlanHash || !mcpHashMatches(mcpRecomputedHash, mcpPlanHash)) {
          throw new Error("This approval no longer matches the preview. Run preview_restore again.")
        }
      }
    }
    if (action.mcpExpiresAt <= this.mcpNow()) { this.mcpTransition(action, "expired"); throw new Error("This approval has expired.") }
    if (action.mcpDisclaimerRequired) throw new Error("Accept the tenant disclaimer before approving this change.")
    if (action.mcpMissingScopes.length) throw new Error("Grant the listed Microsoft Graph permissions before approving this change.")
    if (!this.mcpTransition(action, "executing")) throw new Error("This action is no longer waiting for approval.")
    void this.mcpRunExecution(action)
    return action
  }

  /** Auto-approved execution (start_backup auto-allow). */
  async executeImmediately(action: McpPendingAction): Promise<McpPendingAction> {
    if (this.mcpGuardedOff()) { this.mcpTransition(action, "cancelled"); return action }
    if (!this.mcpTransition(action, "executing")) return action
    await this.mcpRunExecution(action)
    return action
  }

  private async mcpAcquireTenantLock(mcpTenantKey: string, mcpActionRef: string): Promise<void> {
    if (!this.mcpTenantLocks.has(mcpTenantKey)) { this.mcpTenantLocks.add(mcpTenantKey); return }
    await new Promise<void>(resolve => this.mcpWaiters.push({ mcpTenantKey, mcpActionRef, mcpResolve: resolve }))
    this.mcpTenantLocks.add(mcpTenantKey)
  }

  private mcpReleaseTenantLock(mcpTenantKey: string): void {
    this.mcpTenantLocks.delete(mcpTenantKey)
    const idx = this.mcpWaiters.findIndex(w => w.mcpTenantKey === mcpTenantKey)
    if (idx >= 0) this.mcpWaiters.splice(idx, 1)[0]!.mcpResolve()
  }

  tenantLockHeld(mcpTenantKey: string): boolean { return this.mcpTenantLocks.has(mcpTenantKey.toLowerCase()) }

  private async mcpRunExecution(action: McpPendingAction): Promise<void> {
    const mcpTenantKey = action.mcpSourceTenant.toLowerCase()
    await this.mcpAcquireTenantLock(mcpTenantKey, action.mcpActionRef)
    try {
      const result = await this.mcpHooks.mcpExecute?.(action)
        ?? { mcpStatus: "failed" as const, mcpMessage: "No executor is available." }
      action.mcpResult = result
      action.mcpStatus = result.mcpStatus
    } catch {
      action.mcpResult = { mcpStatus: "failed", mcpMessage: "The action could not be completed." }
      action.mcpStatus = "failed"
    } finally {
      this.mcpReleaseTenantLock(mcpTenantKey)
      action.mcpSettle?.(action)
      this.mcpNotifyRenderer()
    }
  }

  /** Waits up to timeout for the action to leave pending/executing-to-final; returns current state. */
  async waitForSettle(mcpActionRef: string, mcpTimeoutMs: number = MCP_SYNC_WAIT_MS, mcpSignal?: AbortSignal,
    onTick?: (action: McpPendingAction, mcpElapsedMs: number) => void): Promise<McpPendingAction> {
    const action = this.mcpActions.get(mcpActionRef)
    if (!action) throw new Error("This action was not found.")
    if (["completed", "partial", "awaiting_intune_approval", "failed", "denied", "expired", "cancelled"].includes(action.mcpStatus)) return action
    const start = this.mcpNow()
    await new Promise<void>(resolve => {
      if (mcpSignal?.aborted) { this.mcpTransition(action, "cancelled"); resolve(); return }
      let mcpCleanedUp = false
      const cleanup = () => {
        if (mcpCleanedUp) return
        mcpCleanedUp = true
        clearTimeout(timer)
        if (ticker) clearInterval(ticker)
        mcpSignal?.removeEventListener("abort", onAbort)
      }
      const timer = setTimeout(() => { cleanup(); resolve() }, mcpTimeoutMs)
      timer.unref?.()
      const ticker = onTick ? setInterval(() => onTick(action, this.mcpNow() - start), 5_000) : undefined
      ticker?.unref?.()
      const onAbort = () => { cleanup(); this.mcpTransition(action, "cancelled"); resolve() }
      mcpSignal?.addEventListener("abort", onAbort, { once: true })
      void action.mcpSettled!.finally(() => { cleanup(); resolve() })
    })
    return action
  }

  private mcpNotifyRenderer(): void {
    try { this.mcpHooks.mcpNotify?.(this.listPending()) } catch { /* renderer may be gone */ }
  }

  dispose(): void {
    for (const a of this.mcpActions.values()) if (a.mcpTimer) clearTimeout(a.mcpTimer)
  }
}
