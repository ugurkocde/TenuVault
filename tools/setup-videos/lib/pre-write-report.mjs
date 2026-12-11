import { createHash, randomUUID } from "node:crypto"
import { LiveGateError, normalizeGuid } from "./live-gate.mjs"

/** @import { GateAcknowledgment, LiveCapturePlan, ObservedLiveTarget, PreWriteReport } from "../types.ts" */

export const ACK_MAX_AGE_MS = 15 * 60 * 1000

/** @param {Omit<PreWriteReport, "hash">} content */
function hashReport(content) {
  return createHash("sha256").update(JSON.stringify(content)).digest("hex")
}

/** @param {string} text */
function redact(text) {
  // Unlike the export leak scan, the gate report has no exemptions for synthetic IDs or emails.
  return text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "[redacted ID]")
    .replace(/[\p{L}\p{N}.!#$%&'*+/=?^_\x60{|}~-]+@(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+/gu, "[redacted email]")
    .replace(/\r?\n|\r/g, " ")
}

/**
 * The structured report is private. Markdown redacts identifiers for display.
 * @param {{ scenarioId: string, machine: string, target?: ObservedLiveTarget,
 *   plan: LiveCapturePlan, now?: Date }} inputs
 */
export function buildPreWriteReport({ scenarioId, machine, target, plan, now = new Date() }) {
  if (!/^FV-\d{2}$/.test(scenarioId) || !machine.trim()) {
    throw new LiveGateError("REPORT_INPUT_INVALID", "A pre-write report requires a scenario ID and machine name.")
  }
  /** @type {Omit<PreWriteReport, "hash">} */
  const content = {
    version: 1,
    reportId: randomUUID(),
    scenarioId,
    issuedAt: now.toISOString(),
    machine,
    target: target ? {
      tenantIds: target.tenantIds.map(id => normalizeGuid(id, "Report tenant ID")),
      ...(target.subscriptionId === undefined ? {} : { subscriptionId: normalizeGuid(target.subscriptionId, "Report subscription ID") }),
    } : null,
    plan: structuredClone(plan),
  }
  const report = { ...content, hash: hashReport(content) }
  const { tenantIds, subscriptionId } = report.target ?? {}
  /** @type {Array<[string, string[]]>} */
  const sections = [
    ["Proposed writes", report.plan.proposedWrites],
    ["Rollback plan", report.plan.rollbackPlan],
    ["Owned-ID cleanup plan", report.plan.cleanupPlan],
    ["Verification plan", report.plan.verificationPlan],
  ]
  const markdown = [
    "# Pre-write report for " + scenarioId,
    "",
    "- Machine " + redact(machine),
    ...(!tenantIds?.length ? ["- Target tenants pending offline input"] : tenantIds.map((id, index) =>
      "- Target tenant " + (index + 1) + " " + redact(id))),
    "- Subscription " + (subscriptionId ? redact(subscriptionId) : plan.requiresSubscription ? "pending offline input" : "not supplied"),
    "- Issued at " + report.issuedAt,
    "- Report SHA-256 `" + report.hash + "`",
    "",
    "Planning only. Live write execution is disabled.",
    "",
    ...sections.flatMap(([label, lines]) => ["## " + label, "", ...lines.map(line => "- " + redact(line)), ""]),
  ].join("\n")
  return { report, markdown }
}

/**
 * Check a private JSON acknowledgment against the exact report. The artifact
 * records an operator's acknowledgment and carries no execution capability.
 * @param {PreWriteReport} report
 * @param {unknown} ack
 * @param {{ now?: Date }} [options]
 */
export function assertGateAcknowledged(report, ack, { now = new Date() } = {}) {
  if (!ack || typeof ack !== "object" || !("acknowledged" in ack) || ack.acknowledged !== true
      || !("acknowledgedBy" in ack) || typeof ack.acknowledgedBy !== "string" || !ack.acknowledgedBy.trim()
      || !("acknowledgedAt" in ack) || typeof ack.acknowledgedAt !== "string") {
    throw new LiveGateError("ACK_REQUIRED", "Supply an explicit acknowledgment with the operator and acknowledgment time.")
  }
  const { hash, ...content } = report
  if (!("reportHash" in ack) || ack.reportHash !== hash || hashReport(content) !== hash) {
    throw new LiveGateError("ACK_MISMATCH", "The acknowledgment must match the exact pre-write report hash.")
  }
  if (!report.target?.tenantIds.length || (report.plan.requiresSubscription && !report.target.subscriptionId)) {
    throw new LiveGateError("REPORT_TARGET_UNRESOLVED", "An acknowledgment requires resolved tenants and any required subscription.")
  }
  const { acknowledgedAt } = /** @type {GateAcknowledgment} */ (ack)
  const issued = Date.parse(report.issuedAt)
  const acknowledged = Date.parse(acknowledgedAt)
  const current = now.getTime()
  if (![issued, acknowledged, current].every(Number.isFinite) || acknowledged < issued || acknowledged > current
      || current - issued > ACK_MAX_AGE_MS) {
    throw new LiveGateError("ACK_STALE", "Acknowledge a current report within its 15-minute window.")
  }
  return { acknowledged: true, executionEnabled: false }
}
