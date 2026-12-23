import type { Item } from "./registry"

/**
 * Backups check the Apple MDM push certificate, Apple VPP tokens, iOS app provisioning profiles and active or expired Cloud PKI authorities
 * for expiry. Alerts include names and expiry dates and omit the credentials themselves.
 * An expired push certificate stops Apple devices from checking in until it is renewed with the same
 * Apple ID. An expired VPP token stops app licensing and updates. An expired provisioning profile
 * stops apps signed with it from opening.
 */
export type ExpiringFolder = "ApplePushCertificate" | "VppTokens" | "IosProvisioningProfiles" | "CloudPkiAuthorities"

export interface ExpiringCredential {
  folder: ExpiringFolder
  /** The backed-up object's ID: one alert per credential, expiry date and band. */
  id: string
  name: string
  /** ISO date and time the credential expires. */
  expiresAt: string
}

const FOLDERS = new Set<string>(["ApplePushCertificate", "VppTokens", "IosProvisioningProfiles", "CloudPkiAuthorities"])

/** The recorded expiry, or undefined for other folders, invalid dates and the year-one placeholder. */
export function credentialExpiry(folder: string, snapshot: Item, name: string): ExpiringCredential | undefined {
  if (!FOLDERS.has(folder)) return undefined
  const authority = folder === "CloudPkiAuthorities"
  const status = snapshot.certificationAuthorityStatus
  if (authority && status !== "active" && status !== "expired") return undefined
  const expiresAt = authority ? snapshot.validityEndDateTime : snapshot.expirationDateTime
  const id = snapshot.id
  if (typeof expiresAt !== "string" || expiresAt.startsWith("0001-01-01") || !Number.isFinite(Date.parse(expiresAt))) return undefined
  if (typeof id !== "string" || !id) return undefined
  return { folder: folder as ExpiringFolder, id, name, expiresAt }
}
