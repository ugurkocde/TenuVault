import { isSecretKey } from "../../shared/compliance/export"

export const REDACTED = "[redacted by MCP policy]"
export function containsRedaction(value: unknown): boolean {
  return value === REDACTED || !!value && typeof value === "object" && Object.values(value).some(containsRedaction)
}

export const MAX_RAW_JSON_BYTES = 64 * 1024

const scriptKey = /(?:script(?:(?:content|body|payload|text|source|bytes|code|base64|encoded)+)?$)|^(?:shell|powershell|bash|script)(?:commands?|script|body|content|text|payload|code)/
const certificateKey = /^(?:certificate|trustedrootcertificate|privatekey|pkcs12|pfx|pem|certfile)(?:base64|raw|data|blob|bytes|payload|content|text|encoded)*$/
const otherKey = /^(?:commandline|command|shell|powershell|bash|backupkey|decryptionkey|clientassertion|secrettext|authorization|password|passphrase|presharedkey|sharedsecret|clientsecret|secretvalue|accesstoken|refreshtoken|graphtoken)$/
const secretContext = /password|passphrase|presharedkey|sharedsecret|privatekey|clientsecret|secretvalue|secretsettingvalue|certificate|scriptcontent/
const sensitiveText = /-----BEGIN [^-]+-----|\bBearer\s+[A-Za-z0-9._~+/-]+=*|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i
const normalize = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "")
const sensitiveName = (name: string) => isSecretKey(name) || scriptKey.test(name) || certificateKey.test(name) || otherKey.test(name)

export function redactMcpPayload(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return sensitiveText.test(value) ? REDACTED : value
  if (value === null || typeof value !== "object") return value
  if (depth >= 64) return REDACTED
  if (Array.isArray(value)) return value.map(item => redactMcpPayload(item, depth + 1))
  const record = value as Record<string, unknown>
  const namedSecret = [record.field, record.key, record.property, record.name].some(field =>
    typeof field === "string" && sensitiveName(normalize(field)))
  const secretValue = namedSecret || record.isEncrypted === true || typeof record.certFileName === "string" ||
    [record.omaUri, record.settingDefinitionId, record["@odata.type"]].some(field => typeof field === "string" && secretContext.test(normalize(field)))
  const opaqueProfile = typeof record["@odata.type"] === "string" && /custom(?:configuration|profile)$/i.test(record["@odata.type"])
  return Object.fromEntries(Object.entries(record).map(([field, item]) => {
    if (sensitiveText.test(field)) return [REDACTED, REDACTED]
    const key = normalize(field)
    const hide = isSecretKey(key) && item !== null && typeof item !== "boolean" ||
      scriptKey.test(key) || certificateKey.test(key) || otherKey.test(key) ||
      /^(?:encrypted|secret)?omauri(?:encrypted|secret)?value/.test(key) ||
      ((secretValue || opaqueProfile) && /value|data|content|payload|blob|bytes|plaintext|^before$|^after$|^from$|^to$/.test(key))
    return [field, hide ? REDACTED : redactMcpPayload(item, depth + 1)]
  }))
}

export function cappedRawJson(value: unknown): { rawJson?: unknown; truncated: boolean } {
  const rawJson = redactMcpPayload(value)
  if (rawJson !== undefined && Buffer.byteLength(JSON.stringify(rawJson)) <= MAX_RAW_JSON_BYTES) return { rawJson, truncated: false }
  return { truncated: true }
}
