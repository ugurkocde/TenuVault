import type { Feature } from "../../shared/plans"
import { HUBS } from "../features/hubs"
import { useSelectedTenant } from "~/contexts/TenantContext"
import { tenantLicense, useLicense } from "../lib/license"
import { entryBadgeFeature, selectedTenantPlan } from "../lib/selected-plan"
import { PlanBadge } from "./UpgradeNote"

/** The paid features behind each sidebar entry that opens a paid screen: a hub's tabs, the audit log or Copy to Tenants. */
export const NAV_PLAN_FEATURES: Readonly<Record<string, readonly Feature[]>> = {
  "/portal/mcp": ["mcpServer"],
  "/portal/audit": ["auditLog"],
  "/portal/sync": ["sync"],
  ...Object.fromEntries(HUBS.filter(hub => !hub.tabs.some(tab => tab.feature === "community")).map((hub) => [`/portal/${hub.id}`, hub.tabs.map((tab) => tab.feature)])),
}

/**
 * The plan badge of a link to a paid screen, in the sidebar or on a page. It follows the plan of the selected tenant, resolved like the
 * CIS Benchmarks entry and page (`useSelectedTenantPlan`), and shows only when that plan includes
 * none of the link's features. No badge while the plan is not known yet. The link keeps working:
 * the screen behind it explains the plan.
 */
export function NavPlanBadge({ features, className }: { features: readonly Feature[]; className?: string }) {
  const { status, signedInTenantIds } = useLicense()
  const tenantId = useSelectedTenant().selectedTenant?.credentials?.tenantId
  const tenant = tenantLicense(status, tenantId)
  const plan = selectedTenantPlan(status, tenantId, signedInTenantIds)
  const feature = entryBadgeFeature(plan, features, tenant?.signedIn ? tenant.auditLog : status?.auditLog)
  return feature ? <PlanBadge feature={feature} className={className} /> : null
}
