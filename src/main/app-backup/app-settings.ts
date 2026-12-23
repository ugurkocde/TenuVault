import { createHash } from "node:crypto"
import { PKG } from "../../shared/app-sources/installers"
import type { IntuneAppScript, MacAppSettings } from "../../shared/app-sources/types"
import { appText } from "./graph-read"

export function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {} }
function scriptText(encoded: unknown): string | null {
  if (typeof encoded !== "string" || encoded.length > 140000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.length > 102400 || bytes.toString("base64") !== encoded) return null
  // UTF-32 is unsupported; its LE BOM otherwise resembles UTF-16LE.
  if (bytes.subarray(0,4).equals(Buffer.from([0xff,0xfe,0,0])) || bytes.subarray(0,4).equals(Buffer.from([0,0,0xfe,0xff]))) return null
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8"
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
    return text.includes("\0") ? null : text
  } catch { return null }
}
export function script(value: unknown, kind: IntuneAppScript["kind"]): IntuneAppScript {
  const row = object(value), encoded = row.content ?? row.scriptContent
  const content = scriptText(encoded)
  const name = appText(row.displayName, 300) || `${kind} script`
  const id = createHash("sha256").update(JSON.stringify([kind,name,content])).digest("hex")
  return { id, name, kind, content, signatureCheck: typeof row.enforceSignatureCheck === "boolean" ? row.enforceSignatureCheck : null, runAs32Bit: typeof row.runAs32Bit === "boolean" ? row.runAs32Bit : null }
}
export function macAppSettings(row: Record<string, unknown>): MacAppSettings {
  const versions = Object.entries(object(row.minimumSupportedOperatingSystem))
    .filter(([key, enabled]) => /^v[0-9]+_[0-9]+$/.test(key) && enabled === true)
  return {
    primaryBundleId: appText(row.primaryBundleId, 512),
    minimumOS: versions.length === 1 ? versions[0]![0].slice(1).replace("_", ".") : null,
    ignoreVersionDetection: typeof row.ignoreVersionDetection === "boolean" ? row.ignoreVersionDetection : null,
    includedApps: Array.isArray(row.includedApps) ? row.includedApps.slice(0, 500).map(item => ({
      bundleId: appText(object(item).bundleId, 512), bundleVersion: appText(object(item).bundleVersion, 200),
    })) : [],
  }
}

export function macAppScripts(row: Record<string, unknown>): IntuneAppScript[] {
  const scripts: IntuneAppScript[] = []
  if (row["@odata.type"] === PKG) {
    for (const [field, kind] of [["preInstallScript", "pre-install"], ["postInstallScript", "post-install"]] as const) {
      if (row[field] != null) scripts.push(script({ scriptContent: object(row[field]).scriptContent }, kind))
    }
  }
  return scripts
}
