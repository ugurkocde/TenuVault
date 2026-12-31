import { isAbsolute, resolve, sep } from "node:path"
import type { CopyLocation } from "../../shared/managed-backup"
import { isStableBackupFolder } from "../backup/lab-folder"

/** Reading settings must work even when a network share is offline.
 * Check junctions and symlinks separately when approving a new folder. */
export function validCopyLocations(locations: CopyLocation[], resolveAliases = false) {
  if (!Array.isArray(locations) || locations.length > 3) return false
  let bucket = false
  const roots: string[] = []
  for (const location of locations) {
    if (location?.kind === "s3") {
      if (bucket) return false
      bucket = true
    } else if (location?.kind === "folder" && typeof location.root === "string" && isAbsolute(location.root) && roots.length < 2) {
      roots.push(location.root)
    } else return false
  }
  if (roots.length < 2) return true
  const [a, b] = roots as [string, string]
  const normalize = (root: string) => resolve(root).normalize("NFC").toLowerCase().split(sep)
    .map(part => part.replace(/[. ]+$/, "")).join("/").replace(/\/+$/, "") + "/"
  const first = normalize(a), second = normalize(b)
  if (first.startsWith(second) || second.startsWith(first)) return false
  return !resolveAliases || !(isStableBackupFolder(a, b) || isStableBackupFolder(b, a))
}
