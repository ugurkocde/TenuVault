import { scenario as fv01 } from "./fv-01-azure-storage.mjs"
import * as fv03 from "./fv-03-tenant-dashboard.mjs"
import { loadFixture as loadFv04Fixture, runFv04Steps, scenario as fv04 } from "./fv-04-manual-backup.mjs"
import * as fv05 from "./fv-05-scheduled-backups.mjs"
import { loadFixture as loadFv08Fixture, runFv08Steps, scenario as fv08 } from "./fv-08-alert-deliveries.mjs"
import * as fv11 from "./fv-11-oib-deployment.mjs"
import * as fv12 from "./fv-12-services-permissions.mjs"
import * as fv13 from "./fv-13-local-storage.mjs"
import * as fv38 from "./fv-38-backup-history.mjs"
import * as fv40 from "./fv-40-stored-installers.mjs"
import * as fv18 from "./fv-18-change-reports.mjs"
import * as fv20 from "./fv-20-native-assessment.mjs"
import * as fv21 from "./fv-21-custom-baselines.mjs"
import * as fv22 from "./fv-22-settings-explorer.mjs"
import * as fv23 from "./fv-23-connected-tenants.mjs"
import * as fv26 from "./fv-26-audit-log.mjs"
import * as fv27 from "./fv-27-settings-transfer.mjs"
import * as fv28 from "./fv-28-licensing.mjs"
import * as fv43 from "./fv-43-oib-existing-deployment.mjs"
import * as fv44 from "./fv-44-oib-assignments.mjs"
import * as fv45 from "./fv-45-oib-validation.mjs"
import * as fv46 from "./fv-46-policy-pack-comparison.mjs"
import * as fv47 from "./fv-47-restore-write-history.mjs"
import * as fv48 from "./fv-48-fleet-health.mjs"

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
    spec: fv18.scenario,
    docsSurface: "docs-site/src/content/docs/reports.md",
    appRoute: "/portal/reports/changes",
    loadFixture: fv18.loadFixture,
    runSteps: fv18.runSteps,
  },
  {
    spec: fv20.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/frameworks.md",
    appRoute: "/portal/frameworks/nist-csf",
    loadFixture: fv20.loadFixture,
    runSteps: fv20.runSteps,
  },
  {
    spec: fv21.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/custom-baselines.md",
    appRoute: "/portal/baselines",
    loadFixture: fv21.loadFixture,
    runSteps: fv21.runSteps,
  },
  {
    spec: fv22.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/settings-explorer.md",
    appRoute: "/portal/settings-explorer",
    loadFixture: fv22.loadFixture,
    runSteps: fv22.runSteps,
  },
  {
    spec: fv23.scenario,
    docsSurface: "docs-site/src/content/docs/tenants.md",
    appRoute: "/portal/tenants",
    loadFixture: fv23.loadFixture,
    runSteps: fv23.runSteps,
  },
  {
    spec: fv26.scenario,
    docsSurface: "docs-site/src/content/docs/audit-log.md",
    appRoute: "/portal/audit",
    loadFixture: fv26.loadFixture,
    runSteps: fv26.runSteps,
  },
  {
    spec: fv27.scenario,
    docsSurface: "docs-site/src/content/docs/getting-started/multiple-admins.md",
    appRoute: "/portal/settings?section=transfer",
    loadFixture: fv27.loadFixture,
    runSteps: fv27.runSteps,
  },
  {
    spec: fv28.scenario,
    docsSurface: "docs-site/src/content/docs/licensing/manage.md",
    appRoute: "/license",
    loadFixture: fv28.loadFixture,
    runSteps: fv28.runSteps,
  },
  {
    spec: fv43.scenario,
    docsSurface: "docs-site/src/content/docs/deploy.mdx",
    appRoute: "/portal/oib/manage/existing",
    loadFixture: fv43.loadFixture,
    runSteps: fv43.runSteps,
  },
  {
    spec: fv44.scenario,
    docsSurface: "docs-site/src/content/docs/deploy.mdx",
    appRoute: "/portal/oib/manage/assignments",
    loadFixture: fv44.loadFixture,
    runSteps: fv44.runSteps,
  },
  {
    spec: fv45.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/quick-start.md",
    appRoute: "/portal/oib/validate",
    loadFixture: fv45.loadFixture,
    runSteps: fv45.runSteps,
  },
  {
    spec: fv46.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/frameworks.md",
    appRoute: "/portal/frameworks/ncsc-dsg",
    loadFixture: fv46.loadFixture,
    runSteps: fv46.runSteps,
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
