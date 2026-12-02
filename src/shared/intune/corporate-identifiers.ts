import { isGraphId } from "../security"
import type { Item, Json, ReviewChange, Step } from "./registry"

/**
 * Corporate device identifiers (Devices > Enrollment > Corporate device identifiers), read from
 * deviceManagement/importedDeviceIdentities.
 *
 * An identifier marks a device as corporate-owned before it enrolls: an IMEI, a serial number, or a
 * manufacturer, model and serial number. Nothing in it is secret, so a deleted identifier is imported
 * again from the backup with its type and description. The enrollment state and the contact and
 * modification times change on their own and are not stored.
 *
 * Microsoft Graph documents create and update requests for single identifiers, but answers both with
 * "No OData route exists" (lab, 2026-11-29). The importDeviceIdentityList action works for both: it
 * imports a list and, with overwriteImportedDeviceIdentities, replaces an identifier that already
 * exists. It answers with one result per identifier, whose status says whether it was imported.
 * Intune derives the ID from the identifier, so an identifier imported again keeps its ID. Lists
 * return that ID URL-encoded (ending in %3d), single reads decoded (ending in =); backups store it
 * decoded, which reads back as the same object.
 */

/**
 * What a backup keeps of each identifier. Not the platform: Intune stores "unknown" whatever an import
 * sends for a serial number (lab, 2026-11-29), so a platform difference could never be restored.
 */
export const CORPORATE_IDENTIFIER_PROPERTIES = ["importedDeviceIdentifier", "importedDeviceIdentityType", "description"]

export const CORPORATE_IDENTIFIER_IMPORT = "deviceManagement/importedDeviceIdentities/importDeviceIdentityList"

const IDENTITY_TYPES = new Set(["imei", "serialNumber", "manufacturerModelSerial"])
const text = (value: Json | undefined): string => (typeof value === "string" ? value : "")

/** The ID as a single read returns it: lists return it URL-encoded. */
export function corporateIdentifierId(id: string): string {
  try { return decodeURIComponent(id) } catch { return id }
}

function identity(snapshot: Item): Item {
  const type = text(snapshot.importedDeviceIdentityType)
  if (!text(snapshot.importedDeviceIdentifier).trim()) throw new Error("This corporate device identifier has no identifier value, so it cannot be restored.")
  if (!IDENTITY_TYPES.has(type)) throw new Error("This corporate device identifier has no identifier type that Intune accepts, so it cannot be restored.")
  return {
    "@odata.type": "#microsoft.graph.importedDeviceIdentity",
    importedDeviceIdentifier: text(snapshot.importedDeviceIdentifier),
    importedDeviceIdentityType: type,
    // Backups from before the platform was left out may hold it; "" is rejected for the enum.
    platform: text(snapshot.platform) || "unknown",
    description: text(snapshot.description),
  }
}

/** The import body that creates the identifier; one that exists already is left as it is. */
export function corporateIdentifierCreate(snapshot: Item): Item {
  return { importedDeviceIdentities: [identity(snapshot)], overwriteImportedDeviceIdentities: false }
}

export class CreateRefusedError extends Error {}

/** The identifier the import created, or an error when the result does not confirm creation. */
export function corporateIdentifierCreated(response: Item): Item {
  // A write journal replay after a reconciled uncertain import answers with the recorded object.
  if (!Array.isArray(response?.value) && typeof response?.id === "string") {
    const id = corporateIdentifierId(response.id)
    if (isGraphId(id)) return { ...response, id }
  }
  const results = Array.isArray(response?.value) ? (response.value as Item[]) : []
  const result = results.length === 1 ? results[0] : undefined
  if (result?.status === false) {
    throw new CreateRefusedError("Intune did not import this corporate device identifier. Check Devices > Enrollment > Corporate device identifiers in Intune.")
  }
  const id = corporateIdentifierId(text(result?.id))
  if (result?.status !== true || !isGraphId(id)) {
    throw new Error("Intune did not return a valid result for this corporate device identifier import. Check Intune before retrying.")
  }
  return { ...result, id }
}

/** Only import action responses need validation beyond the HTTP status. */
export function corporateIdentifierImportError(path: string, response: Item): Error | undefined {
  if (path !== CORPORATE_IDENTIFIER_IMPORT) return
  try {
    corporateIdentifierCreated(response)
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

/** Replacing imports the backed-up identifier again over the live one, which changes only its description. */
export function corporateIdentifierUpdate(snapshot: Item, current: Item): Step[] {
  if (text(snapshot.description) === text(current.description)) return []
  return [{ method: "POST", path: CORPORATE_IDENTIFIER_IMPORT, body: { importedDeviceIdentities: [identity(snapshot)], overwriteImportedDeviceIdentities: true }, kind: "content" }]
}

export function corporateIdentifierChanges(snapshot: Item, current: Item): ReviewChange[] {
  return text(snapshot.description) === text(current.description)
    ? []
    : [{ label: "Description", from: text(current.description) || "Not set", to: text(snapshot.description) || "Not set", restored: true }]
}
