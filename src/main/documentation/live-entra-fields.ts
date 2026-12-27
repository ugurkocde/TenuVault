import type { DocumentItem, DocumentSection } from "../../shared/documentation"
import type { Item } from "../../shared/intune/registry"
import { redactMcpPayload, REDACTED } from "../mcp/redactor"

export const incomplete = "Some captured details were incomplete or unsupported."

export function warn(section: DocumentSection, message = incomplete) {
  section.status = "partial"
  if (!section.warnings.includes(message)) section.warnings.push(message)
}

export function record(value: unknown): Item | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Item : undefined
}

export function safe(value: unknown): string {
  if (typeof value === "boolean") return value ? "Yes" : "No"
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value !== "string" || value.length > 256) return ""
  const text = value.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/gu, " ").trim()
  if (/[<>{}]|:\/\/|(?:password|token|secret|key|authorization)\s*[:=]|[a-z0-9+/]{64}/i.test(text) || redactMcpPayload(text) === REDACTED) return ""
  return text
}

export type Fields = Record<string, string>

// A built-in target is a scope, even though Graph encodes it as one entry.
// Only fixed Graph identifiers may contribute a name to the count.
export function targetSummary(targets: unknown[], key: "id" | "target"): string {
  const scopes = new Set<string>()
  for (const entry of targets) {
    const value = record(entry)?.[key]
    if (value === "AllUsers" || value === "all_users") scopes.add("All users")
    if (key === "target" && value === "AllApplications") scopes.add("All applications")
    if (key === "target" && value === "Office365") scopes.add("Office 365")
  }
  return [String(targets.length), ...scopes].join(" · ")
}

// Only paths listed by a section can reach the renderer. Arrays are counted,
// never serialized (they can contain redirects, policy definitions or people).
export function add(section: DocumentSection, row: Item, fields: Fields, title = row.displayName, key = row.id): DocumentItem | undefined {
  const id = typeof key === "string" && safe(key)
  if (!id) {
    warn(section)
    return
  }
  const name = typeof title === "string" && safe(title)
  if (title && !name) warn(section)
  const item: DocumentItem = { id, name: name || id, fields: [], assignments: [] }
  for (const [path, label] of Object.entries(fields)) {
    const count = path.endsWith("[]")
    const value = path.replace(/\[\]$/, "").split(".").reduce<unknown>((parent, part) => record(parent)?.[part], row)
    if (value == null || value === "") continue
    if (count) {
      if (!Array.isArray(value)) { warn(section); continue }
      item.fields.push({ label, value: path.endsWith(".targets[]") ? targetSummary(value, "target") : String(value.length) })
      continue
    }
    const shown = safe(value)
    if (shown) item.fields.push({ label, value: shown })
    else warn(section)
  }
  section.items.push(item)
  return item
}

const appFields = {
  appId: "Application ID", signInAudience: "Sign-in audience", publisherDomain: "Publisher domain",
  "web.redirectUris[]": "Web redirect URI count", "spa.redirectUris[]": "SPA redirect URI count",
  "publicClient.redirectUris[]": "Public client redirect URI count",
  "web.implicitGrantSettings.enableAccessTokenIssuance": "Implicit access tokens",
  "web.implicitGrantSettings.enableIdTokenIssuance": "Implicit ID tokens",
  isFallbackPublicClient: "Allow public client flows", "requiredResourceAccess[]": "Requested APIs",
}

export const graphAppId = "00000003-0000-0000-c000-000000000000"

export function application(section: DocumentSection, row: Item, permissions: Map<string, string>) {
  const item = add(section, row, appFields)
  if (!item || !Array.isArray(row.requiredResourceAccess)) return
  for (const resource of row.requiredResourceAccess) {
    const api = record(resource)
    const id = safe(api?.resourceAppId)
    if (!id || !Array.isArray(api?.resourceAccess)) {
      warn(section)
      continue
    }
    const name = id === graphAppId ? "Microsoft Graph" : id
    for (const grant of api.resourceAccess) {
      const permission = record(grant)
      const kind = permission?.type === "Role" ? "Application" : permission?.type === "Scope" ? "Delegated" :
        permission?.type === "Role,Scope" ? "Application and delegated" : ""
      const permissionId = safe(permission?.id)
      if (kind && permissionId) item.fields.push({ label: name + " · " + kind, value: (id === graphAppId && permissions.get(permissionId)) || permissionId })
      else warn(section)
    }
  }
}

