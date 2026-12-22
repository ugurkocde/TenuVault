import type { GrantedPermissions } from "./modules"

import { expandedEntraScope } from "../intune/entra-scope"
import { GROUP_READ_PERMISSION, GROUP_WRITE_PERMISSION, hasGroupReadPermission, hasGroupWritePermission } from "../group-access"

/** Feature permissions shown separately from service modules. */
export type OptionalPermissionId = "notificationEmail" | "groupRecipients" | "conditionalAccessWatching" | "groupRead" | "groupRestore" | "userRestore"

export interface OptionalPermission {
  id: OptionalPermissionId
  /** What the permission is used for, as a short label. */
  label: string
  /** Every permission listed is needed. */
  permissions: readonly string[]
  /** The setup switch for permissions outside the default registration. */
  setupSwitch?: string
}

export const OPTIONAL_PERMISSIONS: readonly OptionalPermission[] = [
  { id: "notificationEmail", label: "Notification email", permissions: ["Mail.Send"], setupSwitch: "-IncludeNotifications" },
  { id: "groupRecipients", label: "Entra group recipients of notification email", permissions: ["User.Read.All"], setupSwitch: "-IncludeNotifications" },
  { id: "conditionalAccessWatching", label: "Conditional Access change watching", permissions: ["AuditLog.Read.All"], setupSwitch: "-IncludeAuditLog" },
  { id: "groupRead", label: "Group read (OpenIntuneBaseline assignments, Dev to Prod group mappings, hygiene group check)", permissions: [GROUP_READ_PERMISSION] },
  { id: "groupRestore", label: "Group restore (recreate missing Entra groups during restore)", permissions: [GROUP_WRITE_PERMISSION, "Policy.Read.All"], setupSwitch: "-IncludeGroupRestore" },
  // Listed only where user recycle-bin restore is built. Admission still waits for lab evidence.
  ...(expandedEntraScope ? [{ id: "userRestore" as const, label: "User restore (restore deleted users from the Entra recycle bin)", permissions: ["User.DeleteRestore.All"], setupSwitch: "-IncludeUserRestore" }] : []),
]

export interface OptionalPermissionStatus extends OptionalPermission {
  /** Permissions of the list the token does not carry. */
  missing: string[]
  /** Null when the token could not be read. */
  granted: boolean | null
}

/** A broader ReadWrite permission covers the Read one, as Microsoft Graph treats it. */
function covers(granted: ReadonlySet<string>, permission: string): boolean {
  return granted.has(permission) || (permission.endsWith(".Read.All") && granted.has(permission.replace(/\.Read\.All$/, ".ReadWrite.All")))
}

export function optionalPermissionStatus(granted: GrantedPermissions | undefined): OptionalPermissionStatus[] {
  return OPTIONAL_PERMISSIONS.map((entry) => {
    if (!granted || granted.kind !== "delegated") return { ...entry, permissions: [...entry.permissions], missing: [], granted: null }
    const missing = entry.permissions.filter((permission) => permission === GROUP_READ_PERMISSION
      ? !hasGroupReadPermission(granted)
      : permission === GROUP_WRITE_PERMISSION
        ? !hasGroupWritePermission(granted)
        : !covers(granted.permissions, permission))
    return { ...entry, permissions: [...entry.permissions], missing, granted: missing.length === 0 }
  })
}
