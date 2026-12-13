import * as fv01 from "./fv-01-azure-storage.mjs"
import * as fv03 from "./fv-03-tenant-dashboard.mjs"
import { loadFixture as loadFv04Fixture, runFv04Steps, scenario as fv04 } from "./fv-04-manual-backup.mjs"
import * as fv05 from "./fv-05-scheduled-backups.mjs"
import { loadFixture as loadFv08Fixture, runFv08Steps, scenario as fv08 } from "./fv-08-alert-deliveries.mjs"
import * as fv11 from "./fv-11-oib-deployment.mjs"
import * as fv12 from "./fv-12-services-permissions.mjs"
import * as fv13 from "./fv-13-local-storage.mjs"
import * as fv18 from "./fv-18-change-reports.mjs"
import * as fv38 from "./fv-38-backup-history.mjs"
import * as fv40 from "./fv-40-stored-installers.mjs"
import * as fv47 from "./fv-47-restore-write-history.mjs"
import * as fv48 from "./fv-48-fleet-health.mjs"
import * as fv49 from "./fv-49-app-appearance.mjs"
import * as fv50 from "./fv-50-proxy-sign-in.mjs"
import * as fv51 from "./fv-51-support-feedback.mjs"
import * as fv52 from "./fv-52-background-tasks.mjs"
import * as fv53 from "./fv-53-tenant-reconnect.mjs"

/** @import { CaptureManifest, ScenarioRegistryEntry } from "../types.ts" */
/** @import { CaptureContext, FixtureBundle } from "../lib/electron-host.mjs" */
/**
 * @typedef {{ outputDir: string, location?: string, resourceGroup?: string, signal?: AbortSignal }} LiveCaptureOptions
 * @typedef {Omit<ScenarioRegistryEntry, "loadFixture" | "runSteps"> & {
 *   loadFixture?: () => FixtureBundle,
 *   runSteps?: (context: CaptureContext) => Promise<void>,
 *   captureLive?: (options: LiveCaptureOptions) => Promise<{ manifest: CaptureManifest, manifestPath: string }>,
 * }} RegistryEntry
 */

