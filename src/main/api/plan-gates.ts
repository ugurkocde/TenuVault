import { frameworkFeature } from "../../shared/frameworks/catalog"
import { restoreApprovals, type OibApprovalLink } from "../storage/restore-approvals"
import { isLocalAccount } from "../storage/blob-emulator"
import { allows, allowsAuditLog, allowsCisRemediation, CIS_FRAMEWORKS, OTHER_TENANT_RESTORE_NOTE, upgradeMessage, type Feature, type Plan } from "../../shared/plans"
import { featureRouteFeatures, isFeatureRoute } from "../../shared/feature-routes"
import { DRILL_PREFIX } from "../../shared/intune/drill"
import { expandedEntraScope } from "../../shared/intune/entra-scope"
import { isGuid } from "../../shared/security"

// Framework report exports: native comparisons and saved policy pack assessments.
const FRAMEWORK_EXPORTS = new Set(["native-pdf", "native-csv", "native-json", "workspace-pdf", "workspace-csv", "workspace-json", "workspace-cis-pdf"])

/** A bulk run names every tenant it touches in targetTenants, like a restore copy, or marks itself bulk, like an OIB deploy to a further tenant. Single tenant calls carry neither. */
function isBulk(body: Record<string, unknown>): boolean {
  return body.bulk === true || body.targetTenants !== undefined
}

/**
 * An approval request an OpenIntuneBaseline run started is gated like the OIB action itself
 * (see /api/oib below): creating and undoing are open to every plan, updating in place and
 * changing assignments are paid, and a drift fix needs drift revert.
 */
function oibApprovalFeatures(link: OibApprovalLink): Feature[] {
  if (link.kind === "undo" || (link.action === "create" && !link.fromExistingPolicy)) return []
  return [link.kind === "fix" ? "driftRevert" : "replaceRestore"]
}

/**
 * The paid features an API request uses, from its path and JSON body; empty when every plan
 * may make it. The renderer shows the same limits; this is where they hold.
 */
export function requiredFeatures(pathname: string, body: Record<string, unknown>): Feature[] {
  switch (pathname) {
    case "/api/backup/start": {
      const features: Feature[] = []
      if (typeof body.storageAccountName === "string" && !isLocalAccount(body.storageAccountName)) features.push("azureStorage")
      if (isBulk(body)) features.push("bulkActions")
      return features
    }
    case "/api/tenant-metadata/save":
    case "/api/tenant-metadata/delete":
      return typeof body.storageAccountName === "string" && !isLocalAccount(body.storageAccountName) ? ["azureStorage"] : []
    case "/api/detect-drifts":
      return isBulk(body) ? ["bulkActions"] : []
    case "/api/restore-backup": {
      if (body.approvalAction) {
        if (!["submit", "complete"].includes(String(body.approvalAction))) return []
        const record = typeof body.tenantId === "string" ? restoreApprovals(body.tenantId).find(entry => entry.id === body.approvalId) : undefined
        if (record?.oib) return oibApprovalFeatures(record.oib)
        return record ? [...(record.mode === "replace" ? ["replaceRestore" as const] : []), ...(record.assignments ? ["restoreAssignments" as const] : [])] : []
      }
      const features: Feature[] = []
      const selected = Array.isArray(body.selectedPolicies) ? body.selectedPolicies.length : 0
      if (body.targetTenants !== undefined) features.push("bulkActions")
      if (body.restoreType !== "selective" || selected > 1) features.push("fullRestore")
      if (body.mode === "replace") features.push("replaceRestore")
      if (body.assignments === true) features.push("restoreAssignments")
      // Any plan may choose the prefix of its copies. The prefix of recovery drills is part of that feature.
      if (body.prefix === DRILL_PREFIX) features.push("recoveryDrill")
      return features
    }
    case "/api/restore-configuration":
      return body.operation === "update" ? ["replaceRestore"] : []
    // Release builds leave the identity recovery route to return its own 404.
    case "/api/identity-recovery":
      return expandedEntraScope ? ["directoryRestore"] : []
    case "/api/restore-directory":
      // Saved-page cancellation, read-only reconciliation and local discard remain available after a plan ends.
      return body.action === "cancel" || body.action === "discard" || body.action === "reconcile" ? [] : ["directoryRestore"]
    case "/api/restore-validate":
      return ["fullRestore"]
    case "/api/revert-policy":
      return body.action === "revert" ? ["driftRevert"] : []
    case "/api/download-backup":
      return body.auditArchiveFormat === undefined ? [] : ["auditLog"]
    // Audit reads require entitlement. Every plan can write entries via /api/audit/log.
    case "/api/audit/logs":
    case "/api/audit/stats":
    case "/api/audit/export":
    case "/api/audit/cleanup":
      return ["auditLog"]
    case "/api/frameworks": {
      const feature = typeof body.frameworkId === "string" ? frameworkFeature(body.frameworkId) : null
      const action = typeof body.action === "string" ? body.action : ""
      if (feature === "regulatoryAssessments" && (action === "native-start" || action === "native-assess" || action === "assess" || action === "assess-start" || FRAMEWORK_EXPORTS.has(action))) return [feature]
      if ((action === "assess" || action === "assess-start" || action === "assess-status" || action === "cis-catalog" || action === "cis-fetch-pack" || action === "workspace-cis-work" || action.startsWith("workspace-cis-exception-") || FRAMEWORK_EXPORTS.has(action)) && feature === "baselineAllPlatforms") return [feature]
      return []
    }
    case "/api/oib": {
      // Community deploys, compares and validates the OpenIntuneBaseline on every platform in one
      // tenant, and assigns the new policies to groups; updating existing policies in place,
      // changing the assignments of deployed policies and resetting drift are paid.
      const features: Feature[] = []
      const updates = Array.isArray(body.items) && body.items.some((item: { mode?: unknown }) => item?.mode === "update")
      if (body.action === "oib-deploy" && updates) features.push("replaceRestore")
      if (body.action === "oib-assign") features.push("replaceRestore")
      if (body.action === "oib-fix") features.push("driftRevert")
      // Deployments to the tenants after the first are an MSP action on each of them.
      if ((body.action === "oib-deploy" || body.action === "oib-fix") && body.bulk === true) features.push("bulkActions")
      return features
    }
    case "/api/sync": {
      // A Sync run to more than one target is an MSP action on every tenant it names. For one
      // target, the route checks that both tenants have an active Pro or MSP entitlement.
      const features = typeof body.action === "string" ? featureRouteFeatures(pathname, body.action) : []
      if (features.length && Array.isArray(body.targetTenants) && body.targetTenants.length > 1) features.push("bulkActions")
      return features
    }
    case "/api/recovery-drill": {
      // A drill into another tenant is a copy to another tenant, an MSP action on both.
      const features = typeof body.action === "string" ? featureRouteFeatures(pathname, body.action) : []
      if (features.length && body.targetTenants !== undefined) features.push("bulkActions")
      return features
    }
    default:
      return isFeatureRoute(pathname) && typeof body.action === "string" ? featureRouteFeatures(pathname, body.action) : []
  }
}

