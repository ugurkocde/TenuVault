import { DMG, PKG, isMacInstaller } from "../../shared/app-sources/installers"
import { MAX_CAPTURE_BYTES } from "./content-stream"
import { appMetadataGet } from "./graph-read"

const GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
export interface MacContentFile { id: string; name: string; size: number; sizeEncrypted: number }

export function macContainer(name: string): typeof PKG | typeof DMG {
  if (/\.dmg$/i.test(name)) return DMG
  if (/\.pkg$/i.test(name)) return PKG
  throw new Error("Intune did not return a PKG or DMG file.")
}

export function validateMacFile(app: Record<string, unknown>, file: MacContentFile | undefined): asserts file is MacContentFile {
  const type = app["@odata.type"]
  if (!isMacInstaller(type) || !file || typeof file.id !== "string" || !GUID.test(file.id) ||
      typeof file.name !== "string" || file.name !== app.fileName || /[\\/]/.test(file.name) ||
      file.name.length > 255 || Array.from(file.name).some(c => c.charCodeAt(0) < 32) || !/\.(pkg|dmg)$/i.test(file.name) ||
      !Number.isSafeInteger(file.size) || file.size < 29 || file.size > MAX_CAPTURE_BYTES ||
      file.sizeEncrypted !== 48 + (Math.floor(file.size / 16) + 1) * 16 || app.size !== file.sizeEncrypted) {
    throw new Error("The committed macOS installer does not match the app settings.")
  }
}

/** Only read committed file metadata. Graph's storage URI is for uploads. */
export async function readMacContentFile(app: Record<string, unknown>, token: string, fetchImpl: typeof fetch): Promise<MacContentFile> {
  const type = app["@odata.type"], version = app.committedContentVersion
  if (!token || !isMacInstaller(type) || typeof app.id !== "string" || !GUID.test(app.id) ||
      typeof version !== "string" || !/^[1-9]\d{0,19}$/.test(version)) throw new Error("Missing macOS app or committed version.")
  const base = `https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/${app.id}/${type.slice(1)}/contentVersions/${version}`
  const files = await appMetadataGet(`${base}/files?$select=id,name,size,sizeEncrypted,isCommitted,isDependency,isFrameworkFile,uploadState`, token, fetchImpl)
  const row = Array.isArray(files.value) && files.value.length === 1 ? files.value[0] : null
  if (files["@odata.nextLink"] !== undefined || row?.isCommitted !== true || row.isDependency !== false ||
      row.isFrameworkFile !== false || row.uploadState !== "commitFileSuccess") {
    throw new Error("Expected one committed macOS installer in Intune.")
  }
  const { id, name, size, sizeEncrypted } = row
  const file = { id, name, size, sizeEncrypted }
  validateMacFile(app, file)
  return file
}
