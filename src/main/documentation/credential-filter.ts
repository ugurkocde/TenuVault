import { isSecretKey } from "../../shared/compliance/export"
import type { Item } from "../../shared/intune/registry"
import { redactMcpPayload, REDACTED } from "../mcp/redactor"

export { REDACTED }

export function cleanText(value: string) {
  return value.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029\ufffe\uffff]/gu, " ").trim()
}

export function isCredentialText(value: string) {
  return redactMcpPayload(value) === REDACTED
}

export function isUnsafeText(value: string, name = false) {
  // Renderers escape literal name tags. Only the markup check may ignore them.
  const checked = name ? value.replace(/<[a-z][a-z0-9_-]{0,30}>/gi, " ") : value
  return isCredentialText(value) || /[<>{}]|:\/\/|(?:password|token|secret|key|authorization)\s*[:=]|[a-z0-9+/]{64}/i.test(checked)
}

export function reportText(value: unknown): string {
  if (typeof value !== "string" || value.length > 256) return ""
  const text = cleanText(value)
  return isUnsafeText(text) ? "" : text
}

export function idType(entry?: Item) {
  const value = entry?.["@odata.type"]
  return typeof value === "string" && value.length < 200 ? value.toLowerCase().replace(/^#?microsoft\.graph\./, "") : ""
}

export function isSensitiveEntry(entry?: Item) {
  return entry?.isEncrypted === true || /secret|credential|encrypted|certificate|scriptcontent/i.test(idType(entry))
}

export function isSensitiveSetting(definition: string, ...entries: (Item | undefined)[]) {
  return isSecretKey(definition) || /passcode|pinvalue|privatekey|preshared|certificate|scriptcontent/i.test(definition) ||
    entries.some(isSensitiveEntry)
}
