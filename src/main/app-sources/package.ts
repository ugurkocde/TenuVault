import { WIN32, PKG, DMG, type InstallerType } from "../../shared/app-sources/installers"
import { inflateRawSync } from "node:zlib"
import { DOMParser } from "@xmldom/xmldom"
export interface PackageReader {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
}

async function readAt(file: PackageReader, length: number, position: number): Promise<Buffer> {
  const data = Buffer.alloc(length)
  for (let at = 0; at < length;) { const r = await file.read(data, at, length - at, position + at); if (!r.bytesRead) throw new Error("The package is truncated."); at += r.bytesRead }
  return data
}

/** Inspect the ZIP directory without buffering or extracting the installer. ZIP64 is deferred. */
export async function inspectIntunewin(file: PackageReader, size: number): Promise<void> {
  return inspectZip(file, size, false)
}

/** Inspect authenticated source ZIP bytes without extraction or execution. */
export async function inspectSourceZip(file: PackageReader, size: number): Promise<void> {
  return inspectZip(file, size, true)
}

/** Identify the authenticated container without mounting, extracting or executing it. */
export async function inspectCapturedInstaller(file: PackageReader, size: number, type: InstallerType): Promise<void> {
  if (type === WIN32) return inspectSourceZip(file, size)
  if (type === PKG && size > 28) {
    // A flat Apple package is a XAR archive with a compressed table of contents.
    const header = await readAt(file, 28, 0)
    const start = header.readUInt16BE(4), length = header.readBigUInt64BE(8)
    if (header.toString("latin1", 0, 4) === "xar!" && start >= 28 && header.readUInt16BE(6) === 1 &&
        length > 0n && BigInt(start) + length <= BigInt(size) && header.readBigUInt64BE(16) > 0n) return
  }
  if (type === DMG && size > 512) {
    // UDIF stores its block map in a property list before the final koly trailer.
    const trailer = await readAt(file, 512, size - 512)
    const start = trailer.readBigUInt64BE(216), length = trailer.readBigUInt64BE(224)
    if (trailer.toString("latin1", 0, 4) === "koly" && trailer.readUInt32BE(4) === 4 &&
        trailer.readUInt32BE(8) === 512 && length > 0n && start + length <= BigInt(size - 512)) return
  }
  throw new Error("The installer container does not match the captured macOS app type.")
}

async function inspectZip(file: PackageReader, size: number, source: boolean): Promise<void> {
  if (size < 22 || size > 2 * 1024 ** 3) throw new Error("Choose an .intunewin package smaller than 2 GiB.")
  const tailSize = Math.min(size, 65_557)
  const tail = await readAt(file, tailSize, size - tailSize)
  let end = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { end = i; break }
  }
  if (end < 0 || tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6)) throw new Error("This is not a supported .intunewin ZIP package.")
  const count = tail.readUInt16LE(end + 10), length = tail.readUInt32LE(end + 12), offset = tail.readUInt32LE(end + 16)
  if (!count || count > 10_000 || length > 4 * 1024 ** 2 || offset + length > size - tail.length + end) throw new Error("The package directory is invalid or uses unsupported ZIP64 packaging.")
  const directory = await readAt(file, length, offset)
  const entryData = async (local: number, compressed: number, label: string, expectedName: Buffer) => {
    if (local + 30 > offset) throw new Error(`The package ${label} entry is invalid.`)
    const header = await readAt(file, 30, local)
    if (header.readUInt32LE(0) !== 0x04034b50) throw new Error(`The package ${label} header is invalid.`)
    const start = local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
    if (start + compressed > offset) throw new Error(`The package ${label} data is invalid.`)
    const localName = await readAt(file, header.readUInt16LE(26), local + 30)
    if (!localName.equals(expectedName)) throw new Error(`The package ${label} filename does not match its directory entry.`)
    return start
  }
  const seen = new Set<string>()
  let position = 0, metadata = false, content = false, files = 0
  for (let i = 0; i < count; i++) {
    if (position + 46 > length || directory.readUInt32LE(position) !== 0x02014b50) throw new Error("The package directory is damaged.")
    const names = directory.readUInt16LE(position + 28), extra = directory.readUInt16LE(position + 30), comment = directory.readUInt16LE(position + 32)
    const next = position + 46 + names + extra + comment
    if (next > length) throw new Error("The package directory is damaged.")
    const encodedName = directory.subarray(position + 46, position + 46 + names)
    const name = encodedName.toString("utf8").replaceAll("\\", "/")
    if (name.includes("\0") || name.includes(":") || name.startsWith("/") || name.split("/").includes("..")) throw new Error("The package contains an unsafe entry name.")
    const segments = name.split("/").filter(Boolean)
    if (segments.some(part => /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) || seen.has(name.toLowerCase())) throw new Error("The package contains duplicate or unsupported entry names.")
    seen.add(name.toLowerCase())
    if (source) {
      const mode = directory.readUInt32LE(position + 38) >>> 16, method = directory.readUInt16LE(position + 10)
      if (!name || name.split("/").some(part => part === ".") || ((mode & 0xf000) && ![0x8000, 0x4000].includes(mode & 0xf000)) || directory.readUInt16LE(position + 8) & 1 || ![0, 8].includes(method)) throw new Error("The source ZIP contains an unsupported entry.")
      await entryData(directory.readUInt32LE(position + 42), directory.readUInt32LE(position + 20), "source", encodedName)
      if (!name.endsWith("/")) files++
    }
    if (!source && name.toLowerCase() === "intunewinpackage/metadata/detection.xml") {
      const compressed = directory.readUInt32LE(position + 20), expanded = directory.readUInt32LE(position + 24), local = directory.readUInt32LE(position + 42), method = directory.readUInt16LE(position + 10)
      if (compressed > 1024 ** 2 || expanded > 1024 ** 2 || local + 30 > size || directory.readUInt16LE(position + 8) & 1) throw new Error("The package metadata is too large or encrypted.")
      const start = await entryData(local, compressed, "metadata", encodedName)
      const bytes = await readAt(file, compressed, start)
      const xmlBytes = method === 0 ? bytes : method === 8 ? inflateRawSync(bytes, { maxOutputLength: 1024 ** 2 }) : null
      if (!xmlBytes || xmlBytes.length !== expanded) throw new Error("The package metadata compression is unsupported.")
      const xml = xmlBytes.toString("utf8")
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("DTD and entity declarations are not allowed in package metadata.")
      const document = new DOMParser({ onError: () => { throw new Error("The package metadata XML is invalid.") } }).parseFromString(xml, "application/xml")
      if (document.documentElement?.nodeName !== "ApplicationInfo" || document.getElementsByTagName("EncryptionInfo").length !== 1) throw new Error("The package metadata is not an Intune package description.")
      metadata = true
    }
    if (!source && /^intunewinpackage\/contents\/[^/]+\.intunewin$/i.test(name)) {
      await entryData(directory.readUInt32LE(position + 42), directory.readUInt32LE(position + 20), "content", encodedName)
      content = true
    }
    position = next
  }
  if (position !== length || (source ? !files : !metadata || !content)) throw new Error(source ? "The captured source ZIP contains no installer files or has an invalid directory." : "Choose an .intunewin package made with the Microsoft Content Prep Tool.")
}
