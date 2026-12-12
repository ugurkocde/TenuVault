import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ ipcHandlers, apiRoutes, readBody, accounts: [account] }) {
  const { tenantId } = account
  const health = /** @type {Record<string, unknown>} */ (ipcHandlers["health:check"]())
  ipcHandlers["health:check"] = () => ({ ...health, granted: ["DeviceManagementConfiguration.ReadWrite.All"] })
  const createdAt = "2026-12-09T08:00:00.000Z"
  const policyName = "Windows device restrictions"
  const policyKey = "demo-device-restrictions"
  const folder = "ConfigurationPolicies"
  const objectId = "demo-managed-policy"
  const install = {
    id: "demo-baseline-install", kind: "install", status: "tracked",
    origin: { type: "quickstart", runId: "demo-baseline-deploy" },
    platform: "windows", reference: "Windows baseline 1.2",
    summary: "One Settings Catalog policy with a recorded installed version.",
    customizationVersion: 2,
    latestKnownRelease: { reference: "Windows baseline 1.3", tag: "v1.3", checkedAt: createdAt },
  }
  const comparedSettings = [
    { key: "Screen lock timeout", kind: "conflict", needsResolution: true, base: "15", local: "30", upstream: "10", note: "The tenant and the new release changed the same value." },
    { key: "Restart grace period", kind: "local-kept", needsResolution: false, base: "60", local: "90", upstream: "60", note: "The new release keeps the installed value, so the tenant override stays." },
    { key: "Scan interval", kind: "upstream-changed", needsResolution: false, base: "12", local: "12", upstream: "8", note: "Only the new release changed this value." },
  ]
  const policy = {
    key: policyKey, name: policyName, kind: "matched", mode: "three-way", objectId,
    localHash: "a".repeat(64), blockers: [], documented: ["Restart grace period"],
    previous: { sourceId: "demo-baseline-source", objectId },
    resolutions: {}, unresolved: 1, batch: null, outcome: null,
  }
  const pending = {
    id: "demo-upgrade-review", title: "Windows baseline 1.3 review", status: "review", mode: "three-way",
    installId: install.id, summary: "One conflicting edit to resolve before creating a change set.",
    comparedAt: createdAt, customizationVersionFrom: 2, customizationVersionTo: null,
    unresolved: 1, policies: [policy], batches: [],
  }
  const verifiedAt = "2026-12-08T08:30:00.000Z"
  const operation = { key: policyKey, folder, name: policyName, action: "update", targetId: objectId,
    diff: [{ path: "Scan interval", change: "changed", before: "12", after: "8" }], diffTruncated: false,
  }
  const reviewed = {
    id: "demo-upgrade-approved-changes", tenantId, kind: "change", status: "approved",
    title: "Approved Windows baseline change set", operations: [operation], results: {},
    createdAt, sourceVersion: "Windows baseline 1.3",
    review: { decision: "approved", reviewer: "Demo Change Reviewer", note: "Reviewed the intended changes.", decidedAt: createdAt },
    preChange: null,
  }
  const ready = {
    ...pending, id: "demo-upgrade-approved", title: "Windows baseline approved example",
    status: "change-set", summary: "A separate saved example ready for the apply confirmation.",
    unresolved: 0, policies: [{ ...policy, unresolved: 0, batch: reviewed.id, resolutions: { "Screen lock timeout": "local" } }],
    batches: [{ changeSetId: reviewed.id, operations: { [policyKey]: operation.key } }],
  }
  const applied = {
    ...pending, id: "demo-upgrade-applied", title: "Windows baseline 1.2 read-back",
    status: "applied", summary: "Stored example: one policy verified by read-back after apply.",
    comparedAt: verifiedAt, customizationVersionFrom: 1, customizationVersionTo: 2, unresolved: 0,
    policies: [{ ...policy, unresolved: 0, outcome: "verified", resolutions: { "Screen lock timeout": "local" } }],
  }
  const verified = {
    ...reviewed, id: "demo-upgrade-verified", title: "Windows baseline read-back results", status: "applied",
    sourceVersion: "Windows baseline 1.2", createdAt: verifiedAt,
    results: { [operation.key]: { status: "verified", message: "Read-back matched the planned settings.", at: verifiedAt } },
    preChange: { backupFolder: "demo-pre-change-backup", capturedAt: verifiedAt, objects: [{ key: policyKey, name: policyName, redacted: false }] },
  }

  // ChangeSetFlow reads the stored restore access when the review is opened.
  apiRoutes["/api/baseline-upgrades"] = request => {
    const body = readBody(request)
    if (body.tenantId !== tenantId) throw new Error("Unknown demo upgrade tenant.")
    if (body.action === "sources") return { runs: [] }
    if (body.action === "list") return { installs: [install], upgrades: [pending, ready, applied] }
    if (body.action === "get") {
      const upgrade = [pending, ready, applied].find(item => item.id === body.id)
      if (upgrade) {
        return {
          upgrade,
          comparison: { policies: [{ key: policyKey, comparison: { settings: comparedSettings, fields: [], blockers: [], counts: { unchanged: 5 } } }] },
          changeSets: upgrade === ready ? [reviewed] : upgrade === applied ? [verified] : [],
        }
      }
    }
    if (body.action === "change-preview" && body.id === ready.id && body.changeSetId === reviewed.id) {
      return {
        contentHash: "b".repeat(64), targetFingerprint: "c".repeat(64), observedAt: createdAt,
        notice: "Simulated target read for this stored approval.",
        operations: [{ ...operation, blockers: [], warnings: [] }],
        blockers: [], irreversible: [], unsupportedRecovery: [], approval: { valid: true },
      }
    }
    throw new Error("Unexpected demo baseline upgrade action.")
  }
}

export function loadBaselineUpgradesFixture() {
  return loadBatch4Fixture("/portal/changes/baseline-upgrades", customize)
}
