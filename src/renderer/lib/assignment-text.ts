import { uiText } from "@desktop/lib/i18n"
import type { Item } from "../../shared/intune/registry"
import { targetOfAssignment } from "../../shared/oib/assignments"

/** When a remediation runs and whether it repairs; nothing for other types. */
function remediationRun(assignment: Item): string[] {
  const schedule = assignment.runSchedule as Item | null | undefined
  if (typeof assignment.runRemediationScript !== "boolean" && !schedule) return []
  const kind = String(schedule?.["@odata.type"] ?? "")
  const count = Number(schedule?.interval ?? 1)
  const time = `${String(schedule?.time ?? "").replace(/:00(?:\.0+)?$/, "")} ${schedule?.useUtc ? "UTC" : uiText("sync.deviceTime")}`
  return [
    /HourlySchedule$/.test(kind) ? uiText("sync.everyCountHours", { count })
      : /DailySchedule$/.test(kind) ? uiText("sync.everyCountDaysAtTime", { count, time })
      : /RunOnceSchedule$/.test(kind) ? uiText("sync.onceOnDateAtTime", { date: String(schedule?.date ?? ""), time })
      : uiText("sync.noSchedule"),
    assignment.runRemediationScript ? uiText("sync.runsTheRemediationScript") : uiText("sync.detectionOnly"),
  ]
}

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
    ...remediationRun(assignment),
  ].filter(Boolean).join(", ") + (assignment.intent === "remove" ? ` ${uiText("oib.removeIntent")}` : "")
}
