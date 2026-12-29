export const SERVICE_REDACTED = "[redacted by Windows service]"

export function redactionMarker(value: unknown): boolean {
  return typeof value === "string" && /\[redacted(?: by (?:Windows service|MCP policy|TenuVault))?\]/i.test(value)
}

export function containsRedaction(value: unknown): boolean {
  return redactionMarker(value) || !!value && typeof value === "object" && Object.values(value).some(containsRedaction)
}
