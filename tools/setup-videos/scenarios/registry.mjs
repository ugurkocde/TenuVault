import { scenario as fv01 } from "./fv-01-azure-storage.mjs"
import * as fv03 from "./fv-03-tenant-dashboard.mjs"
import { loadFixture as loadFv04Fixture, runFv04Steps, scenario as fv04 } from "./fv-04-manual-backup.mjs"
import * as fv05 from "./fv-05-scheduled-backups.mjs"
import { loadFixture as loadFv08Fixture, runFv08Steps, scenario as fv08 } from "./fv-08-alert-deliveries.mjs"
import * as fv11 from "./fv-11-oib-deployment.mjs"
import * as fv12 from "./fv-12-services-permissions.mjs"
import * as fv13 from "./fv-13-local-storage.mjs"
import * as fv29 from "./fv-29-governance-scores.mjs"
import * as fv30 from "./fv-30-policy-hygiene.mjs"
import * as fv31 from "./fv-31-accepted-deviations.mjs"
import * as fv32 from "./fv-32-golden-standards.mjs"
import * as fv34 from "./fv-34-baseline-upgrades.mjs"
import * as fv35 from "./fv-35-health-review.mjs"
import * as fv36 from "./fv-36-pdf-branding.mjs"
import * as fv37 from "./fv-37-update-settings.mjs"
import * as fv38 from "./fv-38-backup-history.mjs"
import * as fv40 from "./fv-40-stored-installers.mjs"

import * as fv49 from "./fv-49-appearance.mjs"
import * as fv50 from "./fv-50-proxy-sign-in.mjs"
import * as fv51 from "./fv-51-support-feedback.mjs"
import * as fv52 from "./fv-52-background-tasks.mjs"
import * as fv53 from "./fv-53-tenant-reconnect.mjs"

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
    spec: fv29.scenario,
    docsSurface: "docs-site/src/content/docs/governance.md",
    appRoute: "/portal/governance/overview",
    loadFixture: fv29.loadFixture,
    runSteps: fv29.runSteps,
  },
  {
    spec: fv30.scenario,
    docsSurface: "docs-site/src/content/docs/governance.md",
    appRoute: "/portal/governance/hygiene",
    loadFixture: fv30.loadFixture,
    runSteps: fv30.runSteps,
  },
  {
    spec: fv31.scenario,
    docsSurface: "docs-site/src/content/docs/governance.md",
    appRoute: "/portal/governance/customizations",
    loadFixture: fv31.loadFixture,
    runSteps: fv31.runSteps,
  },
  {
    spec: fv32.scenario,
    docsSurface: "docs-site/src/content/docs/governance.md",
    appRoute: "/portal/governance/standards",
    loadFixture: fv32.loadFixture,
    runSteps: fv32.runSteps,
  },
  {
    spec: fv34.scenario,
    docsSurface: "docs-site/src/content/docs/changes.md",
    appRoute: "/portal/changes/baseline-upgrades",
    loadFixture: fv34.loadFixture,
    runSteps: fv34.runSteps,
  },
  {
    spec: fv35.scenario,
    docsSurface: "docs-site/src/content/docs/operations.md",
    appRoute: "/portal/operations/health-review",
    loadFixture: fv35.loadFixture,
    runSteps: fv35.runSteps,
  },
  {
    spec: fv36.scenario,
    docsSurface: "docs-site/src/content/docs/settings.md",
    appRoute: "/portal/settings?section=branding",
    loadFixture: fv36.loadFixture,
    runSteps: fv36.runSteps,
  },
  {
    spec: fv37.scenario,
    docsSurface: "docs-site/src/content/docs/getting-started/install.mdx",
    appRoute: "/portal/settings?section=updates",
    loadFixture: fv37.loadFixture,
    runSteps: fv37.runSteps,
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
    spec: fv49.scenario,
    docsSurface: "docs-site/src/content/docs/settings.md",
    appRoute: "/portal/settings?section=appearance",
    loadFixture: fv49.loadFixture,
    runSteps: fv49.runSteps,
  },
  {
    spec: fv50.scenario,
    docsSurface: "docs-site/src/content/docs/settings.md",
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
    appRoute: "/portal/governance/hygiene",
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
export function getExecutableScenario(idOrSlug) {
  const entry = findScenarioEntry(idOrSlug)
  if (!entry) throw new Error("Unknown scenario " + idOrSlug)
  if (entry.readOnly) throw new Error(entry.spec.id + " is read-only and has no capture runner.")
  const { loadFixture, runSteps } = entry
  if (!loadFixture || !runSteps) throw new Error(entry.spec.id + " has no executable fixture capture.")
  return { ...entry, loadFixture, runSteps }
}
