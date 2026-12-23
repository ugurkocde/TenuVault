import type { TenantLicenseStatus } from "./ipc"

export type LicensePairView = Pick<TenantLicenseStatus, "tenantId" | "entitled" | "plan" | "source" | "licenseGroup">

/**
 * Whether a Pro license may restore a backup of `source` into `target`, the other tenant of the
 * same license: both are entitled Pro tenants licensed by the same key (this computer's key or one
 * organization license), or both run a Pro trial on this computer. MSP tenants never take this
 * path; they copy into any connected MSP tenant. Missing license data never passes.
 *
 * The main process (api/plan-gates.ts) and the restore wizard both read this, so the gate and the
 * offered target always agree.
 */
export function otherTenantOfLicense(tenants: readonly LicensePairView[], source: string, target: string): boolean {
  if (typeof source !== "string" || typeof target !== "string" || source.toLowerCase() === target.toLowerCase()) return false
  const find = (id: string) => tenants.find((entry) => typeof entry?.tenantId === "string" && entry.tenantId.toLowerCase() === id.toLowerCase())
  const from = find(source)
  const to = find(target)
  if (!from || !to) return false
  const pro = (tenant: LicensePairView) => tenant.entitled === true && tenant.plan === "pro"
  if (!pro(from) || !pro(to)) return false
  // Each tenant trial is its own token, so two trials on this computer pair by their source.
  if (from.source === "trial" || to.source === "trial") return from.source === "trial" && to.source === "trial"
  const licensed = (tenant: LicensePairView) => tenant.source === "key" || tenant.source === "tenant"
  return licensed(from) && licensed(to) && typeof from.licenseGroup === "string" && from.licenseGroup.length > 0 && from.licenseGroup === to.licenseGroup
}
