/** @import { ObservedLiveTarget } from "../types.ts" */

/** @type {ReadonlySet<string>} */
export const LIVE_REQUIRED_WRITE_IDS = new Set([
  "FV-06", "FV-07", "FV-16", "FV-17", "FV-19", "FV-24",
  "FV-25", "FV-33", "FV-39", "FV-41", "FV-42",
])

const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export class LiveGateError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message)
    this.name = "LiveGateError"
    this.code = code
  }
}

/** @param {unknown} id @param {string} label */
export function normalizeGuid(id, label) {
  if (typeof id !== "string" || !guid.test(id.trim())) {
    throw new LiveGateError("MALFORMED_GUID", label + " must be a GUID.")
  }
  return id.trim().toLowerCase()
}

/** @param {string | undefined} value @param {string} label */
function guidList(value, label) {
  if (!value?.trim()) return []
  return value.split(",").map(id => normalizeGuid(id, label))
}

/**
 * The caller supplies observed IDs for every leg of the run. Environment
 * allowlists are never used as observations.
 * @param {Record<string, string | undefined>} env
 * @param {ObservedLiveTarget | undefined} observed
 * @param {{ requiresSubscription?: boolean }} [options]
 */
export function assertAllowedLiveTarget(env, observed, { requiresSubscription = false } = {}) {
  const allowedTenants = guidList(env.AZURE_DEV_TENANT_ID, "Tenant allowlist entry")
  if (!allowedTenants.length) {
    throw new LiveGateError("TENANT_ALLOWLIST_MISSING", "Set AZURE_DEV_TENANT_ID to the allowed lab tenant IDs.")
  }
  const forbidden = guidList(env.AZURE_FORBID_TENANT_ID, "Tenant forbid-list entry")
  if (!Array.isArray(observed?.tenantIds) || !observed.tenantIds.length
      || observed.tenantIds.some(id => id == null || (typeof id === "string" && !id.trim()))) {
    throw new LiveGateError("TARGET_TENANT_MISSING", "Supply the observed tenant ID for every source and destination.")
  }
  const tenantIds = observed.tenantIds.map(id => normalizeGuid(id, "Observed tenant ID"))
  if (tenantIds.some(id => forbidden.includes(id))) {
    throw new LiveGateError("TENANT_FORBIDDEN", "An observed tenant is on the forbid list.")
  }
  if (tenantIds.some(id => !allowedTenants.includes(id))) {
    throw new LiveGateError("TENANT_NOT_ALLOWED", "An observed tenant is outside the lab allowlist.")
  }

  const allowedSubscriptions = guidList(env.AZURE_DEV_SUBSCRIPTION_ID, "Subscription allowlist entry")
  const rawSubscription = observed.subscriptionId
  const subscriptionId = rawSubscription === undefined || (typeof rawSubscription === "string" && !rawSubscription.trim()) ? undefined
    : normalizeGuid(rawSubscription, "Observed subscription ID")
  if (!subscriptionId && requiresSubscription) {
    throw new LiveGateError("TARGET_SUBSCRIPTION_MISSING", "Supply the observed Azure subscription ID.")
  }
  if (subscriptionId && !allowedSubscriptions.includes(subscriptionId)) {
    throw new LiveGateError("SUBSCRIPTION_NOT_ALLOWED", "The observed subscription must be in AZURE_DEV_SUBSCRIPTION_ID.")
  }
  return { tenantIds, subscriptionId }
}

/**
 * Every step outcome in a live-required write scenario needs live evidence.
 * @param {{ id: unknown, mode?: unknown, liveRequiredWrite?: unknown,
 *   disclosure?: unknown, steps?: readonly unknown[] }} spec
 * @param {readonly unknown[]} [capturedOutcomes]
 */
export function assertLiveOutcomes(spec, capturedOutcomes = []) {
  if (!(spec.liveRequiredWrite === true || (typeof spec.id === "string" && LIVE_REQUIRED_WRITE_IDS.has(spec.id)))) return
  const outcomes = [...(spec.steps ?? []), ...capturedOutcomes]
  if (spec.mode === "fixture" || spec.disclosure != null || outcomes.some(outcome =>
    !outcome || typeof outcome !== "object" || !("resultProvenance" in outcome) || outcome.resultProvenance !== "live")) {
    throw new LiveGateError("FIXTURE_OUTCOME_FORBIDDEN", "Live-required writes require live evidence for every step outcome.")
  }
}
