import { uiText } from "@desktop/lib/i18n"
import type { Item } from "../../shared/intune/registry"
import { targetOfAssignment } from "../../shared/oib/assignments"

/** One assignment in words, like describeAssignment but in the interface language. */
export function assignmentText(assignment: Item, names: Record<string, string>, filters: Record<string, string>): string {
  const target = (assignment.target ?? {}) as Item
  const type = String(target["@odata.type"] ?? "").replace("#microsoft.graph.", "")
  const id = targetOfAssignment(assignment)
  // A group can be called like a built-in target, which reaches far more; then a part of its ID tells them apart.
  const groupName = names[id] ?? id
  const builtIn = [uiText("common.allDevices"), uiText("common.allUsers")].some((label) => label.toLowerCase() === groupName.trim().toLowerCase())
  const name = id === "all-devices" ? uiText("common.allDevices") : id === "all-users" ? uiText("common.allUsers") : id ? builtIn ? `${groupName} (${id.slice(0, 8)})` : groupName : type || uiText("oib.unknownTarget")
  const filterId = typeof target.deviceAndAppManagementAssignmentFilterId === "string" ? target.deviceAndAppManagementAssignmentFilterId.toLowerCase() : ""
  const filter = filters[filterId] ?? filterId
  const mode = filterId && target.deviceAndAppManagementAssignmentFilterType
  return [
    type === "exclusionGroupAssignmentTarget" ? uiText("oib.excludedGroup", { group: name }) : name,
    mode === "include" ? uiText("oib.filterFilterInclude", { filter }) : mode === "exclude" ? uiText("oib.filterFilterExclude", { filter }) : "",
  ].filter(Boolean).join(", ") + (assignment.intent === "remove" ? ` ${uiText("oib.removeIntent")}` : "")
}
