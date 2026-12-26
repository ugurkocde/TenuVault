import { verify, type KeyObject } from "node:crypto"

export interface AssessmentGrant { token: string; expires: number }

/** A separate signed envelope. No plan, activation or paid-token semantics. */
export function verifyAssessmentGrant(token: unknown, keys: readonly KeyObject[], tenant: string, install: string, now = Date.now()): AssessmentGrant | null {
  if (typeof token !== "string" || token.length > 4096 || !/^cis1\.[\w-]+\.[\w-]+$/.test(token)) return null
  const [, body, signature] = token.split(".")
  try {
    if (!keys.some(key => verify(null, Buffer.from(`cis1.${body}`), key, Buffer.from(signature!, "base64url")))) return null
    const grant = JSON.parse(Buffer.from(body!, "base64url").toString("utf8"))
    if (Object.keys(grant).sort().join() !== "aud,exp,iat,installId,level,tenantId,v" ||
        grant.v !== 1 || grant.aud !== "cis-assessment" || grant.level !== 1 || grant.tenantId !== tenant ||
        !install || grant.installId !== install || !Number.isSafeInteger(grant.iat) || !Number.isSafeInteger(grant.exp) ||
        grant.iat * 1000 > now + 60000 || grant.exp <= grant.iat || grant.exp * 1000 + 60000 <= now || grant.exp - grant.iat > 300) return null
    return { token, expires: grant.exp * 1000 + 60000 }
  } catch { return null }
}
