import { extractAssignmentGroupIds } from "../../shared/intune/assigned-groups"
import type { Item } from "../../shared/intune/registry"
import { moduleForFolder, type GrantedPermissions } from "../../shared/services/modules"
import { grantedPermissions } from "../../shared/services/token"
import { previewAssignedGroups } from "../../portal/lib/policies/group-restore"
import type { GraphCall } from "../../portal/lib/policies/graph-restore"
import { executionMetadata } from "../api/execution-metadata"

/** Use the desktop's acquisition evidence for opaque delegated Graph tokens. */
export function mcpGraphGrant(token: string): GrantedPermissions | undefined {
  const grant = executionMetadata.getStore()?.mcpGraphGrant ?? grantedPermissions
  return grant(token)
}

export function mcpMissingScopesForFolders(folders: Iterable<string>, grant: GrantedPermissions | undefined): string[] {
  const missing = new Set<string>()
  for (const folder of folders) {
    const need = moduleForFolder(folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : folder)?.part.restore.delegated
    if (!need || need === "unsupported") continue
    for (const alternatives of need) {
      if (!alternatives.some(scope => grant?.kind === "delegated" && grant.permissions.has(scope))) missing.add(alternatives[0]!)
    }
  }
  return [...missing]
}

/** MCP can restore existing assignments. Remapping and recreating groups need the separate desktop review. */
export async function assignmentBlocker(graph: GraphCall, snapshots: Item[], grant: GrantedPermissions | undefined): Promise<string | undefined> {
  const ids = new Set(snapshots.flatMap(extractAssignmentGroupIds))
  if (!ids.size) return
  const result = await previewAssignedGroups(graph, snapshots, null, grant)
  if (!result.canReadGroups || result.readPermissionWarning || result.groups.length !== ids.size) {
    return "Could not verify all assigned groups. Check GroupMember.Read.All in TenuVault or preview without assignments."
  }
  if (result.groups.some(group => group.status !== "exists")) {
    return "An assigned group is missing. Review group recovery in TenuVault or preview without assignments."
  }
}
