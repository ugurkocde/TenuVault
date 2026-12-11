import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ apiRoutes, readBody, accounts: [account] }) {
  const reviewAt = "2026-12-09T08:00:00.000Z"
  const oldEvidence = "2026-11-28T07:00:00.000Z"
  const counts = { critical: 1, high: 1, medium: 2, low: 0, unknown: 0 }
  const findings = [
    {
      key: "backup-stale", check: "backup-stale", severity: "critical", family: "backup", observedAt: oldEvidence,
      title: "Backup overdue", reason: "The last complete backup is past the 72-hour threshold.",
      owner: "Demo Backup Team", link: "/portal/backup?tab=backup",
    },
    {
      key: "upgrade-pending", check: "pending-upgrade", severity: "medium", family: "signals", observedAt: reviewAt,
      title: "Baseline upgrade awaiting review", reason: "A saved comparison has a conflict to resolve.",
      owner: "Demo Deployment Team", link: "/portal/changes/baseline-upgrades",
    },
    {
      key: "hygiene-open", check: "hygiene-finding", severity: "medium", family: "signals", observedAt: oldEvidence,
      title: "Open definite hygiene finding", reason: "An unassigned policy was found in the prior scan.",
      owner: "Demo Workplace Team", link: "/portal/governance/hygiene",
    },
    {
      key: "deviation-expired", check: "expired-deviation", severity: "high", family: "signals", observedAt: reviewAt,
      title: "Accepted deviation has expired", reason: "The temporary rollout exception needs a new decision.",
      owner: "Demo Change Reviewer", link: "/portal/governance/deviations",
    },
  ].map(item => ({
    ...item, id: "demo-" + item.key, state: "open", firstSeenAt: reviewAt, lastSeenAt: reviewAt,
    evidenceAt: item.observedAt, resolvedAt: null, occurrence: 1, acknowledgedAt: null, acknowledgedBy: null, history: [],
  }))
  const lastRun = {
    id: "demo-health-review", status: "completed", summary: "Found four items that need attention.",
    startedAt: "2026-12-09T07:59:50.000Z", finishedAt: reviewAt, trigger: "scheduled", missedWindows: 0,
    checks: [
      { family: "backup", evaluated: true, detail: "Read the saved backup inventory." },
      { family: "signals", evaluated: true, detail: "Read recorded work signals." },
    ],
    counts, deliveries: [],
  }
  const savedTest = { at: reviewAt, ok: true, attempts: 1, status: 204, error: null, test: true, findings: 0 }
  const endpoint = {
    id: "demo-health-webhook", title: "Demo operations webhook", kind: "webhook", enabled: true,
    url: "https://hooks.contoso.example/health", minSeverity: "medium", headerName: null, hasSecretHeader: false,
    includeTenantName: false, includeIdentifiers: false, lastDelivery: savedTest, deliveries: [savedTest],
  }
  const status = {
    lastRun, counts, endpoints: [endpoint],
    schedule: { enabled: true, intervalHours: 24, lastReviewAt: reviewAt, lastAttemptAt: reviewAt, lastOutcome: "completed", nextDueAt: "2026-12-10T08:00:00.000Z" },
    readiness: { state: "ready", message: "Ready to review on this computer.", signedIn: true, licensed: true, note: "The desktop reviews when it is running and signed in." },
    thresholds: { backupWarningHours: 36, backupCriticalHours: 72 },
  }
  apiRoutes["/api/health-review"] = request => {
    const body = readBody(request)
    if (body.tenantId !== account.tenantId) throw new Error("Unknown demo health review tenant.")
    switch (body.action) {
      case "get-status": return status
      case "list-findings": return { findings }
      case "preview-payload":
        if (body.endpointId !== endpoint.id) throw new Error("Unknown demo health endpoint.")
        return { kind: "webhook", body: JSON.stringify({
          schema: "tenuvault.health-review.v1", test: false, generatedAt: reviewAt, tenant: {},
          review: { reviewedAt: reviewAt, status: lastRun.status }, counts,
          findings: findings.map(({ key, check, severity, state, firstSeenAt, lastSeenAt, evidenceAt }) =>
            ({ key, check, severity, state, firstSeenAt, lastSeenAt, evidenceAt })),
        }, null, 2) }
      default: throw new Error("Unexpected demo health review action.")
    }
  }
}

export function loadHealthReviewFixture() {
  return loadBatch4Fixture("/portal/operations/health-review", customize)
}
