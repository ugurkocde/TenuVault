/**
 * What each plan includes. The main process enforces it and the renderer uses it for
 * badges and upgrade prompts, so both always agree.
 *
 * Community is free for one tenant; Pro covers two tenants; Enterprise covers the subscribed
 * quantity. The licensing service enforces tenant counts; this file covers features.
 */

// Enterprise uses "msp" in signed entitlements and cached licenses. Renaming it would invalidate existing keys.
export type Plan = "community" | "pro" | "msp"

export type Feature =
  | "dailySchedule"
  | "customRetention"
  | "azureStorage"
  | "fullRestore"
  | "replaceRestore"
  | "restoreAssignments"
  | "directoryRestore"
  | "driftRevert"
  | "auditLog"
  | "cisRemediation"
  | "baselineAllPlatforms"
  | "crossTenant"
  | "bulkActions"
  | "regulatoryAssessments"
  | "documentationComparison"
  | "scheduledDocumentation"
  | "periodEvidence"
  | "baselineScores"
  | "hygieneExplorer"
  | "baselineUpgrades"
  | "promotion"
  | "healthReview"
  | "notifications"
  | "customizations"
  | "portfolio"
  | "goldenStandards"
  | "customBaselines"
  | "pdfBranding"
  | "backupReader"
  | "changeReports"
  | "mcpServer"
  | "sync"
  | "appRestoreOtherTenant"
  | "otherTenantRestore"
  | "recoveryDrill"

/** The lowest plan that includes a feature. */
export const FEATURE_PLAN: Record<Feature, Exclude<Plan, "community">> = {
  dailySchedule: "pro",
  customRetention: "pro",
  azureStorage: "pro",
  fullRestore: "pro",
  replaceRestore: "pro",
  restoreAssignments: "pro",
  directoryRestore: "pro",
  driftRevert: "pro",
  auditLog: "msp",
  cisRemediation: "msp",
  baselineAllPlatforms: "pro",
  crossTenant: "msp",
  bulkActions: "msp",
  regulatoryAssessments: "pro",
  documentationComparison: "pro",
  scheduledDocumentation: "pro",
  periodEvidence: "msp",
  baselineScores: "pro",
  hygieneExplorer: "pro",
  baselineUpgrades: "pro",
  promotion: "pro",
  healthReview: "pro",
  notifications: "pro",
  customizations: "pro",
  portfolio: "msp",
  goldenStandards: "msp",
  customBaselines: "pro",
  pdfBranding: "pro",
  backupReader: "pro",
  changeReports: "pro",
  mcpServer: "pro",
  sync: "pro",
  appRestoreOtherTenant: "pro",
  otherTenantRestore: "pro",
  recoveryDrill: "pro",
}

const FEATURE_NAMES: Record<Feature, string> = {
  dailySchedule: "Daily and flexible backup schedules",
  customRetention: "Custom backup history",
  azureStorage: "Backups in your own Azure storage account",
  fullRestore: "Restoring several items at once",
  replaceRestore: "Replacing items in place",
  restoreAssignments: "Restoring assignments",
  directoryRestore: "Directory restore",
  driftRevert: "One click revert of drifted policies",
  auditLog: "The audit log",
  baselineAllPlatforms: "CIS Benchmarks assessments and reports",
  cisRemediation: "CIS Benchmarks remediation",
  crossTenant: "The cross tenant dashboard",
  bulkActions: "Actions across several tenants",
  regulatoryAssessments: "NIS2 and DORA technical assessments and reports",
  documentationComparison: "Tenant documentation comparisons",
  scheduledDocumentation: "Scheduled tenant documentation",
  periodEvidence: "Evidence across a reporting period",
  baselineScores: "Dashboard baseline scores",
  hygieneExplorer: "The policy conflict and hygiene explorer",
  baselineUpgrades: "Baseline upgrades that keep your customizations",
  promotion: "Dev to Prod settings promotion",
  healthReview: "Scheduled health review and notifications",
  notifications: "Notifications to Teams, email and webhooks, with Intune change watching",
  customizations: "Organization baseline customizations",
  portfolio: "Portfolio views across customer tenants",
  goldenStandards: "Reusable golden standards for customers",
  customBaselines: "Custom baselines from OpenIntuneBaseline or a tenant snapshot",
  pdfBranding: "Full white-label PDF reports with your logo and colors",
  backupReader: "Scheduled backups with a read-only Backup Reader that Conditional Access sign-in frequency does not interrupt",
  mcpServer: "Local MCP",
  changeReports: "Change reports with who changed what, as PDF, Markdown or email after every scheduled backup",
  sync: "Copy to Tenants",
  appRestoreOtherTenant: "Restoring an App Backup installer into another tenant",
  otherTenantRestore: "Restore a backup into the other tenant of your Pro license",
  recoveryDrill: "Recovery drills with a timed restore, a comparison with the backup and a PDF log",
}

