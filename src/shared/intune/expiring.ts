import type { Item } from "./registry"

/**
 * Apple credentials an Intune tenant depends on that expire on a date: the Apple MDM push certificate
 * and Apple VPP tokens. A backup records their names and expiry dates (never the credential itself), so
 * TenuVault can warn before one runs out. An expired push certificate stops Apple devices from checking
 * in until it is renewed with the same Apple ID; an expired VPP token stops its app licenses and updates.
 */
export type ExpiringFolder = "ApplePushCertificate" | "VppTokens"

export interface ExpiringCredential {
  folder: ExpiringFolder
  /** The backed-up object's ID: one alert per credential, expiry date and band. */
  id: string
  name: string
  /** ISO date and time the credential expires. */
  expiresAt: string
}

const FOLDERS = new Set<string>(["ApplePushCertificate", "VppTokens"])

/** The expiry a backed-up snapshot records, or undefined for other types and for snapshots without a valid date. */
export function credentialExpiry(folder: string, snapshot: Item, name: string): ExpiringCredential | undefined {
  if (!FOLDERS.has(folder)) return undefined
  const expiresAt = snapshot.expirationDateTime
  const id = snapshot.id
  if (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)) || typeof id !== "string" || !id) return undefined
  return { folder: folder as ExpiringFolder, id, name, expiresAt }
}
