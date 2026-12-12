import assert from "node:assert/strict"
import test from "node:test"
import { assertAllowedLiveTarget, assertLiveOutcomes, LiveGateError, LIVE_REQUIRED_WRITE_IDS } from "../lib/live-gate.mjs"
import { ACK_MAX_AGE_MS, assertGateAcknowledged, buildPreWriteReport } from "../lib/pre-write-report.mjs"

/** @import { LiveCapturePlan } from "../types.ts" */

const tenant = "00000000-0000-0000-0000-00000000000a"
const destination = "00000000-0000-0000-0000-00000000000b"
const outside = "00000000-0000-0000-0000-00000000000c"
const subscription = "00000000-0000-0000-0000-00000000000d"
const tenants = { AZURE_DEV_TENANT_ID: tenant + ", " + destination }
const azure = { ...tenants, AZURE_DEV_SUBSCRIPTION_ID: subscription }
const observed = { tenantIds: [tenant] }

test("tenant gate normalizes and checks every observed source and destination tenant", () => {
  assert.deepEqual(assertAllowedLiveTarget(tenants, { tenantIds: [tenant.toUpperCase(), " " + destination] }), {
    tenantIds: [tenant, destination], subscriptionId: undefined,
  })
  for (const tenantIds of [[outside], [tenant, outside], [outside, destination]]) {
    assert.throws(() => assertAllowedLiveTarget(tenants, { tenantIds }), { code: "TENANT_NOT_ALLOWED" })
  }
  for (const tenantIds of [[tenant, destination], [destination, tenant], [tenant]]) {
    assert.throws(() => assertAllowedLiveTarget({
      ...tenants, AZURE_FORBID_TENANT_ID: outside + "," + tenant.toUpperCase(),
    }, { tenantIds }), { code: "TENANT_FORBIDDEN" })
  }
  assert.throws(() => assertAllowedLiveTarget({
    ...tenants, AZURE_FORBID_TENANT_ID: outside,
  }, { tenantIds: [outside] }), { code: "TENANT_FORBIDDEN" })
})

test("missing and malformed tenant or allowlist input fails closed", () => {
  for (const AZURE_DEV_TENANT_ID of [undefined, "", "   "]) {
    assert.throws(() => assertAllowedLiveTarget({ AZURE_DEV_TENANT_ID }, observed), {
      name: "LiveGateError", code: "TENANT_ALLOWLIST_MISSING",
    })
  }
  for (const target of [undefined, { tenantIds: [] }, { tenantIds: [tenant, ""] }]) {
    assert.throws(() => assertAllowedLiveTarget(tenants, target), { code: "TARGET_TENANT_MISSING" })
  }
  assert.throws(() => assertAllowedLiveTarget(tenants, { tenantIds: ["invalid"] }), { code: "MALFORMED_GUID" })
  for (const env of [
    { AZURE_DEV_TENANT_ID: tenant + ", " },
    { ...tenants, AZURE_FORBID_TENANT_ID: "invalid" },
    { ...tenants, AZURE_DEV_SUBSCRIPTION_ID: "invalid" },
  ]) {
    assert.throws(() => assertAllowedLiveTarget(env, observed), { code: "MALFORMED_GUID" })
  }
})

test("subscription checks bind a supplied or required subscription to the allowlist", () => {
  assert.deepEqual(assertAllowedLiveTarget(azure, {
    ...observed, subscriptionId: subscription.toUpperCase(),
  }, { requiresSubscription: true }), { ...observed, subscriptionId: subscription })
  assert.deepEqual(assertAllowedLiveTarget(azure, observed), { ...observed, subscriptionId: undefined })
  assert.throws(() => assertAllowedLiveTarget(azure, observed, { requiresSubscription: true }), { code: "TARGET_SUBSCRIPTION_MISSING" })
  assert.throws(() => assertAllowedLiveTarget(tenants, observed, { requiresSubscription: true }), {
    code: "TARGET_SUBSCRIPTION_MISSING",
  })
  assert.throws(() => assertAllowedLiveTarget(azure, { ...observed, subscriptionId: " " }, { requiresSubscription: true }), {
    code: "TARGET_SUBSCRIPTION_MISSING",
  })
  for (const [env, subscriptionId] of /** @type {const} */ ([[azure, outside], [tenants, subscription]])) {
    assert.throws(() => assertAllowedLiveTarget(env, { ...observed, subscriptionId }), {
      code: "SUBSCRIPTION_NOT_ALLOWED",
    })
  }
  assert.throws(() => assertAllowedLiveTarget(azure, { ...observed, subscriptionId: "invalid" }), { code: "MALFORMED_GUID" })
})

const writeScenarios = ["FV-06", "FV-07", "FV-16", "FV-17", "FV-19", "FV-24", "FV-25", "FV-33", "FV-39", "FV-41", "FV-42"]