/** @type {readonly RegistryEntry[]} */
export const SCENARIO_REGISTRY = Object.freeze([
  {
    // Hybrid: records the live Azure Portal, then the desktop with a fixture access check.
    spec: fv01.scenario,
    docsSurface: "docs-site/src/content/docs/getting-started/create-storage-account.md",
    appRoute: "/portal/settings?section=signin",
    captureLive: fv01.capture,
  },
  {
    spec: fv03.scenario,
    docsSurface: "docs-site/src/content/docs/getting-started/first-backup.md",
    appRoute: "/portal/dashboard",
    loadFixture: fv03.loadFixture,
    runSteps: fv03.runSteps,
  },
  {
    spec: fv04,
    docsSurface: "docs-site/src/content/docs/backups/index.md",
    appRoute: "/portal/backup?tab=backup",
    loadFixture: loadFv04Fixture,
    runSteps: runFv04Steps,
  },
  {
    spec: fv05.scenario,
    docsSurface: "docs-site/src/content/docs/backups/schedules.mdx",
    appRoute: "/portal/backup?tab=schedule",
    loadFixture: fv05.loadFixture,
    runSteps: fv05.runSteps,
  },
  {
    spec: fv08,
    docsSurface: "docs-site/src/content/docs/notifications.md",
    appRoute: "/portal/alerts/deliveries",
    loadFixture: loadFv08Fixture,
    runSteps: runFv08Steps,
  },
  {
    spec: fv11.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/quick-start.md",
    appRoute: "/portal/oib/deploy",
    loadFixture: fv11.loadFixture,
    runSteps: fv11.runSteps,
  },
  {
    spec: fv12.scenario,
    docsSurface: "docs-site/src/content/docs/security/permissions.md",
    appRoute: "/portal/settings?section=services",
    loadFixture: fv12.loadFixture,
    runSteps: fv12.runSteps,
  },
  {
    spec: fv13.scenario,
    docsSurface: "docs-site/src/content/docs/backups/storage.md",
    appRoute: "/portal/settings?section=storage",
    loadFixture: fv13.loadFixture,
    runSteps: fv13.runSteps,
  },
  {
    spec: fv18.scenario,
    docsSurface: "docs-site/src/content/docs/reports.md",
    appRoute: "/portal/reports/changes",
    loadFixture: fv18.loadFixture,
    runSteps: fv18.runSteps,
  },
  {
    spec: fv38.scenario,
    docsSurface: "docs-site/src/content/docs/backups/compare.md",
    appRoute: "/portal/backup?tab=backup",
    loadFixture: fv38.loadFixture,
    runSteps: fv38.runSteps,
  },
  {
    spec: fv40.scenario,
    docsSurface: "docs-site/src/content/docs/apps/app-backup.md",
    appRoute: "/portal/app-backup/versions",
    loadFixture: fv40.loadFixture,
    runSteps: fv40.runSteps,
  },
  {
    spec: fv47.scenario,
    docsSurface: "docs-site/src/content/docs/restore/limitations.md",
    appRoute: "/portal/settings?section=storage",
    loadFixture: fv47.loadFixture,
    runSteps: fv47.runSteps,
  },
  {
    spec: fv48.scenario,
    docsSurface: "docs-site/src/content/docs/tenants.md",
    appRoute: "/portal/overview",
    loadFixture: fv48.loadFixture,
    runSteps: fv48.runSteps,
  },
  {
    spec: fv49.scenario,
    docsSurface: "docs-site/src/content/docs/settings.md",
    appRoute: "/portal/settings?section=appearance",
    loadFixture: fv49.loadFixture,
    runSteps: fv49.runSteps,
  },
  {
    spec: fv50.scenario,
    docsSurface: "docs-site/src/content/docs/getting-started/requirements.md",
    appRoute: "/portal/settings?section=signin",
    loadFixture: fv50.loadFixture,
    runSteps: fv50.runSteps,
  },
  {
    spec: fv51.scenario,
    docsSurface: "docs-site/src/content/docs/troubleshooting.md",
    appRoute: "/portal/settings?section=about",
    loadFixture: fv51.loadFixture,
    runSteps: fv51.runSteps,
  },
  {
    spec: fv52.scenario,
    docsSurface: "docs-site/src/content/docs/operations.md",
    appRoute: "/portal/operations/health-review",
    loadFixture: fv52.loadFixture,
    runSteps: fv52.runSteps,
  },
  {
    spec: fv53.scenario,
    docsSurface: "docs-site/src/content/docs/getting-started/connect-tenant.mdx",
    appRoute: "/portal/settings?section=signin",
    loadFixture: fv53.loadFixture,
    runSteps: fv53.runSteps,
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
function findEntry(idOrSlug) {
  const entry = findScenarioEntry(idOrSlug)
  if (!entry) throw new Error("Unknown scenario " + idOrSlug)
  if (entry.readOnly) throw new Error(entry.spec.id + " is read-only and has no capture runner.")
  return entry
}

/** An offline fixture scenario with its fixture and step script. @param {string} idOrSlug */
export function getExecutableScenario(idOrSlug) {
  const entry = findEntry(idOrSlug)
  const { loadFixture, runSteps } = entry
  if (entry.captureLive) throw new Error(entry.spec.id + " records a live service and has no offline fixture capture.")
  if (!loadFixture || !runSteps) throw new Error(entry.spec.id + " has no executable fixture capture.")
  return { ...entry, loadFixture, runSteps }
}

/** Any scenario `cli.mjs record` can capture: offline fixture or live. @param {string} idOrSlug */
export function getRecordableScenario(idOrSlug) {
  const entry = findEntry(idOrSlug)
  const { captureLive } = entry
  if (captureLive) return { ...entry, kind: /** @type {const} */ ("live"), captureLive }
  return { ...getExecutableScenario(idOrSlug), kind: /** @type {const} */ ("fixture") }
}