export function enterprise(section: DocumentSection, row: Item, tenantId: string) {
  // Retain Microsoft applications with tenant-specific access or SSO settings.
  const owner = row.appOwnerOrganizationId
  if (owner !== tenantId && owner === "f8cdef31-a31e-4b4a-93e4-5f571e91255a" &&
      row.accountEnabled === true && row.appRoleAssignmentRequired === false && !row.preferredSingleSignOnMode) return
  add(section, row, {
    appId: "Application ID", servicePrincipalType: "Service principal type", publisherName: "Publisher",
    accountEnabled: "Sign-in enabled", appRoleAssignmentRequired: "Assignment required",
    preferredSingleSignOnMode: "Single sign-on", signInAudience: "Sign-in audience",
  })
}

export const scheduleFields = {
  principalId: "Principal ID", roleDefinitionId: "Role definition ID", groupId: "Group ID",
  directoryScopeId: "Directory scope", appScopeId: "Application scope", accessId: "Access",
  assignmentType: "Assignment type", memberType: "Membership", status: "Status",
  "scheduleInfo.startDateTime": "Start", "scheduleInfo.expiration.type": "Expiration",
  "scheduleInfo.expiration.endDateTime": "End", "scheduleInfo.expiration.duration": "Duration",
}

export const trustFields = {
  "inboundTrust.isMfaAccepted": "Trust multifactor authentication",
  "inboundTrust.isCompliantDeviceAccepted": "Trust compliant devices",
  "inboundTrust.isHybridAzureADJoinedDeviceAccepted": "Trust hybrid joined devices",
  "automaticUserConsentSettings.inboundAllowed": "Inbound automatic user consent",
  "automaticUserConsentSettings.outboundAllowed": "Outbound automatic user consent",
  "b2bCollaborationInbound.usersAndGroups.accessType": "Inbound collaboration identities",
  "b2bCollaborationInbound.usersAndGroups.targets[]": "Inbound collaboration identity targets (count)",
  "b2bCollaborationInbound.applications.accessType": "Inbound collaboration applications",
  "b2bCollaborationInbound.applications.targets[]": "Inbound collaboration application targets (count)",
  "b2bCollaborationOutbound.usersAndGroups.accessType": "Outbound collaboration identities",
  "b2bCollaborationOutbound.usersAndGroups.targets[]": "Outbound collaboration identity targets (count)",
  "b2bCollaborationOutbound.applications.accessType": "Outbound collaboration applications",
  "b2bCollaborationOutbound.applications.targets[]": "Outbound collaboration application targets (count)",
  "b2bDirectConnectInbound.usersAndGroups.accessType": "Inbound direct connect identities",
  "b2bDirectConnectInbound.usersAndGroups.targets[]": "Inbound direct connect identity targets (count)",
  "b2bDirectConnectInbound.applications.accessType": "Inbound direct connect applications",
  "b2bDirectConnectInbound.applications.targets[]": "Inbound direct connect application targets (count)",
  "b2bDirectConnectOutbound.usersAndGroups.accessType": "Outbound direct connect identities",
  "b2bDirectConnectOutbound.usersAndGroups.targets[]": "Outbound direct connect identity targets (count)",
  "b2bDirectConnectOutbound.applications.accessType": "Outbound direct connect applications",
  "b2bDirectConnectOutbound.applications.targets[]": "Outbound direct connect application targets (count)",
  "tenantRestrictions.usersAndGroups.accessType": "Tenant restriction identities",
  "tenantRestrictions.usersAndGroups.targets[]": "Tenant restriction identity targets (count)",
  "tenantRestrictions.applications.accessType": "Tenant restriction applications",
  "tenantRestrictions.applications.targets[]": "Tenant restriction application targets (count)",
}
