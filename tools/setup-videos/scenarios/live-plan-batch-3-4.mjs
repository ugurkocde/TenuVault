/** @import { CanvasSize, MaskAnchor, ScenarioSpec, ScenarioStep, VerticalCutSpec } from "../types.ts" */

/** @typedef {{ method: "GET", path: string, apiVersion: "beta" }} GraphRead */
/**
 * @typedef {{
 *   requiresSubscription: boolean,
 *   graphDependencies: GraphRead[],
 *   proposedWrites: string[],
 *   rollbackPlan: string[],
 *   cleanupPlan: string[],
 *   verificationPlan: string[],
 * }} LiveCapturePlan
 */
/**
 * @typedef {{
 *   role: "source" | "target" | "lab",
 *   allowlist: "lab-tenant-allowlist",
 *   denyList: "lab-tenant-denylist",
 * }} LiveTenantSlot
 */
/**
 * @typedef {{
 *   slots: LiveTenantSlot[],
 *   distinctSlots: boolean,
 *   denyListPrecedence: true,
 *   approverCount?: number,
 * }} LiveTenants
 */
/** @typedef {VerticalCutSpec & { canvas: CanvasSize }} FlagshipCut */
/**
 * @typedef {ScenarioSpec & {
 *   liveRequiredWrite: true,
 *   livePlan: LiveCapturePlan,
 *   liveTenants: LiveTenants,
 *   verticalCut?: FlagshipCut,
 * }} LivePlanScenario
 */

/** @param {string} path @returns {GraphRead} */
export function graphRead(path) {
  return { method: "GET", path, apiVersion: "beta" }
}

/** @param {string} id @param {string} caption @param {string} action
 * @param {ScenarioStep["ready"]} ready @param {string} focusSelector @returns {ScenarioStep} */
export function liveStep(id, caption, action, ready, focusSelector) {
  return {
    id, caption, action, ready, resultProvenance: "live",
    focus: { id, selector: focusSelector, crop16x9: true, crop9x16: true, padding: 16 },
  }
}

/** @param {string[]} stepIds @returns {FlagshipCut} */
export function flagshipCut(stepIds) {
  return { enabled: true, canvas: { width: 1080, height: 1920 }, targetSeconds: [20, 45], stepIds }
}

/** @param {LiveTenantSlot["role"]} role @returns {LiveTenantSlot} */
function tenantSlot(role) {
  return { role, allowlist: "lab-tenant-allowlist", denyList: "lab-tenant-denylist" }
}

/** @type {LiveTenants} */
export const labTenant = {
  slots: [tenantSlot("lab")],
  distinctSlots: false,
  denyListPrecedence: true,
}

/** @type {LiveTenants} */
export const twoLabTenants = {
  slots: [tenantSlot("source"), tenantSlot("target")],
  distinctSlots: true,
  denyListPrecedence: true,
}

export const stopOnUncertainRecovery =
  "Halt if an exact ID is missing from this run's journal or ownership read-back is inconclusive. Never delete by display-name match alone."

/** @type {MaskAnchor} */
export const backupTenantMask = {
  id: "backup-tenant",
  selector: '[aria-label="Select tenant"] > span:first-of-type',
  required: true,
  padding: 4,
  reason: "Cover the tenant identity in the backup picker.",
}

/** @type {MaskAnchor} */
export const desktopTenantMask = {
  id: "desktop-tenant",
  selector: 'button[aria-label^="Switch tenant. Current"]',
  required: true,
  padding: 4,
  reason: "Cover the name and domain of the connected tenant.",
}
