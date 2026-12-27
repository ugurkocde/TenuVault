import { z } from "zod"
import { frameworks, frameworkFeature } from "./frameworks/catalog"
import { COVERAGE_ROWS, type CoverageRow } from "./intune/coverage-catalog"
import { expandedEntraScope } from "./intune/entra-scope"
import { INTUNE_TYPES } from "./intune/registry"
import { compareVersions } from "./oib/match"
import { COMMUNITY_RETENTION_DAYS, FEATURE_PLAN, featureName, type Feature } from "./plans"
import { backupServiceForFolder } from "./services/presentation"

const stable = z.string().regex(/^\d+\.\d+\.\d+$/)
const id = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
const label = z.string().trim().min(1)
const count = z.int().nonnegative()

export const featureManifestSchema = z.object({
  schemaVersion: z.literal(1),
  product: z.literal("TenuVault"),
  version: stable,
  releasedAt: z.iso.date(),
  counts: z.object({ coverageFeatures: count, backedUpIntuneObjectTypes: count, backedUpEntraObjectTypes: count }),
  coverage: z.array(z.object({
    id, area: label, section: label, feature: label,
    backup: z.literal(true), compare: z.literal(true), restore: z.literal(true), since: stable.optional(),
  })),
  features: z.array(z.object({ id, name: label, plan: z.enum(["community", "pro", "msp"]) })),
}).superRefine(({ coverage, features, counts, version }, ctx) => {
  const ids = new Set<string>()
  for (const row of [...coverage, ...features]) {
    if (ids.has(row.id)) ctx.addIssue({ code: "custom", message: `Duplicate id: ${row.id}` })
    ids.add(row.id)
  }
  if (coverage.length !== counts.coverageFeatures || coverage.some(row => row.since && compareVersions(row.since, version) > 0)) {
    ctx.addIssue({ code: "custom", message: "Invalid coverage count or release version" })
  }
})
export type FeatureManifest = z.infer<typeof featureManifestSchema>

const freeFrameworks = frameworks.filter(f => !f.disabledReason && !frameworkFeature(f.id) && f.id !== "custom")
const community = {
  manualBackup: "Manual backups",
  weeklySchedule: "Weekly scheduled backups",
  backupHistory: `Up to ${COMMUNITY_RETENTION_DAYS} days of backup history`,
  singleRestore: "Restore one item as a new, unassigned copy",
  compareBackups: "Compare backups and detect configuration drift",
  baselineDeployment: "Deploy, compare and validate OpenIntuneBaseline policies",
  tenantDocumentation: "Live Intune and Entra ID configuration documentation in PDF and Word",
  frameworkAssessments: `Assess settings against ${freeFrameworks.map(f => f.name).join(", ")}`,
  importedPolicies: "Assess your own imported Settings Catalog policies",
  appBackup: "App Backup on Windows and installer restore to the original tenant",
  backupExport: "Export backup archives",
  reportExport: "Export Community assessment reports as PDF, CSV or JSON",
  localEncryption: "Encryption of local backups",
}

const publicNames: Partial<Record<Feature, string>> = {
  fullRestore: "Restore several items at once",
  replaceRestore: "Replace items in place",
  restoreAssignments: "Restore assignments",
  directoryRestore: "Restore of Entra ID cloud security groups",
  appRestoreOtherTenant: "Restore an App Backup installer to another tenant",
  auditLog: "Audit log",
  crossTenant: "Cross-tenant dashboard",
  hygieneExplorer: "Policy conflict and hygiene explorer",
  driftRevert: "One-click rollback of policy changes",
  promotion: "Promote settings from development to production",
  backupReader: "Scheduled backups with a read-only Backup Reader",
  otherTenantRestore: "Restore a backup to the second tenant on your Pro license",
  changeReports: "Scheduled change reports that show who changed what, as PDF, Markdown or email",
}

function slug(text: string) {
  return text.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
}

export function buildFeatureManifest(version: string, releasedAt: string, rows: readonly CoverageRow[] = COVERAGE_ROWS): FeatureManifest {
  if (expandedEntraScope) throw new Error("The feature catalog requires the release registry")
  const services = INTUNE_TYPES.map(type => backupServiceForFolder(type.folder))
  if (services.includes(undefined)) throw new Error("Unclassified backup type")
  const coverage = rows.filter(row => row.status === "full" &&
    (row.since === undefined || compareVersions(stable.parse(row.since), version) <= 0))
    .map(({ id, area, section, feature, since }) => ({
      id, area, section, feature,
      backup: true, compare: true, restore: true, ...(since && { since }),
    }))
  const features = [
    ...Object.entries(community).map(([key, name]) => ({ id: slug(key), name, plan: "community" })),
    ...(Object.keys(FEATURE_PLAN) as Feature[]).map(key => ({
      id: slug(key), name: publicNames[key] ?? featureName(key), plan: FEATURE_PLAN[key],
    })),
  ]
  return featureManifestSchema.parse({
    schemaVersion: 1, product: "TenuVault", version, releasedAt,
    counts: {
      coverageFeatures: coverage.length,
      backedUpIntuneObjectTypes: services.filter(service => service === "intune").length,
      backedUpEntraObjectTypes: services.filter(service => service === "entra").length,
    },
    coverage, features,
  })
}