/** Licensed CIS content: its assessments and reports need baselineAllPlatforms. */
export const CIS_FRAMEWORKS: ReadonlySet<string> = new Set(["cis-benchmarks", "cis-controls"])

/** Backup history kept on Community, in days. */
export const COMMUNITY_RETENTION_DAYS = 30

const RANK: Record<Plan, number> = { community: 0, pro: 1, msp: 2 }

/** Sending a desktop secondary copy is paid. Reading existing copies stays available. */
export function allowsSecondaryCopies(plan: Plan | null): boolean {
  return plan === "pro" || plan === "msp"
}

/** Existing Pro tokens omit the claim. Only a signed opt-out removes their access. */
export function allowsAuditLog(plan: Plan | null, auditLog: false | undefined): boolean {
  return plan === "msp" || (plan === "pro" && auditLog !== false)
}

/** A verified Pro entitlement predating the split keeps remediation through its term. */
export function allowsCisRemediation(plan: Plan | null, claim: false | undefined): boolean {
  return plan === "msp" || (plan === "pro" && claim === undefined)
}

// These checks need the signed claim. Generic feature lists still use the plan matrix.
export type PlanOnlyFeature<F extends Feature> = [F] extends ["auditLog" | "cisRemediation"] ? never : F

export function allows<F extends Feature>(plan: Plan, feature: F & PlanOnlyFeature<F>): boolean {
  return RANK[plan] >= RANK[FEATURE_PLAN[feature]]
}

export function planLabel(plan: Plan): string {
  return plan === "msp" ? "Enterprise" : plan === "pro" ? "Pro" : "Community"
}

/** The plain name of a feature, for previews of locked screens. */
export function featureName(feature: Feature): string {
  return FEATURE_NAMES[feature]
}

/**
 * How restoring a backup into another tenant is licensed: Pro restores into the other tenant of
 * its license (shared/other-tenant-restore.ts), Enterprise into any number of tenants.
 */
export const OTHER_TENANT_RESTORE_NOTE = "TenuVault Pro restores a backup into the other tenant of your Pro license, one target per run, as unassigned copies. Enterprise restores into any number of tenants. Upgrade on the License page."

/** The message shown when a plan does not include a feature. */
export function upgradeMessage(feature: Feature): string {
  if (feature === "otherTenantRestore") return OTHER_TENANT_RESTORE_NOTE
  const plan = FEATURE_PLAN[feature]
  return `${FEATURE_NAMES[feature]}: included in TenuVault ${plan === "msp" ? "Enterprise" : "Pro and Enterprise"}. Upgrade on the License page.`
}

/** The retention that pruning applies: plans without customRetention keep the Community limit. */
export function effectiveRetentionDays(days: number, plan: Plan | null): number {
  if (plan !== null && allows(plan, "customRetention")) return days
  return days === 0 ? COMMUNITY_RETENTION_DAYS : Math.min(days, COMMUNITY_RETENTION_DAYS)
}

/** Thrown when an action needs a higher plan; the API host answers 402 with its message. */
export class PlanRequired extends Error {
  constructor(readonly feature: Feature) {
    super(upgradeMessage(feature))
    this.name = "PlanRequired"
  }
}
