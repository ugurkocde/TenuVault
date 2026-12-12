import { scenario as fv01 } from "./fv-01-azure-storage.mjs"
import * as fv03 from "./fv-03-tenant-dashboard.mjs"
import { loadFixture as loadFv04Fixture, runFv04Steps, scenario as fv04 } from "./fv-04-manual-backup.mjs"
import * as fv05 from "./fv-05-scheduled-backups.mjs"
import { loadFixture as loadFv08Fixture, runFv08Steps, scenario as fv08 } from "./fv-08-alert-deliveries.mjs"
import * as fv11 from "./fv-11-oib-deployment.mjs"
import * as fv12 from "./fv-12-services-permissions.mjs"
import * as fv13 from "./fv-13-local-storage.mjs"
import { scenario as fv14 } from "./fv-14-azure-alerts-watcher.mjs"
import { scenario as fv15 } from "./fv-15-backup-reader.mjs"
import { scenario as fv16 } from "./fv-16-copy-to-tenants.mjs"
import { scenario as fv17 } from "./fv-17-recovery-drills.mjs"
import { scenario as fv19 } from "./fv-19-cis-benchmarks-remediation.mjs"
import { scenario as fv24 } from "./fv-24-entra-directory-restore.mjs"
import { scenario as fv25 } from "./fv-25-multi-admin-approval.mjs"
import { scenario as fv33 } from "./fv-33-settings-promotion.mjs"
import * as fv38 from "./fv-38-backup-history.mjs"
import * as fv40 from "./fv-40-stored-installers.mjs"
import { scenario as fv41 } from "./fv-41-cross-tenant-policy-restore.mjs"
import { scenario as fv42 } from "./fv-42-restore-win32-app.mjs"

/** @import { ScenarioRegistryEntry } from "../types.ts" */
/** @import { CaptureContext, FixtureBundle } from "../lib/electron-host.mjs" */
/**
 * @typedef {Omit<ScenarioRegistryEntry, "loadFixture" | "runSteps"> & {
 *   spec: ScenarioRegistryEntry["spec"] & { livePlan?: unknown },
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
    spec: fv14,
    docsSurface: "docs-site/src/content/docs/notifications.md",
    appRoute: "/portal/alerts",
  },
  {
    spec: fv15,
    docsSurface: "docs-site/src/content/docs/backups/backup-reader.md",
    appRoute: "/portal/settings?section=background",
  },
  {
    spec: fv16,
    docsSurface: "docs-site/src/content/docs/copy-to-tenants.md",
    appRoute: "/portal/sync",
  },
  {
    spec: fv17,
    docsSurface: "docs-site/src/content/docs/restore/recovery-drill.md",
    appRoute: "/portal/backup?tab=drill",
  },
  {
    spec: fv19,
    docsSurface: "docs-site/src/content/docs/baselines/cis-benchmarks.md",
    appRoute: "/portal/frameworks/cis-benchmarks",
  },
  {
    spec: fv24,
    docsSurface: "docs-site/src/content/docs/restore/identity.mdx",
    appRoute: "/portal/backup?tab=restore",
  },
  {
    spec: fv25,
    docsSurface: "docs-site/src/content/docs/restore/multi-admin-approval.md",
    appRoute: "/portal/backup?tab=restore",
  },
  {
    spec: fv33,
    docsSurface: "docs-site/src/content/docs/changes.md",
    appRoute: "/portal/changes/promotion",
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
    spec: fv41,
    docsSurface: "docs-site/src/content/docs/restore/cross-tenant.md",
    appRoute: "/portal/backup?tab=restore",
  },
  {
    spec: fv42,
    docsSurface: "docs-site/src/content/docs/apps/app-backup.md",
    appRoute: "/portal/app-backup/versions",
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
  if (entry.spec.livePlan) throw new Error(entry.spec.id + " is planning-only. Live capture is disabled.")
  if (entry.readOnly) throw new Error(entry.spec.id + " is read-only and has no capture runner.")
  const { loadFixture, runSteps } = entry
  if (!loadFixture || !runSteps) throw new Error(entry.spec.id + " has no executable fixture capture.")
  return { ...entry, loadFixture, runSteps }
}
