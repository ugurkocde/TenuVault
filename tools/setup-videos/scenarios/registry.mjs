import { scenario as fv01 } from "./fv-01-azure-storage.mjs"
import { loadFixture as loadFv04Fixture, runFv04Steps, scenario as fv04 } from "./fv-04-manual-backup.mjs"
import { loadFixture as loadFv08Fixture, runFv08Steps, scenario as fv08 } from "./fv-08-alert-deliveries.mjs"

/** @import { ScenarioRegistryEntry } from "../types.ts" */
/** @import { CaptureContext, FixtureBundle } from "../lib/electron-host.mjs" */
/**
 * @typedef {Omit<ScenarioRegistryEntry, "loadFixture" | "runSteps"> & {
 *   loadFixture?: () => FixtureBundle,
 *   runSteps?: (context: CaptureContext) => Promise<void>,
 * }} RegistryEntry
 */

/** @type {readonly RegistryEntry[]} */
export const SCENARIO_REGISTRY = Object.freeze([
  {
    spec: fv01,
    docsSurface: "docs-site/src/content/docs/getting-started/create-storage-account.md",
    readOnly: true,
  },
  {
    spec: fv04,
    docsSurface: "docs-site/src/content/docs/backups/index.md",
    appRoute: "/portal/backup?tab=backup",
    loadFixture: loadFv04Fixture,
    runSteps: runFv04Steps,
  },
  {
    spec: fv08,
    docsSurface: "docs-site/src/content/docs/notifications.md",
    appRoute: "/portal/alerts/deliveries",
    loadFixture: loadFv08Fixture,
    runSteps: runFv08Steps,
  },
])

export function listScenarios() {
  return SCENARIO_REGISTRY.map(({ spec }) => spec)
}

/** @param {string} idOrSlug */
export function findScenarioEntry(idOrSlug) {
  const query = idOrSlug.toLowerCase()
  return SCENARIO_REGISTRY.find(({ spec }) => spec.id.toLowerCase() === query || spec.slug === query)
}

/** @param {string} idOrSlug */
export function getExecutableScenario(idOrSlug) {
  const entry = findScenarioEntry(idOrSlug)
  if (!entry) throw new Error("Unknown scenario " + idOrSlug)
  if (entry.readOnly) throw new Error(entry.spec.id + " is read-only and has no capture runner.")
  const { loadFixture, runSteps } = entry
  if (!loadFixture || !runSteps) throw new Error(entry.spec.id + " has no executable fixture capture.")
  return { ...entry, loadFixture, runSteps }
}
