export function matchesTenantPolicyName(
  policy: { name?: unknown; id?: unknown },
  name: string,
  excludeId?: string,
): boolean {
  return typeof policy.name === "string" && policy.name.toLowerCase() === name.toLowerCase() &&
    (excludeId === undefined || typeof policy.id !== "string" || policy.id.toLowerCase() !== excludeId.toLowerCase())
}
