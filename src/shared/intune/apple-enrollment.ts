import { isGraphId } from "../security"
import { comparisonProfile, sameSnapshot } from "./compare"
import type { Item, ReviewChange, Step } from "./registry"

const IOS = "#microsoft.graph.depIOSEnrollmentProfile"
const MAC = "#microsoft.graph.depMacOSEnrollmentProfile"
const incomplete = "The Apple enrollment profile data is incomplete. Check the backup and the token in Intune."

export function supportedProfile(profile: Item): boolean {
  return profile["@odata.type"] === IOS || profile["@odata.type"] === MAC
}

export function profiles(token: Item): Item[] {
  const values = token.enrollmentProfiles
  if (!Array.isArray(values) || values.some(p => !p || typeof p !== "object" || Array.isArray(p))) throw new Error(incomplete)
  return values as Item[]
}

const readOnly = new Set(["id", "configurationEndpointUrl", "isDefault", "adminAccountPassword", "createdDateTime", "lastModifiedDateTime", "version"])

// Graph resets omitted Setup Assistant settings even on PATCH. Preserve newer fields
// from the live profile when restoring an older backup.
export function profileBody(profile: Item, current?: Item): Item {
  const body = Object.fromEntries(Object.entries({ ...current, ...profile }).filter(([key]) =>
    !readOnly.has(key) && !key.startsWith("#") && (!key.includes("@odata.") || key === "@odata.type")))
  if (body["@odata.type"] === IOS) {
    if (body.enableSharedIPad !== true) delete body.passcodeLockGracePeriodInSeconds
    body.sharedIPadMaximumUserCount ??= 0
    body.companyPortalVppTokenId ||= "00000000-0000-0000-0000-000000000000"
    // PATCH rejects both aliases together. POST needs both. Resolve the saved pair before using live defaults.
    const wait = profile.waitForDeviceConfiguredConfirmation ?? profile.awaitDeviceConfiguredConfirmation
      ?? current?.waitForDeviceConfiguredConfirmation ?? current?.awaitDeviceConfiguredConfirmation ?? false
    body.waitForDeviceConfiguredConfirmation = wait
    if (current) delete body.awaitDeviceConfiguredConfirmation
    else body.awaitDeviceConfiguredConfirmation = wait
  }
  return body
}

export function profileWarnings(snapshot: Item): string[] {
  const warnings: string[] = []
  for (const profile of profiles(snapshot)) {
    if (!supportedProfile(profile)) warnings.push(`Skipped unsupported Apple enrollment profile "${profile.displayName ?? profile.id}" (${profile["@odata.type"] ?? "unknown"}).`)
    else if (profile.adminAccountUserName) warnings.push(`Set the administrator password for "${profile.displayName}" again in Intune.`)
  }
  return [...new Set(warnings)]
}

export function enrollmentPlan(snapshot: Item, current: Item) {
  const saved = profiles(snapshot)
  const live = profiles(current)
  const steps: Step[] = []
  const changes: ReviewChange[] = []
  const warnings = profileWarnings(snapshot)
  const path = "{collection}/{id}/enrollmentProfiles"
  const ids = new Set<string>()
  if (live.some(p => !isGraphId(p.id)) || new Set(live.map(p => p.id)).size !== live.length) throw new Error(incomplete)
  for (const profile of saved.filter(supportedProfile)) {
    const { id, displayName } = profile
    if (!isGraphId(id) || ids.has(id) || typeof displayName !== "string" || !displayName.trim()) throw new Error(incomplete)
    ids.add(id)
    let match = live.find(p => p.id === id)
    if (!match && current.id !== snapshot.id) {
      const sameName = (p: Item) => p.displayName === displayName && p["@odata.type"] === profile["@odata.type"]
      const candidates = live.filter(sameName)
      if (candidates.length === 1 && saved.filter(sameName).length === 1) match = candidates[0]
    }
    if (match && match["@odata.type"] !== profile["@odata.type"]) throw new Error(incomplete)
    const body = profileBody(profile, match)
    const target = match ? `${path}/${encodeURIComponent(String(match.id))}` : path
    const warning = !match && profile.isDefault === true ? `Set "${displayName}" as the default enrollment profile in Intune after creation.` : undefined
    if (!match || !sameSnapshot(comparisonProfile(body), comparisonProfile(profileBody(match, match)))) {
      steps.push({ kind: "content", method: match ? "PATCH" : "POST", path: target, body, ...(!match && { sourceId: id }) })
      changes.push({ label: displayName, from: match ? "Current profile" : "Missing profile", to: match ? "Updated profile" : "New profile", restored: true, warning })
      if (warning) warnings.push(warning)
    }
    if (match && profile.isDefault === true && !match.isDefault) {
      steps.push({ kind: "content", method: "POST", path: `${target}/setDefaultProfile`, body: {} })
      changes.push({ label: displayName, from: "Non-default profile", to: "Default profile", restored: true })
    }
  }
  return { steps, changes, warnings: [...new Set(warnings)] }
}
