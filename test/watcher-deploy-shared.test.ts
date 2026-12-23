import { describe, expect, it } from "vitest"
import {
  armActionAllowed,
  graphRolesFor,
  handoverGate,
  watcherRunbookUpgradeMessage,
  watcherDeployPlanHash,
  watcherGrantSnippet,
  type WatcherDeployPlan,
  type WatcherHandoverEvidence,
} from "../src/shared/notifications/watcher-deploy"

const plan: WatcherDeployPlan = {
  subscriptionId: "22222222-2222-4222-8222-222222222222",
  resourceGroupName: "rg-tenuvault-backups",
  automationAccountName: "aa-tenuvault-notifications",
  storageAccountName: "tvbkp1234567890ab",
  location: "westeurope",
  alertEmail: "ops@contoso.test",
  noFailureAlert: false,
  destinationKinds: ["teams"],
  needsConditionalAccess: true,
  createIfMissing: true,
}

const PRINCIPAL = "33333333-3333-4333-8333-333333333333"
const JOB = "55555555-5555-4555-8555-555555555555"
const SCHEDULED_JOB = "66666666-6666-4666-8666-666666666666"

const ready: WatcherHandoverEvidence = {
  accountExists: true,
  principalId: PRINCIPAL,
  checkedAt: "2026-11-07T10:05:00.000Z",
  identityTenantMatches: true,
  runbookPublished: true,
  runbookVersion: "1.6.0",
  scheduleLinked: true,
  failureAlertOk: true,
  destinationOk: true,
  needsConditionalAccess: true,
  watchConditionalAccess: true,
  needsMassChange: false,
  alertsHash: "abc123",
  alertsWrittenAt: "2026-11-07T10:00:00.000Z",
  heartbeat: { runAt: "2026-11-07T10:02:00.000Z", lastError: null, alertsHash: "abc123", identityPrincipalId: PRINCIPAL, jobId: JOB },
}

describe("watcher deployment plan", () => {
  it("hashes the same plan the same way regardless of key order", () => {
    const reordered = { ...plan, destinationKinds: ["teams"] } as WatcherDeployPlan
    expect(watcherDeployPlanHash(reordered)).toBe(watcherDeployPlanHash(plan))
    expect(watcherDeployPlanHash({ ...plan, location: "northeurope" })).not.toBe(watcherDeployPlanHash(plan))
  })

  it("matches ARM wildcards and lets notActions win", () => {
    const grants = [{ actions: ["Microsoft.Automation/*"], notActions: ["Microsoft.Automation/automationAccounts/jobs/write"], dataActions: [], notDataActions: [] }]
    expect(armActionAllowed(grants, "microsoft.automation/automationaccounts/read")).toBe(true)
    expect(armActionAllowed(grants, "Microsoft.Automation/automationAccounts/jobs/write")).toBe(false)
    expect(armActionAllowed(grants, "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write", true)).toBe(false)
    expect(armActionAllowed([{ actions: [], dataActions: ["Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write"] }], "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write", true)).toBe(true)
    // An exclusion in one role does not cancel another role granting the same action.
    expect(armActionAllowed([
      { actions: ["*"], notActions: ["Microsoft.Authorization/roleAssignments/write"] },
      { actions: ["Microsoft.Authorization/roleAssignments/write"], notActions: [] },
    ], "Microsoft.Authorization/roleAssignments/write")).toBe(true)
  })

  it("only asks for the Graph roles the alerts need", () => {
    expect(graphRolesFor({ conditionalAccess: false, mail: false })).toEqual(["DeviceManagementApps.Read.All"])
    expect(graphRolesFor({ conditionalAccess: true, mail: true })).toEqual(["DeviceManagementApps.Read.All", "AuditLog.Read.All", "Mail.Send"])
  })

  it("builds an admin snippet from GUIDs and the role allowlist only", () => {
    const snippet = watcherGrantSnippet("33333333-3333-4333-8333-333333333333", "11111111-1111-4111-8111-111111111111", ["DeviceManagementApps.Read.All", "AuditLog.Read.All"])
    expect(snippet).toContain("33333333-3333-4333-8333-333333333333")
    expect(snippet).toContain("DeviceManagementApps.Read.All")
    expect(snippet).toContain("https://graph.microsoft.com/beta/servicePrincipals")
    expect(snippet).not.toContain("graph.microsoft.com/v1.0")
    expect(snippet).not.toContain("Mail.Send")
    expect(() => watcherGrantSnippet("x'; Remove-Item", "11111111-1111-4111-8111-111111111111", ["DeviceManagementApps.Read.All"])).toThrow()
    expect(() => watcherGrantSnippet("33333333-3333-4333-8333-333333333333", "11111111-1111-4111-8111-111111111111", ["Directory.ReadWrite.All"])).toThrow()
  })
})

