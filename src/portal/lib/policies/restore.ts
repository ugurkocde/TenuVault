import { typeForFolder, type Item } from "../../../shared/intune/registry"

export function validPolicyPath(path: unknown, backupId: string): path is string {
  if (typeof path !== "string") return false
  for (const char of path) if (char === "\\" || char.charCodeAt(0) < 32) return false
  const parts = path.split("/")
  if (parts.length !== 3 || parts[0] !== backupId || parts.some(part => part === ".." || part === ".")) return false
  const folder = parts[1]!
  return (!!typeForFolder(folder) || /^DeviceCompliancePolicies$/i.test(folder)) && parts[2]!.endsWith(".json")
}

export function redactSnapshot(folder: string, snapshot: Item) {
  if (folder === "AppleAutomatedEnrollment" && Array.isArray(snapshot.enrollmentProfiles)) {
    for (const profile of snapshot.enrollmentProfiles) {
      if (profile && typeof profile === "object" && !Array.isArray(profile)) delete profile.adminAccountPassword
    }
  }
}
