import type { ReplacementTenants, TenantLicenseStatus } from "./ipc"

/**
 * Whether a Pro license may copy a backup of `source` into `target` as its replacement tenant.
 *
 * - allowed: both tenants are entitled Pro tenants of the same license, and the license's
 *   replacement pair is exactly source to target.
 * - required: both are Pro tenants of the same license, and the license has no pair yet.
 * - used: the license already has another pair (the reversed direction included).
 * - not-eligible: anything else; such copies stay an MSP action.
 *
 * The licensing service records the pair once per license key and signs it into every token of
 * that key, so it holds across reinstalls and tenant swaps. MSP tenants never use this path.
 */
export type ReplacementAccess =
  | { state: "allowed"; replacement: ReplacementTenants }
  | { state: "required"; canClaim: boolean }
  | { state: "used"; replacement: ReplacementTenants }
  | { state: "not-eligible" }

type TenantView = Pick<TenantLicenseStatus, "tenantId" | "entitled" | "plan" | "source" | "licenseGroup" | "replacement">

export function replacementAccess(tenants: readonly TenantView[], source: string, target: string): ReplacementAccess {
  const find = (id: string) => tenants.find((entry) => entry.tenantId.toLowerCase() === id.toLowerCase())
  const from = find(source)
  const to = find(target)
  if (source.toLowerCase() === target.toLowerCase() || !from || !to) return { state: "not-eligible" }
  const pro = (tenant: TenantView) => tenant.entitled && tenant.plan === "pro" && (tenant.source === "key" || tenant.source === "tenant")
  if (!pro(from) || !pro(to) || !from.licenseGroup || from.licenseGroup !== to.licenseGroup) return { state: "not-eligible" }
  // Both tokens come from the same key. One may be older than the other: the most recently
  // recorded pair wins (after a support reset the key records a new pair with a later date).
  const replacement = [from.replacement, to.replacement]
    .filter((pair): pair is ReplacementTenants => pair !== undefined)
    .sort((a, b) => b.at - a.at)[0]
  if (!replacement) return { state: "required", canClaim: from.source === "key" && to.source === "key" }
  if (replacement.source === source.toLowerCase() && replacement.target === target.toLowerCase()) return { state: "allowed", replacement }
  return { state: "used", replacement }
}
