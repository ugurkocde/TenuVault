import { createHmac, randomBytes } from "node:crypto"
import type { AppAssignmentUserContext } from "../../shared/app-sources/types"
import type { AssignmentUserIdentity } from "./assignment-device"
import { assignmentId, assignmentText, AssignmentReadError, type assignmentReader } from "./assignment-graph"

type Graph = ReturnType<typeof assignmentReader>
type DeviceLookup = { field: "azureADDeviceId" | "serialNumber"; value: string }
type Candidate = { id: string; label: string }
const selectionSecret = randomBytes(32)
const managedDevices = "/beta/deviceManagement/managedDevices"

function userLabel(displayName: unknown, upn: unknown, fallback: string): string {
  const name = assignmentText(displayName).trim()
  if (name && !/^[^@\s]+@[^@\s]+$/.test(name)) return name
  return (name || assignmentText(upn)).split("@")[0]!.trim() || fallback
}

export async function assignmentGroupMemberships(graph: Graph, path: string): Promise<Map<string, string>> {
  const rows = await graph.list(`${path}?$select=id,displayName&$top=100`, 10000)
  const groups = new Map<string, string>()
  for (const row of rows) {
    const id = assignmentId(row.id)
    if (!id || typeof row["@odata.type"] !== "string") throw new AssignmentReadError(null)
    if (row["@odata.type"] === "#microsoft.graph.group") groups.set(id, assignmentText(row.displayName))
  }
  return groups
}

export async function assignmentUserContext(graph: Graph, tenant: string, app: string, detected: AssignmentUserIdentity | null,
  lookup: DeviceLookup | null, selection: string | undefined, warnings: string[],
): Promise<{ id: string; context: AppAssignmentUserContext } | null> {
  if (detected) {
    return { id: detected.id, context: { label: userLabel(null, detected.upn || detected.accountName, "the Windows user"), selection: null, candidates: [] } }
  }
  if (!lookup) return null
  const warn = (error: unknown) => warnings.push(error instanceof AssignmentReadError && error.status === 403
    ? "Microsoft denied Intune device user reads. Check delegated DeviceManagementManagedDevices.Read.All and the administrator's Intune role."
    : "The Intune users associated with this device could not be read completely.")
  let device: Record<string, unknown>, deviceId: string
  try {
    const fields = `id,${lookup.field},userId,userPrincipalName,userDisplayName${lookup.field === "serialNumber" ? ",operatingSystem" : ""}`
    const filter = encodeURIComponent(`${lookup.field} eq '${lookup.value}'`)
    const devices = await graph.list(`${managedDevices}?$filter=${filter}&$select=${fields}`, 50)
    const matches = devices.filter(row => assignmentText(row[lookup.field]).toLowerCase() === lookup.value.toLowerCase()
      && (lookup.field !== "serialNumber" || assignmentText(row.operatingSystem).toLowerCase() === "macos"))
    if (!matches.length) return null
    if (matches.length !== 1 || !assignmentId(matches[0]!.id)) throw new AssignmentReadError(null)
    device = matches[0]!
    deviceId = assignmentId(device.id)!
  } catch (error) {
    warn(error)
    return null
  }
  const candidates = new Map<string, Candidate>()
  const associatedId = assignmentId(device.userId)
  const associated = associatedId ? { id: associatedId, label: userLabel(device.userDisplayName, device.userPrincipalName, "Intune user") } : null
  try {
    const users = await graph.list(`${managedDevices}/${deviceId}/users?$select=id,displayName,userPrincipalName`, 100)
    for (const user of users) {
      const id = assignmentId(user.id)
      if (id) candidates.set(id, { id, label: userLabel(user.displayName, user.userPrincipalName, id === associated?.id ? associated.label : "Intune user") })
    }
  } catch (error) { warn(error) }
  const primary = (associated && candidates.get(associated.id)) || candidates.values().next().value
  if (associated && !candidates.has(associated.id)) candidates.set(associated.id, associated)
  if (!candidates.size) return null
  const ordered = primary ? [primary, ...[...candidates.values()].filter(user => user.id !== primary.id)] : [...candidates.values()]
  const choices = ordered.map(user => ({ user, public: {
    // Opaque choices are scoped to this tenant and app and checked against a fresh Intune result.
    key: createHmac("sha256", selectionSecret).update(`${tenant}/${app}/${user.id}`).digest("hex"),
    label: user.label,
    primary: user.id === primary?.id,
  } }))
  const selected = choices.find(choice => choice.public.key === selection) ?? choices[0]!
  if (selection && selected.public.key !== selection) warnings.push("The selected user is no longer available for this device. The default user was used.")
  return { id: selected.user.id, context: { label: selected.user.label, selection: selected.public.key, candidates: choices.map(choice => choice.public) } }
}
