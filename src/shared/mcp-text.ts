/** Untrusted MCP strings are always shown as capped plain text without control or bidi characters. */
export function mcpSafeText(value: string | undefined, limit: number): string {
  if (!value) return ""
  return value.replace(/[\u202a-\u202e\u2066-\u2069\p{Cc}\p{Cf}]/gu, "").slice(0, limit)
}
