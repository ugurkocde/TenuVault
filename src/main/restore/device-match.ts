import type { Item } from "../../shared/intune/registry"
import { RestoreSafetyError } from "../../shared/intune/restore-guards"
import { isGuid, normalizeGuid } from "../../shared/security"
import { isUsableSerial } from "../backup/device-keys"
import type { KeyValueStore } from "../storage/secure-store"
import type { DirectoryReview } from "./directory-9a"
import { safetyReader } from "./safety-reader"
import { directoryMappingKey } from "./directory-object-state"

export interface DeviceCandidate { id: string; displayName: string; operatingSystem: string | null; registrationDateTime: string | null }
export type DeviceMatch =
  | { status: "same" }
  | { status: "matched"; via: "ztdid" | "serial"; candidate: DeviceCandidate }
  | { status: "suggested"; candidates: DeviceCandidate[] }
  | { status: "ambiguous" }
  | { status: "none" }
  | { status: "unverified" }
export interface SavedDevice { id: string; displayName?: string; physicalIds?: string[]; intuneKeys?: { serialNumber?: string; manufacturer?: string | null; model?: string | null } }
/** One read-only GET relative to the Graph v1.0 root. A missing object is null; a refused or failed read throws. */
export type DeviceRead = (path: string, headers?: Record<string, string>) => Promise<Item | null>

/** Reads through the signed-in connection. Only GET requests exist here. */
export const deviceReader = (token: string, fetchImpl: typeof fetch): DeviceRead => (path, headers) => safetyReader(token, fetchImpl, "v1.0", headers).getOptional(path)
const SELECT = "id,deviceId,displayName,operatingSystem,registrationDateTime"
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
const text = (value: unknown) => typeof value === "string" ? value : null
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
const NO_DEVICE = "00000000-0000-0000-0000-000000000000"

/**
 * Finds the live device a backed-up device has become after it registered again. It only reads, never
 * chooses between candidates and reports "unverified" when any read is refused or incomplete.
 * A name match is a suggestion for an admin to check, never an automatic match.
 */
export async function matchDevice(read: DeviceRead, saved: SavedDevice): Promise<DeviceMatch> {
  try {
    if (!isGuid(saved.id)) return { status: "unverified" }
    const savedId = normalizeGuid(saved.id)
    const live = await read(`devices/${savedId}?$select=id`)
    if (live) {
      if (!isGuid(live.id) || normalizeGuid(live.id) !== savedId) return { status: "unverified" }
      return { status: "same" }
    }
    const devices = async (filter: string, extra = "", headers?: Record<string, string>): Promise<DeviceCandidate[]> => {
      const page = await read(`devices?$filter=${encodeURIComponent(filter)}${extra}&$select=${SELECT}`, headers)
      if (!page || !Array.isArray(page.value) || page["@odata.nextLink"] !== undefined) throw new RestoreSafetyError("The device lookup was incomplete.")
      const found = new Map<string, DeviceCandidate>()
      for (const item of page.value as Item[]) {
        if (!item || !isGuid(item.id)) throw new RestoreSafetyError("The device lookup returned an unreadable device.")
        const id = normalizeGuid(item.id)
        if (id !== savedId) found.set(id, { id, displayName: text(item.displayName) ?? id, operatingSystem: text(item.operatingSystem), registrationDateTime: text(item.registrationDateTime) })
      }
      return [...found.values()]
    }
    const ztdids = [...new Set((saved.physicalIds ?? []).filter(value => /^\[ZTDID\]/.test(value)))].slice(0, 3)
    const byZtdid = new Map<string, DeviceCandidate>()
    for (const value of ztdids) for (const candidate of await devices(`physicalIds/any(p:p eq ${quote(value)})`, "&$count=true", { ConsistencyLevel: "eventual" })) byZtdid.set(candidate.id, candidate)
    if (byZtdid.size > 1) return { status: "ambiguous" }
    if (byZtdid.size === 1) return { status: "matched", via: "ztdid", candidate: [...byZtdid.values()][0]! }

    const keys = saved.intuneKeys, serial = keys?.serialNumber
    // A firmware placeholder such as "Defaultstring" is shared by unrelated devices, so it never identifies one.
    if (keys && typeof serial === "string" && isUsableSerial(serial)) {
      const page = await read(`deviceManagement/managedDevices?$filter=${encodeURIComponent(`serialNumber eq ${quote(serial)}`)}&$select=azureADDeviceId,serialNumber,manufacturer,model`)
      if (!page || !Array.isArray(page.value) || page["@odata.nextLink"] !== undefined) throw new RestoreSafetyError("The managed device lookup was incomplete.")
      const agree = (wanted: string | null | undefined, actual: unknown) => !wanted?.trim() || (typeof actual === "string" && same(wanted, actual))
      const ids = new Set<string>()
      for (const row of page.value as Item[]) {
        if (!row || !agree(keys.manufacturer, row.manufacturer) || !agree(keys.model, row.model)) continue
        if (isGuid(row.azureADDeviceId) && normalizeGuid(row.azureADDeviceId) !== NO_DEVICE) ids.add(normalizeGuid(row.azureADDeviceId))
      }
      if (ids.size > 1) return { status: "ambiguous" }
      if (ids.size === 1) {
        const found = await devices(`deviceId eq ${quote([...ids][0]!)}`)
        if (found.length > 1) return { status: "ambiguous" }
        if (found.length === 1) return { status: "matched", via: "serial", candidate: found[0]! }
      }
    }

    if (saved.displayName?.trim()) {
      const candidates = (await devices(`displayName eq ${quote(saved.displayName)}`, "&$top=5")).slice(0, 5)
      if (candidates.length) return { status: "suggested", candidates }
    }
    return { status: "none" }
  } catch {
    return { status: "unverified" }
  }
}

