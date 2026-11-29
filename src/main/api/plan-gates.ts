import { restoreApprovals } from "../storage/restore-approvals"
import { isLocalAccount } from "../storage/blob-emulator"
import { allows, CIS_FRAMEWORKS, upgradeMessage, type Feature, type Plan } from "../../shared/plans"
import { featureRouteFeatures, isFeatureRoute } from "../../shared/feature-routes"
import { isGuid } from "../../shared/security"
import type { ReplacementAccess } from "../../shared/replacement"

// Framework report exports: native comparisons and saved policy pack assessments.
const FRAMEWORK_EXPORTS = new Set(["native-pdf", "native-csv", "native-json", "workspace-pdf", "workspace-csv", "workspace-json", "workspace-cis-pdf"])

/** A bulk run names every tenant it touches in targetTenants, like a restore copy, or marks itself bulk, like an OIB deploy to a further tenant. Single tenant calls carry neither. */
function isBulk(body: Record<string, unknown>): boolean {
  return body.bulk === true || body.targetTenants !== undefined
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
        return record ? [...(record.mode === "replace" ? ["replaceRestore" as const] : []), ...(record.assignments ? ["restoreAssignments" as const] : [])] : []
      }
      const features: Feature[] = []
      const selected = Array.isArray(body.selectedPolicies) ? body.selectedPolicies.length : 0
      if (body.targetTenants !== undefined) features.push("bulkActions")
      if (body.restoreType !== "selective" || selected > 1) features.push("fullRestore")
      if (body.mode === "replace") features.push("replaceRestore")
      if (body.assignments === true) features.push("restoreAssignments")
      return features
    }
    case "/api/restore-configuration":
      return body.operation === "update" ? ["replaceRestore"] : []
    case "/api/restore-directory":
      // Saved-page cancellation, read-only reconciliation and local discard remain available after a plan ends.
      return body.action === "cancel" || body.action === "discard" || body.action === "reconcile" ? [] : ["directoryRestore"]
    case "/api/restore-validate":
      return ["fullRestore"]
    case "/api/revert-policy":
      return body.action === "revert" ? ["driftRevert"] : []
    // The audit log is Pro and MSP; /api/audit/log stays open so the main process can write entries.
    case "/api/audit/logs":
    case "/api/audit/stats":
    case "/api/audit/export":
    case "/api/audit/cleanup":
      return ["auditLog"]
    case "/api/frameworks": {
      // Community assesses and exports every framework; licensed CIS content (assessments and
      // reports) is paid.
      const action = typeof body.action === "string" ? body.action : ""
      if ((action === "assess" || action === "assess-start" || action === "assess-status" || action === "cis-catalog" || action === "cis-fetch-pack" || FRAMEWORK_EXPORTS.has(action)) && typeof body.frameworkId === "string" && CIS_FRAMEWORKS.has(body.frameworkId)) return ["baselineAllPlatforms"]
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
    default:
      return isFeatureRoute(pathname) && typeof body.action === "string" ? featureRouteFeatures(pathname, body.action) : []
  }
}

/** The first paid feature a request uses, or null. */
export function requiredFeature(pathname: string, body: Record<string, unknown>): Feature | null {
  return requiredFeatures(pathname, body)[0] ?? null
}

/**
 * A restore that copies a backup into exactly one other tenant, as unassigned copies: the only
 * cross-tenant restore a Pro license may make, into its replacement tenant.
 */
function replacementCopyTarget(pathname: string, body: Record<string, unknown>): string | null {
  if (pathname !== "/api/restore-backup" || body.approvalAction !== undefined) return null
  if (!Array.isArray(body.targetTenants) || body.targetTenants.length !== 1 || body.bulk === true) return null
  if ((body.mode ?? "copy") !== "copy" || body.assignments === true) return null
  const target = (body.targetTenants[0] as { tenantId?: unknown } | null)?.tenantId
  return typeof target === "string" && isGuid(target) ? target : null
}

const REPLACEMENT_USED = "This Pro license already has a replacement tenant, so backups can only be copied into that tenant. Email support@tenuvault.com to change it."

/**
 * An ApiHost guard that answers 402 with an upgrade message when the tenant's plan does
 * not include the feature a request uses. planOf resolves the plan (claiming Community for
 * a first unlicensed tenant); null means the tenant cannot be used, which the request
 * itself then reports. replacementOf, when given, lets a Pro license copy a backup into its
 * one replacement tenant (see shared/replacement.ts) instead of needing MSP.
 */
export function planGuard(planOf: (tenantId: string) => Promise<Plan | null>, replacementOf?: (source: string, target: string) => ReplacementAccess) {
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
    // A Pro license copies a backup into its one replacement tenant without MSP. Both tenants'
    // plans are still checked below for every other feature the restore uses.
    const replacementTarget = replacementOf && typeof body.tenantId === "string" && isGuid(body.tenantId) ? replacementCopyTarget(pathname, body) : null
    if (replacementTarget && replacementOf) {
      // Resolving both plans first refreshes a token that expired, so the pair below is read
      // from current tokens; the loop further down then reuses the fresh entitlements.
      await planOf(body.tenantId as string)
      await planOf(replacementTarget)
      const access = replacementOf(body.tenantId as string, replacementTarget)
      // The copy still needs a Pro plan on both tenants, checked below like every other feature.
      if (access.state === "allowed") features = [...features.filter((feature) => feature !== "bulkActions"), "replacementRestore"]
      else if (access.state === "required") {
        return Response.json({
          error: access.canClaim
            ? "Set this tenant as the replacement tenant of your Pro license to copy this backup into it."
            : "The license key holder must set the replacement tenant of this Pro license from their computer first.",
          upgrade: "replacementRestore",
          replacementClaim: "required",
          canClaim: access.canClaim,
        }, { status: 402 })
      } else if (access.state === "used") {
        return Response.json({ error: REPLACEMENT_USED, upgrade: "replacementRestore", replacementClaim: "used", replacement: access.replacement }, { status: 402 })
      }
    }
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
    const directoryRestore = pathname === "/api/restore-directory"
    for (const tenantId of [body.tenantId, ...targets]) {
      const plan = await planOf(tenantId)
      // Single tenant calls leave an unusable tenant to the request itself. A bulk run must be
      // refused as a whole before any work starts, so an unusable tenant refuses it here.
      if (tenantId === body.tenantId && !plan && !newCisAssessment && !metadataWrite && !directoryRestore && !((pathname === "/api/backup/start" || pathname === "/api/detect-drifts") && isBulk(body))) return null
      const missing = features.find((feature) => !plan || !allows(plan, feature))
      if (missing) return Response.json({ error: upgradeMessage(missing), upgrade: missing }, { status: 402 })
    }
    return null
  }
}