/** The first paid feature a request uses, or null. */
export function requiredFeature(pathname: string, body: Record<string, unknown>): Feature | null {
  return requiredFeatures(pathname, body)[0] ?? null
}

/**
 * The one target of a restore that Pro may make into the other tenant of its license: unassigned
 * copies into exactly one tenant, not a bulk run and not an approval step. Anything else that names
 * targetTenants stays an MSP action.
 */
function otherTenantCopyTarget(pathname: string, body: Record<string, unknown>): string | null {
  if (pathname !== "/api/restore-backup" || body.approvalAction !== undefined || body.bulk !== undefined) return null
  if (!Array.isArray(body.targetTenants) || body.targetTenants.length !== 1) return null
  if (body.mode !== undefined && body.mode !== "copy") return null
  if (body.assignments !== undefined && body.assignments !== false) return null
  const target = (body.targetTenants[0] as { tenantId?: unknown } | null)?.tenantId
  return isGuid(target) && isGuid(body.tenantId) && target.toLowerCase() !== body.tenantId.toLowerCase() ? target : null
}

/**
 * An ApiHost guard that answers 402 with an upgrade message when the tenant's plan does
 * not include the feature a request uses. planOf resolves the plan (claiming Community for
 * a first unlicensed tenant); null means the tenant cannot be used, which the request
 * itself then reports.
 *
 * otherTenantOf, when given, says whether two tenants are the two tenants of one Pro license
 * (shared/other-tenant-restore.ts). Pro then restores a backup into the other tenant without MSP.
 * Without it, or when it fails, restores into another tenant need MSP as before.
 */
