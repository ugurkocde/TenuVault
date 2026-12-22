import type { AssignedGroupSnapshot } from "../../src/shared/intune/assigned-groups"
import type { Item } from "../../src/shared/intune/registry"
import { refusal, type GraphRoute } from "./backup-fixture"

export const STATIC = "abcdef00-0000-0000-0000-000000000001"
export const DYNAMIC = "abcdef00-0000-0000-0000-000000000002"
export const USER = "abcdef00-0000-0000-0000-000000000008"
export const DEVICE = "abcdef00-0000-0000-0000-000000000009"
export const NESTED = "abcdef00-0000-0000-0000-000000000010"
export const POLICY = "12345678-0000-0000-0000-000000000001"

export const assignment = (groupId: string, type = "groupAssignmentTarget") => ({
  target: { "@odata.type": `#microsoft.graph.${type}`, groupId },
})
export const policy = (...ids: string[]): Item => ({
  id: POLICY, displayName: "Pilot policy", "@odata.type": "#microsoft.graph.windows10CustomConfiguration", omaSettings: [],
  assignments: ids.map(id => assignment(id)),
})
export const staticGroup: AssignedGroupSnapshot = {
  id: STATIC, displayName: "Pilot Devices", description: null, mailNickname: "Pilot.Devices",
  securityEnabled: true, mailEnabled: false, groupTypes: [],
  members: [{ id: USER, type: "user" }, { id: DEVICE, type: "device" }, { id: NESTED, type: "group" }],
}
export const dynamicGroup: AssignedGroupSnapshot = {
  ...staticGroup, id: DYNAMIC, displayName: "Pilot's Dynamic Devices", mailNickname: null, members: undefined,
  groupTypes: ["DynamicMembership"], membershipRule: '(device.deviceOSType -eq "Windows")', membershipRuleProcessingState: "Paused",
}

export const groupDetail = (id: string) => `/v1.0/groups/${id}?$select=id,displayName,description,mailNickname,securityEnabled,mailEnabled,groupTypes,membershipRule,membershipRuleProcessingState,onPremisesSyncEnabled`
export const assignedGroupMembersPath = `/v1.0/groups/${STATIC}/members?$select=id&$top=999`

export function assignedGroupRoutes(deny = false, denyMembers = false): Record<string, GraphRoute> {
  return {
    "/beta/deviceManagement/deviceConfigurations": { value: [{ id: POLICY, displayName: "Pilot policy" }] },
    [`/beta/deviceManagement/deviceConfigurations/${POLICY}?$expand=assignments`]: { ...policy(STATIC, DYNAMIC), assignments: [{ id: "include", ...assignment(STATIC) }, { id: "exclude", ...assignment(DYNAMIC, "exclusionGroupAssignmentTarget") }] },
    "/beta/deviceAppManagement/mobileApps": { value: [{ id: "app", displayName: "Pilot app" }] },
    "/beta/deviceAppManagement/mobileApps/app?$expand=assignments,categories": { id: "app", displayName: "Pilot app", assignments: [{ id: "include", ...assignment(STATIC) }], categories: [] },
    "/beta/deviceAppManagement/mobileApps/app/relationships": { value: [] },
    [groupDetail(STATIC)]: deny ? refusal(403, "Forbidden", "Forbidden") : { ...staticGroup, members: undefined },
    [groupDetail(DYNAMIC)]: deny ? refusal(403, "Forbidden", "Forbidden") : dynamicGroup,
    [assignedGroupMembersPath]: denyMembers ? refusal(403, "Forbidden", "Forbidden") : {
      value: [{ id: NESTED, "@odata.type": "#microsoft.graph.group" }, { id: USER, "@odata.type": "#microsoft.graph.user" }],
      "@odata.nextLink": `https://graph.microsoft.com${assignedGroupMembersPath}&$skiptoken=next`,
    },
    [`${assignedGroupMembersPath}&$skiptoken=next`]: { value: [{ id: DEVICE, "@odata.type": "#microsoft.graph.device" }] },
  }
}
