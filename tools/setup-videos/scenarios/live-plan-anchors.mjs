/** @import { GraphDependency, MaskAnchor, ScenarioStep, VerticalCutSpec } from "../types.ts" */

/** @param {string} path @returns {GraphDependency} */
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

/** @param {string[]} stepIds @returns {VerticalCutSpec} */
export function flagshipCut(stepIds) {
  return { enabled: true, canvas: { width: 1080, height: 1920 }, targetSeconds: [20, 45], stepIds }
}

/** @type {MaskAnchor} */
export const backupTenantMask = {
  id: "backup-tenant",
  selector: '[aria-label="Select tenant"] > span:first-of-type',
  required: true,
  padding: 4,
  reason: "Cover the tenant identity in the backup picker.",
}