const BLOCKERS: Partial<Record<DeviceMatch["status"], string>> = {
  same: "This device still exists under its saved ID. No match is needed.",
  none: "No live device matched. Register the device again, then review it again.",
  ambiguous: "More than one live device matched. TenuVault will not choose between them.",
  unverified: "The live device lookup could not be completed. Nothing was changed.",
}
const VIA = { ztdid: "Autopilot ZTDID", serial: "Intune serial number" } as const

/** The plain-text row an admin confirms. `existing` is the mapping already saved for this device, if any. */
export function deviceMatchReview(saved: SavedDevice, match: DeviceMatch, tenantId: string, existing?: string | null): DirectoryReview {
  const notices: string[] = []
  const approvals = ["device-match"]
  let blocker = BLOCKERS[match.status]
  const candidates = match.status === "matched" ? [match.candidate] : match.status === "suggested" ? match.candidates : []
  if (match.status === "matched") notices.push(`Matched by ${VIA[match.via]}.`)
  if (match.status === "suggested") {
    approvals.push("device-name-only")
    notices.push("These devices only share the saved name. Check the right one yourself. TenuVault never picks one for you.")
  }
  if (existing) {
    const target = candidates.find(candidate => candidate.id === existing.toLowerCase())
    if (!target && candidates.length) blocker ??= "A different device was already confirmed for this saved device."
    else if (target) notices.push("This match is already saved.")
    else notices.push("A match is already saved for this device.")
  }
  return {
    principal: null, resource: { id: saved.id, name: saved.displayName ?? saved.id, type: "device" }, privilege: "device match", scope: `${tenantId}/device/${saved.id}`,
    approvals: blocker ? [] : approvals, notices, roleAssignable: false, changes: [], ...(blocker ? { blocker } : {}),
    deviceMatch: { status: match.status, ...(match.status === "matched" ? { via: match.via } : {}), candidates },
  }
}

/**
 * Saves "this live device is that saved device". It re-reads the tenant and requires the candidate the admin
 * reviewed, then writes only the local mapping. It never calls a Graph write, and any change refuses.
 */
export async function confirmDeviceMatch(input: { read: DeviceRead; saved: SavedDevice; tenant: string; store: KeyValueStore; previewed: DeviceMatch; candidateId?: string; approved: readonly string[] }): Promise<{ sourceId: string; targetId: string; via: "ztdid" | "serial" | "name" }> {
  const { saved, tenant, store, previewed } = input
  const fail = (message: string): never => { throw new RestoreSafetyError(message) }
  const live = await matchDevice(input.read, saved)
  const chosen = input.candidateId && isGuid(input.candidateId) ? normalizeGuid(input.candidateId) : undefined
  let targetId: string, via: "ztdid" | "serial" | "name"
  if (live.status === "matched") {
    if (previewed.status !== "matched" || previewed.candidate.id !== live.candidate.id || (chosen && chosen !== live.candidate.id)) return fail("The device match changed since it was reviewed. Review this device again.")
    if (!input.approved.includes("device-match")) return fail("Confirm that this is the same device.")
    targetId = live.candidate.id; via = live.via
  } else if (live.status === "suggested") {
    if (!chosen || previewed.status !== "suggested" || !previewed.candidates.some(candidate => candidate.id === chosen) || !live.candidates.some(candidate => candidate.id === chosen)) return fail("Choose one of the reviewed devices. The suggestions changed or the choice is not one of them.")
    if (!input.approved.includes("device-match") || !input.approved.includes("device-name-only")) return fail("Confirm the device and that it matched by name only.")
    targetId = chosen; via = "name"
  } else return fail(BLOCKERS[live.status] ?? "This device has no match to confirm.")
  const key = directoryMappingKey(tenant, "EntraDevices", saved.id)
  const existing = store.get(key)
  if (existing !== null && existing.toLowerCase() !== targetId) return fail("A different device is already confirmed for this saved device. Resolve that mapping first.")
  if (existing === null) store.set(key, targetId)
  return { sourceId: normalizeGuid(saved.id), targetId, via }
}
