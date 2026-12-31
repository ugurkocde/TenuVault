export const SERVICE_REDACTED = "[redacted by Windows service]"

export function redactionMarker(value: unknown): boolean {
  return typeof value === "string" && /\[redacted(?: by (?:Windows service|MCP policy|TenuVault))?\]/i.test(value)
}

export function containsRedaction(value: unknown): boolean {
  return redactionMarker(value) || !!value && typeof value === "object" && Object.values(value).some(containsRedaction)
}

function serviceHidden(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value === SERVICE_REDACTED
  const row = value as Record<string, unknown>
  return row.content === SERVICE_REDACTED && (row.format === "xml" || row.format === "json") && Object.keys(row).length === 2
}

// Comparison callers establish provenance from the service manifest. Strip
// hidden fields from both sides before export masking can change the marker.
// Write guards still reject every kind of redaction via containsRedaction.
export function serviceComparison<T>(projected: boolean, before: T, after: T): [T, T] {
  if (!projected) return [before, after]
  function visible(value: unknown, peer: unknown): unknown {
    if (serviceHidden(value) || serviceHidden(peer)) return undefined
    if (Array.isArray(value)) return value
      .map((item, index) => visible(item, Array.isArray(peer) ? peer[index] : undefined))
      .filter(item => item !== undefined)
    if (!value || typeof value !== "object") return value
    const other = peer && typeof peer === "object" ? peer as Record<string, unknown> : {}
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
      const field = visible(item, Object.hasOwn(other, key) ? other[key] : undefined)
      return field === undefined ? [] : [[key, field]]
    }))
  }
  return [visible(before, after) as T, visible(after, before) as T]
}
