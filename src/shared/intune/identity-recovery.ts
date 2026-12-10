/** What the identity recovery overview shows for one saved user, group or device. */
export type RecoveryStatus = "live" | "recycle" | "recreate" | "mapped" | "match" | "unverified"
export type RecoveryAction = "Restore" | "Recreate" | "Review memberships" | "Confirm device" | "Review groups"
export interface RecoveryItem { sourceId: string; name: string; status: RecoveryStatus; detail?: string; action?: RecoveryAction }
export interface IdentityRecovery { users: RecoveryItem[]; groups: RecoveryItem[]; devices: RecoveryItem[]; truncated: boolean }
export type RecoveryList = keyof Omit<IdentityRecovery, "truncated">

/** Each folder is read up to this many items. A larger folder is reported as truncated. */
export const IDENTITY_RECOVERY_CAP = 5000
export const RECOVERY_FOLDERS: Record<RecoveryList, string> = { users: "Users", groups: "Groups", devices: "EntraDevices" }
export const UNVERIFIED_DETAIL = "Could not be checked"
