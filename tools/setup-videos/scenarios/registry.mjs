import * as fv01 from "./fv-01-azure-storage.mjs"
import * as fv02 from "./fv-02-onboarding.mjs"
import * as fv03 from "./fv-03-tenant-dashboard.mjs"
import { loadFixture as loadFv04Fixture, runFv04Steps, scenario as fv04 } from "./fv-04-manual-backup.mjs"
import * as fv05 from "./fv-05-scheduled-backups.mjs"
import * as fv06 from "./fv-06-restore-copy.mjs"
import * as fv07 from "./fv-07-drift-revert.mjs"
import { loadFixture as loadFv08Fixture, runFv08Steps, scenario as fv08 } from "./fv-08-alert-deliveries.mjs"
import * as fv11 from "./fv-11-oib-deployment.mjs"
import * as fv12 from "./fv-12-services-permissions.mjs"
import * as fv13 from "./fv-13-local-storage.mjs"
import * as fv19 from "./fv-19-cis-remediation.mjs"
import * as fv20 from "./fv-20-native-framework.mjs"
import * as fv21 from "./fv-21-custom-baselines.mjs"
import * as fv22 from "./fv-22-settings-explorer.mjs"
import * as fv29 from "./fv-29-governance-scores.mjs"
import * as fv30 from "./fv-30-hygiene.mjs"
import * as fv31 from "./fv-31-deviations.mjs"
import * as fv32 from "./fv-32-golden-standards.mjs"
import * as fv34 from "./fv-34-baseline-upgrades.mjs"
import * as fv35 from "./fv-35-health-review.mjs"
import * as fv23 from "./fv-23-connected-tenants.mjs"
import * as fv26 from "./fv-26-audit-log.mjs"
import * as fv27 from "./fv-27-settings-transfer.mjs"
import * as fv28 from "./fv-28-licensing.mjs"
import * as fv36 from "./fv-36-pdf-branding.mjs"
import * as fv37 from "./fv-37-update-channels.mjs"
import * as fv17 from "./fv-17-recovery-drill.mjs"
import * as fv18 from "./fv-18-change-reports.mjs"
import * as fv38 from "./fv-38-backup-history.mjs"
import * as fv39 from "./fv-39-replace-in-place.mjs"
import * as fv40 from "./fv-40-stored-installers.mjs"
import * as fv43 from "./fv-43-oib-existing-deployment.mjs"
import * as fv44 from "./fv-44-oib-assignments.mjs"
import * as fv45 from "./fv-45-oib-validation.mjs"
import * as fv46 from "./fv-46-policy-pack.mjs"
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
    // Live: the built app signs in to the lab tenant as the lab video admin (lib/live-electron-host.mjs).
    spec: fv02.scenario,
    docsSurface: "docs-site/src/content/docs/getting-started/first-launch.md",
    appRoute: "/portal/onboarding",
    captureLive: fv02.capture,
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
    spec: fv06.scenario,
    docsSurface: "docs-site/src/content/docs/restore/index.md",
    appRoute: "/portal/backup?tab=restore",
    captureLive: fv06.capture,
  },
  {
    spec: fv07.scenario,
    docsSurface: "docs-site/src/content/docs/drift.md",
    appRoute: "/portal/drift",
    captureLive: fv07.capture,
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
    spec: fv17.scenario,
    docsSurface: "docs-site/src/content/docs/restore/recovery-drill.md",
    appRoute: "/portal/backup?tab=drill",
    captureLive: fv17.capture,
  },
  {
    spec: fv18.scenario,
    docsSurface: "docs-site/src/content/docs/reports.md",
    appRoute: "/portal/reports/changes",
    loadFixture: fv18.loadFixture,
    runSteps: fv18.runSteps,
  },
  {
    spec: fv19.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/cis-benchmarks.md",
    appRoute: "/portal/frameworks/cis-benchmarks",
    captureLive: fv19.capture,
  },
  {
    spec: fv20.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/frameworks.md",
    appRoute: "/portal/frameworks/cyber-essentials",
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
    spec: fv29.scenario,
    docsSurface: "docs-site/src/content/docs/governance.md",
    appRoute: "/portal/governance/overview",
    loadFixture: fv29.loadFixture,
    runSteps: fv29.runSteps,
  },
  {
    spec: fv30.scenario,
    docsSurface: "docs-site/src/content/docs/governance.md#conflicts-and-hygiene",
    appRoute: "/portal/governance/hygiene",
    loadFixture: fv30.loadFixture,
    runSteps: fv30.runSteps,
  },
  {
    spec: fv31.scenario,
    docsSurface: "docs-site/src/content/docs/governance.md#accepted-deviations",
    appRoute: "/portal/governance/customizations",
    loadFixture: fv31.loadFixture,
    runSteps: fv31.runSteps,
  },
  {
    spec: fv32.scenario,
    docsSurface: "docs-site/src/content/docs/governance.md#create-a-golden-standard-msp",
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
    spec: fv39.scenario,
    docsSurface: "docs-site/src/content/docs/restore/modes.md",
    appRoute: "/portal/backup?tab=restore",
    captureLive: fv39.capture,
  },
  {
    spec: fv40.scenario,
    docsSurface: "docs-site/src/content/docs/apps/app-backup.md",
    appRoute: "/portal/app-backup/versions",
    loadFixture: fv40.loadFixture,
    runSteps: fv40.runSteps,
  },
  {
    spec: fv43.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/quick-start.md#existing-deployment",
    appRoute: "/portal/oib/manage/existing",
    loadFixture: fv43.loadFixture,
    runSteps: fv43.runSteps,
  },
  {
    spec: fv44.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/quick-start.md#assignments",
    appRoute: "/portal/oib/manage/assignments",
    loadFixture: fv44.loadFixture,
    runSteps: fv44.runSteps,
  },
  {
    spec: fv45.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/quick-start.md#policy-validation",
    appRoute: "/portal/oib/validate",
    loadFixture: fv45.loadFixture,
    runSteps: fv45.runSteps,
  },
  {
    spec: fv46.scenario,
    docsSurface: "docs-site/src/content/docs/baselines/frameworks.md#compare-your-tenant-with-a-policy-pack",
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
    docsSurface: "docs-site/src/content/docs/tenants.md#the-all-tenants-overview",
    appRoute: "/portal/overview",
    loadFixture: fv48.loadFixture,
    runSteps: fv48.runSteps,
  },
  {
    spec: fv49.scenario,
    docsSurface: "docs-site/src/content/docs/settings.md#appearance",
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
    docsSurface: "docs-site/src/content/docs/operations.md#run-a-review-now",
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