test("every live-required write ID rejects declared and recorded fixture outcomes", async t => {
  assert.deepEqual([...LIVE_REQUIRED_WRITE_IDS], writeScenarios)
  for (const id of writeScenarios) {
    await t.test(id, () => {
      const fixture = { resultProvenance: "fixture" }
      const simulated = { resultProvenance: "simulated" }
      const live = { resultProvenance: "live" }
      const spec = { id, mode: "hybrid", steps: [live] }
      assert.doesNotThrow(() => assertLiveOutcomes(spec, [live]))
      for (const attempt of [
        () => assertLiveOutcomes({ ...spec, mode: "fixture" }),
        () => assertLiveOutcomes({ ...spec, steps: [fixture] }),
        () => assertLiveOutcomes({ ...spec, steps: [simulated] }),
        () => assertLiveOutcomes({ ...spec, disclosure: { badgeText: "Simulated" } }),
        () => assertLiveOutcomes(spec, [live, fixture]),
        () => assertLiveOutcomes(spec, [simulated]),
        () => assertLiveOutcomes(spec, [{}]),
      ]) {
        assert.throws(attempt, { code: "FIXTURE_OUTCOME_FORBIDDEN" })
      }
    })
  }
  assert.doesNotThrow(() => assertLiveOutcomes({ id: "FV-02", mode: "hybrid" }, [{ resultProvenance: "fixture" }]))
  assert.throws(() => assertLiveOutcomes({
    id: "FV-90", liveRequiredWrite: true, steps: [{ resultProvenance: "fixture" }],
  }), LiveGateError)
})

const now = new Date("2025-01-01T10:00:00.000Z")
const justAfter = new Date(now.getTime() + 1000)
const emailShape = ["operator", "example.invalid"].join("@")

/** @type {LiveCapturePlan} */
const plan = {
  requiresSubscription: true,
  graphDependencies: [{ method: "GET", path: "/organization", apiVersion: "beta" }],
  proposedWrites: ["Create one temporary object " + outside],
  rollbackPlan: ["Restore the prior state"],
  cleanupPlan: ["Remove the object by its exact ID"],
  verificationPlan: ["Review with " + emailShape],
}

function reportInputs() {
  return { scenarioId: "FV-39", machine: "recording-machine", target: { tenantIds: [tenant, destination], subscriptionId: subscription }, plan, now }
}

test("structured reports bind exact targets and plans while Markdown redacts GUIDs and emails", () => {
  const { report, markdown } = buildPreWriteReport(reportInputs())
  assert.equal(report.machine, "recording-machine")
  assert.equal(report.scenarioId, "FV-39")
  assert.deepEqual(report.target, reportInputs().target)
  assert.deepEqual(report.plan, plan)
  assert.notEqual(report.plan, plan)
  assert.match(report.hash, /^[0-9a-f]{64}$/)
  assert.ok(markdown.includes(report.hash))
  for (const label of ["recording-machine", "Proposed writes", "Rollback plan", "Owned-ID cleanup plan", "Verification plan"]) {
    assert.ok(markdown.includes(label))
  }
  for (const sensitive of [tenant, destination, subscription, outside, emailShape]) {
    assert.ok(!markdown.includes(sensitive))
  }
  assert.match(markdown, /\[redacted ID\]/)
  assert.match(markdown, /\[redacted email\]/)
})

test("acknowledgment must bind the issued report, an explicit operator, and a fresh timestamp", () => {
  const { report } = buildPreWriteReport(reportInputs())
  const ack = { reportHash: report.hash, acknowledged: true, acknowledgedBy: "Lab operator", acknowledgedAt: justAfter.toISOString() }
  assert.deepEqual(assertGateAcknowledged(report, ack, { now: justAfter }), {
    acknowledged: true, executionEnabled: false,
  })
  for (const incomplete of [undefined, {}, { ...ack, acknowledged: false }, { ...ack, acknowledgedBy: " " },
    { ...ack, acknowledgedAt: undefined }]) {
    assert.throws(() => assertGateAcknowledged(report, incomplete, { now: justAfter }), { code: "ACK_REQUIRED" })
  }
  const reissued = buildPreWriteReport(reportInputs()).report
  for (const changed of [reissued, { ...report, machine: "other-machine" },
    { ...report, target: { tenantIds: [outside], subscriptionId: subscription } },
    { ...report, plan: { ...report.plan, rollbackPlan: ["Different rollback"] } }]) {
    assert.throws(() => assertGateAcknowledged(changed, ack, { now: justAfter }), { code: "ACK_MISMATCH" })
  }
  assert.throws(() => assertGateAcknowledged(report, { ...ack, reportHash: "0".repeat(64) }, { now: justAfter }), { code: "ACK_MISMATCH" })
  for (const acknowledgedAt of ["invalid", new Date(now.getTime() - 1).toISOString(), new Date(justAfter.getTime() + 1).toISOString()]) {
    assert.throws(() => assertGateAcknowledged(report, { ...ack, acknowledgedAt }, { now: justAfter }), { code: "ACK_STALE" })
  }
  assert.throws(() => assertGateAcknowledged(report, ack, { now: new Date(now.getTime() + ACK_MAX_AGE_MS + 1) }), { code: "ACK_STALE" })
  for (const target of [undefined, { tenantIds: [tenant] }]) {
    const unresolved = buildPreWriteReport({ ...reportInputs(), target }).report
    assert.throws(() => assertGateAcknowledged(unresolved, { ...ack, reportHash: unresolved.hash }, { now: justAfter }), {
      code: "REPORT_TARGET_UNRESOLVED",
    })
  }
})