export function planGuard(
  planOf: (tenantId: string) => Promise<Plan | null>,
  otherTenantOf?: (source: string, target: string) => boolean,
  auditLogAllowed?: (tenantId: string) => boolean,
  cisRemediationAllowed?: (tenantId: string) => boolean,
) {
  return async (request: Request): Promise<Response | null> => {
    if (request.method !== "POST") return null
    const pathname = new URL(request.url).pathname.replace(/\/$/, "")
    let body: Record<string, unknown>
    try {
      body = (await request.clone().json()) as Record<string, unknown>
    } catch {
      return null
    }
    // The roadmap workflows always name the tenant they act on.
    if (isFeatureRoute(pathname) && (typeof body?.tenantId !== "string" || typeof body.action !== "string")) {
      return Response.json({ error: "tenantId and action are required" }, { status: 400 })
    }
    let features = requiredFeatures(pathname, body ?? {})
    if (!features.length) return null
    // A malformed bulk target must not be quietly dropped from the plan check.
    if ((pathname === "/api/backup/start" || pathname === "/api/detect-drifts") && body.targetTenants !== undefined) {
      const malformed = !Array.isArray(body.targetTenants) || body.targetTenants.some((target: { tenantId?: unknown }) => typeof target?.tenantId !== "string")
      if (malformed) return Response.json({ error: "targetTenants must name every tenant in the bulk action" }, { status: 400 })
    }
    // A tenantId of another type must not skip the plan check.
    if (typeof body.tenantId !== "string") {
      return body.tenantId === undefined ? null : Response.json({ error: "tenantId must be a string" }, { status: 400 })
    }
    // Actions across tenants need the plan on every tenant they touch.
    const targets = Array.isArray(body.targetTenants)
      ? body.targetTenants.map((target: { tenantId?: unknown }) => target?.tenantId).filter((id): id is string => typeof id === "string")
      : []
    // Tenants are licensed by ID. Anything else (for example `x/../<id>`, which a token URL
    // resolves to <id>) would resolve to no plan and must not pass as an unusable tenant.
    const namedTargets = Array.isArray(body.targetTenants) ? body.targetTenants.map((target: { tenantId?: unknown }) => target?.tenantId) : []
    if (!isGuid(body.tenantId) || !namedTargets.every(isGuid)) {
      return Response.json({ error: "tenantId must be a tenant ID" }, { status: 400 })
    }
    // A new CIS assessment reads the tenant against licensed content, so it needs a current plan
    // here and is never left to the request; saved results stay readable and exportable.
    const newCisAssessment = pathname === "/api/frameworks" && (body.action === "assess" || body.action === "assess-start") && typeof body.frameworkId === "string" && CIS_FRAMEWORKS.has(body.frameworkId)
    const metadataWrite = pathname === "/api/tenant-metadata/save" || pathname === "/api/tenant-metadata/delete"
    const directoryRestore = pathname === "/api/restore-directory" || pathname === "/api/identity-recovery"
    // Each tenant's plan is resolved once per request.
    const plans = new Map<string, Promise<Plan | null>>()
    const planFor = (tenantId: string) => {
      const key = tenantId.toLowerCase()
      if (!plans.has(key)) plans.set(key, planOf(tenantId))
      return plans.get(key)!
    }
    const restoreCopy = pathname === "/api/restore-backup" && body.approvalAction === undefined && body.targetTenants !== undefined
    const copyTarget = otherTenantOf ? otherTenantCopyTarget(pathname, body) : null
    if (copyTarget && otherTenantOf) {
      // Resolving both plans first refreshes an expired token, so the rule reads current
      // entitlements. Both tenants still need every other feature the restore uses, checked below.
      await planFor(body.tenantId)
      await planFor(copyTarget)
      let sameLicense = false
      try { sameLicense = otherTenantOf(body.tenantId, copyTarget) === true } catch { sameLicense = false }
      if (sameLicense) features = [...features.filter((feature) => feature !== "bulkActions"), "otherTenantRestore"]
    }
    for (const tenantId of [body.tenantId, ...targets]) {
      const plan = await planFor(tenantId)
      if (!plan && (features.includes("regulatoryAssessments") || features.includes("auditLog") || features.includes("cisRemediation"))) {
        return Response.json({ error: "The license could not be verified. Retry activation on the License page." }, { status: 403 })
      }
      // Single tenant calls leave an unusable tenant to the request itself. A bulk run must be
      // refused as a whole before any work starts, so an unusable tenant refuses it here.
      if (tenantId === body.tenantId && !plan && !newCisAssessment && !metadataWrite && !directoryRestore && !((pathname === "/api/backup/start" || pathname === "/api/detect-drifts") && isBulk(body))) return null
      const missing = features.find((feature) => !plan || (feature === "auditLog"
        ? !(auditLogAllowed?.(tenantId) ?? allowsAuditLog(plan, undefined))
        : feature === "cisRemediation" ? !(cisRemediationAllowed?.(tenantId) ?? allowsCisRemediation(plan, undefined))
        : !allows(plan, feature)))
      if (missing) return Response.json({ error: restoreCopy && missing === "bulkActions" ? OTHER_TENANT_RESTORE_NOTE : upgradeMessage(missing), upgrade: missing }, { status: 402 })
    }
    return null
  }
}