describe("watcher hand-over gate", () => {
  it("opens only for a clean run of the alerts just written", () => {
    expect(handoverGate(ready)).toEqual({ ok: true, missing: [] })
  })

  it("requires runbook 1.9.0 to hand over mass change alerts even when the heartbeat hash matches", () => {
    expect(handoverGate({ ...ready, needsMassChange: true, runbookVersion: "1.8.0" }).missing).toEqual(["runbook-version"])
    expect(handoverGate({ ...ready, needsMassChange: true, runbookVersion: "1.9.0" }).ok).toBe(true)
  })

  it("names the version the gate asks for", () => {
    expect(handoverGate({ ...ready, copiedWebhookSettings: true, runbookVersion: "1.6.0" }).missing).toEqual(["runbook-version"])
    expect(watcherRunbookUpgradeMessage("1.6.0", false, true)).toContain("These alerts need 1.7.0 or later.")
    expect(watcherRunbookUpgradeMessage("1.6.0", true, true)).toContain("These alerts need 1.9.0 or later.")
  })

  it.each([
    ["no account", { accountExists: false }, "account"],
    ["identity in another tenant", { identityTenantMatches: false }, "identity-tenant"],
    ["runbook not published", { runbookPublished: false }, "runbook"],
    ["old runbook", { runbookVersion: "1.5.0" }, "runbook-version"],
    ["no schedule link", { scheduleLinked: false }, "schedule"],
    ["no failure alert", { failureAlertOk: false }, "failure-alert"],
    ["destination not proven", { destinationOk: false }, "destination"],
    ["Conditional Access off in the watcher", { watchConditionalAccess: false }, "conditional-access"],
    ["heartbeat older than the alerts", { heartbeat: { runAt: "2026-11-07T09:59:00.000Z", lastError: null, alertsHash: "abc123" } }, "heartbeat-fresh"],
    ["heartbeat of other alerts", { heartbeat: { runAt: "2026-11-07T10:02:00.000Z", lastError: null, alertsHash: "other" } }, "heartbeat-alerts"],
    ["heartbeat with an error", { heartbeat: { runAt: "2026-11-07T10:02:00.000Z", lastError: "HTTP 403", alertsHash: "abc123" } }, "heartbeat-error"],
  ])("stays shut with %s", (_label, patch, missing) => {
    const gate = handoverGate({ ...ready, ...patch })
    expect(gate.ok).toBe(false)
    expect(gate.missing).toContain(missing)
  })

  it("rejects stale, future, invalid and unattributed heartbeats", () => {
    const heartbeat = ready.heartbeat!
    expect(handoverGate({ ...ready, checkedAt: "2026-11-07T13:03:00.000Z" }).missing).toContain("heartbeat-stale")
    expect(handoverGate({ ...ready, heartbeat: { ...heartbeat, runAt: "2026-11-07T10:20:00.000Z" } }).missing).toContain("heartbeat-stale")
    expect(handoverGate({ ...ready, heartbeat: { ...heartbeat, runAt: "not-a-time" } }).missing).toContain("heartbeat-fresh")
    expect(handoverGate({ ...ready, heartbeat: { ...heartbeat, identityPrincipalId: SCHEDULED_JOB } }).missing).toContain("heartbeat-identity")
  })

  it("only accepts the completed job this setup started as its proof", () => {
    const withJob = { ...ready, jobId: JOB, jobSubmittedAt: "2026-11-07T10:01:00.000Z", jobStatus: "Completed" }
    expect(handoverGate(withJob).ok).toBe(true)
    expect(handoverGate({ ...withJob, jobStatus: "Failed" }).missing).toContain("test-job")
    expect(handoverGate({ ...withJob, heartbeat: { ...ready.heartbeat!, jobId: SCHEDULED_JOB } }).missing).toContain("test-job-run")
    expect(handoverGate({ ...withJob, heartbeat: { ...ready.heartbeat!, runAt: "2026-11-07T10:00:30.000Z" } }).missing).toContain("test-job-run")
  })

  it("does not need Conditional Access in the watcher when no alert reads it", () => {
    expect(handoverGate({ ...ready, needsConditionalAccess: false, watchConditionalAccess: false }).ok).toBe(true)
  })
})
